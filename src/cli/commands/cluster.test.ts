import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from '../../lib/json-file'
import { readJsonFile } from '../../lib/read-json-file'
import { createDirSyncTarget, createS3SyncTarget } from '../../adapters/continuity/sync-target'
import {
  clusterCmd, collectClusterDoctor, collectClusterStatus, parseEpochArg, parseRelayArg, parseS3EndpointArg, parseSyncTargetArgs,
  redactContinuityTarget, runClusterDoctor, runClusterPullLatest, runClusterResetFenced, runClusterSetupPrimary, runClusterSetupStandby,
  runClusterStatus, runClusterSyncNow, type ClusterCliIo, type DoctorCheck, type MakeSyncTarget,
} from './cluster'

const temps: string[] = []
function tmp(prefix = 'cluster-cli-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}
const savedContinuityKeyEnv = process.env.WECHAT_CONTINUITY_KEY
beforeEach(() => { delete process.env.WECHAT_CONTINUITY_KEY })
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
  if (savedContinuityKeyEnv === undefined) delete process.env.WECHAT_CONTINUITY_KEY
  else process.env.WECHAT_CONTINUITY_KEY = savedContinuityKeyEnv
})

function io(): ClusterCliIo & { out: string[]; err: string[] } {
  const out: string[] = [], err: string[] = []
  return { out, err, log: l => out.push(l), error: l => err.push(l) }
}

const NOW = () => new Date('2026-12-06T10:00:00.000Z')
const base = { daemonRunning: () => false, now: NOW }
const cfgOf = (d: string) => readJsonFile<Record<string, any>>(join(d, 'agent-config.json'))
const stateOf = (d: string) => readJsonFile<Record<string, unknown>>(join(d, 'hub-ha-state.json'))
const writeCfg = (d: string, cfg: unknown) => writeJsonAtomic(join(d, 'agent-config.json'), cfg)
const writeState = (d: string, s: unknown) => {
  const p = join(d, 'hub-ha-state.json')
  if (typeof s === 'string') writeFileAtomic(p, s)
  else writeJsonAtomic(p, s)
}
const SECRET = 'super-secret-access-key-value'

describe('cluster CLI: subcommand table', () => {
  it('status / setup-primary / setup-standby / reset-fenced / sync-now / pull-latest / doctor', async () => {
    const sub = typeof clusterCmd.subCommands === 'function' ? await clusterCmd.subCommands() : await clusterCmd.subCommands
    expect(Object.keys(sub ?? {})).toEqual(['status', 'setup-primary', 'setup-standby', 'reset-fenced', 'sync-now', 'pull-latest', 'doctor'])
  })

  it('setup-* 有 S3 参数,但没有任何收 secret 的参数(argv 在 ps 里人人看得见)', async () => {
    const sub = (typeof clusterCmd.subCommands === 'function' ? await clusterCmd.subCommands() : await clusterCmd.subCommands) as Record<string, any>
    for (const name of ['setup-primary', 'setup-standby']) {
      const args = Object.keys(sub[name].args)
      expect(args, name).toEqual(expect.arrayContaining(['sync-dir', 's3-endpoint', 's3-bucket', 's3-region', 's3-prefix', 's3-creds-file']))
      expect(args.filter(a => /secret/i.test(a)), name).toEqual([])
    }
  })
})

describe('argument parsing', () => {
  it('--epoch', () => {
    expect(parseEpochArg(undefined)).toEqual({ ok: true, value: undefined })
    expect(parseEpochArg('0')).toEqual({ ok: true, value: 0 })
    expect(parseEpochArg('12')).toEqual({ ok: true, value: 12 })
    for (const bad of ['-1', '1.5', 'x', '1e3', String(Number.MAX_SAFE_INTEGER + 2)]) expect(parseEpochArg(bad).ok, bad).toBe(false)
  })
  it('--relay:wss 源;ws 只许回环;不带路径', () => {
    expect(parseRelayArg('wss://relay.example.com/')).toEqual({ ok: true, value: 'wss://relay.example.com' })
    expect(parseRelayArg('ws://127.0.0.1:8787')).toEqual({ ok: true, value: 'ws://127.0.0.1:8787' })
    for (const bad of ['ws://relay.example.com', 'https://relay.example.com', 'wss://relay.example.com/v2/daemon', 'wss://u:p@relay.example.com', 'not a url']) {
      expect(parseRelayArg(bad).ok, bad).toBe(false)
    }
  })
  it('redactContinuityTarget 把 S3 secret 换成 ***', () => {
    expect(redactContinuityTarget({ kind: 's3', endpoint: 'https://r2', bucket: 'b', accessKeyId: 'AK', secretAccessKey: SECRET }))
      .toEqual({ kind: 's3', endpoint: 'https://r2', bucket: 'b', accessKeyId: 'AK', secretAccessKey: '***' })
    expect(redactContinuityTarget({ kind: 'dir', dirPath: '/x' })).toEqual({ kind: 'dir', dirPath: '/x' })
  })
})

