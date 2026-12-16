import { describe, it, expect, vi } from 'vitest'
import { terminalRoutes, CLI_PERMISSION_POLL_CAP_MS, TERMINAL_TOPIC_WAIT_CAP_MS, type TerminalRoutesDeps } from './routes'
import { minTierFor } from '../../daemon/internal-api/route-tiers'
import { REQUEST_SCHEMAS, RESPONSE_SCHEMAS } from '../../daemon/internal-api/schema'
import { hostname } from 'node:os'
import { makeTerminalFocus } from './focus'

const qs = () => new URLSearchParams()
// 只给用到的那一项:没接线的分支已经没有了(模块门在 internal-api 那一层回 module_starting,见 say-route.test.ts)
const deps = (cliEvents?: Partial<TerminalRoutesDeps['cliEvents']>, cliPermissions?: Partial<TerminalRoutesDeps['cliPermissions']>): TerminalRoutesDeps => ({ cliEvents, cliPermissions } as unknown as TerminalRoutesDeps)
const body = { source: 'claude', kind: 'stop', session_id: 'abc123', cwd: '/w/p', text: 'done' }

describe('SessionStart project memory route', () => {
  it('local and remote self-reports never persist unverified trust receipts', async () => {
    const recordInvocation = vi.fn()
    const routes = terminalRoutes({ ...deps({ ingest: () => 'noop' }, { open: async () => ({ status: 'owner_present' }) } as never),
      projectMemory: async () => ({ context: '', reason: 'disabled' }), cliHooks: { recordInvocation } as never,
    })
    const file = { origin: 'file', tier: 'trusted' } as never
    await routes['POST /v1/cli/project-memory']!(qs(), { source: 'codex', session_id: 's', cwd: '/repo' }, file)
    await routes['POST /v1/cli/event']!(qs(), { ...body, source: 'codex', machine: hostname() }, file)
    await routes['POST /v1/cli/permission']!(qs(), { source: 'codex', machine: hostname() }, file)
    expect(recordInvocation).not.toHaveBeenCalled()
    for (const path of ['POST /v1/cli/event', 'POST /v1/cli/permission']) {
      await routes[path]!(qs(), { ...body, source: 'codex', machine: 'another-computer' }, file)
      await routes[path]!(qs(), { ...body, source: 'codex' }, { origin: 'operator', tier: 'admin' } as never)
    }
    expect(recordInvocation).not.toHaveBeenCalled()
  })
  it('only FILE callers can ask for context; request is bounded and trusted', async () => {
    const projectMemory = async () => ({ context: '项目近况', reason: 'name' })
    const on = terminalRoutes({ ...deps(), projectMemory })['POST /v1/cli/project-memory']!
    const request = { source: 'codex', session_id: 's', cwd: '/repo' }
    expect(await on(qs(), request, { origin: 'file', tier: 'trusted' } as never)).toEqual({ status: 200, body: { context: '项目近况', reason: 'name' } })
    for (const origin of ['session', 'operator', 'device', 'link']) {
      expect((await on(qs(), request, { origin, tier: 'admin' } as never)).status).toBe(403)
    }
    expect(minTierFor('POST /v1/cli/project-memory')).toBe('trusted')
    const schema = REQUEST_SCHEMAS['POST /v1/cli/project-memory']!
    expect(schema.safeParse(request).success).toBe(true)
    expect(schema.safeParse({ ...request, cwd: 'x'.repeat(1001) }).success).toBe(false)
    expect(schema.safeParse({ ...request, source: 'cursor' }).success).toBe(false)
    expect(RESPONSE_SCHEMAS['POST /v1/cli/project-memory']!.safeParse({ context: '项目近况', reason: 'name' }).success).toBe(true)
  })
})

