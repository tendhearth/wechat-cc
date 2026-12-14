import { describe, it, expect, vi } from 'vitest'
import { createHubFailoverCoordinator, DEFAULT_APP_TAKEOVER_MS, DEFAULT_WECHAT_TAKEOVER_MS, type HubFailoverDeps } from './hub-failover'

function setup(over: Partial<HubFailoverDeps> = {}) {
  let t = 1_000_000
  const calls: string[] = []
  const deps = {
    stopPrimaryDuties: vi.fn(() => { calls.push('stop') }),
    restoreLatestSnapshot: vi.fn(async (e: number) => { calls.push(`restore:${e}`) }),
    promoteAppSurface: vi.fn(async (e: number) => { calls.push(`app:${e}`) }),
    promoteWechatSurface: vi.fn(async (e: number) => { calls.push(`wechat:${e}`) }),
    now: () => t,
    ...over,
  } satisfies HubFailoverDeps
  const c = createHubFailoverCoordinator(deps)
  return { c, deps, calls, advance: (ms: number) => { t += ms }, at: () => t }
}

describe('hub-failover:初始状态与参数', () => {
  it('默认备机、纪元 0、什么都没接管;默认时限 90 秒 / 20 分钟', () => {
    const { c } = setup()
    expect(c.state()).toEqual({ role: 'standby', epoch: 0, primaryOnline: false, primaryOfflineAt: null, appPromoted: false, wechatPromoted: false })
    expect(DEFAULT_APP_TAKEOVER_MS).toBe(90_000)
    expect(DEFAULT_WECHAT_TAKEOVER_MS).toBe(1_200_000)
  })
  it('state() 是快照,改它不影响协调器', () => {
    const { c } = setup()
    const s = c.state()
    s.role = 'primary'
    expect(c.state().role).toBe('standby')
  })
  it('非法时限 / 纪元 ⇒ 抛', () => {
    expect(() => setup({ appTakeoverMs: -1 })).toThrow()
    expect(() => setup({ wechatTakeoverMs: Number.NaN })).toThrow()
    expect(() => setup({ initialEpoch: 1.5 })).toThrow()
  })
})

describe('hub-failover:状态帧', () => {
  it('primary_status:在线清掉掉线时间;纪元只升不降', () => {
    const { c } = setup()
    c.onPrimaryOffline(3, 500)
    expect(c.state()).toMatchObject({ primaryOnline: false, primaryOfflineAt: 500, epoch: 3 })
    c.onPrimaryStatus(true, 2)
    expect(c.state()).toMatchObject({ primaryOnline: true, primaryOfflineAt: null, epoch: 3 })
    c.onPrimaryStatus(false, 5)
    expect(c.state()).toMatchObject({ primaryOnline: false, primaryOfflineAt: null, epoch: 5 })
  })
  it('primary_offline 不带 at ⇒ 用 now()', () => {
    const { c, at } = setup()
    c.onPrimaryOffline(1)
    expect(c.state().primaryOfflineAt).toBe(at())
  })
  it('非法远端纪元不污染(NaN / 负数 / 小数)', () => {
    const { c } = setup({ initialEpoch: 2 })
    c.onPrimaryStatus(true, Number.NaN)
    c.onPrimaryOffline(-1)
    c.onPrimaryStatus(true, 7.5)
    expect(c.state().epoch).toBe(2)
  })
})