describe('cluster setup-primary', () => {
  it('生成主密钥、写 hub_ha / yi_hub_relay / 中继 / 同步目录,落盘 primary;保留已有配置', async () => {
    const d = tmp()
    const sync = tmp('cluster-sync-')
    writeCfg(d, { provider: 'codex', yi_hands: [{ handId: 'h1', authToken: 'x'.repeat(16) }], hub_ha: { role: 'standby', initialEpoch: 0, appTakeoverMs: 5000 } })
    const o = io()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home', relay: 'wss://relay.example.com', syncDir: sync, intervalMin: '15' }, o)).toBe(0)
    const key = readFileSync(join(d, 'continuity.key'), 'utf8').trim()
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/)
    if (process.platform !== 'win32') expect(statSync(join(d, 'continuity.key')).mode & 0o777).toBe(0o600)
    expect(o.out.join('\n')).not.toContain(key)
    const cfg = cfgOf(d)
    expect(cfg.provider).toBe('codex')
    expect(cfg.yi_hands).toHaveLength(1)
    expect(cfg.hub_ha).toEqual({ role: 'primary', initialEpoch: 1, appTakeoverMs: 5000 })
    expect(cfg.yi_hub_relay).toBe(true)
    expect(cfg.relay_v2_url).toBe('wss://relay.example.com')
    expect(cfg.remote_tunnel).toBe(true)
    expect(cfg.continuity_sync).toEqual({ clusterId: 'home', target: { kind: 'dir', dirPath: sync }, intervalMinutes: 15 })
    expect(stateOf(d)).toEqual({ v: 1, ownedEpoch: 1, role: 'primary', wechatPromoted: false, updatedAt: '2026-12-06T10:00:00.000Z' })
    expect(o.out[0]).toMatch(/cluster home 的主机,纪元 1/)
  })

  it('已有主密钥 ⇒ 不换;--epoch 生效;--json', async () => {
    const d = tmp()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home' }, io())).toBe(0)
    const key = readFileSync(join(d, 'continuity.key'), 'utf8')
    const o = io()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home', epoch: '4', json: true }, o)).toBe(0)
    expect(readFileSync(join(d, 'continuity.key'), 'utf8')).toBe(key)
    const r = JSON.parse(o.out[0]!)
    expect(r).toMatchObject({ ok: true, role: 'primary', clusterId: 'home', epoch: 4, relay: null, key: { status: 'present' }, continuitySync: null })
    expect(r.warnings.length).toBeGreaterThan(0)
    expect(stateOf(d)).toMatchObject({ ownedEpoch: 4, role: 'primary' })
  })

  it('不重置 fenced / 坏的状态文件 / 纪元往回退 —— 那要 reset-fenced 明说', async () => {
    const d = tmp()
    writeState(d, { v: 1, ownedEpoch: 3, role: 'fenced', wechatPromoted: false, updatedAt: 'x' })
    const a = io()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home' }, a)).toBe(1)
    expect(a.err.join('\n')).toMatch(/reset-fenced --role primary/)
    expect(existsSync(join(d, 'continuity.key'))).toBe(false)
    expect(existsSync(join(d, 'agent-config.json'))).toBe(false)

    writeState(d, '{oops')
    const b = io()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home', json: true }, b)).toBe(1)
    expect(JSON.parse(b.out[0]!)).toMatchObject({ ok: false, error: 'state_corrupt' })

    writeState(d, { v: 1, ownedEpoch: 5, role: 'primary', wechatPromoted: true, updatedAt: 'x' })
    const c = io()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home', epoch: '2' }, c)).toBe(1)
    expect(c.err.join('\n')).toMatch(/比这台已经拥有的纪元 5 旧/)
    // 不给 --epoch ⇒ 缺省不往回退
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home' }, io())).toBe(0)
    expect(stateOf(d)).toMatchObject({ ownedEpoch: 5, role: 'primary', wechatPromoted: false })
  })

  it('参数不对 ⇒ 1,什么都不写', async () => {
    const d = tmp()
    for (const opts of [
      { cluster: undefined }, { cluster: '../evil' }, { cluster: 'home', epoch: '-1' },
      { cluster: 'home', relay: 'http://x' }, { cluster: 'home', intervalMin: '0' }, { cluster: 'home', intervalMin: '5' },
    ]) {
      const o = io()
      expect(await runClusterSetupPrimary({ ...base, stateDir: d, ...opts }, o), JSON.stringify(opts)).toBe(1)
      expect(o.err).toHaveLength(1)
    }
    expect(existsSync(join(d, 'agent-config.json'))).toBe(false)
    expect(existsSync(join(d, 'hub-ha-state.json'))).toBe(false)
    expect(existsSync(join(d, 'continuity.key'))).toBe(false)
  })

  it('agent-config.json 读不出来 ⇒ 不动它,也不生成密钥', async () => {
    const d = tmp()
    writeFileSync(join(d, 'agent-config.json'), '{half')
    const o = io()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home' }, o)).toBe(1)
    expect(readFileSync(join(d, 'agent-config.json'), 'utf8')).toBe('{half')
    expect(existsSync(join(d, 'continuity.key'))).toBe(false)
    expect(existsSync(join(d, 'hub-ha-state.json'))).toBe(false)
  })

  it('没给 --sync-dir 但已有 S3 同步 ⇒ 保留目标、只换 clusterId', async () => {
    const d = tmp()
    const s3 = { kind: 's3', endpoint: 'https://r2', bucket: 'b', accessKeyId: 'AK', secretAccessKey: SECRET }
    writeCfg(d, { provider: 'claude', continuity_sync: { clusterId: 'old', target: s3 } })
    const o = io()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home', json: true }, o)).toBe(0)
    expect(cfgOf(d).continuity_sync).toEqual({ clusterId: 'home', target: s3 })
    expect(o.out.join('\n')).not.toContain(SECRET)
    expect(JSON.parse(o.out[0]!).continuitySync.target.secretAccessKey).toBe('***')
  })
})

describe('cluster setup-standby', () => {
  it('导入主机的主密钥、写 hub_ha standby / 中继 / 同步目录,落盘 standby;不碰 yi_hub_relay', async () => {
    const primary = tmp()
    expect(await runClusterSetupPrimary({ ...base, stateDir: primary, cluster: 'home' }, io())).toBe(0)
    const keyText = readFileSync(join(primary, 'continuity.key'), 'utf8')
    const d = tmp()
    const sync = tmp('cluster-sync-')
    const o = io()
    expect(await runClusterSetupStandby({ ...base, stateDir: d, cluster: 'home', keyFile: join(primary, 'continuity.key'), relay: 'wss://relay.example.com', syncDir: sync }, o)).toBe(0)
    expect(readFileSync(join(d, 'continuity.key'), 'utf8')).toBe(keyText)
    const cfg = cfgOf(d)
    expect(cfg.hub_ha).toEqual({ role: 'standby', initialEpoch: 1 })
    expect(cfg.yi_hub_relay).toBeUndefined()
    expect(cfg.relay_v2_url).toBe('wss://relay.example.com')
    expect(cfg.remote_tunnel).toBe(true)
    expect(cfg.continuity_sync).toEqual({ clusterId: 'home', target: { kind: 'dir', dirPath: sync } })
    expect(stateOf(d)).toEqual({ v: 1, ownedEpoch: 1, role: 'standby', wechatPromoted: false, updatedAt: '2026-12-06T10:00:00.000Z' })
    expect(o.out.join('\n')).not.toContain(keyText.trim())

    // 再跑一次同一把 ⇒ 没事
    expect(await runClusterSetupStandby({ ...base, stateDir: d, cluster: 'home', keyFile: join(primary, 'continuity.key') }, io())).toBe(0)
  })

  it('已经有一把不同的主密钥 ⇒ 拒绝,不覆盖', async () => {
    const a = tmp(), b = tmp()
    expect(await runClusterSetupPrimary({ ...base, stateDir: a, cluster: 'home' }, io())).toBe(0)
    expect(await runClusterSetupPrimary({ ...base, stateDir: b, cluster: 'home' }, io())).toBe(0)
    const before = readFileSync(join(b, 'continuity.key'), 'utf8')
    const o = io()
    expect(await runClusterSetupStandby({ ...base, stateDir: b, cluster: 'home', keyFile: join(a, 'continuity.key') }, o)).toBe(1)
    expect(o.err.join('\n')).toMatch(/不同的主密钥/)
    expect(readFileSync(join(b, 'continuity.key'), 'utf8')).toBe(before)
    expect(stateOf(b)).toMatchObject({ role: 'primary' })
  })

  it('密钥文件不合格 ⇒ 1;没有密钥 ⇒ 照配但提醒', async () => {
    const d = tmp()
    writeFileSync(join(d, 'bad.key'), 'nope')
    expect(await runClusterSetupStandby({ ...base, stateDir: d, cluster: 'home', keyFile: join(d, 'bad.key') }, io())).toBe(1)
    expect(existsSync(join(d, 'hub-ha-state.json'))).toBe(false)
    const o = io()
    expect(await runClusterSetupStandby({ ...base, stateDir: d, cluster: 'home', json: true }, o)).toBe(0)
    const r = JSON.parse(o.out[0]!)
    expect(r.key.status).toBe('missing')
    expect(r.warnings.join('\n')).toMatch(/没有主密钥/)
  })

  it('降成备机是安全方向:fenced / 坏的状态文件也直接换掉,纪元缺省不往回退', async () => {
    const d = tmp()
    writeState(d, { v: 1, ownedEpoch: 6, role: 'fenced', wechatPromoted: false, updatedAt: 'x' })
    expect(await runClusterSetupStandby({ ...base, stateDir: d, cluster: 'home' }, io())).toBe(0)
    expect(stateOf(d)).toMatchObject({ ownedEpoch: 6, role: 'standby' })
    writeState(d, 'garbage')
    expect(await runClusterSetupStandby({ ...base, stateDir: d, cluster: 'home', epoch: '2' }, io())).toBe(0)
    expect(stateOf(d)).toMatchObject({ ownedEpoch: 2, role: 'standby' })
  })
})

