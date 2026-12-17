/**
 * hand-pairing (MVP) — shared-token pairing for one-brain-many-hands (乙).
 *
 * To let a BRAIN delegate tasks to a HAND, two A2A-registry records must
 * exist with a matching shared token T:
 *   - on the BRAIN:  { id: <hand id>,  url: <hand url>,  outbound_api_key: T }
 *       → the brain calls the hand's /a2a/exec with Bearer T.
 *   - on the HAND:   { id: <brain id>, inbound_api_key: T }
 *       → the hand's /a2a/exec verifyBearer(<brain id>, T) accepts the brain.
 *
 * `addHand` writes the first (run on the brain); `acceptBrain` writes the
 * second (run on the hand). Both go straight into agent-config.json via the
 * registry, which has no cache — a running daemon picks them up immediately,
 * no restart. The fancier pairing-code + callback flow can layer on later;
 * the record shapes here are the final ones.
 */
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { b64uDecode, b64uEncode, relayIdFromPub, relayKeyPair } from '@wechat-cc/protocol'
import { readJsonFile } from '../lib/read-json-file'
import { writeJsonAtomic } from '../lib/json-file'
import { loadAgentConfig, saveAgentConfig, type YiHandCredential } from '../lib/agent-config'
import { decodeYiHandUri, encodeYiHandUri } from '../lib/yi-hand-uri'
import { createA2ARegistry } from '../adapters/a2a/a2a-registry'
import { createA2AClient } from '../adapters/a2a/a2a-client'
import { decodeInvite, pairUrl, slugifyHandName } from '../lib/a2a-pairing'
import { isAdvertisableUrl } from '../app/pairing'

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const MIN_TOKEN = 16

function assertSlug(label: string, v: string): void {
  if (!SLUG_RE.test(v)) throw new Error(`${label} must be a lowercase slug ^[a-z0-9][a-z0-9-]{0,63}$ (got "${v}")`)
}
function assertToken(token: string): void {
  if (token.length < MIN_TOKEN) throw new Error(`token must be at least ${MIN_TOKEN} chars (it's a shared secret — keep it strong)`)
}

export type InvitePlan =
  | { action: 'ready'; handUrl: string }
  | { action: 'enable'; host: string; port: number; why: 'tailscale' | 'lan' | 'override' }
  | { action: 'no_address' }

export const DEFAULT_HAND_PORT = 8717

/**
 * `hand invite` 之前要不要先开 A2A 监听 / 重启。**纯判定**,I/O 在 CLI。
 *
 * WHY:配一台手最贵的一步一直是
 * `daemon a2a enable --host <你得自己知道的IP>` —— 用户先得搞懂「为什么
 * 127.0.0.1 不行」。那是把我们的实现细节摊给他看。
 *
 * 「已经开着」不等于「可用」:开在回环或 0.0.0.0 上时,配对会成功、派活
 * 永远失败,而症状离根因极远(2026-09-01 配对卡片广播 127.0.0.1 就是这个
 * 形状)。所以这里复用 `isAdvertisableUrl` 判定,而不是只看 enabled 标志。
 */
export function planHandInvite(args: {
  info: { enabled?: boolean; base_url?: string | null } | null
  pick: { host: string; why: 'tailscale' | 'lan' } | null
  host?: string
  port?: number
}): InvitePlan {
  const port = args.port ?? DEFAULT_HAND_PORT
  const current = args.info?.enabled && args.info.base_url ? args.info.base_url : null

  if (args.host) {
    const want = `http://${args.host}:${port}`
    if (current === want) return { action: 'ready', handUrl: `${want}/a2a` }
    return { action: 'enable', host: args.host, port, why: 'override' }
  }
  if (current && isAdvertisableUrl(current)) {
    return { action: 'ready', handUrl: `${current.replace(/\/+$/, '')}/a2a` }
  }
  if (!args.pick) return { action: 'no_address' }
  return { action: 'enable', host: args.pick.host, port, why: args.pick.why }
}

