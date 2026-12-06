import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

async function boot(config: unknown, opts: { now?: () => number } = {}) {
  const dir = stateDir(config)
  const { timers, ticks } = manualTimers()
  const logs: string[] = []
  const mods = await startModules([hubHaFeature({ stateDir: dir, ...(opts.now ? { now: opts.now } : {}) })], { log: (_t, l) => logs.push(l), timers })
  return { rt: mods.provided<HubHaRuntime>('hub-ha'), state: mods.status()[0]!.state, mods, ticks, logs }
}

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