describe('cluster reset-fenced', () => {
  it('fenced ⇒ standby(缺省),纪元沿用已知的', async () => {
    const d = tmp()
    writeCfg(d, { hub_ha: { role: 'primary', initialEpoch: 1 } })
    writeState(d, { v: 1, ownedEpoch: 3, role: 'fenced', wechatPromoted: false, updatedAt: 'x' })
    const o = io()
    expect(await runClusterResetFenced({ ...base, stateDir: d }, o)).toBe(0)
    expect(stateOf(d)).toEqual({ v: 1, ownedEpoch: 3, role: 'standby', wechatPromoted: false, updatedAt: '2026-12-06T10:00:00.000Z' })
    expect(o.out[0]).toMatch(/fenced @ epoch 3.*→ standby @ epoch 3/)
    // 下次启动:备机(哪怕配置还写着 primary)
    expect(collectClusterStatus(d, false).hubHa.nextBoot).toMatchObject({ role: 'standby', initialEpoch: 3, startFenced: false })
  })

  it('--role primary --epoch;纪元往回退 ⇒ 拒绝', async () => {
    const d = tmp()
    writeCfg(d, { hub_ha: { role: 'standby', initialEpoch: 0 } })
    writeState(d, { v: 1, ownedEpoch: 3, role: 'fenced', wechatPromoted: false, updatedAt: 'x' })
    const bad = io()
    expect(await runClusterResetFenced({ ...base, stateDir: d, role: 'primary', epoch: '2' }, bad)).toBe(1)
    expect(stateOf(d)).toMatchObject({ role: 'fenced' })
    const o = io()
    expect(await runClusterResetFenced({ ...base, stateDir: d, role: 'primary', epoch: '4', json: true }, o)).toBe(0)
    const r = JSON.parse(o.out[0]!)
    expect(r).toMatchObject({ ok: true, previous: { ok: true, state: { role: 'fenced', ownedEpoch: 3 } }, state: { role: 'primary', ownedEpoch: 4 } })
    expect(r.warnings.join('\n')).toMatch(/顶掉/)
    expect(collectClusterStatus(d, false).hubHa.nextBoot).toMatchObject({ role: 'primary', initialEpoch: 4 })
  })

  it('坏的状态文件 ⇒ 修好(纪元取配置的);--role 不认 ⇒ 1', async () => {
    const d = tmp()
    writeCfg(d, { hub_ha: { role: 'primary', initialEpoch: 2 } })
    writeState(d, '{bad')
    expect(await runClusterResetFenced({ ...base, stateDir: d, role: 'boss' }, io())).toBe(1)
    expect(readFileSync(join(d, 'hub-ha-state.json'), 'utf8')).toBe('{bad')
    const o = io()
    expect(await runClusterResetFenced({ ...base, stateDir: d }, o)).toBe(0)
    expect(o.out[0]).toMatch(/读不出来 → standby @ epoch 2/)
    expect(stateOf(d)).toMatchObject({ role: 'standby', ownedEpoch: 2 })
  })

  it('没配 hub_ha ⇒ 照写但提醒;daemon 在跑 ⇒ 提示重启', async () => {
    const d = tmp()
    const o = io()
    expect(await runClusterResetFenced({ ...base, daemonRunning: () => true, stateDir: d }, o)).toBe(0)
    expect(o.out.join('\n')).toMatch(/没有 hub_ha/)
    expect(o.out.join('\n')).toMatch(/重启后生效/)
  })
})

describe('cluster status', () => {
  it('没配 ⇒ 单机', async () => {
    const d = tmp()
    const o = io()
    expect(await runClusterStatus({ ...base, stateDir: d }, o)).toBe(0)
    expect(o.out.join('\n')).toMatch(/未配置\(单机\)/)
    const j = io()
    expect(await runClusterStatus({ ...base, stateDir: d, json: true }, j)).toBe(0)
    expect(JSON.parse(j.out[0]!)).toMatchObject({
      hubHa: { config: null, persisted: { ok: true, state: null }, nextBoot: null },
      relay: { url: null, remoteTunnel: false },
      continuity: { configured: false, keyPresent: false, epoch: { ok: true, record: null } },
      yi: { hubRelay: false, hands: 0, brain: false },
    })
  })

  it('报 hub_ha + 落盘 + 下次启动 + 延续同步(S3 secret 一律 ***)+ 乙;authToken 不出现', async () => {
    const d = tmp()
    const token = 'hand-token-0123456789'
    writeCfg(d, {
      hub_ha: { role: 'primary', initialEpoch: 1 },
      relay_v2_url: 'wss://relay.example.com', remote_tunnel: true,
      yi_hub_relay: true,
      yi_hands: [{ handId: 'h1', authToken: token }, { handId: 'h2', authToken: token }],
      yi_brain: { relay: { relayUrl: 'wss://relay.example.com', hubDaemonId: 'r1' }, handId: 'me', authToken: token },
      continuity_sync: { clusterId: 'home', intervalMinutes: 30, target: { kind: 's3', endpoint: 'https://r2', bucket: 'b', accessKeyId: 'AK', secretAccessKey: SECRET } },
    })
    writeState(d, { v: 1, ownedEpoch: 3, role: 'fenced', wechatPromoted: false, updatedAt: '2026-12-06T09:00:00.000Z' })
    writeJsonAtomic(join(d, 'continuity-epoch.json'), { clusterId: 'home', epoch: 3, restoredAt: 'x' })
    writeFileSync(join(d, 'continuity.key'), 'k')

    const j = io()
    expect(await runClusterStatus({ ...base, stateDir: d, json: true }, j)).toBe(0)
    const text = j.out.join('\n')
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain(token)
    expect(JSON.parse(j.out[0]!)).toMatchObject({
      hubHa: {
        config: { role: 'primary', initialEpoch: 1 },
        persisted: { ok: true, state: { role: 'fenced', ownedEpoch: 3 } },
        nextBoot: { role: 'fenced', startFenced: true, initialEpoch: 3 },
      },
      relay: { url: 'wss://relay.example.com', remoteTunnel: true },
      continuity: {
        configured: true, clusterId: 'home', intervalMinutes: 30, keyPresent: true,
        target: { kind: 's3', secretAccessKey: '***', accessKeyId: 'AK' },
        epoch: { ok: true, record: { clusterId: 'home', epoch: 3 } },
      },
      yi: { hubRelay: true, hands: 2, brain: true },
    })

    const h = io()
    expect(await runClusterStatus({ ...base, stateDir: d }, h)).toBe(0)
    const human = h.out.join('\n')
    expect(human).not.toContain(SECRET)
    expect(human).not.toContain(token)
    expect(human).toMatch(/下次启动 +fenced @ epoch 3.*reset-fenced/)
    expect(human).toMatch(/2 只手/)
  })

  it('状态文件 / continuity-epoch.json 读不出来 ⇒ 照实说', async () => {
    const d = tmp()
    writeCfg(d, { hub_ha: { role: 'standby', initialEpoch: 0 } })
    writeState(d, 'x')
    writeFileSync(join(d, 'continuity-epoch.json'), '{')
    const r = collectClusterStatus(d, false)
    expect(r.hubHa.persisted).toEqual({ ok: false, error: 'corrupt' })
    expect(r.hubHa.nextBoot).toMatchObject({ role: 'fenced', startFenced: true })
    expect(r.continuity.epoch).toEqual({ ok: false, error: 'unreadable' })
    const h = io()
    expect(await runClusterStatus({ ...base, stateDir: d }, h)).toBe(0)
    expect(h.out.join('\n')).toMatch(/读不出来 — 会按 fenced 起/)
  })
})