describe('POST /v1/cli/event(spec 2026-09-09-cli-hook-push §6.1)', () => {
  it('转给 hub.ingest,回 action', async () => {
    const ingest = vi.fn(() => 'scheduled' as const)
    const on = terminalRoutes(deps({ ingest }))['POST /v1/cli/event']!
    expect(await on(qs(), body)).toEqual({ status: 200, body: { ok: true, action: 'scheduled' } })
    expect(ingest).toHaveBeenCalledWith(body)
  })

  it('schema:source / kind 只认枚举;session_id、cwd 必填;text 可省', () => {
    const s = REQUEST_SCHEMAS['POST /v1/cli/event']!
    expect(s.safeParse(body).success).toBe(true)
    expect(s.safeParse({ ...body, text: undefined }).success).toBe(true)
    expect(s.safeParse({ ...body, kind: 'prompt', automated: true }).success).toBe(true)
    expect(s.safeParse({ ...body, source: 'cursor' }).success).toBe(true)
    expect(s.safeParse({ ...body, source: 'gemini' }).success).toBe(false)
    expect(s.safeParse({ ...body, kind: 'idle' }).success).toBe(false)
    expect(s.safeParse({ ...body, session_id: '' }).success).toBe(false)
    expect(s.safeParse({ ...body, cwd: '' }).success).toBe(false)
    expect(s.safeParse({ ...body, text: 'x'.repeat(4001) }).success).toBe(false)
  })

  it('tier 是 trusted(hook 拿的是 FILE token)', () => {
    expect(minTierFor('POST /v1/cli/event')).toBe('trusted')
  })
})

describe('/v1/cli/permission(spec §6.3)', () => {
  const preq = { source: 'codex', session_id: 'abc123', cwd: '/w/p', tool_name: 'Bash', summary: 'rm -rf ./tmp' }
  it('POST → relay.open;GET 不带 wait → status;带 wait → wait(封顶 25s)', async () => {
    const open = vi.fn(async () => ({ status: 'pending' as const, hash: 'k3x9z' }))
    const status = vi.fn(() => 'pending' as const)
    const wait = vi.fn(async () => 'allow' as const)
    const on = terminalRoutes(deps(undefined, { open, status, wait }))
    expect(await on['POST /v1/cli/permission']!(qs(), preq)).toEqual({ status: 200, body: { status: 'pending', hash: 'k3x9z' } })
    expect(open).toHaveBeenCalledWith(preq)
    expect(await on['GET /v1/cli/permission']!(new URLSearchParams({ hash: 'k3x9z' }), undefined)).toEqual({ status: 200, body: { hash: 'k3x9z', status: 'pending' } })
    expect(await on['GET /v1/cli/permission']!(new URLSearchParams({ hash: 'k3x9z', wait_ms: '99999' }), undefined)).toEqual({ status: 200, body: { hash: 'k3x9z', status: 'allow' } })
    expect(wait).toHaveBeenCalledWith('k3x9z', CLI_PERMISSION_POLL_CAP_MS)
  })
  it('schema + tier', () => {
    const s = REQUEST_SCHEMAS['POST /v1/cli/permission']!
    expect(s.safeParse(preq).success).toBe(true)
    expect(s.safeParse({ ...preq, tool_name: '' }).success).toBe(false)
    const g = REQUEST_SCHEMAS['GET /v1/cli/permission']!
    expect(g.safeParse({ hash: 'k3x9z', wait_ms: '20000' }).success).toBe(true)
    expect(g.safeParse({}).success).toBe(false)
    expect(minTierFor('POST /v1/cli/permission')).toBe('trusted')
    expect(minTierFor('GET /v1/cli/permission')).toBe('trusted')
  })
})

