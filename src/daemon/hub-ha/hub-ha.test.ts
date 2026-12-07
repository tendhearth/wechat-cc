import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startModules, type ModuleTimers } from '../modules/container'
import {
  DEFAULT_HUB_HA_TICK_MS, hubHaFeature, hubHaTickMs, isHubHaConfigured, parseHubHaConfig, readHubHaConfig,
  type HubHaHooks, type HubHaRuntime,
} from './index'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function stateDir(config?: unknown): string {
  const d = mkdtempSync(join(tmpdir(), 'hub-ha-'))
  dirs.push(d)
  if (config !== undefined) writeFileSync(join(d, 'agent-config.json'), typeof config === 'string' ? config : JSON.stringify(config))
  return d
}

/** 手动拨的定时器:记下 ctx.interval 登记的回调和间隔,测试里自己 tick。 */
function manualTimers() {
  const ticks: Array<{ fn: () => void; ms: number }> = []
  const timers: ModuleTimers = {
    setInterval: (fn, ms) => { ticks.push({ fn, ms }); return ticks.length },
    clearInterval: () => {},
  }
  return { timers, ticks }
}

function hooksSpy() {
  const calls: string[] = []
  const hooks: HubHaHooks = {
    stopPrimaryDuties: vi.fn(() => { calls.push('stop') }),
    restoreLatestSnapshot: vi.fn(async (e: number) => { calls.push(`restore:${e}`) }),
    promoteAppSurface: vi.fn(async (e: number) => { calls.push(`app:${e}`) }),
    promoteWechatSurface: vi.fn(async (e: number) => { calls.push(`wechat:${e}`) }),
  }
  return { hooks, calls }
}

async function boot(config: unknown, opts: { now?: () => number; dir?: string } = {}) {
  const dir = opts.dir ?? stateDir(config)
  if (opts.dir && config !== undefined) writeFileSync(join(dir, 'agent-config.json'), JSON.stringify(config))
  const { timers, ticks } = manualTimers()
  const logs: string[] = []
  const mods = await startModules([hubHaFeature({ stateDir: dir, ...(opts.now ? { now: opts.now } : {}) })], { log: (_t, l) => logs.push(l), timers })
  return { rt: mods.provided<HubHaRuntime>('hub-ha'), state: mods.status()[0]!.state, mods, ticks, logs, dir }
}

const STATE_FILE = 'hub-ha-state.json'
const readState = (dir: string) => JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')) as Record<string, unknown>

/** 拨一下 failover-tick,等它(异步的 evaluateTick)落定。 */
async function tick(ticks: Array<{ fn: () => void }>) {
  ticks[0]!.fn()
  for (let i = 0; i < 10; i++) await Promise.resolve()
  await new Promise(r => setTimeout(r, 0))
}

describe('hub_ha config', () => {
  it('没有配置文件 / 没有 hub_ha / 写坏了 ⇒ 未配置', () => {
    expect(readHubHaConfig(stateDir())).toBeNull()
    expect(isHubHaConfigured(stateDir({ provider: 'claude' }))).toBe(false)
    expect(isHubHaConfigured(stateDir('{not json'))).toBe(false)
    expect(isHubHaConfigured(stateDir({ hub_ha: { role: 'boss', initialEpoch: 0 } }))).toBe(false)
    expect(isHubHaConfigured(stateDir({ hub_ha: { role: 'primary', initialEpoch: -1 } }))).toBe(false)
    expect(isHubHaConfigured(stateDir({ hub_ha: { role: 'primary', initialEpoch: 1.5 } }))).toBe(false)
    expect(isHubHaConfigured(stateDir({ hub_ha: { role: 'primary' } }))).toBe(false)
    expect(isHubHaConfigured(stateDir({ hub_ha: { role: 'standby', initialEpoch: 0, appTakeoverMs: -5 } }))).toBe(false)
    expect(isHubHaConfigured(stateDir({ hub_ha: { role: 'standby', initialEpoch: 0, tickIntervalMs: 0 } }))).toBe(false)
    expect(isHubHaConfigured(stateDir({ hub_ha: 'yes' }))).toBe(false)
  })
  it('合格的 hub_ha ⇒ 读出来(带 BOM 也行)', () => {
    const cfg = { role: 'standby', initialEpoch: 3, appTakeoverMs: 1000, wechatTakeoverMs: 5000, tickIntervalMs: 250 }
    expect(readHubHaConfig(stateDir({ hub_ha: cfg }))).toEqual(cfg)
    expect(readHubHaConfig(stateDir('﻿' + JSON.stringify({ hub_ha: { role: 'primary', initialEpoch: 0 } })))).toEqual({ role: 'primary', initialEpoch: 0 })
    expect(parseHubHaConfig({ role: 'primary', initialEpoch: 0, extra: 1 })).toEqual({ role: 'primary', initialEpoch: 0 })
  })
  it('tick 间隔:缺省 5 秒,封顶 2³¹−1', () => {
    expect(hubHaTickMs({})).toBe(DEFAULT_HUB_HA_TICK_MS)
    expect(hubHaTickMs({ tickIntervalMs: 250 })).toBe(250)
    expect(hubHaTickMs({ tickIntervalMs: 1e12 })).toBe(0x7fffffff)
  })
})