// ── R2 / S3 同步目标 ─────────────────────────────────────────────────────────────────────────

const R2 = 'https://acct123.r2.cloudflarestorage.com'
const AKID = 'r2-access-key-id'
const r2Env = { CONTINUITY_S3_ACCESS_KEY_ID: AKID, CONTINUITY_S3_SECRET_ACCESS_KEY: SECRET } as NodeJS.ProcessEnv

function credsFile(dir: string, body: unknown, mode = 0o600): string {
  const p = join(dir, 'r2-creds.json')
  if (typeof body === 'string') writeFileAtomic(p, body, { mode })
  else writeJsonAtomic(p, body, { mode })
  if (process.platform !== 'win32') chmodSync(p, mode)
  return p
}

describe('parseSyncTargetArgs', () => {
  it('--sync-dir ⇒ dir 目标;什么都没给 ⇒ undefined', () => {
    expect(parseSyncTargetArgs({ syncDir: '/mnt/nas/wcc' }, {}, 'linux')).toEqual({ ok: true, value: { kind: 'dir', dirPath: resolve('/mnt/nas/wcc') } })
    expect(parseSyncTargetArgs({}, r2Env, 'linux')).toEqual({ ok: true, value: undefined })
  })

  it('--sync-dir 和 --s3-* 互斥', () => {
    const r = parseSyncTargetArgs({ syncDir: '/x', s3Endpoint: R2, s3Bucket: 'b' }, r2Env, 'linux')
    expect(r.ok).toBe(false)
    expect(!r.ok && r.message).toMatch(/只能选一个/)
    // 光给一个 --s3-prefix 也算
    expect(parseSyncTargetArgs({ syncDir: '/x', s3Prefix: 'p' }, r2Env, 'linux').ok).toBe(false)
  })

  it('环境变量凭据:CONTINUITY_S3_* 优先于 AWS_*;region 缺省 auto;前缀规整', () => {
    const env = { ...r2Env, AWS_ACCESS_KEY_ID: 'aws-id', AWS_SECRET_ACCESS_KEY: 'aws-secret' }
    expect(parseSyncTargetArgs({ s3Endpoint: `${R2}/`, s3Bucket: 'wcc', s3Prefix: '/tendhearth/continuity/' }, env, 'linux')).toEqual({
      ok: true,
      value: { kind: 's3', endpoint: R2, bucket: 'wcc', region: 'auto', accessKeyId: AKID, secretAccessKey: SECRET, prefix: 'tendhearth/continuity' },
    })
    expect(parseSyncTargetArgs({ s3Endpoint: R2, s3Bucket: 'wcc', s3Region: 'us-east-1' }, { AWS_ACCESS_KEY_ID: 'aws-id', AWS_SECRET_ACCESS_KEY: 'aws-secret' }, 'linux'))
      .toEqual({ ok: true, value: { kind: 's3', endpoint: R2, bucket: 'wcc', region: 'us-east-1', accessKeyId: 'aws-id', secretAccessKey: 'aws-secret' } })
  })

  it('凭据文件优先于环境变量;权限太松 ⇒ 照用但提醒', () => {
    const dir = tmp('cluster-creds-')
    const p = credsFile(dir, { accessKeyId: 'file-id', secretAccessKey: 'file-secret' }, 0o644)
    const warnings: string[] = []
    const r = parseSyncTargetArgs({ s3Endpoint: R2, s3Bucket: 'wcc', s3CredsFile: p }, r2Env, 'linux', warnings)
    expect(r).toMatchObject({ ok: true, value: { accessKeyId: 'file-id', secretAccessKey: 'file-secret' } })
    if (process.platform !== 'win32') expect(warnings.join('\n')).toMatch(/chmod 600/)
    const quiet: string[] = []
    parseSyncTargetArgs({ s3Endpoint: R2, s3Bucket: 'wcc', s3CredsFile: credsFile(dir, { accessKeyId: 'a', secretAccessKey: 'b' }) }, {}, 'linux', quiet)
    expect(quiet).toEqual([])
  })

  it('缺凭据 / 凭据文件坏了 ⇒ 说清楚,且绝不把文件内容(secret)带进报错', () => {
    const missing = parseSyncTargetArgs({ s3Endpoint: R2, s3Bucket: 'wcc' }, { CONTINUITY_S3_ACCESS_KEY_ID: AKID }, 'linux')
    expect(missing.ok).toBe(false)
    expect(!missing.ok && missing.message).toMatch(/CONTINUITY_S3_SECRET_ACCESS_KEY.*--s3-creds-file|--s3-creds-file.*CONTINUITY_S3_SECRET_ACCESS_KEY/)
    const dir = tmp('cluster-creds-')
    const broken = parseSyncTargetArgs({ s3Endpoint: R2, s3Bucket: 'wcc', s3CredsFile: credsFile(dir, `{"secretAccessKey": ${SECRET}`) }, {}, 'linux')
    expect(broken.ok).toBe(false)
    expect(!broken.ok && broken.message).not.toContain(SECRET)
    const partial = parseSyncTargetArgs({ s3Endpoint: R2, s3Bucket: 'wcc', s3CredsFile: credsFile(dir, { accessKeyId: 'a' }) }, {}, 'linux')
    expect(!partial.ok && partial.message).toMatch(/accessKeyId 和 secretAccessKey/)
    expect(parseSyncTargetArgs({ s3Endpoint: R2, s3Bucket: 'wcc', s3CredsFile: join(dir, 'nope.json') }, {}, 'linux').ok).toBe(false)
  })

  it('endpoint / bucket / region / prefix 不合格 ⇒ 拒绝', () => {
    expect(parseS3EndpointArg('http://127.0.0.1:9000')).toEqual({ ok: true, value: 'http://127.0.0.1:9000' })
    for (const bad of ['http://r2.example.com', 'ftp://x', 'https://u:p@x.com', 'https://x.com/?a=1', 'nope']) expect(parseS3EndpointArg(bad).ok, bad).toBe(false)
    for (const opts of [
      { s3Endpoint: R2 }, { s3Bucket: 'b' }, { s3CredsFile: '/x.json' },
      { s3Endpoint: R2, s3Bucket: 'a/b' }, { s3Endpoint: R2, s3Bucket: 'b', s3Region: 'us east' },
      { s3Endpoint: R2, s3Bucket: 'b', s3Prefix: 'a/../b' },
    ]) expect(parseSyncTargetArgs(opts, r2Env, 'linux').ok, JSON.stringify(opts)).toBe(false)
  })
})