/** Run on the BRAIN: register a hand the brain can delegate to. */
export function addHand(stateDir: string, opts: { id: string; url: string; name?: string; token: string; inboundKey?: string }): { inbound_api_key: string } {
  assertSlug('hand id', opts.id)
  assertToken(opts.token)
  if (!opts.url) throw new Error('hand url is required')
  // hand → brain 的钥匙:配对时随 /a2a/pair 一起交给手(callback_key),手用它把
  // 终端会话的事件 / 权限请求转回脑(spec 2026-09-09-cli-hook-push §6.5)。
  const inbound_api_key = opts.inboundKey ?? randomBytes(16).toString('hex')
  createA2ARegistry({ stateDir }).add({
    id: opts.id,
    name: opts.name || opts.id,
    url: opts.url,
    outbound_api_key: opts.token,                       // brain → hand exec bearer
    inbound_api_key,                                    // hand → brain (cli events / permission relay)
    capabilities: ['exec'],
    paused: false,
    transport: 'push',
    // 这是**大脑侧**记录的一只手 —— 是我派活给它,不是它派活给我。
    // may_exec 只描述「谁能在我这台机器上跑东西」,所以这里是 false。
    may_exec: false,
  })
  return { inbound_api_key }
}

export interface Pairings {
  /** Exec-capable peers THIS machine (as a brain) can delegate tasks to. */
  hands: Array<{ id: string; name: string; url: string; paused: boolean }>
  /** Peers that may delegate INTO this machine (the brain side of a pairing). */
  brains: Array<{ id: string; name: string }>
  /** Any other registered A2A agents (e.g. notify-only), for completeness. */
  others: Array<{ id: string; name: string; capabilities: string[] }>
  /** 乙 zero-VPN: hands that reach THIS brain over the E2E relay (`yi_hands`). */
  relayHands: Array<{ id: string; name: string; transport: 'relay' }>
  /** 乙 zero-VPN: the brain THIS machine (as a hand) connects out to (`yi_brain`), or null. */
  relayBrain: { handId: string; hubDaemonId?: string; relayUrl?: string; directUrl?: string } | null
}

/**
 * Classify the A2A registry into the 乙 roles, using our own record shapes:
 *   - hand  → has the 'exec' capability (written by addHand/join)
 *   - brain → outbound_api_key === 'unused' sentinel (written by acceptBrain/pair)
 *   - other → everything else (notify agents, etc.)
 */
export function listPairings(stateDir: string): Pairings {
  const cfg = loadAgentConfig(stateDir)
  const brain = cfg.yi_brain
  const result: Pairings = {
    hands: [], brains: [], others: [],
    relayHands: (cfg.yi_hands ?? []).map(h => ({ id: h.handId, name: h.name ?? h.handId, transport: 'relay' as const })),
    relayBrain: brain
      ? {
          handId: brain.handId,
          ...(brain.relay ? { hubDaemonId: brain.relay.hubDaemonId, relayUrl: brain.relay.relayUrl } : {}),
          ...(brain.url !== undefined ? { directUrl: brain.url } : {}),
        }
      : null,
  }
  for (const a of createA2ARegistry({ stateDir }).list()) {
    // 乙 (yi) hand delegation is push-only (the brain POSTs the hand's
    // /a2a/exec) — a url-less mailbox peer (pairing-code feature) can't
    // serve as a hand even if it happens to carry the 'exec' capability.
    // Falls through to `others` instead of being miscategorized.
    if (a.capabilities?.includes('exec') && a.url) result.hands.push({ id: a.id, name: a.name, url: a.url, paused: a.paused })
    // 脑:能在我这台机器上派活的对端。老记录只有 'unused' 哨兵;新配的还带着回叫的 url + key。
    else if (a.may_exec === true || a.outbound_api_key === 'unused') result.brains.push({ id: a.id, name: a.name })
    else result.others.push({ id: a.id, name: a.name, capabilities: a.capabilities ?? [] })
  }
  return result
}