describe('GET /v1/cli/sessions(终端会话登记处,v76)', () => {
  it('只有桌面列表和桌面 owner 详情附加程序信息', async () => {
    const row = { session_id: 'abc123' }
    const terminal = { bundle_id: 'com.microsoft.VSCode' }
    const terminalFocus = makeTerminalFocus({ platform: 'darwin', machine: '', run: vi.fn(),
      lookup: () => ({ machine: '', origin_agent: null, cwd: '/test', terminal_json: JSON.stringify(terminal) }) })
    const get = terminalRoutes({ ...deps({ list: () => [row] as never }), phoneSessions: () => [row], terminalFocus })['GET /v1/cli/sessions']!
    for (const query of [qs(), new URLSearchParams({ owner: '1' })]) {
      expect((await get(query, undefined, { origin: 'operator', tier: 'admin' })).body).toEqual({
        ok: true, sessions: [{ ...row, terminal, can_focus: true, host: { kind: 'editor', name: 'VS Code' } }],
      })
      expect((await get(query, undefined, { origin: 'device', tier: 'admin' })).body).toEqual({ ok: true, sessions: [row] })
    }
  })

  it('普通列表、owner 详情和小岛都保留可选的 host，也能读旧行', () => {
    const row = { session_id: 'abc123', code: 'abc123', source: 'codex', status: 'running', stale: false,
      project: 'test', machine: null, last_summary: null, last_event_at: 5, last_prompt_at: 4, created_at: 1, pending: null }
    const full = { ...row, cwd: '/test', origin_agent: null }
    for (const host of [undefined, { kind: 'app' }, { kind: 'editor', name: 'VS Code' }]) {
      const fields = host ? { host } : {}
      for (const base of [row, full]) {
        const list = { ok: true, sessions: [{ ...base, ...fields }] }
        expect(RESPONSE_SCHEMAS['GET /v1/cli/sessions']!.parse(list)).toEqual(list)
      }
      const topic = { cursor: 1, sessions: [{ ...full, ...fields }] }
      expect(RESPONSE_SCHEMAS['GET /v1/subscribe/terminal']!.parse(topic)).toEqual(topic)
    }
  })

  it('转给 hub.list(默认 100 条、不含已结束;ended=1 / limit 封顶 500)', async () => {
    const view = { session_id: 'abc123', code: 'abc123', status: 'waiting' }
    const list = vi.fn(() => [view] as never)
    const on = terminalRoutes(deps({ ingest: vi.fn(), list }))['GET /v1/cli/sessions']!
    expect(await on(qs(), undefined)).toEqual({ status: 200, body: { ok: true, sessions: [view] } })
    expect(list).toHaveBeenLastCalledWith({ includeEnded: false, limit: 100 })
    await on(new URLSearchParams({ ended: '1', limit: '9999' }), undefined)
    expect(list).toHaveBeenLastCalledWith({ includeEnded: true, limit: 500 })
  })
  it('admin 档(列出主人所有终端会话的路径与命令);query schema', () => {
    expect(minTierFor('GET /v1/cli/sessions')).toBe('admin')
    const s = REQUEST_SCHEMAS['GET /v1/cli/sessions']!
    expect(s.safeParse({}).success).toBe(true)
    expect(s.safeParse({ ended: '1', limit: '20' }).success).toBe(true)
    expect(s.safeParse({ ended: 'yes' }).success).toBe(false)
    expect(s.safeParse({ limit: '0' }).success).toBe(false)
  })
})

describe('GET /v1/subscribe/terminal(小岛订的终端会话主题,2026-12-14)', () => {
  const topicDeps = (wait: NonNullable<TerminalRoutesDeps['sessionTopic']>['wait']) => ({ ...deps(), sessionTopic: { wait } }) as TerminalRoutesDeps
  it('since / wait_ms 转给主题;wait_ms 封顶 25 秒;请求断了的 signal 一起带过去', async () => {
    const row = { session_id: 'abc123', status: 'waiting' }
    const wait = vi.fn(async () => ({ cursor: 42, sessions: [row] }))
    const on = terminalRoutes(topicDeps(wait))['GET /v1/subscribe/terminal']!
    expect(await on(qs(), undefined)).toEqual({ status: 200, body: { cursor: 42, sessions: [row] } })
    expect(wait).toHaveBeenLastCalledWith(null, 0, undefined)
    const signal = new AbortController().signal
    await on(new URLSearchParams({ since: '41', wait_ms: '999999' }), undefined, undefined, { signal } as never)
    expect(wait).toHaveBeenLastCalledWith(41, TERMINAL_TOPIC_WAIT_CAP_MS, signal)
    expect(TERMINAL_TOPIC_WAIT_CAP_MS).toBe(25_000)
  })
  it('since 不是数 ⇒ 400;读不出来(sessions 是 null)或没接线 ⇒ 503,不回空表', async () => {
    const wait = vi.fn(async () => ({ cursor: 7, sessions: null }))
    const on = terminalRoutes(topicDeps(wait))['GET /v1/subscribe/terminal']!
    expect((await on(new URLSearchParams({ since: 'abc' }), undefined)).status).toBe(400)
    expect(wait).not.toHaveBeenCalled()
    expect(await on(qs(), undefined)).toEqual({ status: 503, body: { error: 'unavailable' } })
    const unwired = terminalRoutes(deps())['GET /v1/subscribe/terminal']!
    expect(await unwired(qs(), undefined)).toEqual({ status: 503, body: { error: 'unavailable' } })
  })
  it('admin 档(行里有命令原文,和登记处列表同档);query / 响应 schema', () => {
    expect(minTierFor('GET /v1/subscribe/terminal')).toBe('admin')
    const q = REQUEST_SCHEMAS['GET /v1/subscribe/terminal']!
    expect(q.safeParse({}).success).toBe(true)
    expect(q.safeParse({ since: '12', wait_ms: '20000' }).success).toBe(true)
    expect(q.safeParse({ wait_ms: '-1' }).success).toBe(false)
    const r = RESPONSE_SCHEMAS['GET /v1/subscribe/terminal']!
    expect(r.safeParse({ cursor: 1, sessions: [] }).success).toBe(true)
    expect(r.safeParse({ cursor: 1, sessions: null }).success).toBe(false)
  })
})

