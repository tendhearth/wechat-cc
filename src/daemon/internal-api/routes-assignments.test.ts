import { describe, expect, it, vi } from 'vitest'
import type { AssignmentsPort } from '../../ports/assignments'
import { assignmentsRoutes } from './routes-assignments'
import type { RouteHandler } from './types'

type Caller = NonNullable<Parameters<RouteHandler>[2]>
const as = (origin: Caller['origin'], tier: Caller['tier'] = 'admin'): Caller => ({ origin, tier })
const GET = 'GET /v1/assignments', POST = 'POST /v1/assignments'

const base = { now: { id: 'codex', name: 'Codex', model: null }, options: [], models: [] }

function setup(failed: Awaited<ReturnType<AssignmentsPort['set']>> = null, modelReply: { status: number; body: unknown } = { status: 200, body: { ok: true } }) {
  const set = vi.fn(async () => failed), setDefault = vi.fn(async () => failed), setModel = vi.fn<RouteHandler>(async () => modelReply)
  const routes = assignmentsRoutes({ assignments: { view: () => [], base: () => base, set, setDefault } }, setModel)
  return { set, setDefault, setModel, run: async (key: string, caller?: Caller, body?: unknown) => await routes[key]!(new URLSearchParams(), body, caller) }
}

describe('/v1/assignments', () => {
  it('桌面和配对手机能读能改;别的都不行', async () => {
    for (const origin of ['operator', 'device'] as const) {
      const { run, set } = setup()
      expect(await run(GET, as(origin))).toEqual({ status: 200, body: { ok: true, rows: [], base } })
      expect((await run(POST, as(origin), { job: 'tasks', provider: 'codex' })).status).toBe(200)
      expect((await run(POST, as(origin), { job: 'chat', provider: 'claude', model: 'claude-opus-5-5[1m]' })).status).toBe(200)
      expect((await run(POST, as(origin), { job: 'opinion', provider: null })).status).toBe(200)
      expect(set.mock.calls).toEqual([['tasks', 'codex', null], ['chat', 'claude', 'claude-opus-5-5[1m]'], ['opinion', null, null]])
    }
    const { run, set } = setup()
    for (const caller of [undefined, as('link'), as('session'), as('operator', 'trusted')]) for (const key of [GET, POST]) expect((await run(key, caller, { job: 'tasks', provider: null })).status).toBe(403)
    expect(set).not.toHaveBeenCalled()
  })
  it('默认的那家和各家的模型也从这里改;换模型走 /v1/model 那一份检查,失败的码原样回', async () => {
    const { run, setDefault, setModel, set } = setup()
    expect(await run(POST, as('device'), { job: 'default', provider: 'openai' })).toEqual({ status: 200, body: { ok: true, rows: [], base } })
    expect(setDefault).toHaveBeenCalledExactlyOnceWith('openai')
    for (const model of ['Qwen3.8', null]) expect((await run(POST, as('device'), { job: 'model', provider: 'openai', model })).status).toBe(200)
    expect(setModel.mock.calls.map(c => [String(c[0]), c[1]])).toEqual([
      ['settings=1', { provider: 'openai', model: 'Qwen3.8', scope: 'provider' }], ['settings=1', { provider: 'openai', model: null, scope: 'provider' }],
    ])
    expect(set).not.toHaveBeenCalled()
    for (const body of [{ job: 'default', provider: null }, { job: 'default', provider: 'codex', model: 'x' }, { job: 'model', provider: null }, { job: 'model', provider: 'openai', model: 'a b' }])
      expect((await run(POST, as('operator'), body)).status).toBe(400)
    expect((await setup('unknown_provider').run(POST, as('operator'), { job: 'default', provider: 'x' })).status).toBe(400)
    expect(await setup(null, { status: 409, body: { error: 'model_change_pending' } }).run(POST, as('operator'), { job: 'model', provider: 'openai', model: 'm' }))
      .toEqual({ status: 409, body: { ok: false, error: 'model_change_pending' } })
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