export interface PingResult { id: string; name: string; ok: boolean; detail: string }

/** Strip the /a2a[/exec|/notify|/pair] suffix to recover the server base url. */
function baseUrlOf(url: string): string {
  return url.replace(/\/+$/, '').replace(/\/a2a(\/(exec|notify|pair))?$/, '')
}

/**
 * Probe whether paired hands are reachable by fetching each one's Agent Card
 * (unauthenticated, no side effects — never runs the hand's agent). Confirms
 * the network path works AND that the peer is a wechat-cc A2A server that
 * advertises exec. Run on the BRAIN. Probes run concurrently.
 */
export async function pingHands(stateDir: string, opts: { filter?: string; timeoutMs?: number } = {}): Promise<PingResult[]> {
  const { hands } = listPairings(stateDir)
  const targets = opts.filter ? hands.filter(h => h.id === opts.filter || h.name === opts.filter) : hands
  const client = createA2AClient({ timeoutMs: opts.timeoutMs ?? 5_000 })
  return Promise.all(targets.map(async (h): Promise<PingResult> => {
    try {
      const card = await client.fetchAgentCard(baseUrlOf(h.url))
      const hasExec = (card.capabilities ?? []).some(c => c.name === 'exec')
      return {
        id: h.id, name: h.name, ok: true,
        detail: hasExec ? `${card.name} v${card.version ?? '?'}` : `${card.name}(⚠ 未通告 exec 能力)`,
      }
    } catch (err) {
      return { id: h.id, name: h.name, ok: false, detail: err instanceof Error ? err.message : String(err) }
    }
  }))
}

export interface JoinResult { ok: boolean; id: string; url: string; error?: string }

/**
 * Run on the BRAIN: join a hand using its one-time invite code (the smooth
 * path — no manual token copy). Mints a fresh exec key, registers the hand
 * locally, then calls the hand's /a2a/pair to register this brain on the hand.
 * Rolls back the local hand record if the callback fails, so a rejected pair
 * doesn't leave a half-configured hand. Never throws on network error.
 */
/** 脑自己的 a2a 地址 —— daemon 起 a2a 服务时写的 a2a-info.json;没开就 null。 */
export function readBrainUrl(stateDir: string): string | null {
  try {
    const info = readJsonFile<{ enabled?: boolean; base_url?: string | null }>(join(stateDir, 'a2a-info.json'))
    return info.enabled && info.base_url ? info.base_url : null
  } catch { return null }
}

