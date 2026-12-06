/**
 * 官方中继 v2 的 daemon 身份(spec 2026-09-30 §4)。Ed25519 私钥种子存 `<stateDir>/relay-identity.json`
 * (0600)。id 由公钥派生(`r…`)。(老中继的 `tunnel-id.json` 随 v1 在 2026-10-25 退休,不再读写。)
 *
 * 丢了私钥 = 换了一台新「电脑」:新 id,手机要重新配对。所以文件在但读不出时**抛出**而不是重生成 ——
 * 上层记一条日志、这次不连中继;修文件(或主人明确删掉它)之后重启即恢复。
 */
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { b64uDecode, b64uEncode, relayIdFromPub, relayKeyPair, signRelayLogin, signAccountJoin, signPhoneJoinHello, type JoinHello, type JoinHelloOk } from '@wechat-cc/protocol'
import { readJsonFile } from '../../lib/read-json-file'

/** 生产中继地址 —— 只供文档 / 上线步骤引用;不是隐式缺省(v2 要显式设 relay_v2_url 才开)。 */
export const DEFAULT_RELAY_V2_URL = 'wss://relay.tendhearth.com'
const FILE = 'relay-identity.json'

export interface RelayIdentity {
  id: string
  sign(challenge: string, opts?: RelayLoginSignOpts): { pub: string; sig: string; epoch?: number; hubRole?: 'primary' | 'standby' }
  signPhoneJoinHello(hello: JoinHello, eph: string, ts: number): JoinHelloOk
  signAccountJoin(input: { accountId: string; nonce: string; name: string }): { pub: string; sig: string }
}

function readSeed(path: string): Uint8Array {
  try {
    const raw = readJsonFile<{ v?: unknown; seed?: unknown }>(path)
    if (raw.v === 1 && typeof raw.seed === 'string') {
      const s = b64uDecode(raw.seed)
      if (s.length === 32) return s
    }
  } catch { /* 落到下面的抛 */ }
  throw new Error('relay_identity_corrupt')
}

export function loadOrCreateRelayIdentity(stateDir: string): RelayIdentity {
  const path = join(stateDir, FILE)
  let seed: Uint8Array
  if (existsSync(path)) {
    seed = readSeed(path)
  } else {
    seed = relayKeyPair().seed
    try {
      writeFileSync(path, JSON.stringify({ v: 1, seed: b64uEncode(seed) }), { mode: 0o600, flag: 'wx' })
    } catch (e) {
      // 并发启动时另一个进程先写了:用它的。
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') seed = readSeed(path)
      else throw e
    }
  }
  const id = relayIdFromPub(relayKeyPair(seed).pub)
  return {
    id,
    sign: (challenge, opts) => signRelayLogin(seed, challenge, id, opts),
    signPhoneJoinHello: (hello, eph, ts) => signPhoneJoinHello(seed, hello, eph, ts),
    signAccountJoin: input => signAccountJoin(seed, id, input),
  }
}

/** 中继 v2 登录时带的 hub 纪元 / 角色(packages/protocol relay.ts 主备护栏);不带 ⇒ 老式单机登录。 */
export interface RelayLoginSignOpts { epoch?: number; hubRole?: 'primary' | 'standby' }
