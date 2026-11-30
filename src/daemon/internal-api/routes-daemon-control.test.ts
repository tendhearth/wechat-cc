import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeRoutes } from './routes'
import { loadAgentConfig, saveAgentConfig } from '../../lib/agent-config'

function routesWith(deps: unknown) {
  return makeRoutes({ deps: deps as never, getDelegate: () => null, maybePrefix: (_c, t) => t })
}

function stateDirWith(config: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'routes-model-'))
  saveAgentConfig(dir, { ...loadAgentConfig(dir), ...config } as never)
  return dir
}

// 「切到 opus 5」—— 主人在哪个对话里说,改的就得是那个对话所用 provider 的
// 模型。老路由只认全局默认 provider:在 /api 对话里说「换模型」,改的是
// claude 的字段,读回还理直气壮地说 ok。
describe('/v1/model — per-provider', () => {
  for(const explicit of [true,false])for(const model of ['Kimi-Code','DeepSeek','GLM-FLASH'])it(`accepts digit-free OpenAI gateway model ${model} (explicit=${explicit})`,async()=>{
    const dir=stateDirWith({provider:explicit?'claude':'openai',openaiModel:'old-1'})
    try{
      const routes=routesWith({stateDir:dir})
      const res=await routes['POST /v1/model']!(new URLSearchParams(),{model,...(explicit?{provider:'openai'}:{})})
      expect(res.status).toBe(200);expect(loadAgentConfig(dir).openaiModel).toBe(model)
    }finally{rmSync(dir,{recursive:true,force:true})}
  })
  it('still rejects whitespace inside an OpenAI model id',async()=>{
    const dir=stateDirWith({provider:'openai',openaiModel:'old-1'})
    try{const routes=routesWith({stateDir:dir});expect((await routes['POST /v1/model']!(new URLSearchParams(),{model:'Kimi Code'})).status).toBe(400);expect(loadAgentConfig(dir).openaiModel).toBe('old-1')}finally{rmSync(dir,{recursive:true,force:true})}
  })
  it('GET ?provider= reports THAT provider\'s model, not the global default\'s', async () => {
    const dir = stateDirWith({ provider: 'claude', model: 'claude-opus-4-8', openaiModel: 'DeepSeek', agyModel: 'gemini-3.7-flash-high' })
    try {
      const r = routesWith({ stateDir: dir })
      expect((await r['GET /v1/model']!(new URLSearchParams(), undefined)).body).toEqual({ provider: 'claude', model: 'claude-opus-4-8' })
      expect((await r['GET /v1/model']!(new URLSearchParams('provider=openai'), undefined)).body).toEqual({ provider: 'openai', model: 'DeepSeek' })
      expect((await r['GET /v1/model']!(new URLSearchParams('provider=agy'), undefined)).body).toEqual({ provider: 'agy', model: 'gemini-3.7-flash-high' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('POST with provider writes that provider\'s own field and leaves the global default untouched', async () => {
    const dir = stateDirWith({ provider: 'claude', model: 'claude-opus-4-8', openaiModel: 'DeepSeek' })
    try {
      const r = routesWith({ stateDir: dir })
      const res = await r['POST /v1/model']!(new URLSearchParams(), { model: 'Qwen3.8-Instruct', provider: 'openai' })
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ ok: true, provider: 'openai', model: 'Qwen3.8-Instruct' })
      const cfg = loadAgentConfig(dir)
      expect(cfg.openaiModel).toBe('Qwen3.8-Instruct')
      expect(cfg.model).toBe('claude-opus-4-8')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  // 10-21:默认执行者是 agy 时,不带 provider 的读写落在 `model` 上 —— agy 根本不读它,读回来却说成功(说假话)。
  it('default provider agy: POST without provider writes agyModel, and GET reads back exactly what agy will use', async () => {
    const dir = stateDirWith({ provider: 'agy', agyModel: 'gemini-3.7-flash-high', model: 'claude-opus-4-8' })
    try {
      const r = routesWith({ stateDir: dir })
      expect((await r['GET /v1/model']!(new URLSearchParams(), undefined)).body).toEqual({ provider: 'agy', model: 'gemini-3.7-flash-high' })
      const res = await r['POST /v1/model']!(new URLSearchParams(), { model: 'gemini-3.8-pro' })
      expect(res.body).toMatchObject({ ok: true, provider: 'agy', model: 'gemini-3.8-pro' })
      const cfg = loadAgentConfig(dir)
      expect(cfg.agyModel).toBe('gemini-3.8-pro')
      expect(cfg.model).toBe('claude-opus-4-8')
      expect((await r['GET /v1/model']!(new URLSearchParams(), undefined)).body).toEqual({ provider: 'agy', model: 'gemini-3.8-pro' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('POST without provider keeps the legacy behavior (global default provider)', async () => {
    const dir = stateDirWith({ provider: 'claude', model: 'claude-opus-4-8' })
    try {
      const r = routesWith({ stateDir: dir })
      const res = await r['POST /v1/model']!(new URLSearchParams(), { model: 'claude-opus-5' })
      expect(res.body).toMatchObject({ ok: true, provider: 'claude', model: 'claude-opus-5' })
      expect(loadAgentConfig(dir).model).toBe('claude-opus-5')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  // 主人说「切到 opus5」,期待的是**下一句**就跑在 opus5 上。但 session 缓存键
  // 是 (provider, alias, chat),老 session 不释放就一直用旧模型 —— 「改了但
  // 没生效」比「没改」更糟。写完顺手把该 provider 的活 session 全放掉。
  it('POST releases every live session of that provider so the next turn respawns on the new model', async () => {
    const dir = stateDirWith({ provider: 'claude', model: 'claude-opus-4-8' })
    try {
      const released: unknown[] = []
      const sessions = [
        { alias: '_default', providerId: 'claude', chatId: 'A', lastUsedAt: 0 },
        { alias: '_default', providerId: 'claude', chatId: 'B', lastUsedAt: 0 },
        { alias: '_default', providerId: 'agy', chatId: 'C', lastUsedAt: 0 },
      ]
      const r = routesWith({
        stateDir: dir,
        listSessions: () => sessions,
        releaseSession: vi.fn(async (k: unknown) => { released.push(k) }),
      })
      const res = await r['POST /v1/model']!(new URLSearchParams(), { model: 'claude-opus-5', provider: 'claude' })
      expect(res.body).toMatchObject({ ok: true, released: 2 })
      expect(released).toEqual([
        { alias: '_default', providerId: 'claude', chatId: 'A' },
        { alias: '_default', providerId: 'claude', chatId: 'B' },
      ])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  // 光放掉活 session 不够:下一次 spawn 会 resume 回存档里的会话,而续接的会话
  // 沿用它开张时的模型(ACP session/load 不带模型)⇒ 换模型在续接的对话上是空操作。
  it('POST also drops that provider\'s resume rows so the next spawn cold-starts and pins the new model', async () => {
    const dir = stateDirWith({ provider: 'cursor', cursorModel: 'composer-1' })
    try {
      const forgetProviderSessions = vi.fn(() => 3)
      const r = routesWith({ stateDir: dir, listSessions: () => [], releaseSession: vi.fn(async () => {}), forgetProviderSessions })
      const res = await r['POST /v1/model']!(new URLSearchParams(), { model: 'composer-2', provider: 'cursor' })
      expect(forgetProviderSessions).toHaveBeenCalledWith('cursor')
      expect(res.body).toMatchObject({ ok: true, provider: 'cursor', forgotten: 3 })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('a throwing / unwired resume-archive dropper never fails the model switch', async () => {
    const dir = stateDirWith({ provider: 'claude', model: 'claude-opus-4-8' })
    try {
      const r = routesWith({ stateDir: dir, forgetProviderSessions: () => { throw new Error('db gone') } })
      const res = await r['POST /v1/model']!(new URLSearchParams(), { model: 'claude-opus-5', provider: 'claude' })
      expect(res.body).toMatchObject({ ok: true, forgotten: 0 })
      const unwired = routesWith({ stateDir: dir })
      expect((await unwired['POST /v1/model']!(new URLSearchParams(), { model: 'claude-opus-5', provider: 'claude' })).body).toMatchObject({ ok: true, forgotten: 0 })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('still rejects bare family aliases (no digit) — `opus` would 404 every turn', async () => {
    const dir = stateDirWith({ provider: 'claude', model: 'claude-opus-4-8' })
    try {
      const r = routesWith({ stateDir: dir })
      const res = await r['POST /v1/model']!(new URLSearchParams(), { model: 'opus', provider: 'claude' })
      expect(res.status).toBe(400)
      expect(loadAgentConfig(dir).model).toBe('claude-opus-4-8')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('rejects an unknown provider id instead of silently writing `model`', async () => {
    const dir = stateDirWith({ provider: 'claude', model: 'claude-opus-4-8' })
    try {
      const r = routesWith({ stateDir: dir })
      const res = await r['POST /v1/model']!(new URLSearchParams(), { model: 'x-1', provider: 'bogus' })
      expect(res.status).toBe(400)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('POST /v1/conversation/set-mode — provider_switch path', () => {
  it('forwards solo+model to the coordinator and stays silent when quiet=true', async () => {
    const setMode = vi.fn()
    const sendReply = vi.fn(async () => ({}))
    const r = routesWith({ conversation: { setMode }, ilink: { sendReply } })
    const res = await r['POST /v1/conversation/set-mode']!(new URLSearchParams(), { chatId: 'c1', mode: { kind: 'solo', provider: 'openai', model: 'DeepSeek' }, quiet: true })
    expect(res.status).toBe(200)
    expect(setMode).toHaveBeenCalledWith('c1', { kind: 'solo', provider: 'openai', model: 'DeepSeek' })
    expect(sendReply).not.toHaveBeenCalled()
  })
  it('still sends the console-style confirmation when not quiet', async () => {
    const sendReply = vi.fn(async () => ({}))
    const r = routesWith({ conversation: { setMode: vi.fn() }, ilink: { sendReply } })
    await r['POST /v1/conversation/set-mode']!(new URLSearchParams(), { chatId: 'c1', mode: { kind: 'solo', provider: 'claude' } })
    expect(sendReply).toHaveBeenCalledTimes(1)
  })
  // 3c Policy 第 2 步(稿 §6):切到「问不了就放行」的那几家(codex / agy),回执带一句 notice 让 agent 原话转告;
  // 控制台那条直接接在后面。claude 这类逐条问的不带。
  it.each(['codex', 'agy'])('switching to %s carries the "it will not ask you" notice, in the receipt and the console line', async (provider) => {
    const sendReply = vi.fn(async () => ({}))
    const r = routesWith({ conversation: { setMode: vi.fn() }, ilink: { sendReply } })
    const quiet = await r['POST /v1/conversation/set-mode']!(new URLSearchParams(), { chatId: 'c1', mode: { kind: 'solo', provider }, quiet: true })
    expect(quiet.body).toEqual({ ok: true, notice: '提醒:它不会逐条问你,删东西也不会。' })
    await r['POST /v1/conversation/set-mode']!(new URLSearchParams(), { chatId: 'c1', mode: { kind: 'solo', provider } })
    expect((sendReply.mock.calls[0] as unknown[])[1]).toContain('提醒:它不会逐条问你')
  })
  it('a per-tool executor gets no notice', async () => {
    const r = routesWith({ conversation: { setMode: vi.fn() } })
    const res = await r['POST /v1/conversation/set-mode']!(new URLSearchParams(), { chatId: 'c1', mode: { kind: 'solo', provider: 'claude' }, quiet: true })
    expect(res.body).toEqual({ ok: true })
  })
  it('surfaces the coordinator\'s unknown-provider rejection as 400', async () => {
    const r = routesWith({ conversation: { setMode: () => { throw new Error('unknown provider: bogus') } } })
    const res = await r['POST /v1/conversation/set-mode']!(new URLSearchParams(), { chatId: 'c1', mode: { kind: 'solo', provider: 'bogus' }, quiet: true })
    expect(res.status).toBe(400)
  })
})

describe('POST /v1/selftest/converse', () => {
  it('503s until bootstrap wires selftestConverse', async () => {
    const r = routesWith({})
    const res = await r['POST /v1/selftest/converse']!(new URLSearchParams(), { providerId: 'claude', text: 'ping' })
    expect(res.status).toBe(503)
    expect(res.body).toEqual({ error: 'selftest_not_wired' })
  })

  it('400s on a malformed providerId', async () => {
    const r = routesWith({ selftestConverse: vi.fn() })
    const res = await r['POST /v1/selftest/converse']!(new URLSearchParams(), { providerId: 'Claude!', text: 'ping' })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'invalid_request' })
  })

  it('400s on empty text', async () => {
    const r = routesWith({ selftestConverse: vi.fn() })
    const res = await r['POST /v1/selftest/converse']!(new URLSearchParams(), { providerId: 'claude', text: '' })
    expect(res.status).toBe(400)
  })

  it('400s on text over 4000 chars', async () => {
    const r = routesWith({ selftestConverse: vi.fn() })
    const res = await r['POST /v1/selftest/converse']!(new URLSearchParams(), { providerId: 'claude', text: 'x'.repeat(4001) })
    expect(res.status).toBe(400)
  })

  it('400s on a resumeSessionId over 500 chars', async () => {
    const r = routesWith({ selftestConverse: vi.fn() })
    const res = await r['POST /v1/selftest/converse']!(new URLSearchParams(), { providerId: 'claude', text: 'ping', resumeSessionId: 'x'.repeat(501) })
    expect(res.status).toBe(400)
  })

  it('passes through a 200 result verbatim, forwarding providerId/text/resumeSessionId', async () => {
    const fakeResult = { ok: true, providerId: 'claude', sessionId: 's1', texts: ['pong 42'], toolCalls: ['wechat/ping'], durationMs: 12 }
    const selftestConverse = vi.fn(async () => fakeResult)
    const r = routesWith({ selftestConverse })
    const res = await r['POST /v1/selftest/converse']!(new URLSearchParams(), { providerId: 'claude', text: 'ping', resumeSessionId: 'old' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual(fakeResult)
    expect(selftestConverse).toHaveBeenCalledWith({ providerId: 'claude', text: 'ping', resumeSessionId: 'old' })
  })

  it('passes through an ok:false result as a normal 200 (the failure lives in the body)', async () => {
    const fakeResult = { ok: false, providerId: 'claude', sessionId: null, texts: [], toolCalls: [], error: 'unavailable_provider', durationMs: 1 }
    const r = routesWith({ selftestConverse: vi.fn(async () => fakeResult) })
    const res = await r['POST /v1/selftest/converse']!(new URLSearchParams(), { providerId: 'claude', text: 'ping' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual(fakeResult)
  })

  // main.ts wires the `selftestConverse` FIELD unconditionally (same
  // thunk-over-bootRef posture as every other field in this file) — the
  // HTTP port opens before bootRef is assigned, so the thunk itself
  // resolves `null` in that pre-bootstrap window rather than being absent.
  // The route must still 503 there, not silently 200 an empty/misleading
  // result.
  it('503s when selftestConverse resolves null (pre-bootstrap window, field present but not ready)', async () => {
    const selftestConverse = vi.fn(async () => null)
    const r = routesWith({ selftestConverse })
    const res = await r['POST /v1/selftest/converse']!(new URLSearchParams(), { providerId: 'claude', text: 'ping' })
    expect(res.status).toBe(503)
    expect(res.body).toEqual({ error: 'selftest_not_wired' })
    expect(selftestConverse).toHaveBeenCalledTimes(1)
  })
})

describe('POST /v1/cli/upgrade|rollback + /v1/health cli_upgrade(外部 CLI 自动升级,2026-10-04)', () => {
  const status = { enabled: true, check_hour: 4, active: null, clis: [{ id: 'codex', label: 'Codex', installed: '0.160.0' }] }
  const fakeUpgrader = () => ({
    check: vi.fn(async () => ({})),
    upgrade: vi.fn(async () => ({ ok: true, result: 'upgraded', from: '0.153.4', to: '0.160.0' })),
    rollback: vi.fn(async () => ({ ok: true, result: 'rolled_back', from: '0.160.0', to: '0.153.4' })),
    status: vi.fn(() => status),
  })

  it('503 until main wires the engine; 400 on an unknown CLI name', async () => {
    expect((await routesWith({})['POST /v1/cli/upgrade']!(new URLSearchParams(), { name: 'codex' })).status).toBe(503)
    const r = routesWith({ cliUpgrade: fakeUpgrader() })
    expect((await r['POST /v1/cli/upgrade']!(new URLSearchParams(), { name: 'openai' })).status).toBe(400)
    expect((await r['POST /v1/cli/rollback']!(new URLSearchParams(), { name: 'bogus' })).status).toBe(400)
  })

  it('manual upgrade checks latest first, then upgrades with source=manual; rollback delegates', async () => {
    const u = fakeUpgrader()
    const r = routesWith({ cliUpgrade: u })
    const res = await r['POST /v1/cli/upgrade']!(new URLSearchParams(), { name: 'codex', force: true })
    expect(res.status).toBe(200)
    expect(u.check).toHaveBeenCalledWith('codex', 'manual')
    expect(u.upgrade).toHaveBeenCalledWith('codex', { source: 'manual', force: true })
    expect(res.body).toMatchObject({ outcome: { result: 'upgraded' }, status: { id: 'codex' } })
    const rb = await r['POST /v1/cli/rollback']!(new URLSearchParams(), { name: 'codex' })
    expect(rb.body).toMatchObject({ outcome: { result: 'rolled_back' } })
  })

  it('/v1/health carries the cli_upgrade block when wired, nothing when not', async () => {
    const withIt = await routesWith({ daemonPid: 1, stateDir: '/nonexistent', cliUpgrade: fakeUpgrader() })['GET /v1/health']!(new URLSearchParams(), undefined)
    expect((withIt.body as { cli_upgrade?: unknown }).cli_upgrade).toEqual(status)
    const without = await routesWith({ daemonPid: 1, stateDir: '/nonexistent' })['GET /v1/health']!(new URLSearchParams(), undefined)
    expect((without.body as { cli_upgrade?: unknown }).cli_upgrade).toBeUndefined()
  })
})

it('owner continuity: session UI hides internal companion aliases while preserving the safety lister',async()=>{
 const sessions=[{alias:'owner-project',providerId:'claude',chatId:'owner',lastUsedAt:1},{alias:'companion:uuid',providerId:'claude',chatId:'owner',lastUsedAt:2}]
 const routes=routesWith({stateDir:'/tmp/no-real-state',listSessions:()=>sessions,releaseSession:async()=>{}})
 const listed=await routes['GET /v1/sessions']!(new URLSearchParams(),undefined)
 expect((listed.body as any).sessions).toEqual([sessions[0]])
 const released=await routes['POST /v1/sessions/release']!(new URLSearchParams(),{alias:'none',providerId:'claude',chatId:'owner'})
 expect((released.body as any).sessions).toEqual([sessions[0]])
 expect(sessions).toHaveLength(2)
})

describe('desktop model settings', () => {
  const operator = { origin: 'operator', tier: 'admin' } as const
  const wechat = { origin: 'session', tier: 'admin' } as const
  const settings = new URLSearchParams('settings=1')
  const catalogQuery = new URLSearchParams('catalog=1')

  it.each([['claude', 'Claude Code'], ['codex', 'Codex']])('reads %s native options and tolerates an unavailable catalog', async (provider, cliLabel) => {
    const stateDir = stateDirWith({ provider, model: 'currently-1' })
    const catalog = { models: [{ id: 'fake-2', displayName: 'CLI Name', description: 'CLI description', reasoningEfforts: [] }], source: 'native' }
    const modelCatalog = vi.fn().mockResolvedValueOnce(catalog).mockRejectedValueOnce(new Error('offline'))
    const get = routesWith({ stateDir, modelCatalog })['GET /v1/model']!
    try {
      expect((await get(catalogQuery, undefined, wechat)).body).toEqual({ provider, model: 'currently-1' })
      expect(modelCatalog).not.toHaveBeenCalled()
      expect((await get(catalogQuery, undefined, operator)).body).toEqual({ provider, model: 'currently-1', cliLabel, catalog })
      expect(modelCatalog).toHaveBeenCalledExactlyOnceWith(provider)
      expect((await get(catalogQuery, undefined, operator)).body).toEqual({ provider, model: 'currently-1', cliLabel })
    } finally { rmSync(stateDir, { recursive: true, force: true }) }
  })

  it('saves a CLI selection, releases only its provider, and clears the pin for default', async () => {
    const stateDir = stateDirWith({ provider: 'claude', model: 'old-1' })
    const own = { providerId: 'claude', alias: '_default', chatId: 'owner' }
    const releaseSession = vi.fn(async () => {})
    const cancelProviderPreparations = vi.fn()
    const forgetProviderSessions = vi.fn(() => 1)
    const modelCatalog = vi.fn(async () => ({ source: 'native', models: [{ id: 'opus', displayName: 'CLI Opus', reasoningEfforts: [] }] }))
    const post = routesWith({ stateDir, releaseSession, forgetProviderSessions, cancelProviderPreparations, modelCatalog,
      listSessions: () => [own, { ...own, providerId: 'codex' }] })['POST /v1/model']!
    try {
      expect((await post(settings, { provider: 'claude', model: 'opus' }, wechat)).status).toBe(400)
      expect((await post(settings, { provider: 'claude', model: null }, wechat)).status).toBe(400)
      expect((await post(settings, { provider: 'codex', model: 'wrong-2' }, operator)).status).toBe(409)
      expect(loadAgentConfig(stateDir).model).toBe('old-1')
      expect((await post(settings, { provider: 'claude', model: 'opus' }, operator)).body)
        .toEqual({ ok: true, provider: 'claude', model: 'opus', released: 1, forgotten: 1 })
      expect(loadAgentConfig(stateDir).model).toBe('opus')
      expect(releaseSession).toHaveBeenCalledExactlyOnceWith(own)
      expect(cancelProviderPreparations).toHaveBeenCalledExactlyOnceWith('claude')
      expect(forgetProviderSessions).toHaveBeenCalledExactlyOnceWith('claude')
      expect((await post(settings, { provider: 'claude', model: null }, operator)).body)
        .toEqual({ ok: true, provider: 'claude', model: null, released: 1, forgotten: 1 })
      expect(loadAgentConfig(stateDir).model).toBeUndefined()
    } finally { rmSync(stateDir, { recursive: true, force: true }) }
  })
})