describe('cluster setup-* with R2 / S3', () => {
  it('setup-primary --s3-*:凭据从环境变量读,存进 continuity_sync;人看的 / JSON 输出都把 secret 换成 ***', async () => {
    const d = tmp()
    const o = io()
    expect(await runClusterSetupPrimary({
      ...base, stateDir: d, cluster: 'home', relay: 'wss://relay.example.com', env: r2Env,
      s3Endpoint: R2, s3Bucket: 'wcc', s3Prefix: 'tendhearth', intervalMin: '30',
    }, o)).toBe(0)
    expect(cfgOf(d).continuity_sync).toEqual({
      clusterId: 'home', intervalMinutes: 30,
      target: { kind: 's3', endpoint: R2, bucket: 'wcc', region: 'auto', accessKeyId: AKID, secretAccessKey: SECRET, prefix: 'tendhearth' },
    })
    const human = o.out.join('\n')
    expect(human).not.toContain(SECRET)
    expect(human).toContain(`S3 ${R2}/wcc/tendhearth`)

    const j = io()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home', env: r2Env, s3Endpoint: R2, s3Bucket: 'wcc', json: true }, j)).toBe(0)
    expect(j.out.join('\n')).not.toContain(SECRET)
    expect(JSON.parse(j.out[0]!).continuitySync).toMatchObject({ clusterId: 'home', intervalMinutes: 30, target: { kind: 's3', accessKeyId: AKID, secretAccessKey: '***', region: 'auto' } })
    // status 也不漏
    const s = io()
    expect(await runClusterStatus({ ...base, stateDir: d }, s)).toBe(0)
    expect(s.out.join('\n')).not.toContain(SECRET)
  })

  it('setup-standby --s3-creds-file;从 dir 换到 S3,别的设置保留', async () => {
    const d = tmp()
    writeCfg(d, { continuity_sync: { clusterId: 'home', intervalMinutes: 15, keyFile: 'continuity.key', target: { kind: 'dir', dirPath: '/old' } } })
    const creds = credsFile(tmp('cluster-creds-'), { accessKeyId: 'file-id', secretAccessKey: SECRET })
    const o = io()
    expect(await runClusterSetupStandby({ ...base, stateDir: d, cluster: 'home', env: {}, s3Endpoint: R2, s3Bucket: 'wcc', s3CredsFile: creds, json: true }, o)).toBe(0)
    expect(cfgOf(d).continuity_sync).toEqual({
      clusterId: 'home', intervalMinutes: 15, keyFile: 'continuity.key',
      target: { kind: 's3', endpoint: R2, bucket: 'wcc', region: 'auto', accessKeyId: 'file-id', secretAccessKey: SECRET },
    })
    expect(o.out.join('\n')).not.toContain(SECRET)
    expect(JSON.parse(o.out[0]!).continuitySync.target.secretAccessKey).toBe('***')
  })

  it('--sync-dir 和 --s3-* 一起给 / 缺凭据 ⇒ 1,什么都不写(也不生成密钥)', async () => {
    const d = tmp()
    const both = io()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home', env: r2Env, syncDir: tmp('cluster-sync-'), s3Endpoint: R2, s3Bucket: 'wcc' }, both)).toBe(1)
    expect(both.err.join('\n')).toMatch(/只能选一个/)
    const noCreds = io()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home', env: {}, s3Endpoint: R2, s3Bucket: 'wcc', json: true }, noCreds)).toBe(1)
    expect(JSON.parse(noCreds.out[0]!)).toMatchObject({ ok: false, error: 'bad_sync_target' })
    const standby = io()
    expect(await runClusterSetupStandby({ ...base, stateDir: d, cluster: 'home', env: {}, s3Endpoint: R2, s3Bucket: 'wcc' }, standby)).toBe(1)
    expect(standby.err.join('\n')).toMatch(/缺 S3 凭据/)
    for (const f of ['agent-config.json', 'hub-ha-state.json', 'continuity.key']) expect(existsSync(join(d, f)), f).toBe(false)
  })

  it('--interval-min 配 S3 目标也行', async () => {
    const d = tmp()
    expect(await runClusterSetupPrimary({ ...base, stateDir: d, cluster: 'home', env: r2Env, s3Endpoint: R2, s3Bucket: 'wcc', intervalMin: '5' }, io())).toBe(0)
    expect(cfgOf(d).continuity_sync.intervalMinutes).toBe(5)
  })
})

// ── sync-now / pull-latest ───────────────────────────────────────────────────────────────────

/** 一个装了点记忆的状态目录(延续包里要有东西可恢复)。 */
function seedState(note: string): string {
  const d = tmp()
  mkdirSync(join(d, 'memory', 'c1'), { recursive: true })
  writeFileAtomic(join(d, 'memory', 'c1', 'profile.md'), note)
  return d
}

/** 内存里的 S3:给真的 createS3SyncTarget 当 fetch(签名、指针校验、sha256 都走真代码)。 */
function fakeS3() {
  const objects = new Map<string, Uint8Array>()
  const seenHeaders: string[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    seenHeaders.push(JSON.stringify(init?.headers ?? {}))
    if (init?.method === 'PUT') {
      objects.set(path, new Uint8Array(init.body as Uint8Array))
      return new Response(null, { status: 200 })
    }
    const body = objects.get(path)
    return body ? new Response(new Uint8Array(body)) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
  }) as typeof fetch
  const make: MakeSyncTarget = (_stateDir, target) => {
    if (target.kind !== 's3') throw new Error('fakeS3: expected an s3 target')
    return createS3SyncTarget({ ...target, fetchImpl })
  }
  return { objects, seenHeaders, make }
}

async function primaryWithDirSync(note = '主机的记忆'): Promise<{ primary: string; sync: string }> {
  const primary = seedState(note)
  const sync = tmp('cluster-sync-')
  expect(await runClusterSetupPrimary({ ...base, stateDir: primary, cluster: 'home', relay: 'wss://relay.example.com', syncDir: sync }, io())).toBe(0)
  return { primary, sync }
}