describe('hubHaFeature', () => {
  it('没配 ⇒ off,单机 daemon 不受影响(不登记定时器)', async () => {
    const r = await boot({ provider: 'claude' })
    expect(r.state).toBe('off')
    expect(r.rt).toBeUndefined()
    expect(r.ticks).toHaveLength(0)
  })
  it('配了 ⇒ ok,经 ctx.interval 登记 failover-tick(按配置的间隔)', async () => {
    const r = await boot({ hub_ha: { role: 'primary', initialEpoch: 2, tickIntervalMs: 1234 } })
    expect(r.state).toBe('ok')
    expect(r.ticks).toEqual([expect.objectContaining({ ms: 1234 })])
    expect(r.rt!.loginOpts()).toEqual({ epoch: 2, hubRole: 'primary' })
    await r.mods.stopAll()
  })

  it('主机收到 epoch_stale ⇒ fenced,只停一次主机职责;登录改报 standby', async () => {
    const r = await boot({ hub_ha: { role: 'primary', initialEpoch: 1 } })
    const { hooks } = hooksSpy()
    r.rt!.bindHooks(hooks)
    r.rt!.onRelayControl({ error: 'epoch_stale' })
    await Promise.resolve()
    expect(hooks.stopPrimaryDuties).toHaveBeenCalledTimes(1)
    expect(r.rt!.state().role).toBe('fenced')
    expect(r.rt!.loginOpts()).toEqual({ epoch: 1, hubRole: 'standby' })
    r.rt!.onRelayControl({ error: 'epoch_stale', currentEpoch: 4 })
    expect(hooks.stopPrimaryDuties).toHaveBeenCalledTimes(1)
    expect(r.rt!.state().epoch).toBe(4)
    // 回到备机:可以再次旁听、再次接管
    r.rt!.rejoinAsStandby()
    expect(r.rt!.state().role).toBe('standby')
    await r.mods.stopAll()
  })
  it('主机看到更高纪元的 primary_status ⇒ 同样 fenced', async () => {
    const r = await boot({ hub_ha: { role: 'primary', initialEpoch: 1 } })
    const { hooks } = hooksSpy()
    r.rt!.bindHooks(hooks)
    r.rt!.onRelayControl({ primary_status: { online: true, epoch: 2 } })
    expect(r.rt!.state().role).toBe('fenced')
    expect(hooks.stopPrimaryDuties).toHaveBeenCalledTimes(1)
    await r.mods.stopAll()
  })
  it('认不出的帧 / 畸形帧 ⇒ 忽略', async () => {
    const r = await boot({ hub_ha: { role: 'standby', initialEpoch: 0 } })
    const before = r.rt!.state()
    r.rt!.onRelayControl({ login_ok: true })
    r.rt!.onRelayControl({ primary_status: { online: 'yes', epoch: 1 } })
    r.rt!.onRelayControl({ primary_offline: { epoch: -1, at: 0 } })
    r.rt!.onRelayControl({ error: 'rate_limited' })
    expect(r.rt!.state()).toEqual(before)
    await r.mods.stopAll()
  })

  it('备机:primary_offline ⇒ 满 appTakeoverMs 先恢复快照再接 App 面;微信等 wechatTakeoverMs', async () => {
    let t = 1_000_000
    const r = await boot({ hub_ha: { role: 'standby', initialEpoch: 0, appTakeoverMs: 90_000, wechatTakeoverMs: 1_200_000 } }, { now: () => t })
    const { hooks, calls } = hooksSpy()
    r.rt!.bindHooks(hooks)
    r.rt!.onRelayControl({ primary_status: { online: true, epoch: 3 } })
    expect(r.rt!.loginOpts()).toEqual({ epoch: 3, hubRole: 'standby' })
    r.rt!.onRelayControl({ primary_offline: { epoch: 3, at: t } })

    t += 89_999
    await tick(r.ticks)
    expect(calls).toEqual([])

    t += 1
    await tick(r.ticks)
    expect(calls).toEqual(['restore:4', 'app:4'])
    expect(r.rt!.state()).toMatchObject({ role: 'primary', epoch: 4, appPromoted: true, wechatPromoted: false })
    expect(r.rt!.loginOpts()).toEqual({ epoch: 4, hubRole: 'primary' })

    // 微信面:不到 20 分钟不抢
    t += 60_000
    await tick(r.ticks)
    expect(calls).toEqual(['restore:4', 'app:4'])

    t += 1_200_000
    await tick(r.ticks)
    expect(calls).toEqual(['restore:4', 'app:4', 'wechat:4'])
    expect(r.rt!.state().wechatPromoted).toBe(true)
    await r.mods.stopAll()
  })
  it('备机:接了 App 面后主人 confirmWechatTakeover() ⇒ 不等 wechatTakeoverMs 直接接微信', async () => {
    let t = 0
    const r = await boot({ hub_ha: { role: 'standby', initialEpoch: 0, appTakeoverMs: 1000 } }, { now: () => t })
    const { hooks, calls } = hooksSpy()
    r.rt!.bindHooks(hooks)
    r.rt!.onRelayControl({ primary_offline: { epoch: 0, at: 0 } })
    t = 1000
    await tick(r.ticks)
    expect(calls).toEqual(['restore:1', 'app:1'])
    await r.rt!.confirmWechatTakeover()
    expect(calls).toEqual(['restore:1', 'app:1', 'wechat:1'])
    await r.mods.stopAll()
  })
  it('接管钩子没绑 ⇒ 不接管(状态不变),绑上以后下一拍接管;同一个错只记一行', async () => {
    let t = 0
    const r = await boot({ hub_ha: { role: 'standby', initialEpoch: 0, appTakeoverMs: 10 } }, { now: () => t })
    r.rt!.onRelayControl({ primary_offline: { epoch: 0, at: 0 } })
    t = 100
    await tick(r.ticks)
    await tick(r.ticks)
    expect(r.rt!.state()).toMatchObject({ role: 'standby', epoch: 0, appPromoted: false })
    expect(r.logs.filter(l => l.includes('hub_ha_hook_unbound:restoreLatestSnapshot'))).toHaveLength(1)
    const { hooks, calls } = hooksSpy()
    r.rt!.bindHooks(hooks)
    await tick(r.ticks)
    expect(calls).toEqual(['restore:1', 'app:1'])
    await r.mods.stopAll()
  })
  it('primary_offline.at 来自中继的钟:比本机「现在」还晚 ⇒ 封到现在(不会把接管往后推)', async () => {
    let t = 5_000
    const r = await boot({ hub_ha: { role: 'standby', initialEpoch: 0, appTakeoverMs: 1000 } }, { now: () => t })
    const { hooks, calls } = hooksSpy()
    r.rt!.bindHooks(hooks)
    r.rt!.onRelayControl({ primary_offline: { epoch: 0, at: 999_999_999 } })
    expect(r.rt!.state().primaryOfflineAt).toBe(5_000)
    t = 6_000
    await tick(r.ticks)
    expect(calls).toEqual(['restore:1', 'app:1'])
    await r.mods.stopAll()
  })
  it('主机又报在线 ⇒ 不再自动接微信,只等主人确认', async () => {
    let t = 0
    const r = await boot({ hub_ha: { role: 'standby', initialEpoch: 0, appTakeoverMs: 10, wechatTakeoverMs: 100 } }, { now: () => t })
    const { hooks, calls } = hooksSpy()
    r.rt!.bindHooks(hooks)
    r.rt!.onRelayControl({ primary_offline: { epoch: 0, at: 0 } })
    t = 10
    await tick(r.ticks)
    expect(calls).toEqual(['restore:1', 'app:1'])
    r.rt!.onRelayControl({ primary_status: { online: true, epoch: 1 } })
    t = 10_000
    await tick(r.ticks)
    expect(calls).toEqual(['restore:1', 'app:1'])
    await r.rt!.confirmWechatTakeover()
    expect(calls).toEqual(['restore:1', 'app:1', 'wechat:1'])
    await r.mods.stopAll()
  })
})

