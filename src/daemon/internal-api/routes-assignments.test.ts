import { describe, expect, it, vi } from 'vitest'
import type { AssignmentsPort } from '../../ports/assignments'
import { assignmentsRoutes } from './routes-assignments'
import type { RouteHandler } from './types'

type Caller = NonNullable<Parameters<RouteHandler>[2]>
const as = (origin: Caller['origin'], tier: Caller['tier'] = 'admin'): Caller => ({ origin, tier })
const GET = 'GET /v1/assignments', POST = 'POST /v1/assignments'

function setup(failed: Awaited<ReturnType<AssignmentsPort['set']>> = null) {
  const set = vi.fn(async () => failed)
  const routes = assignmentsRoutes({ assignments: { view: () => [], set } })
  return { set, run: async (key: string, caller?: Caller, body?: unknown) => await routes[key]!(new URLSearchParams(), body, caller) }
}

describe('/v1/assignments', () => {
  it('桌面和配对手机能读能改;别的都不行', async () => {
    for (const origin of ['operator', 'device'] as const) {
      const { run, set } = setup()
      expect(await run(GET, as(origin))).toEqual({ status: 200, body: { ok: true, rows: [] } })
      expect((await run(POST, as(origin), { job: 'tasks', provider: 'codex' })).status).toBe(200)
      expect((await run(POST, as(origin), { job: 'chat', provider: 'claude', model: 'claude-opus-5-5[1m]' })).status).toBe(200)
      expect((await run(POST, as(origin), { job: 'opinion', provider: null })).status).toBe(200)
      expect(set.mock.calls).toEqual([['tasks', 'codex', null], ['chat', 'claude', 'claude-opus-5-5[1m]'], ['opinion', null, null]])
    }
    const { run, set } = setup()
    for (const caller of [undefined, as('link'), as('session'), as('operator', 'trusted')]) for (const key of [GET, POST]) expect((await run(key, caller, { job: 'tasks', provider: null })).status).toBe(403)
    expect(set).not.toHaveBeenCalled()
  })
  it('不对的请求不收;换不成说换不成;没接上 503', async () => {
    const { run, set } = setup()
    for (const body of [null, [], {}, { job: 'nope', provider: null }, { job: 'tasks' }, { job: 'tasks', provider: 'codex', model: 'x' }, { job: 'chat', provider: null, model: 'x' }, { job: 'chat', provider: 'codex', model: 'has space' }, { job: 'tasks', provider: null, extra: 1 }])
      expect((await run(POST, as('operator'), body)).status).toBe(400)
    expect(set).not.toHaveBeenCalled()
    expect(await setup('unknown_provider').run(POST, as('operator'), { job: 'tasks', provider: 'x' })).toMatchObject({ status: 400, body: { error: 'unknown_provider' } })
    expect((await setup('no_owner_chat').run(POST, as('operator'), { job: 'chat', provider: 'codex' })).status).toBe(404)
    expect(await assignmentsRoutes({})[GET]!(new URLSearchParams(), undefined, as('operator'))).toMatchObject({ status: 503, body: { error: 'assignments_not_wired' } })
  })
})
