import { describe, expect, it } from 'vitest'
import { PHONE_API_SCHEMAS } from '@wechat-cc/protocol'
import { ROUTES } from '../../../packages/protocol/src/routes'
import type { OwnerChatModelPort } from '../../ports/owner-chat-model'
import { ownerChatModelRoutes } from './routes-owner-chat-model'
import type { RouteHandler } from './types'

type Caller = NonNullable<Parameters<RouteHandler>[2]>
const as = (origin: Caller['origin'], tier: Caller['tier'] = 'admin'): Caller => ({ origin, tier })
const GET = 'GET /v1/matter/owner-chat/model', POST = 'POST /v1/matter/owner-chat/model'

function setup(ownerChatId: () => string | null = () => 'wx') {
  let pin: { provider: string; model: string | null } | null = null
  const calls: Array<[string, string, string | null]> = []
  const port: OwnerChatModelPort = {
    ownerChatId,
    current: () => ({ mode: 'solo', provider: pin?.provider ?? 'claude', model: pin?.model ?? null, globalModel: 'claude-opus-5-5', providers: [{ id: 'claude', name: 'Claude' }, { id: 'openai', name: 'API' }] }),
    set: (chatId, provider, model) => { calls.push([chatId, provider, model]); pin = { provider, model } },
  }
  const routes = ownerChatModelRoutes({ ownerChatModel: port })
  const run = async (key: string, caller?: Caller, body?: unknown) => await routes[key]!(new URLSearchParams(), body, caller)
  return { run, calls }
}

describe('主人对话的模型:手机和桌面同一个处理器', () => {
  it('手机设备和桌面都能读、能钉,只动主人那条对话', async () => {
    for (const origin of ['device', 'operator'] as const) {
      const { run, calls } = setup()
      const read = await run(GET, as(origin))
      expect(read).toMatchObject({ status: 200, body: { provider: 'claude', model: null, globalModel: 'claude-opus-5-5' } })
      PHONE_API_SCHEMAS['GET /m/api/chat/model']!.parse(read.body)
      const set = await run(POST, as(origin), { provider: 'openai', model: 'DeepSeek-V4' })
      expect(set).toMatchObject({ status: 200, body: { provider: 'openai', model: 'DeepSeek-V4' } })
      PHONE_API_SCHEMAS['POST /m/api/chat/model']!.parse(set.body)
      await run(POST, as(origin), { provider: 'claude', model: null })
      expect((await run(POST, as(origin), { provider: 'claude', model: 'claude-opus-5-5[1m]' })).status).toBe(200)
      expect(calls).toEqual([['wx', 'openai', 'DeepSeek-V4'], ['wx', 'claude', null], ['wx', 'claude', 'claude-opus-5-5[1m]']])
    }
  })
  it('只有主人:链接令牌、会话令牌、低一档的都不行;路由表也没给链接令牌', async () => {
    const { run, calls } = setup()
    for (const caller of [undefined, as('link'), as('session'), as('operator', 'trusted')]) {
      expect((await run(GET, caller)).status).toBe(403)
      expect((await run(POST, caller, { provider: 'claude', model: null })).status).toBe(403)
    }
    expect(calls).toEqual([])
    for (const key of [GET, POST] as const) expect(ROUTES[key]).toMatchObject({ desktop: { tier: 'admin', tokens: ['operator'] }, phone: { link: 'none' } })
  })
  it('没有的服务、不对的模型名、多余的字段都拒;没接上 503,没有主人对话 404', async () => {
    const { run, calls } = setup()
    expect((await run(POST, as('operator'), { provider: 'nope' })).body).toMatchObject({ error: 'unknown_provider' })
    for (const body of [null, [], { provider: 'claude', model: 'has space' }, { provider: 'claude', model: '' }, { provider: 'claude', model: 'x'.repeat(121) }, { provider: 'claude', extra: 1 }, { model: 'm1' }])
      expect((await run(POST, as('operator'), body)).status).toBe(400)
    expect(calls).toEqual([])
    expect((await ownerChatModelRoutes({})[GET]!(new URLSearchParams(), undefined, as('device')))).toMatchObject({ status: 503, body: { error: 'model_not_wired' } })
    const none = setup(() => null)
    expect((await none.run(GET, as('device'))).status).toBe(404)
    expect((await none.run(POST, as('device'), { provider: 'claude', model: null })).status).toBe(404)
    expect(none.calls).toEqual([])
  })
})