describe('hubHaFeature: hub-ha-state.json 落盘(Wave 3)', () => {
  it('备机接管到 epoch 3 ⇒ 落盘 primary@3;重启后仍是 epoch 3 的主机(配置还写着 standby / 0)', async () => {
    let t = 0
    const config = { hub_ha: { role: 'standby', initialEpoch: 0, appTakeoverMs: 10 } }
    const a = await boot(config, { now: () => t })
    const { hooks } = hooksSpy()
    a.rt!.bindHooks(hooks)
    a.rt!.onRelayControl({ primary_status: { online: true, epoch: 2 } })
    expect(existsSync(join(a.dir, STATE_FILE))).toBe(false)
    a.rt!.onRelayControl({ primary_offline: { epoch: 2, at: 0 } })
    t = 10
    await tick(a.ticks)
    expect(a.rt!.state()).toMatchObject({ role: 'primary', epoch: 3 })
    expect(readState(a.dir)).toEqual({ v: 1, ownedEpoch: 3, role: 'primary', appPromoted: true, wechatPromoted: false, primaryOfflineAt: 0, updatedAt: new Date(10).toISOString() })
    await a.rt!.confirmWechatTakeover()
    expect(readState(a.dir)).toEqual({ v: 1, ownedEpoch: 3, role: 'primary', appPromoted: true, wechatPromoted: true, updatedAt: new Date(10).toISOString() })
    await a.mods.stopAll()

    const b = await boot(config, { now: () => t, dir: a.dir })
    expect(b.rt!.state()).toMatchObject({ role: 'primary', epoch: 3 })
    expect(b.rt!.loginOpts()).toEqual({ epoch: 3, hubRole: 'primary' })
    expect(b.logs.join('\n')).toMatch(/starting as primary at epoch 3 \(from hub-ha-state\.json\), WeChat surface already taken over/)
    await b.mods.stopAll()
  })

  it('主机在 epoch 3 被挡下 ⇒ 落盘 fenced@3;重启后仍 fenced(登录报 standby),哪怕配置还是 primary / 1', async () => {
    const config = { hub_ha: { role: 'primary', initialEpoch: 1 } }
    const a = await boot(config)
    const first = hooksSpy()
    a.rt!.bindHooks(first.hooks)
    a.rt!.onRelayControl({ error: 'epoch_stale', currentEpoch: 3 })
    expect(a.rt!.state()).toMatchObject({ role: 'fenced', epoch: 3 })
    expect(readState(a.dir)).toMatchObject({ v: 1, ownedEpoch: 3, role: 'fenced', wechatPromoted: false })
    await a.mods.stopAll()

    const b = await boot(config, { dir: a.dir })
    expect(b.rt!.state()).toMatchObject({ role: 'fenced', epoch: 3 })
    expect(b.rt!.loginOpts()).toEqual({ epoch: 3, hubRole: 'standby' })
    // 开机时 stopPrimaryDuties 还没绑 ⇒ 绑上那一刻补调一次(只一次)
    const second = hooksSpy()
    b.rt!.bindHooks(second.hooks)
    expect(second.hooks.stopPrimaryDuties).toHaveBeenCalledTimes(1)
    b.rt!.bindHooks(second.hooks)
    expect(second.hooks.stopPrimaryDuties).toHaveBeenCalledTimes(1)
    // fenced 不旁听、不接管
    b.rt!.onRelayControl({ primary_offline: { epoch: 3, at: 0 } })
    await tick(b.ticks)
    expect(second.calls).toEqual(['stop'])
    expect(b.rt!.state().role).toBe('fenced')
    await b.mods.stopAll()
  })

  it('主机看到更高纪元的 primary_status ⇒ 同样落盘 fenced;fenced 后学到更高纪元 ⇒ 更新落盘纪元', async () => {
    const a = await boot({ hub_ha: { role: 'primary', initialEpoch: 1 } })
    a.rt!.bindHooks(hooksSpy().hooks)
    a.rt!.onRelayControl({ primary_status: { online: true, epoch: 2 } })
    expect(readState(a.dir)).toMatchObject({ ownedEpoch: 2, role: 'fenced' })
    a.rt!.onRelayControl({ error: 'epoch_stale', currentEpoch: 5 })
    expect(readState(a.dir)).toMatchObject({ ownedEpoch: 5, role: 'fenced' })
    await a.mods.stopAll()
  })

  it('hub-ha-state.json 写坏了 ⇒ fail closed:起来就 fenced,坏文件原样留着', async () => {
    const dir = stateDir({ hub_ha: { role: 'primary', initialEpoch: 1 } })
    writeFileSync(join(dir, STATE_FILE), '{half a fi')
    const r = await boot(undefined, { dir })
    expect(r.state).toBe('ok')
    expect(r.rt!.state().role).toBe('fenced')
    expect(r.rt!.loginOpts()).toEqual({ epoch: 1, hubRole: 'standby' })
    expect(r.logs.join('\n')).toMatch(/unreadable — starting fenced/)
    expect(readFileSync(join(dir, STATE_FILE), 'utf8')).toBe('{half a fi')
    await r.mods.stopAll()
  })

  it('旁听的备机看到 primary_status / primary_offline ⇒ 不写 hub-ha-state.json(已有的也不动)', async () => {
    const a = await boot({ hub_ha: { role: 'standby', initialEpoch: 0 } })
    a.rt!.onRelayControl({ primary_status: { online: true, epoch: 4 } })
    a.rt!.onRelayControl({ primary_offline: { epoch: 4, at: 0 } })
    a.rt!.onRelayControl({ primary_status: { online: true, epoch: 6 } })
    expect(a.rt!.state()).toMatchObject({ role: 'standby', epoch: 6 })
    expect(existsSync(join(a.dir, STATE_FILE))).toBe(false)
    await a.mods.stopAll()

    const existing = { v: 1, ownedEpoch: 2, role: 'standby', wechatPromoted: false, updatedAt: 'x' }
    writeFileSync(join(a.dir, STATE_FILE), JSON.stringify(existing))
    const b = await boot(undefined, { dir: a.dir })
    b.rt!.onRelayControl({ primary_status: { online: true, epoch: 9 } })
    expect(b.rt!.state().epoch).toBe(9)
    expect(readState(a.dir)).toEqual(existing)
    await b.mods.stopAll()
  })

  it('rejoinAsStandby ⇒ 落盘 standby;重启后是备机(配置还写着 primary 也不按主机登,免得同纪元顶掉真主机)', async () => {
    const config = { hub_ha: { role: 'primary', initialEpoch: 1 } }
    const a = await boot(config)
    a.rt!.bindHooks(hooksSpy().hooks)
    a.rt!.onRelayControl({ error: 'epoch_stale', currentEpoch: 3 })
    a.rt!.rejoinAsStandby()
    expect(readState(a.dir)).toMatchObject({ ownedEpoch: 3, role: 'standby', wechatPromoted: false })
    await a.mods.stopAll()

    const b = await boot(config, { dir: a.dir })
    expect(b.rt!.state()).toMatchObject({ role: 'standby', epoch: 3 })
    expect(b.rt!.loginOpts()).toEqual({ epoch: 3, hubRole: 'standby' })
    await b.mods.stopAll()
  })

  it('接管 App 面途中被挡下 ⇒ 落盘的是 fenced,不会被随后的 primary 盖掉', async () => {
    let t = 0
    const a = await boot({ hub_ha: { role: 'standby', initialEpoch: 0, appTakeoverMs: 10 } }, { now: () => t })
    const { hooks } = hooksSpy()
    a.rt!.bindHooks({
      ...hooks,
      promoteAppSurface: async () => { a.rt!.onRelayControl({ error: 'epoch_stale', currentEpoch: 7 }) },
    })
    a.rt!.onRelayControl({ primary_offline: { epoch: 0, at: 0 } })
    t = 10
    await tick(a.ticks)
    expect(a.rt!.state()).toMatchObject({ role: 'fenced', epoch: 7, appPromoted: false })
    expect(readState(a.dir)).toMatchObject({ ownedEpoch: 7, role: 'fenced' })
    await a.mods.stopAll()
  })

  it('落盘失败 ⇒ 只记日志,内存里的决定照旧', async () => {
    const a = await boot({ hub_ha: { role: 'primary', initialEpoch: 1 } })
    a.rt!.bindHooks(hooksSpy().hooks)
    mkdirSync(join(a.dir, STATE_FILE))
    writeFileSync(join(a.dir, STATE_FILE, 'occupied'), '')
    a.rt!.onRelayControl({ error: 'epoch_stale', currentEpoch: 2 })
    expect(a.rt!.state()).toMatchObject({ role: 'fenced', epoch: 2 })
    expect(a.logs.join('\n')).toMatch(/could not persist hub-ha-state\.json \(fenced @ epoch 2\)/)
    await a.mods.stopAll()
  })
})