describe('hub-failover:epoch_stale', () => {
  it('立刻 fenced、纪元取大、只停一次主机职责', async () => {
    const { c, deps } = setup({ initialRole: 'primary', initialEpoch: 2 })
    const p = c.onEpochStale(5)
    expect(c.state()).toMatchObject({ role: 'fenced', epoch: 5 })   // 同步就变了
    await p
    await c.onEpochStale(3)
    expect(c.state().epoch).toBe(5)
    expect(deps.stopPrimaryDuties).toHaveBeenCalledTimes(1)
  })
  it('fenced 之后 tick / 确认接管都不动', async () => {
    const { c, deps, advance } = setup()
    c.onPrimaryOffline(1)
    await c.onEpochStale(1)
    advance(DEFAULT_WECHAT_TAKEOVER_MS * 2)
    expect(await c.evaluateTick()).toEqual([])
    expect(await c.confirmWechatTakeover()).toEqual([])
    expect(deps.restoreLatestSnapshot).not.toHaveBeenCalled()
    expect(deps.promoteWechatSurface).not.toHaveBeenCalled()
  })
  it('停职责抛错 ⇒ 往外抛,但仍是 fenced、不会再调第二次', async () => {
    const { c, deps } = setup({ stopPrimaryDuties: vi.fn(() => { throw new Error('boom') }) })
    await expect(c.onEpochStale(1)).rejects.toThrow('boom')
    expect(c.state().role).toBe('fenced')
    await c.onEpochStale(1)
    expect(deps.stopPrimaryDuties).toHaveBeenCalledTimes(1)
  })
  it('主机看到更高纪元的状态帧 ⇒ 当作被挡下', async () => {
    const { c, deps } = setup({ initialRole: 'primary', initialEpoch: 2 })
    c.onPrimaryStatus(true, 2)
    expect(c.state().role).toBe('primary')
    c.onPrimaryStatus(true, 3)
    expect(c.state()).toMatchObject({ role: 'fenced', epoch: 3 })
    expect(deps.stopPrimaryDuties).toHaveBeenCalledTimes(1)
  })
  it('rejoinAsStandby:只对 fenced 有效,回到备机后能再接管', async () => {
    const { c, deps, advance } = setup({ initialRole: 'primary', initialEpoch: 1 })
    expect(c.rejoinAsStandby()).toBe(false)
    await c.onEpochStale(2)
    expect(c.rejoinAsStandby()).toBe(true)
    expect(c.state()).toMatchObject({ role: 'standby', epoch: 2, appPromoted: false, wechatPromoted: false })
    c.onPrimaryOffline(2)
    advance(DEFAULT_APP_TAKEOVER_MS)
    expect(await c.evaluateTick()).toEqual(['app'])
    expect(c.state()).toMatchObject({ role: 'primary', epoch: 3 })
    await c.onEpochStale(4)
    expect(deps.stopPrimaryDuties).toHaveBeenCalledTimes(2)
  })
})