describe('cluster sync-now → pull-latest', () => {
  it('目录目标:主机推一份,备机拉回来恢复;备机的 hub_ha / continuity_sync 不被主机的盖掉', async () => {
    const { primary, sync } = await primaryWithDirSync()
    const s = io()
    expect(await runClusterSyncNow({ ...base, stateDir: primary, epoch: '3' }, s)).toBe(0)
    const human = s.out.join('\n')
    expect(human).toMatch(/已推送 cluster home @ epoch 3/)
    expect(human).toContain('home/epoch-3.wcc-bundle')
    expect(human).toMatch(/sha256 +[0-9a-f]{64}/)
    expect(existsSync(join(sync, 'home', 'latest.json'))).toBe(true)
    expect(readFileSync(join(sync, 'home', 'epoch-3.wcc-bundle')).toString('latin1')).not.toContain('主机的记忆')

    const standby = seedState('备机自己的旧记忆')
    expect(await runClusterSetupStandby({ ...base, stateDir: standby, cluster: 'home', keyFile: join(primary, 'continuity.key'), relay: 'wss://relay.example.com', syncDir: sync }, io())).toBe(0)
    const p = io()
    expect(await runClusterPullLatest({ ...base, stateDir: standby, json: true }, p)).toBe(0)
    const r = JSON.parse(p.out[0]!)
    expect(r).toMatchObject({ ok: true, clusterId: 'home', epoch: 3, pointer: { epoch: 3, key: 'home/epoch-3.wcc-bundle' } })
    expect(r.restored).toEqual(expect.arrayContaining(['memory']))
    expect(existsSync(r.undoDir)).toBe(true)
    expect(readFileSync(join(standby, 'memory', 'c1', 'profile.md'), 'utf8')).toBe('主机的记忆')
    expect(readJsonFile<{ epoch: number }>(join(standby, 'continuity-epoch.json')).epoch).toBe(3)
    // 机器专属配置保留:还是备机,同步目标还是自己的
    expect(cfgOf(standby).hub_ha).toMatchObject({ role: 'standby' })
    expect(cfgOf(standby).continuity_sync).toEqual({ clusterId: 'home', target: { kind: 'dir', dirPath: sync } })
  })

  it('sync-now --json;缺省纪元取本机已知的最大值', async () => {
    const { primary } = await primaryWithDirSync()
    const o = io()
    expect(await runClusterSyncNow({ ...base, stateDir: primary, json: true }, o)).toBe(0)
    expect(JSON.parse(o.out[0]!)).toMatchObject({ ok: true, clusterId: 'home', target: { kind: 'dir' }, pointer: { epoch: 1, key: 'home/epoch-1.wcc-bundle' } })
    expect(JSON.parse(o.out[0]!).pointer.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('sync-now 拒绝:备机 / fenced / 没配同步 / 没主密钥 / 坏纪元', async () => {
    const { primary, sync } = await primaryWithDirSync()
    const standby = seedState('x')
    expect(await runClusterSetupStandby({ ...base, stateDir: standby, cluster: 'home', keyFile: join(primary, 'continuity.key'), syncDir: sync }, io())).toBe(0)
    const a = io()
    expect(await runClusterSyncNow({ ...base, stateDir: standby, json: true }, a)).toBe(1)
    expect(JSON.parse(a.out[0]!)).toMatchObject({ ok: false, error: 'not_primary' })
    expect(existsSync(join(sync, 'home'))).toBe(false)

    writeState(primary, { v: 1, ownedEpoch: 1, role: 'fenced', wechatPromoted: false, updatedAt: 'x' })
    const b = io()
    expect(await runClusterSyncNow({ ...base, stateDir: primary }, b)).toBe(1)
    expect(b.err.join('\n')).toMatch(/fenced/)

    const lone = seedState('x')
    const c = io()
    expect(await runClusterSyncNow({ ...base, stateDir: lone, json: true }, c)).toBe(1)
    expect(JSON.parse(c.out[0]!)).toMatchObject({ error: 'not_configured' })

    writeCfg(lone, { continuity_sync: { clusterId: 'home', target: { kind: 'dir', dirPath: sync } } })
    const d = io()
    expect(await runClusterSyncNow({ ...base, stateDir: lone, json: true }, d)).toBe(1)
    expect(JSON.parse(d.out[0]!)).toMatchObject({ error: 'no_key' })

    for (const epoch of ['0', 'x']) {
      const e = io()
      expect(await runClusterSyncNow({ ...base, stateDir: lone, epoch, json: true }, e), epoch).toBe(1)
      expect(JSON.parse(e.out[0]!)).toMatchObject({ error: 'bad_epoch' })
    }
  })

  it('pull-latest 拒绝:daemon 在跑 / 远端没有包;纪元回退要 --force', async () => {
    const { primary, sync } = await primaryWithDirSync()
    const standby = seedState('备机')
    expect(await runClusterSetupStandby({ ...base, stateDir: standby, cluster: 'home', keyFile: join(primary, 'continuity.key'), syncDir: sync }, io())).toBe(0)

    const running = io()
    expect(await runClusterPullLatest({ ...base, daemonRunning: () => true, stateDir: standby, json: true }, running)).toBe(1)
    expect(JSON.parse(running.out[0]!)).toMatchObject({ ok: false, error: 'daemon_running' })

    const empty = io()
    expect(await runClusterPullLatest({ ...base, stateDir: standby, json: true }, empty)).toBe(1)
    expect(JSON.parse(empty.out[0]!)).toMatchObject({ ok: false, error: 'no_remote_bundle' })

    expect(await runClusterSyncNow({ ...base, stateDir: primary, epoch: '2' }, io())).toBe(0)
    writeJsonAtomic(join(standby, 'continuity-epoch.json'), { clusterId: 'home', epoch: 5, restoredAt: 'x' })
    const regress = io()
    expect(await runClusterPullLatest({ ...base, stateDir: standby }, regress)).toBe(1)
    expect(regress.err.join('\n')).toMatch(/--force/)
    expect(readFileSync(join(standby, 'memory', 'c1', 'profile.md'), 'utf8')).toBe('备机')

    const forced = io()
    expect(await runClusterPullLatest({ ...base, stateDir: standby, force: true }, forced)).toBe(0)
    expect(forced.out[0]).toMatch(/已恢复 cluster home @ epoch 2/)
    expect(readFileSync(join(standby, 'memory', 'c1', 'profile.md'), 'utf8')).toBe('主机的记忆')
  })

  it('pull-latest:主密钥不是封包那把 ⇒ 解不开,不动本机', async () => {
    const { primary, sync } = await primaryWithDirSync()
    expect(await runClusterSyncNow({ ...base, stateDir: primary }, io())).toBe(0)
    const other = seedState('别人')
    expect(await runClusterSetupPrimary({ ...base, stateDir: other, cluster: 'home', syncDir: sync }, io())).toBe(0)   // 自己生成了另一把
    const o = io()
    expect(await runClusterPullLatest({ ...base, stateDir: other, json: true }, o)).toBe(1)
    expect(JSON.parse(o.out[0]!)).toMatchObject({ ok: false, error: 'auth_failed' })
    expect(readFileSync(join(other, 'memory', 'c1', 'profile.md'), 'utf8')).toBe('别人')
  })

  it('R2 / S3 目标(真的 SigV4 目标 + 内存里的桶):推、拉往返;secret 不进输出、不进请求头', async () => {
    const s3 = fakeS3()
    const primary = seedState('R2 上的记忆')
    // 同一个集群共用一个中继:恢复会带来主机的 agent-config(只有 hub_ha / continuity_sync 等机器专属的键保留)
    expect(await runClusterSetupPrimary({ ...base, stateDir: primary, cluster: 'home', relay: 'wss://relay.example.com', env: r2Env, s3Endpoint: R2, s3Bucket: 'wcc', s3Prefix: 'th' }, io())).toBe(0)
    const s = io()
    expect(await runClusterSyncNow({ ...base, stateDir: primary, makeSyncTarget: s3.make, json: true }, s)).toBe(0)
    const pushed = JSON.parse(s.out[0]!)
    expect(pushed).toMatchObject({ ok: true, target: { kind: 's3', secretAccessKey: '***' }, pointer: { epoch: 1, key: 'th/home/epoch-1.wcc-bundle' } })
    expect([...s3.objects.keys()].sort()).toEqual(['/wcc/th/home/epoch-1.wcc-bundle', '/wcc/th/home/latest.json'])

    const standby = seedState('空')
    const creds = credsFile(tmp('cluster-creds-'), { accessKeyId: AKID, secretAccessKey: SECRET })
    expect(await runClusterSetupStandby({ ...base, stateDir: standby, cluster: 'home', keyFile: join(primary, 'continuity.key'), relay: 'wss://relay.example.com', env: {}, s3Endpoint: R2, s3Bucket: 'wcc', s3Prefix: 'th', s3CredsFile: creds }, io())).toBe(0)
    const p = io()
    expect(await runClusterPullLatest({ ...base, stateDir: standby, makeSyncTarget: s3.make }, p)).toBe(0)
    expect(readFileSync(join(standby, 'memory', 'c1', 'profile.md'), 'utf8')).toBe('R2 上的记忆')
    expect(cfgOf(standby).continuity_sync.target).toMatchObject({ kind: 's3', accessKeyId: AKID, prefix: 'th' })
    expect(cfgOf(standby).hub_ha).toMatchObject({ role: 'standby' })

    const doc = io()
    expect(await runClusterDoctor({ ...base, stateDir: standby, probe: true, makeSyncTarget: s3.make, platform: 'linux', env: {}, json: true }, doc)).toBe(0)
    const probe = (JSON.parse(doc.out[0]!).checks as DoctorCheck[]).find(c => c.name === 'sync-target')
    expect(probe).toMatchObject({ ok: true, level: 'ok' })
    expect(probe!.detail).toMatch(/最新 epoch 1/)

    for (const text of [s.out, p.out, p.err, doc.out, s3.seenHeaders].map(x => x.join('\n'))) expect(text).not.toContain(SECRET)
  })

  it('同步目标报错时夹着 secret ⇒ 换成 ***', async () => {
    const primary = seedState('x')
    expect(await runClusterSetupPrimary({ ...base, stateDir: primary, cluster: 'home', env: r2Env, s3Endpoint: R2, s3Bucket: 'wcc' }, io())).toBe(0)
    const leaky: MakeSyncTarget = () => ({
      putBundle: async () => { throw new Error(`upstream said: bad signature for ${SECRET}`) },
      getLatestBundle: async () => { throw new Error(`upstream said: bad signature for ${SECRET}`) },
    })
    const s = io()
    expect(await runClusterSyncNow({ ...base, stateDir: primary, makeSyncTarget: leaky }, s)).toBe(1)
    expect(s.err.join('\n')).toMatch(/推送失败:upstream said: bad signature for \*\*\*/)
    const p = io()
    expect(await runClusterPullLatest({ ...base, stateDir: primary, makeSyncTarget: leaky, json: true }, p)).toBe(1)
    expect(JSON.parse(p.out[0]!)).toMatchObject({ ok: false, error: 'pull_failed' })
    const d = io()
    expect(await runClusterDoctor({ ...base, stateDir: primary, probe: true, makeSyncTarget: leaky, platform: 'linux', env: {} }, d)).toBe(1)
    for (const text of [s.err, p.out, d.out].map(x => x.join('\n'))) expect(text).not.toContain(SECRET)
    expect(d.out.join('\n')).toMatch(/✗ sync-target +摸不到同步目标/)
  })
})

// ── doctor ───────────────────────────────────────────────────────────────────────────────────

const byName = (checks: DoctorCheck[]) => Object.fromEntries(checks.map(c => [c.name, c])) as Record<string, DoctorCheck>
const darwinRun = (dialogType: string | null) => (cmd: string[]) =>
  cmd[0] === 'defaults' && cmd[1] === 'read'
    ? (dialogType === null ? { exitCode: 1, stdout: '', stderr: 'does not exist' } : { exitCode: 0, stdout: `${dialogType}\n`, stderr: '' })
    : { exitCode: 1, stdout: '', stderr: 'unexpected' }

describe('cluster doctor', () => {
  it('全新单机:全部通过(没配的东西单机不需要);不写任何文件', async () => {
    const d = tmp()
    const checks = await collectClusterDoctor({ ...base, stateDir: d, platform: 'linux', env: {} })
    expect(checks.map(c => c.name)).toEqual(['agent-config', 'hub-ha-state', 'continuity-sync', 'continuity-key', 'relay', 'skills', 'macos-quiet'])
    expect(checks.every(c => c.ok)).toBe(true)
    expect(byName(checks)['skills']!.detail).toMatch(/0 个技能/)
    expect(byName(checks)['macos-quiet']).toMatchObject({ level: 'ok' })
    const o = io()
    expect(await runClusterDoctor({ ...base, stateDir: d, platform: 'linux', env: {} }, o)).toBe(0)
    expect(o.out.at(-1)).toMatch(/体检通过/)
    expect(existsSync(join(d, 'agent-config.json'))).toBe(false)
  })

  it('配好的主机:hub_ha / 状态 / 主密钥 0600 / 中继 / 技能库 / macOS 静音都 ok', async () => {
    const { primary } = await primaryWithDirSync()
    mkdirSync(join(primary, 'skills', 'demo'), { recursive: true })
    writeFileAtomic(join(primary, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: a demo skill\n---\n# demo\n')
    const checks = byName(await collectClusterDoctor({ ...base, stateDir: primary, platform: 'darwin', macosRun: darwinRun('none'), env: {} }))
    expect(checks['agent-config']).toMatchObject({ level: 'ok', detail: 'hub_ha: primary @ epoch 1' })
    expect(checks['hub-ha-state']).toMatchObject({ level: 'ok' })
    expect(checks['continuity-sync']).toMatchObject({ level: 'ok' })
    expect(checks['continuity-key']!.level).toBe('ok')
    if (process.platform !== 'win32') expect(checks['continuity-key']!.detail).toMatch(/0600/)
    expect(checks['relay']).toMatchObject({ level: 'ok', detail: 'wss://relay.example.com(远程隧道开)' })
    expect(checks['skills']!.detail).toMatch(/1 个技能/)
    expect(checks['macos-quiet']).toMatchObject({ level: 'ok' })
    expect(checks['sync-target']).toBeUndefined()   // 没 --probe 不摸
  })

  it('坏掉的样子:agent-config 读不出 / hub_ha 不合格 / 状态文件坏了 / fenced / 中继不一致 / macOS 没静音 ⇒ fail / warn,退出码 1', async () => {
    const a = tmp()
    writeFileSync(join(a, 'agent-config.json'), '{half')
    writeState(a, 'garbage')
    const ca = byName(await collectClusterDoctor({ ...base, stateDir: a, platform: 'darwin', macosRun: darwinRun(null), env: {} }))
    expect(ca['agent-config']).toMatchObject({ ok: false, level: 'fail' })
    expect(ca['hub-ha-state']).toMatchObject({ ok: false, level: 'fail' })
    expect(ca['hub-ha-state']!.detail).toMatch(/reset-fenced/)
    expect(ca['macos-quiet']).toMatchObject({ ok: true, level: 'warn' })
    expect(ca['macos-quiet']!.detail).toMatch(/quiet-macos --apply/)

    const b = tmp()
    writeCfg(b, { hub_ha: { role: 'boss', initialEpoch: -1 }, continuity_sync: { clusterId: '../x', target: { kind: 's3', endpoint: R2, bucket: 'b', accessKeyId: 'a', secretAccessKey: SECRET } } })
    const cb = byName(await collectClusterDoctor({ ...base, stateDir: b, platform: 'linux', env: {} }))
    expect(cb['agent-config']).toMatchObject({ level: 'fail' })
    expect(cb['agent-config']!.detail).toMatch(/hub_ha 不合格\(role, initialEpoch\).*continuity_sync 不合格\(clusterId\)/)
    expect(JSON.stringify(cb)).not.toContain(SECRET)

    const c = tmp()
    writeCfg(c, { hub_ha: { role: 'standby', initialEpoch: 2 }, relay_v2_url: 'wss://relay.example.com', remote_tunnel: false })
    writeState(c, { v: 1, ownedEpoch: 4, role: 'fenced', wechatPromoted: false, updatedAt: 'x' })
    const cc = byName(await collectClusterDoctor({ ...base, stateDir: c, platform: 'linux', env: {} }))
    expect(cc['hub-ha-state']).toMatchObject({ ok: true, level: 'warn' })
    expect(cc['hub-ha-state']!.detail).toMatch(/epoch 4 被挡下/)
    expect(cc['relay']).toMatchObject({ ok: false, level: 'fail' })
    expect(cc['relay']!.detail).toMatch(/remote_tunnel 没开/)
    expect(cc['continuity-sync']).toMatchObject({ level: 'warn' })
    expect(cc['continuity-key']).toMatchObject({ level: 'warn' })

    const j = io()
    expect(await runClusterDoctor({ ...base, stateDir: c, platform: 'linux', env: {}, json: true }, j)).toBe(1)
    const r = JSON.parse(j.out[0]!)
    expect(r.ok).toBe(false)
    for (const chk of r.checks) expect(Object.keys(chk).sort()).toEqual(['detail', 'level', 'name', 'ok'])
    const h = io()
    expect(await runClusterDoctor({ ...base, stateDir: c, platform: 'linux', env: {} }, h)).toBe(1)
    expect(h.out.join('\n')).toMatch(/✗ relay/)
    expect(h.out.at(-1)).toMatch(/1 项不通过/)
  })

  it.skipIf(process.platform === 'win32')('主密钥:权限太松 ⇒ fail;配了同步却没有 ⇒ fail;没有文件但有 $WECHAT_CONTINUITY_KEY ⇒ ok;坏的 ⇒ fail', async () => {
    const { primary, sync } = await primaryWithDirSync()
    chmodSync(join(primary, 'continuity.key'), 0o644)
    const loose = byName(await collectClusterDoctor({ ...base, stateDir: primary, platform: 'linux', env: {} }))['continuity-key']!
    expect(loose).toMatchObject({ ok: false, level: 'fail' })
    expect(loose.detail).toMatch(/0644.*chmod 600/)
    // win32 不查权限
    expect(byName(await collectClusterDoctor({ ...base, stateDir: primary, platform: 'win32', env: {} }))['continuity-key']!.level).toBe('ok')

    const keyText = readFileSync(join(primary, 'continuity.key'), 'utf8')
    const d = tmp()
    writeCfg(d, { continuity_sync: { clusterId: 'home', target: { kind: 'dir', dirPath: sync } } })
    expect(byName(await collectClusterDoctor({ ...base, stateDir: d, platform: 'linux', env: {} }))['continuity-key']).toMatchObject({ level: 'fail' })
    expect(byName(await collectClusterDoctor({ ...base, stateDir: d, platform: 'linux', env: { WECHAT_CONTINUITY_KEY: keyText.trim() } }))['continuity-key']).toMatchObject({ level: 'ok' })
    writeFileAtomic(join(d, 'continuity.key'), 'not a key', { mode: 0o600 })
    const bad = byName(await collectClusterDoctor({ ...base, stateDir: d, platform: 'linux', env: {} }))['continuity-key']!
    expect(bad).toMatchObject({ level: 'fail' })
    expect(bad.detail).toMatch(/不是 32 字节/)
    // 报告里绝不出现密钥本身
    expect(JSON.stringify(await collectClusterDoctor({ ...base, stateDir: primary, platform: 'linux', env: {} }))).not.toContain(keyText.trim())
  })

  it('--probe:没配同步 ⇒ warn;目标上还没有包 ⇒ warn;推过之后 ⇒ ok 并报最新纪元;落后于本机 ⇒ warn', async () => {
    const lone = tmp()
    expect(byName(await collectClusterDoctor({ ...base, stateDir: lone, probe: true, platform: 'linux', env: {} }))['sync-target']).toMatchObject({ level: 'warn' })

    const { primary, sync } = await primaryWithDirSync()
    let probed: string | undefined
    const spy: MakeSyncTarget = (_stateDir, target) => {
      if (target.kind !== 'dir') throw new Error('expected dir')
      probed = target.dirPath
      return createDirSyncTarget(target.dirPath)
    }
    const empty = byName(await collectClusterDoctor({ ...base, stateDir: primary, probe: true, makeSyncTarget: spy, platform: 'linux', env: {} }))['sync-target']!
    expect(probed).toBe(sync)
    expect(empty).toMatchObject({ ok: true, level: 'warn' })
    expect(empty.detail).toMatch(/还没有 cluster home 的延续包/)

    expect(await runClusterSyncNow({ ...base, stateDir: primary, epoch: '2' }, io())).toBe(0)
    const o = io()
    // 缺省的目标(syncTargetFromConfig → createDirSyncTarget),不注入
    expect(await runClusterDoctor({ ...base, stateDir: primary, probe: true, platform: 'linux', env: {} }, o)).toBe(0)
    expect(o.out.join('\n')).toMatch(/✓ sync-target +连得上;最新 epoch 2/)
    // 摸是只读的:latest 没动
    expect(readJsonFile<{ epoch: number }>(join(sync, 'home', 'latest.json')).epoch).toBe(2)

    writeJsonAtomic(join(primary, 'continuity-epoch.json'), { clusterId: 'home', epoch: 7, restoredAt: 'x' })
    const behind = byName(await collectClusterDoctor({ ...base, stateDir: primary, probe: true, platform: 'linux', env: {} }))['sync-target']!
    expect(behind).toMatchObject({ ok: true, level: 'warn' })
    expect(behind.detail).toMatch(/比本机纪元 7 旧/)
  })

  it('--probe:指针被篡改 ⇒ fail', async () => {
    const { primary, sync } = await primaryWithDirSync()
    expect(await runClusterSyncNow({ ...base, stateDir: primary }, io())).toBe(0)
    const latest = readJsonFile<Record<string, unknown>>(join(sync, 'home', 'latest.json'))
    writeJsonAtomic(join(sync, 'home', 'latest.json'), { ...latest, sha256: '0'.repeat(64) })
    const c = byName(await collectClusterDoctor({ ...base, stateDir: primary, probe: true, platform: 'linux', env: {} }))['sync-target']!
    expect(c).toMatchObject({ ok: false, level: 'fail' })
    expect(c.detail).toMatch(/sha-256 mismatch/)
  })
})
