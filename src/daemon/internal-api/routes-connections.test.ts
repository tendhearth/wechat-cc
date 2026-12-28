import { describe, expect, it, vi } from 'vitest'
import { ConnectionsResponse } from '@wechat-cc/protocol/desktop-api'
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

describe('订阅额度', () => {
  const snap = { generatedAt: 1, sources: [], computers: [], recent: [], outputs: [] }
  const reading = { id: '0123456789abcdef', provider: 'codex', label: null, active: true, readingAt: 1, stale: false, windows: [] }
  const quota = { connection: vi.fn(() => ({ quotaAccounts: [{ ...reading, displayName: 'Codex' }] })), receive: vi.fn() }
  const routes = connectionsRoutes({ connections: () => snap, subscriptionQuota: quota } as unknown as InternalApiDeps)

  it('只给主人的桌面和手机;usage=refresh 照收,回的还是存好的那份', async () => {
    const get = routes['GET /v1/connections']!
    for (const origin of ['operator', 'device'] as const) {
      const plain = await get(new URLSearchParams(), undefined, { tier: 'admin', origin })
      expect(ConnectionsResponse.parse(plain.body).quotaAccounts).toHaveLength(1)
      expect(await get(new URLSearchParams('usage=refresh'), undefined, { tier: 'admin', origin })).toEqual(plain)
    }
    for (const caller of [{ tier: 'admin', origin: 'link' }, { tier: 'admin', origin: 'session' }, { tier: 'trusted', origin: 'device' }] as const) {
      expect((await get(new URLSearchParams('usage=refresh'), undefined, caller)).body).toEqual(snap)
    }
  })

  it('读数只收主人的另一台电脑;多带的字段在门口就丢掉', async () => {
    const post = routes['POST /v1/quota/readings']!
    for (const caller of [undefined, { tier: 'admin', origin: 'operator' }, { tier: 'admin', origin: 'device', sessionKey: 'device:d1' }, { tier: 'admin', origin: 'link' }] as const) {
      expect((await post(new URLSearchParams(), { accounts: [reading] }, caller)).status).toBe(403)
    }
    expect(quota.receive).not.toHaveBeenCalled()
    const hand = { tier: 'admin', origin: 'device', sessionKey: 'hand' } as const
    expect((await post(new URLSearchParams(), { accounts: [{ ...reading, email: 'a@example.com' }] }, hand)).status).toBe(200)
    expect(quota.receive).toHaveBeenCalledWith([reading])
    expect((await post(new URLSearchParams(), { accounts: 'x' }, hand)).status).toBe(400)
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