export async function joinHand(stateDir: string, opts: {
  /** 省略 ⇒ 从邀请码里带来的机器名推(手自己知道它叫什么);推不出来才报错
   *  要求显式指定 —— 绝不替用户编一个。 */
  code: string; id?: string; selfId: string; name?: string; timeoutMs?: number
  /** 测试注入;省略 ⇒ 读 a2a-info.json。null ⇒ 明确不带。 */
  brainUrl?: string | null
}): Promise<JoinResult> {
  assertSlug('brain self-id', opts.selfId)
  const { handUrl, secret, handName } = decodeInvite(opts.code)
  const id = opts.id ?? (handName ? slugifyHandName(handName) : null)
  if (!id) {
    throw new Error(handName
      ? `没法从机器名「${handName}」推出一个合法 id(只能是小写字母/数字/短横)——请加 --id <名字>`
      : '这张邀请码没带机器名(手那台是旧版本)——请加 --id <名字>')
  }
  assertSlug('hand id', id)
  // 显示名:优先用户给的,其次手自报的机器名,最后回落到 id。
  const displayName = opts.name ?? handName ?? id
  const execKey = randomBytes(24).toString('hex')   // brain↔hand shared exec bearer (48 hex chars)

  const registry = createA2ARegistry({ stateDir })
  if (registry.get(id)) registry.remove(id)   // re-join overwrites
  const { inbound_api_key: callbackKey } = addHand(stateDir, { id, url: handUrl, name: displayName, token: execKey })

  // 把「怎么叫回脑」一起交给手:脑自己的 a2a 地址(a2a-info.json)+ 手→脑的钥匙。
  // 脑没开 a2a 服务就不带 —— 手照旧只能被派活,报不回终端事件。
  const brainUrl = opts.brainUrl === undefined ? readBrainUrl(stateDir) : opts.brainUrl
  const client = createA2AClient({ timeoutMs: opts.timeoutMs ?? 15_000 })
  const r = await client.send({
    url: pairUrl(handUrl),
    bearer: secret,   // endpoint authenticates on the body `secret`, not this header
    body: { secret, brain_id: opts.selfId, exec_key: execKey, ...(brainUrl ? { brain_url: brainUrl, callback_key: callbackKey } : {}) },
  })
  const resp = r.response as { ok?: unknown; error?: unknown } | undefined
  if (!r.ok || !resp || resp.ok !== true) {
    registry.remove(id)   // roll back — don't leave a half-paired hand
    // Prefer the hand's structured reason (e.g. invalid_or_expired_invite),
    // which the endpoint sends with a 401 — fall back to the transport error.
    const bodyErr = resp && typeof resp.error === 'string' ? resp.error : undefined
    const error = bodyErr ?? r.error ?? `http_${r.http_status ?? '?'}`
    return { ok: false, id, url: handUrl, error }
  }
  return { ok: true, id, url: handUrl }
}

/** Run on the HAND: accept a brain that may delegate tasks to this machine. */
export function acceptBrain(stateDir: string, opts: { brainId: string; token: string; brainUrl?: string }): void {
  assertSlug('brain id', opts.brainId)
  assertToken(opts.token)
  createA2ARegistry({ stateDir }).add({
    id: opts.brainId,
    name: opts.brainId,
    // The brain's url isn't used for inbound exec; a placeholder keeps the
    // record schema-valid. Provide --brain-url to also enable the hand calling
    // the brain back (notify) later.
    url: opts.brainUrl || 'http://brain.local/a2a',
    inbound_api_key: opts.token,                        // brain presents this → hand verifies
    outbound_api_key: 'unused',                         // hand → brain (unused for exec; schema needs ≥1)
    capabilities: [],
    paused: false,
    transport: 'push',
    // **手侧**记录的大脑 —— 这条正是「我授权它在我这台机器上派活」。
    // `hand accept` 要求操作者在这台机器上手输共享 token,等价于一次
    // SSH 密钥交换,这是本仓库里唯一够格开这个开关的信任建立方式。
    may_exec: true,
  })
}

// ─── 乙 zero-VPN:经 E2E 中继配对(不开端口、不要 Tailscale) ───────────────────────────────────────
//
//   BRAIN:`hand relay-invite <id>` → 打开 yi_hub_relay(连同它骑的中继隧道 remote_tunnel)、把手的凭据写进 yi_hands、
//          出一条 wcc-hand://v1#… 链接;
//   HAND: `hand relay-join <uri>`  → 写 yi_brain(relay = 中继地址 + 大脑的 relay id),daemon 出站连过去。
//
// hubId 就是大脑的中继身份(relay-identity.json 里那颗 Ed25519 种子派生的 r…),手拿它在中继上找到这台大脑。

export const DEFAULT_RELAY_URL = 'wss://relay.tendhearth.com'
const RELAY_IDENTITY_FILE = 'relay-identity.json'

/**
 * 读大脑的中继身份种子;没有就铸一颗存下(0600)。文件在但读不出 ⇒ **抛**,绝不悄悄换一颗:换种子 = 换 relay id,
 * 已配对的手机 / 手全部失联(与 features/phone/relay-identity.ts 同一条规矩,同一个文件格式)。
 */