describe('hub-failover:分级接管', () => {
  it('主机没掉线 / 没收到掉线帧 ⇒ 不接管', async () => {
    const { c, deps, advance } = setup()
    advance(DEFAULT_WECHAT_TAKEOVER_MS * 10)
    expect(await c.evaluateTick()).toEqual([])
    c.onPrimaryStatus(true, 1)
    advance(DEFAULT_WECHAT_TAKEOVER_MS * 10)
    expect(await c.evaluateTick()).toEqual([])
    c.onPrimaryStatus(false, 1)   // 不在线但没有掉线时间(备机刚登录时主机就不在)
    expect(await c.evaluateTick()).toEqual([])
    expect(deps.restoreLatestSnapshot).not.toHaveBeenCalled()
  })

  it('掉线未满 90 秒不动;满 90 秒先恢复快照再接 App(纪元 +1),微信不动', async () => {
    const { c, calls, advance } = setup({ initialEpoch: 1 })
    c.onPrimaryOffline(1)
    advance(DEFAULT_APP_TAKEOVER_MS - 1)
    expect(await c.evaluateTick()).toEqual([])
    advance(1)
    expect(await c.evaluateTick()).toEqual(['app'])
    expect(calls).toEqual(['restore:2', 'app:2'])
    expect(c.state()).toMatchObject({ role: 'primary', epoch: 2, appPromoted: true, wechatPromoted: false })
    expect(await c.evaluateTick()).toEqual([])
    expect(calls).toEqual(['restore:2', 'app:2'])
  })

  it('掉线满 20 分钟 ⇒ 再接微信(用新纪元),之后不重复', async () => {
    const { c, calls, advance } = setup({ initialEpoch: 1 })
    c.onPrimaryOffline(1)
    advance(DEFAULT_APP_TAKEOVER_MS)
    await c.evaluateTick()
    advance(DEFAULT_WECHAT_TAKEOVER_MS - DEFAULT_APP_TAKEOVER_MS - 1)
    expect(await c.evaluateTick()).toEqual([])
    advance(1)
    expect(await c.evaluateTick()).toEqual(['wechat'])
    expect(calls).toEqual(['restore:2', 'app:2', 'wechat:2'])
    expect(c.state()).toMatchObject({ role: 'primary', epoch: 2, appPromoted: true, wechatPromoted: true })
    advance(DEFAULT_WECHAT_TAKEOVER_MS)
    expect(await c.evaluateTick()).toEqual([])
    expect(calls).toHaveLength(3)
  })

  it('tick 迟到(已过 20 分钟)⇒ 同一次里按顺序两级都接', async () => {
    const { c, calls, advance } = setup()
    c.onPrimaryOffline(0)
    advance(DEFAULT_WECHAT_TAKEOVER_MS)
    expect(await c.evaluateTick()).toEqual(['app', 'wechat'])
    expect(calls).toEqual(['restore:1', 'app:1', 'wechat:1'])
  })

  it('掉线时间按帧里的 at 算', async () => {
    const { c, at } = setup()
    c.onPrimaryOffline(1, at() - DEFAULT_APP_TAKEOVER_MS + 1)
    expect(await c.evaluateTick()).toEqual([])
    c.onPrimaryOffline(1, at() - DEFAULT_APP_TAKEOVER_MS)
    expect(await c.evaluateTick()).toEqual(['app'])
  })

  it('90 秒内主机回来 ⇒ 计时作废;再掉线重新计时', async () => {
    const { c, deps, advance } = setup()
    c.onPrimaryOffline(1)
    advance(60_000)
    c.onPrimaryStatus(true, 1)
    advance(60_000)
    expect(await c.evaluateTick()).toEqual([])
    c.onPrimaryOffline(1)
    advance(DEFAULT_APP_TAKEOVER_MS - 1)
    expect(await c.evaluateTick()).toEqual([])
    advance(1)
    expect(await c.evaluateTick()).toEqual(['app'])
    expect(deps.restoreLatestSnapshot).toHaveBeenCalledTimes(1)
  })

  it('接了 App 之后旧主机又报在线 ⇒ 不自动抢微信,只等主人确认', async () => {
    const { c, deps, advance } = setup({ initialEpoch: 1 })
    c.onPrimaryOffline(1)
    advance(DEFAULT_APP_TAKEOVER_MS)
    await c.evaluateTick()
    c.onPrimaryStatus(true, 2)
    advance(DEFAULT_WECHAT_TAKEOVER_MS * 2)
    expect(await c.evaluateTick()).toEqual([])
    expect(deps.promoteWechatSurface).not.toHaveBeenCalled()
    expect(await c.confirmWechatTakeover()).toEqual(['wechat'])
    expect(deps.promoteWechatSurface).toHaveBeenCalledWith(2)
  })

  it('自定义时限', async () => {
    const { c, calls, advance } = setup({ appTakeoverMs: 10, wechatTakeoverMs: 20 })
    c.onPrimaryOffline(4)
    advance(10)
    expect(await c.evaluateTick()).toEqual(['app'])
    advance(10)
    expect(await c.evaluateTick()).toEqual(['wechat'])
    expect(calls).toEqual(['restore:5', 'app:5', 'wechat:5'])
  })

  it('本来就是主机 ⇒ tick 不做任何接管', async () => {
    const { c, deps, advance } = setup({ initialRole: 'primary', initialEpoch: 3 })
    c.onPrimaryOffline(3)
    advance(DEFAULT_WECHAT_TAKEOVER_MS * 2)
    expect(await c.evaluateTick()).toEqual([])
    expect(await c.confirmWechatTakeover()).toEqual([])
    expect(deps.restoreLatestSnapshot).not.toHaveBeenCalled()
    expect(deps.promoteWechatSurface).not.toHaveBeenCalled()
  })
})

