import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clusterCmd, collectClusterStatus, parseEpochArg, parseRelayArg, redactContinuityTarget,
  runClusterResetFenced, runClusterSetupPrimary, runClusterSetupStandby, runClusterStatus, type ClusterCliIo,
} from './cluster'

const temps: string[] = []
function tmp(prefix = 'cluster-cli-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}
afterEach(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }) })

function io(): ClusterCliIo & { out: string[]; err: string[] } {
  const out: string[] = [], err: string[] = []
  return { out, err, log: l => out.push(l), error: l => err.push(l) }
}

const NOW = () => new Date('2026-12-06T10:00:00.000Z')
const base = { daemonRunning: () => false, now: NOW }
const cfgOf = (d: string) => JSON.parse(readFileSync(join(d, 'agent-config.json'), 'utf8')) as Record<string, any>
const stateOf = (d: string) => JSON.parse(readFileSync(join(d, 'hub-ha-state.json'), 'utf8')) as Record<string, unknown>
const writeCfg = (d: string, cfg: unknown) => writeFileSync(join(d, 'agent-config.json'), JSON.stringify(cfg))
const writeState = (d: string, s: unknown) => writeFileSync(join(d, 'hub-ha-state.json'), typeof s === 'string' ? s : JSON.stringify(s))
const SECRET = 'super-secret-access-key-value'

describe('cluster CLI: subcommand table', () => {
  it('status / setup-primary / setup-standby / reset-fenced', async () => {
    const sub = typeof clusterCmd.subCommands === 'function' ? await clusterCmd.subCommands() : await clusterCmd.subCommands
    expect(Object.keys(sub ?? {})).toEqual(['status', 'setup-primary', 'setup-standby', 'reset-fenced'])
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
    writeFileSync(join(d, 'continuity-epoch.json'), JSON.stringify({ clusterId: 'home', epoch: 3, restoredAt: 'x' }))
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