function loadOrMintRelaySeed(stateDir: string): Uint8Array {
  const path = join(stateDir, RELAY_IDENTITY_FILE)
  if (existsSync(path)) {
    let raw: { v?: unknown; seed?: unknown }
    try { raw = readJsonFile<{ v?: unknown; seed?: unknown }>(path) } catch { raw = {} }
    if (raw.v === 1 && typeof raw.seed === 'string') {
      let seed: Uint8Array | undefined
      try { seed = b64uDecode(raw.seed) } catch { /* 落到下面的抛 */ }
      if (seed?.length === 32) return seed
    }
    throw new Error(`${path} is unreadable (relay_identity_corrupt) — fix or remove it deliberately; not replacing it silently`)
  }
  const seed = relayKeyPair().seed
  writeJsonAtomic(path, { v: 1, seed: b64uEncode(seed) }, { mode: 0o600 })
  return seed
}

export interface RelayHandInvite { uri: string; hubId: string; handId: string; name: string; relayUrl: string }

/**
 * Run on the BRAIN: mint a zero-VPN invite for a hand. Enables the relay-only hub (`yi_hub_relay`) together with the
 * relay tunnel it rides on (`remote_tunnel` + `relay_v2_url`), records the
 * hand's fresh token in `yi_hands` (re-inviting the same id replaces its old token), returns the wcc-hand:// link.
 */
export function mintRelayHandInvite(
  stateDir: string,
  opts: { id: string; name?: string; relayUrl?: string; directUrl?: string },
): RelayHandInvite {
  assertSlug('hand id', opts.id)
  const name = opts.name?.trim() || undefined
  const seed = loadOrMintRelaySeed(stateDir)
  const hubId = relayIdFromPub(relayKeyPair(seed).pub)
  const authToken = randomBytes(32).toString('base64url')
  const cfg = loadAgentConfig(stateDir)
  const relayUrl = opts.relayUrl ?? cfg.relay_v2_url ?? DEFAULT_RELAY_URL
  // 先编码(会校验):relayUrl / directUrl / name 不合法就在写配置之前抛,不留半截。
  const uri = encodeYiHandUri({
    v: 1, hubId, relayUrl, handId: opts.id,
    ...(name ? { name } : {}),
    token: authToken,
    ...(opts.directUrl ? { directUrl: opts.directUrl } : {}),
  })
  const entry: YiHandCredential = { handId: opts.id, ...(name ? { name } : {}), authToken }
  saveAgentConfig(stateDir, {
    ...cfg,
    // 中继 hub 是骑在 v2 隧道(wire-phone 的 v2Tunnel)上的,隧道只在 remote_tunnel 开着时才拨 —— 不一起打开,手永远连不进来。
    remote_tunnel: true,
    yi_hub_relay: true,
    relay_v2_url: relayUrl,
    yi_hands: [...(cfg.yi_hands ?? []).filter(h => h.handId !== opts.id), entry],
  })
  return { uri, hubId, handId: opts.id, name: name ?? opts.id, relayUrl }
}

export interface RelaySeat { seatId: string; provider: string; egressTag?: string }

/**
 * Run on the HAND: accept a wcc-hand:// invite — saves `yi_brain` so the daemon connects out to the brain via the
 * relay (direct ws first when the invite carries one). Replaces any previous yi_brain.
 * `quiet` ⇒ `yi_brain.quiet: true`(静音后台手:后台 QoS + 非交互的委派子进程环境,见 lib/macos-quiet.ts)。
 */