describe('hubHaFeature: 开机是否按住微信(shouldHoldWechatAtStartup)', () => {
  it('原生主机(配置 primary、没接管过)⇒ 不按住', async () => {
    const r = await boot({ hub_ha: { role: 'primary', initialEpoch: 1 } })
    expect(r.rt!.state()).toMatchObject({ role: 'primary', appPromoted: false })
    expect(r.rt!.shouldHoldWechatAtStartup()).toBe(false)
    await r.mods.stopAll()
  })
  it('落盘的原生主机(老文件,没有 appPromoted)⇒ 不按住', async () => {
    const dir = stateDir({ hub_ha: { role: 'primary', initialEpoch: 1 } })
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({ v: 1, ownedEpoch: 1, role: 'primary', wechatPromoted: false, updatedAt: 'x' }))
    const r = await boot(undefined, { dir })
    expect(r.rt!.state()).toMatchObject({ role: 'primary', appPromoted: false })
    expect(r.rt!.shouldHoldWechatAtStartup()).toBe(false)
    await r.mods.stopAll()
  })
  it('旁听的备机 ⇒ 按住', async () => {
    const r = await boot({ hub_ha: { role: 'standby', initialEpoch: 0 } })
    expect(r.rt!.shouldHoldWechatAtStartup()).toBe(true)
    await r.mods.stopAll()
  })
  it('落盘 fenced / 文件写坏了 ⇒ 按住(哪怕配置写着 primary)', async () => {
    const fencedDir = stateDir({ hub_ha: { role: 'primary', initialEpoch: 1 } })
    writeFileSync(join(fencedDir, STATE_FILE), JSON.stringify({ v: 1, ownedEpoch: 3, role: 'fenced', wechatPromoted: false, updatedAt: 'x' }))
    const a = await boot(undefined, { dir: fencedDir })
    expect(a.rt!.state().role).toBe('fenced')
    expect(a.rt!.shouldHoldWechatAtStartup()).toBe(true)
    await a.mods.stopAll()

    const corruptDir = stateDir({ hub_ha: { role: 'primary', initialEpoch: 1 } })
    writeFileSync(join(corruptDir, STATE_FILE), '{half')
    const b = await boot(undefined, { dir: corruptDir })
    expect(b.rt!.shouldHoldWechatAtStartup()).toBe(true)
    await b.mods.stopAll()
  })
  it('运行中的主机被挡下 ⇒ 变成按住', async () => {
    const r = await boot({ hub_ha: { role: 'primary', initialEpoch: 1 } })
    r.rt!.bindHooks(hooksSpy().hooks)
    expect(r.rt!.shouldHoldWechatAtStartup()).toBe(false)
    r.rt!.onRelayControl({ error: 'epoch_stale', currentEpoch: 2 })
    expect(r.rt!.shouldHoldWechatAtStartup()).toBe(true)
    await r.mods.stopAll()
  })

  it('备机 T+90s 接了 App ⇒ 重启后仍按住微信;T+20m 那一拍接微信并落盘;再重启就不按住', async () => {
    const T = 1_000_000
    let t = T
    const config = { hub_ha: { role: 'standby', initialEpoch: 0, appTakeoverMs: 90_000, wechatTakeoverMs: 1_200_000 } }

    // ① 备机:旧主机在 T 掉线,T+90s 接 App
    const a = await boot(config, { now: () => t })
    const first = hooksSpy()
    a.rt!.bindHooks(first.hooks)
    expect(a.rt!.shouldHoldWechatAtStartup()).toBe(true)
    a.rt!.onRelayControl({ primary_status: { online: true, epoch: 1 } })
    a.rt!.onRelayControl({ primary_offline: { epoch: 1, at: T } })
    t = T + 90_000
    await tick(a.ticks)
    expect(first.calls).toEqual(['restore:2', 'app:2'])
    expect(a.rt!.state()).toMatchObject({ role: 'primary', epoch: 2, appPromoted: true, wechatPromoted: false })
    expect(a.rt!.shouldHoldWechatAtStartup()).toBe(true)
    expect(readState(a.dir)).toEqual({
      v: 1, ownedEpoch: 2, role: 'primary', appPromoted: true, wechatPromoted: false, primaryOfflineAt: T,
      updatedAt: new Date(T + 90_000).toISOString(),
    })
    await a.mods.stopAll()

    // ② T+5m 重启:仍是 epoch 2 的主机,接管窗口从 T 接着算,微信仍按住
    t = T + 300_000
    const b = await boot(config, { now: () => t, dir: a.dir })
    expect(b.rt!.state()).toMatchObject({ role: 'primary', epoch: 2, appPromoted: true, wechatPromoted: false, primaryOfflineAt: T })
    expect(b.rt!.loginOpts()).toEqual({ epoch: 2, hubRole: 'primary' })
    expect(b.rt!.shouldHoldWechatAtStartup()).toBe(true)
    expect(b.logs.join('\n')).toMatch(/App surface taken over — WeChat held/)
    const second = hooksSpy()
    b.rt!.bindHooks(second.hooks)
    t = T + 1_200_000 - 1
    await tick(b.ticks)
    expect(second.calls).toEqual([])

    // ③ T+20m:那一拍只接微信(不再恢复快照 / 接 App),落盘 wechatPromoted
    t = T + 1_200_000
    await tick(b.ticks)
    expect(second.calls).toEqual(['wechat:2'])
    expect(b.rt!.state()).toMatchObject({ role: 'primary', epoch: 2, appPromoted: true, wechatPromoted: true })
    expect(b.rt!.shouldHoldWechatAtStartup()).toBe(false)
    expect(readState(b.dir)).toEqual({
      v: 1, ownedEpoch: 2, role: 'primary', appPromoted: true, wechatPromoted: true,
      updatedAt: new Date(T + 1_200_000).toISOString(),
    })
    await b.mods.stopAll()

    // ④ 再重启:微信面已接 ⇒ 不按住,也不会再接一次
    const c = await boot(config, { now: () => t, dir: a.dir })
    expect(c.rt!.state()).toMatchObject({ role: 'primary', epoch: 2, appPromoted: true, wechatPromoted: true })
    expect(c.rt!.shouldHoldWechatAtStartup()).toBe(false)
    expect(c.logs.join('\n')).toMatch(/WeChat surface already taken over/)
    const third = hooksSpy()
    c.rt!.bindHooks(third.hooks)
    t += 10_000_000
    await tick(c.ticks)
    expect(third.calls).toEqual([])
    await c.mods.stopAll()
  })

  it('接管来的主机重启后主人确认 ⇒ 立刻接微信并落盘,之后不按住', async () => {
    const dir = stateDir({ hub_ha: { role: 'standby', initialEpoch: 0 } })
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({ v: 1, ownedEpoch: 2, role: 'primary', appPromoted: true, wechatPromoted: false, primaryOfflineAt: 0, updatedAt: 'x' }))
    const r = await boot(undefined, { dir, now: () => 1000 })
    expect(r.rt!.shouldHoldWechatAtStartup()).toBe(true)
    const { hooks, calls } = hooksSpy()
    r.rt!.bindHooks(hooks)
    await r.rt!.confirmWechatTakeover()
    expect(calls).toEqual(['wechat:2'])
    expect(r.rt!.shouldHoldWechatAtStartup()).toBe(false)
    expect(readState(dir)).toMatchObject({ ownedEpoch: 2, role: 'primary', appPromoted: true, wechatPromoted: true })
    await r.mods.stopAll()
  })
})