describe('hub-failover:主人确认接管微信', () => {
  it('还没接 App ⇒ 先接 App 再接微信,不等计时', async () => {
    const { c, calls } = setup({ initialEpoch: 1 })
    c.onPrimaryOffline(1)
    expect(await c.confirmWechatTakeover()).toEqual(['app', 'wechat'])
    expect(calls).toEqual(['restore:2', 'app:2', 'wechat:2'])
    expect(c.state()).toMatchObject({ role: 'primary', epoch: 2, appPromoted: true, wechatPromoted: true })
  })
  it('已接 App ⇒ 只接微信;再确认一次什么也不做', async () => {
    const { c, calls, advance } = setup()
    c.onPrimaryOffline(1)
    advance(DEFAULT_APP_TAKEOVER_MS)
    await c.evaluateTick()
    expect(await c.confirmWechatTakeover()).toEqual(['wechat'])
    expect(await c.confirmWechatTakeover()).toEqual([])
    expect(calls).toEqual(['restore:2', 'app:2', 'wechat:2'])
  })
})

describe('hub-failover:失败、并发与中途被挡', () => {
  it('恢复快照失败 ⇒ 抛错、仍是备机、纪元不变;下次 tick 用同一个纪元重试', async () => {
    let fail = true
    const { c, calls, advance } = setup({
      restoreLatestSnapshot: vi.fn(async (e: number) => { calls.push(`restore:${e}`); if (fail) throw new Error('no snapshot') }),
    })
    c.onPrimaryOffline(1)
    advance(DEFAULT_APP_TAKEOVER_MS)
    await expect(c.evaluateTick()).rejects.toThrow('no snapshot')
    expect(c.state()).toMatchObject({ role: 'standby', epoch: 1, appPromoted: false })
    fail = false
    expect(await c.evaluateTick()).toEqual(['app'])
    expect(calls).toEqual(['restore:2', 'restore:2', 'app:2'])
  })

  it('接微信失败 ⇒ 抛错,App 仍已接管,下次重试', async () => {
    let fail = true
    const { c, advance } = setup({ promoteWechatSurface: vi.fn(async () => { if (fail) throw new Error('ilink down') }) })
    c.onPrimaryOffline(1)
    advance(DEFAULT_WECHAT_TAKEOVER_MS)
    await expect(c.evaluateTick()).rejects.toThrow('ilink down')
    expect(c.state()).toMatchObject({ role: 'primary', appPromoted: true, wechatPromoted: false })
    fail = false
    expect(await c.evaluateTick()).toEqual(['wechat'])
  })

  it('两次 tick 叠在一起 ⇒ 只接管一次', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const { c, deps, advance } = setup({ restoreLatestSnapshot: vi.fn(() => gate) })
    c.onPrimaryOffline(1)
    advance(DEFAULT_APP_TAKEOVER_MS)
    const a = c.evaluateTick()
    const b = c.evaluateTick()
    const m = c.confirmWechatTakeover()
    release()
    expect(await a).toEqual(['app'])
    expect(await b).toEqual([])
    expect(await m).toEqual(['wechat'])
    expect(deps.restoreLatestSnapshot).toHaveBeenCalledTimes(1)
    expect(deps.promoteAppSurface).toHaveBeenCalledTimes(1)
    expect(deps.promoteWechatSurface).toHaveBeenCalledTimes(1)
  })

  it('恢复快照期间被挡下 ⇒ 不再接 App,停在 fenced', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const { c, deps, advance } = setup({ restoreLatestSnapshot: vi.fn(() => gate) })
    c.onPrimaryOffline(1)
    advance(DEFAULT_WECHAT_TAKEOVER_MS)
    const tick = c.evaluateTick()
    await c.onEpochStale(2)
    release()
    expect(await tick).toEqual([])
    expect(deps.promoteAppSurface).not.toHaveBeenCalled()
    expect(deps.promoteWechatSurface).not.toHaveBeenCalled()
    expect(c.state()).toMatchObject({ role: 'fenced', epoch: 2, appPromoted: false })
    expect(deps.stopPrimaryDuties).toHaveBeenCalledTimes(1)
  })

  it('接 App 期间被挡下 ⇒ 不标已接管、不接微信', async () => {
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>(r => { release = r })
    const inApp = new Promise<void>(r => { entered = r })
    const { c, deps, advance } = setup({ promoteAppSurface: vi.fn(() => { entered(); return gate }) })
    c.onPrimaryOffline(1)
    advance(DEFAULT_WECHAT_TAKEOVER_MS)
    const tick = c.evaluateTick()
    await inApp
    expect(deps.restoreLatestSnapshot).toHaveBeenCalledWith(2)
    await c.onEpochStale(3)
    release()
    expect(await tick).toEqual([])
    expect(c.state()).toMatchObject({ role: 'fenced', epoch: 3, appPromoted: false, wechatPromoted: false })
    expect(deps.promoteWechatSurface).not.toHaveBeenCalled()
  })
})