export function acceptRelayHandInvite(
  stateDir: string,
  opts: { uri: string; capabilities?: string[]; seats?: RelaySeat[]; quiet?: boolean },
): { handId: string; hubId: string; relayUrl: string; directUrl?: string } {
  const p = decodeYiHandUri(opts.uri)
  const cfg = loadAgentConfig(stateDir)
  saveAgentConfig(stateDir, {
    ...cfg,
    yi_brain: {
      handId: p.handId,
      authToken: p.token,
      relay: { relayUrl: p.relayUrl, hubDaemonId: p.hubId },
      ...(p.directUrl ? { url: p.directUrl } : {}),
      ...(opts.capabilities?.length ? { capabilities: opts.capabilities } : {}),
      ...(opts.seats?.length ? { seats: opts.seats } : {}),
      ...(opts.quiet === true ? { quiet: true } : {}),
    },
  })
  return { handId: p.handId, hubId: p.hubId, relayUrl: p.relayUrl, ...(p.directUrl ? { directUrl: p.directUrl } : {}) }
}

/** Parse `seatId:provider[:egressTag]` (repeatable flag values, each possibly comma-separated). */
export function parseSeatSpecs(values: readonly string[]): RelaySeat[] {
  const seats: RelaySeat[] = []
  for (const spec of values.flatMap(v => v.split(',')).map(v => v.trim()).filter(Boolean)) {
    const [seatId, provider, egressTag, ...rest] = spec.split(':').map(x => x.trim())
    if (!seatId || !provider || rest.length > 0 || egressTag === '') {
      throw new Error(`bad --seat "${spec}" — expected seatId:provider[:egressTag]`)
    }
    seats.push({ seatId, provider, ...(egressTag ? { egressTag } : {}) })
  }
  return seats
}

/**
 * Every value of a repeatable `--<flag> v` / `--<flag>=v` in raw argv (citty keeps only the last one).
 * Stops at `--` (end of options).
 */
export function collectFlagValues(rawArgs: readonly string[], flag: string): string[] {
  const out: string[] = []
  const long = `--${flag}`
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]!
    if (a === '--') break
    if (a === long && i + 1 < rawArgs.length) out.push(rawArgs[++i]!)
    else if (a.startsWith(`${long}=`)) out.push(a.slice(long.length + 1))
  }
  return out
}

/** Parse a comma-separated capability list (deduped, empties dropped). */
export function parseCapabilityList(value: string | undefined): string[] {
  return value ? [...new Set(value.split(',').map(c => c.trim()).filter(Boolean))] : []
}

/**
 * Run on the BRAIN: revoke a hand everywhere it could be registered — the relay credential (`yi_hands`) and the
 * A2A registry. Its token stops working at once (the relay checks yi_hands live; the registry has no cache).
 */
export function revokeHand(stateDir: string, id: string): { removedFromRelay: boolean; removedFromA2A: boolean } {
  const cfg = loadAgentConfig(stateDir)
  const before = cfg.yi_hands ?? []
  const kept = before.filter(h => h.handId !== id)
  const removedFromRelay = kept.length !== before.length
  if (removedFromRelay) {
    const { yi_hands: _drop, ...rest } = cfg
    saveAgentConfig(stateDir, kept.length > 0 ? { ...rest, yi_hands: kept } : rest)
  }
  const registry = createA2ARegistry({ stateDir })
  const removedFromA2A = registry.get(id) !== null
  if (removedFromA2A) registry.remove(id)
  return { removedFromRelay, removedFromA2A }
}


/**
 * Run on the BRAIN: 把一只手设成主人自己的电脑(会话跟到家里、进记忆),或者撤回。认的是它现在的凭据,重新配对后要再设一次。
 * 只写家里这台的库 —— 那只手没有办法给自己升。
 */
export function setOwnComputer(stateDir: string, own: { add(id: string, token: string): void; remove(id: string): boolean }, id: string, on: boolean): { changed: boolean; name: string } {
  const hand = loadAgentConfig(stateDir).yi_hands?.find(h => h.handId === id)
  if (!on) return { changed: own.remove(id), name: hand?.name ?? id }
  if (!hand) throw new Error(`没有叫「${id}」的手(只认经加密中继接上的;wechat-cc hand list 看看)`)
  own.add(id, hand.authToken)
  return { changed: true, name: hand.name ?? id }
}
