/**
 * 社交工具面(spec 2026-09-05-social-tools §1;笔友那几个 2026-12-25 删了):两个工具只是 internal API
 * 的薄壳 —— 这里断言的是「打对路由 + body 形状 + 路由 JSON 原样回给模型」,
 * 不断言任何中文文案(文案是模型的活)。走 InMemoryTransport 起真的
 * McpServer,和 federated-source.test.ts 同一套。
 */
import { describe, expect, it, vi } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { registerSocialTools } from './tools-social'
import { InternalApiError, type InternalApiClient } from './client'

type Call = { method: string; path: string; body?: unknown }

function fakeClient(routes: Record<string, unknown>): { client: InternalApiClient; calls: Call[] } {
  const calls: Call[] = []
  const client: InternalApiClient = {
    async request(method, path, body) {
      calls.push({ method, path, body })
      const r = routes[`${method} ${path}`]
      if (r instanceof Error) throw r
      if (r === undefined) throw new InternalApiError(`no fixture for ${method} ${path}`, 404, path, { error: 'not_found' })
      return r as never
    },
  }
  return { client, calls }
}

async function harness(routes: Record<string, unknown>) {
  const server = new McpServer({ name: 't', version: '0' }, { capabilities: { tools: {} } })
  const { client: api, calls } = fakeClient(routes)
  registerSocialTools(server, api)
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const mcp = new Client({ name: 't', version: '0' }, { capabilities: {} })
  await Promise.all([server.connect(serverT), mcp.connect(clientT)])
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await mcp.callTool({ name, arguments: args }) as { content: Array<{ type: string; text: string }> }
    return JSON.parse(res.content[0]!.text) as Record<string, unknown>
  }
  return { mcp, calls, call }
}

const TOOLS = ['relationships', 'visit']

describe('registerSocialTools', () => {
  it('registers exactly the two social tools', async () => {
    const { mcp } = await harness({})
    const names = (await mcp.listTools()).tools.map(t => t.name).sort()
    expect(names).toEqual(TOOLS)
  })

  it('relationships is a plain GET returned verbatim', async () => {
    const rels = [{ id: 'peer:cc-1', kind: 'peer', label: '阿A', origin: '配对' }]
    const { calls, call } = await harness({ 'GET /v1/social/relationships': rels })
    expect(await call('relationships')).toEqual(rels)
    expect(calls).toEqual([{ method: 'GET', path: '/v1/social/relationships', body: undefined }])
  })

  it('visit posts {} without target and { target } with one', async () => {
    const { calls, call } = await harness({ 'POST /v1/social/visit': { ok: true, started: true } })
    await call('visit')
    await call('visit', { target: '阿柚' })
    expect(calls.map(c => c.body)).toEqual([{}, { target: '阿柚' }])
  })

  it('a 503 from the route becomes a structured error text, never an MCP exception', async () => {
    const { call } = await harness({
      'POST /v1/social/visit': new InternalApiError('503', 503, '/v1/social/visit', { error: 'module_off', module: 'social' }),
    })
    const r = await call('visit')
    expect(String(r.error)).toContain('503')
    expect(String(r.error)).toContain('module_off')
  })
})

describe('socialIsUp:社交没起就不挂工具(第三批 3b 第 3 步 3-2)', () => {
  const clientWith = (impl: () => Promise<unknown>) => ({ request: vi.fn(impl) }) as unknown as import('./client').InternalApiClient
  it('social 是 ok ⇒ 挂;off / degraded ⇒ 不挂', async () => {
    const { socialIsUp } = await import('./tools-social')
    for (const [state, up] of [['ok', true], ['off', false], ['degraded', false]] as const) {
      expect(await socialIsUp(clientWith(async () => ({ subsystems: [{ name: 'knowledge', state: 'off' }, { name: 'social', state }] })))).toBe(up)
    }
  })
  it('**失败就放行**:读不到 / 老 daemon 没有 social 这一项 / 超时 ⇒ 照旧挂(路由那道门仍会照实回)', async () => {
    const { socialIsUp } = await import('./tools-social')
    expect(await socialIsUp(clientWith(async () => { throw new Error('ECONNREFUSED') }))).toBe(true)
    expect(await socialIsUp(clientWith(async () => ({ subsystems: [] })))).toBe(true)
    expect(await socialIsUp(clientWith(async () => ({})))).toBe(true)
    expect(await socialIsUp(clientWith(() => new Promise(() => {})), 20)).toBe(true)
  })
})