describe('hub-failover:重启后接着微信接管窗口', () => {
  it('缺省 ⇒ 没接管过;initialPrimaryOfflineAt / initialAppPromoted / initialWechatPromoted 原样带进状态', () => {
    expect(setup({ initialRole: 'primary', initialEpoch: 2 }).c.state())
      .toMatchObject({ primaryOfflineAt: null, appPromoted: false, wechatPromoted: false })
    expect(setup({ initialRole: 'primary', initialEpoch: 2, initialAppPromoted: true, initialWechatPromoted: true, initialPrimaryOfflineAt: 7 }).c.state())
      .toEqual({ role: 'primary', epoch: 2, primaryOnline: false, primaryOfflineAt: 7, appPromoted: true, wechatPromoted: true })
  })

  it('接管来的主机重启:t0 + wechatTakeoverMs 之前不接微信,到点 evaluateTick() 接微信(不再接 App)', async () => {
    let t = 0
    const t0 = 1_000_000
    t = t0 + DEFAULT_APP_TAKEOVER_MS + 30_000   // 接了 App 之后过了一会儿重启
    const { c, calls, deps } = setup({
      now: () => t,
      initialRole: 'primary', initialEpoch: 2,
      initialAppPromoted: true, initialWechatPromoted: false, initialPrimaryOfflineAt: t0,
    })
    expect(c.state()).toMatchObject({ role: 'primary', epoch: 2, appPromoted: true, wechatPromoted: false, primaryOfflineAt: t0 })
    expect(await c.evaluateTick()).toEqual([])
    t = t0 + DEFAULT_WECHAT_TAKEOVER_MS - 1
    expect(await c.evaluateTick()).toEqual([])
    expect(deps.promoteWechatSurface).not.toHaveBeenCalled()
    t = t0 + DEFAULT_WECHAT_TAKEOVER_MS
    expect(await c.evaluateTick()).toEqual(['wechat'])
    expect(calls).toEqual(['wechat:2'])
    expect(deps.restoreLatestSnapshot).not.toHaveBeenCalled()
    expect(deps.promoteAppSurface).not.toHaveBeenCalled()
    expect(c.state()).toMatchObject({ role: 'primary', epoch: 2, appPromoted: true, wechatPromoted: true })
    t += DEFAULT_WECHAT_TAKEOVER_MS
    expect(await c.evaluateTick()).toEqual([])
    expect(calls).toEqual(['wechat:2'])
  })

  it('接管来的主机重启:主人 confirmWechatTakeover() 立刻接微信(不等窗口、不再接 App)', async () => {
    const t0 = 1_000_000   // = setup() 的起始时钟:窗口刚开始
    const { c, calls, at } = setup({
      initialRole: 'primary', initialEpoch: 2,
      initialAppPromoted: true, initialWechatPromoted: false, initialPrimaryOfflineAt: t0,
    })
    expect(at()).toBe(t0)
    expect(await c.evaluateTick()).toEqual([])
    expect(await c.confirmWechatTakeover()).toEqual(['wechat'])
    expect(calls).toEqual(['wechat:2'])
    expect(await c.confirmWechatTakeover()).toEqual([])
  })

  it('接管来的主机重启但没带掉线时刻 ⇒ 不自动接微信(不知道从哪儿算),只等主人确认', async () => {
    const { c, advance } = setup({ initialRole: 'primary', initialEpoch: 2, initialAppPromoted: true, initialPrimaryOfflineAt: null })
    advance(DEFAULT_WECHAT_TAKEOVER_MS * 10)
    expect(await c.evaluateTick()).toEqual([])
    expect(await c.confirmWechatTakeover()).toEqual(['wechat'])
  })
})
