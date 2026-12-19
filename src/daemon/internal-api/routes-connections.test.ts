import { describe, expect, it, vi } from 'vitest'
import { ConnectionsResponse } from '@wechat-cc/protocol/desktop-api'
import { makeUsageMonitor, parseClaudeUsage, parseCodexRateLimits, type UsageSnapshot } from '../../domain/subscription-usage'
import { connectionsRoutes } from './routes-connections'
import { minTierFor } from './route-tiers'
import type { InternalApiDeps } from './types'

describe('GET /v1/connections', () => {
  it('手到家里的三态是桌面可选字段，旧快照仍合法，手机响应不带', async () => {
    const snap = { generatedAt: 1, sources: [], computers: [], recent: [], outputs: [] }
    expect(ConnectionsResponse.parse(snap)).toEqual(snap)
    expect(ConnectionsResponse.safeParse({ ...snap, homeConnection: true }).success).toBe(false)
    for (const homeConnection of ['connected', 'disconnected', 'unknown'] as const) {
      const data = { ...snap, homeConnection }
      const route = connectionsRoutes({ stateDir: '.', daemonPid: 1, connections: () => data })['GET /v1/connections']!
      const desktop = await route(new URLSearchParams(), undefined, { tier: 'admin', origin: 'operator' })
      expect(ConnectionsResponse.parse(desktop.body)).toEqual(data)
      const phone = await route(new URLSearchParams(), undefined, { tier: 'admin', origin: 'device' })
      expect(phone.body).toEqual(snap)
    }
  })

  it('admin 档;带 detail 的全量;没接 503;抛 503(裁定 7)', async () => {
    expect(minTierFor('GET /v1/connections')).toBe('admin')
    const snap = { generatedAt: 1, sources: [{ id: 'wechat_history', detail: { dir: '/x' } }], computers: [], recent: [], outputs: [] }
    const r = await connectionsRoutes({ connections: () => snap } as unknown as InternalApiDeps)['GET /v1/connections']!(new URLSearchParams(), undefined)
    expect(r).toEqual({ status: 200, body: snap })
    expect((await connectionsRoutes({} as InternalApiDeps)['GET /v1/connections']!(new URLSearchParams(), undefined)).status).toBe(503)
    const thrown = await connectionsRoutes({ connections: () => { throw new Error('x') } } as unknown as InternalApiDeps)['GET /v1/connections']!(new URLSearchParams(), undefined)
    expect(thrown.status).toBe(503)
  })
})

describe('订阅额度字段', () => {
  const snap = { generatedAt: 1, sources: [{ id: 'wechat_history', kind: 'wechat_history', name: '微信', state: 'ready', latestAt: null, syncedAt: null, detail: { dir: '/fixture' } }], computers: [], recent: [], outputs: [] } as const
  const refresh = new URLSearchParams('usage=refresh')
  const base = { connections: () => snap } as unknown as InternalApiDeps

  it('设备按打开请求刷新，后续状态读取只用缓存，输出不含账号信息', async () => {
    const claude = vi.fn(async () => parseClaudeUsage({ five_hour: { utilization: 40 } }, 1, 'max'))
    const monitor = makeUsageMonitor({ sources: { claude }, now: () => 1 })
    const route = connectionsRoutes({ ...base, connectionUsage: monitor })['GET /v1/connections']!
    const device = { tier: 'admin', origin: 'device' } as const
    const ordinary = new URLSearchParams()
    expect((await route(ordinary, undefined, device)).body).not.toHaveProperty('subscriptionUsage')
    expect(claude).not.toHaveBeenCalled()
    const opened = await route(refresh, undefined, device)
    expect(opened).toEqual({ status: 200, body: { ...snap,
      sources: [{ id: 'wechat_history', kind: 'wechat_history', name: '微信', state: 'ready', latestAt: null, syncedAt: null }],
      subscriptionUsage: [{ providerId: 'claude', displayName: 'Claude Code', windows: [{ usedPercent: 40, resetsAt: null, durationMins: 300 }] }],
    } })
    expect(await route(ordinary, undefined, device)).toEqual(opened)
    expect(claude).toHaveBeenCalledTimes(1)
    for (const origin of ['link', 'session'] as const) {
      expect((await route(refresh, undefined, { tier: 'admin', origin })).body).not.toHaveProperty('subscriptionUsage')
    }
    expect((await route(refresh, undefined, { tier: 'trusted', origin: 'device' })).body).not.toHaveProperty('subscriptionUsage')
    expect(claude).toHaveBeenCalledTimes(1)
  })

  it('一个来源响应慢，桌面先拿到另一个来源的额度，下一次状态读取捎回缓存', async () => {
    vi.useFakeTimers()
    try {
      let finish!: (value: UsageSnapshot) => void
      const monitor = makeUsageMonitor({ sources: {
        claude: async () => parseClaudeUsage({ five_hour: { utilization: 40 } }, 1, null),
        codex: () => new Promise(resolve => { finish = resolve }),
      } })
      const route = connectionsRoutes({ ...base, connectionUsage: monitor })['GET /v1/connections']!
      const desktop = { tier: 'admin', origin: 'operator' } as const
      const opened = route(refresh, undefined, desktop)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await opened).toMatchObject({ status: 200, body: { subscriptionUsage: [{ providerId: 'claude' }] } })
      finish(parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 80 } } }, 1))
      await monitor.get('codex')
      expect(await route(new URLSearchParams(), undefined, desktop)).toMatchObject({
        status: 200, body: { subscriptionUsage: [{ providerId: 'claude' }, { providerId: 'codex' }] },
      })
    } finally { vi.useRealTimers() }
  })
})