describe('GET /v1/overseer/today(「今天」一眼看完,2026-10-14)', () => {
  it('{ ok, today };抛 → 503 unavailable;admin 档', async () => {
    const today = { generatedAt: 1, counts: { needsYou: 0, done: 0, running: 0, stuck: 0 } }
    const on = terminalRoutes({ overseerToday: () => today } as unknown as TerminalRoutesDeps)['GET /v1/overseer/today']!
    expect(await on(qs(), undefined)).toEqual({ status: 200, body: { ok: true, today } })
    const broken = terminalRoutes({ overseerToday: () => { throw new Error('db gone') } } as unknown as TerminalRoutesDeps)['GET /v1/overseer/today']!
    expect(await broken(qs(), undefined)).toEqual({ status: 503, body: { error: 'unavailable' } })
    expect(minTierFor('GET /v1/overseer/today')).toBe('admin')
  })
})

it('成功接上 hook 后扫一次，安装失败和卸载时不扫', async () => {
  const ok = { ok: true, results: [], status: [] }
  const bad = { ...ok, ok: false }
  const scanPresessions = vi.fn(async () => {})
  const install = vi.fn().mockReturnValueOnce(bad).mockReturnValueOnce(ok)
  const routes = terminalRoutes({ ...deps(), cliHooks: { install, uninstall: () => ok }, scanPresessions })
  const post = routes['POST /v1/cli/hooks/install']!
  expect((await post(qs(), { sources: ['claude'] })).body).toEqual(bad)
  await routes['POST /v1/cli/hooks/uninstall']!(qs(), { sources: ['claude'] })
  expect(scanPresessions).not.toHaveBeenCalled()
  expect((await post(qs(), { sources: ['claude'] })).body).toEqual(ok)
  expect(scanPresessions).toHaveBeenCalledTimes(1)
})

it('只有显式请求的桌面和设备列表包含没接上的会话', async () => {
  const list = vi.fn(() => [])
  const phoneSessions = vi.fn(() => [])
  const get = terminalRoutes({ ...deps({ list }), phoneSessions })['GET /v1/cli/sessions']!
  const query = new URLSearchParams({ unhooked: '1' })
  await get(query, undefined, { origin: 'operator', tier: 'admin' })
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ includeUnhooked: true }))
  await get(query, undefined, { origin: 'device', tier: 'admin' })
  expect(phoneSessions).toHaveBeenLastCalledWith(undefined, undefined, true)
  await get(qs(), undefined, { origin: 'device', tier: 'admin' })
  expect(phoneSessions).toHaveBeenLastCalledWith(undefined, undefined, false)
  await get(query, undefined, { origin: 'link', tier: 'admin' })
  expect(phoneSessions).toHaveBeenLastCalledWith(undefined, undefined, false)
})

it('a dropped poll does not withdraw the card (the hook may be retrying); only explicit abandonment from the file token does', async () => {
  const expire = vi.fn()
  const status = vi.fn(() => 'timeout' as const)
  const open = vi.fn(async () => ({ status: 'pending' as const, hash: 'abc12' }))
  const wait = vi.fn(async () => 'pending' as const)
  const routes = terminalRoutes(deps(undefined, { expire, open, status, wait } as never))
  const file = { origin: 'file', tier: 'trusted' } as never
  const controller = new AbortController()
  const ctx = { signal: controller.signal, onSent: vi.fn() }
  await routes['GET /v1/cli/permission']!(new URLSearchParams({ hash: 'abc12', wait_ms: '20000' }), undefined, file, ctx)
  controller.abort()
  const lost = new AbortController()
  lost.abort()
  await routes['POST /v1/cli/permission']!(qs(), {}, file, { signal: lost.signal, onSent: vi.fn() })
  expect(expire).not.toHaveBeenCalled()

  const query = new URLSearchParams({ hash: 'abc12', abandon: '1' })
  expect((await routes['GET /v1/cli/permission']!(query, undefined, { origin: 'operator', tier: 'admin' } as never)).status).toBe(403)
  expect(expire).not.toHaveBeenCalled()
  expect(await routes['GET /v1/cli/permission']!(query, undefined, file)).toEqual({ status: 200, body: { hash: 'abc12', status: 'timeout' } })
  expect(expire).toHaveBeenCalledExactlyOnceWith('abc12')
})
