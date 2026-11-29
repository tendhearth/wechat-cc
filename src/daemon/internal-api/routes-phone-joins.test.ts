import { describe, expect, it, vi } from 'vitest'
import type { PhoneJoinApprovals, PhoneJoinDecision } from '../../features/phone'
import { phoneJoinRoutes } from './routes-phone-joins'
import type { RouteHandler } from './types'

const list = 'GET /v1/account/phone-joins'
const resolve = 'POST /v1/account/phone-joins/resolve'
const operator = { tier: 'admin', origin: 'operator' } as const
const input = { requestId: 'one', decision: 'allow' }
const query = new URLSearchParams()

describe('desktop phone joins', () => {
  it('admits the admin operator only, even when another credential has the admin tier', async () => {
    const pending = vi.fn(() => ({ items: [] }))
    const resolveDecision = vi.fn<PhoneJoinApprovals['resolve']>(async () => ({ ok: true, state: 'approved', phoneName: 'Phone' }))
    const routes = phoneJoinRoutes({ phoneJoinApprovals: () => ({ pending, resolve: resolveDecision }) })
    const denied: Parameters<RouteHandler>[2][] = [
      undefined, { tier: 'guest', origin: 'session' }, { tier: 'trusted', origin: 'file' },
      { tier: 'admin', origin: 'device' }, { tier: 'admin', origin: 'link' },
      { tier: 'admin', origin: 'session', chatId: 'owner' }, { tier: 'trusted', origin: 'operator' },
    ]
    for (const caller of denied) {
      for (const key of [list, resolve]) {
        expect(await routes[key]!(query, input, caller)).toEqual({ status: 403, body: { error: 'forbidden' } })
      }
    }
    expect(pending).not.toHaveBeenCalled()
    expect(resolveDecision).not.toHaveBeenCalled()
    expect(await routes[list]!(query, undefined, operator)).toEqual({
      status: 200, body: { items: [] }, headers: { 'cache-control': 'no-store' },
    })
    expect(await routes[resolve]!(query, { ...input, decision: 'allow_task' }, operator))
      .toEqual({ status: 400, body: { error: 'bad_request' } })
    expect(resolveDecision).not.toHaveBeenCalled()
    expect(await routes[resolve]!(query, input, operator)).toEqual({ status: 200, body: { state: 'approved' } })
  })

  it('returns the same unavailable code for list and decision when unwired', async () => {
    const routes = phoneJoinRoutes({})
    for (const key of [list, resolve]) {
      expect(await routes[key]!(query, input, operator)).toEqual({ status: 503, body: { error: 'join_unavailable' } })
    }
  })

  it.each([
    [{ ok: false, error: 'already_resolved', state: 'denied' }, 409, { error: 'already_resolved', state: 'denied' }],
    [{ ok: false, error: 'expired' }, 410, { error: 'expired' }],
    [{ ok: false, error: 'not_found' }, 404, { error: 'not_found' }],
    [{ ok: false, error: 'device_limit' }, 409, { error: 'device_limit' }],
    [{ ok: false, error: 'device_storage_failed' }, 500, { error: 'device_storage_failed' }],
  ] satisfies Array<[PhoneJoinDecision, number, object]>)('returns the settlement HTTP contract for %j', async (decision, status, body) => {
    const route = phoneJoinRoutes({ phoneJoinApprovals: () => ({
      pending: () => ({ items: [] }),
      resolve: async () => decision,
    }) })[resolve]!
    expect(await route(query, input, operator)).toEqual({ status, body })
  })
})