describe('POST /v1/hands/own 与 homeEntry / computers[].own 投影', () => {
  it('桌面拿到 homeEntry 与 computers[].own；手机拿到 computers[].own 但不带 homeEntry', async () => {
    const snap = {
      generatedAt: 1,
      sources: [],
      computers: [
        { id: 'home', label: '家里', online: true, since: null, version: '1.8.18' },
        { id: 'hand:h1', label: '笔记本', online: true, since: 100, version: '1.8.18', own: true },
      ],
      recent: [],
      outputs: [],
      homeConnection: 'connected' as const,
      homeEntry: 'ready' as const,
    }
    const route = connectionsRoutes({ stateDir: '.', daemonPid: 1, connections: () => snap })['GET /v1/connections']!
    const desktop = await route(new URLSearchParams(), undefined, { tier: 'admin', origin: 'operator' })
    expect(ConnectionsResponse.parse(desktop.body)).toMatchObject({ homeEntry: 'ready', homeConnection: 'connected' })
    expect((desktop.body as typeof snap).computers[1]?.own).toBe(true)

    const phone = await route(new URLSearchParams(), undefined, { tier: 'admin', origin: 'device' })
    expect(phone.body).not.toHaveProperty('homeEntry')
    expect(phone.body).not.toHaveProperty('homeConnection')
    expect((phone.body as typeof snap).computers[1]?.own).toBe(true)
  })

  it('POST /v1/hands/own 允许本机 operator 与真实配对 device；拒绝手代理身份(sessionKey=hand)与别的 origin', async () => {
    const setOwn = vi.fn((_id: string, active: boolean) => ({ ok: true as const, id: 'h1', name: '笔记本', active, online: true }))
    const route = connectionsRoutes({ stateDir: '.', daemonPid: 1, setOwnComputer: setOwn })['POST /v1/hands/own']!

    expect(await route(new URLSearchParams(), { id: 'h1', active: true }, { tier: 'admin', origin: 'operator' }))
      .toEqual({ status: 200, body: { ok: true, id: 'h1', active: true, online: true } })
    expect(await route(new URLSearchParams(), { id: 'h1', active: false }, { tier: 'admin', origin: 'device', sessionKey: 'device:dev1' }))
      .toEqual({ status: 200, body: { ok: true, id: 'h1', active: false, online: true } })
    expect(await route(new URLSearchParams(), { id: 'h1', active: true }, { tier: 'admin', origin: 'device', sessionKey: 'hand' }))
      .toEqual({ status: 403, body: { error: 'forbidden' } })
    expect(await route(new URLSearchParams(), { id: 'h1', active: true }, { tier: 'admin', origin: 'link' }))
      .toEqual({ status: 403, body: { error: 'forbidden' } })
    expect(setOwn).toHaveBeenCalledTimes(2)
  })
})
