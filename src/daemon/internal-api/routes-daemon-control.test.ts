import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeRoutes } from './routes'
import { activeModel, loadAgentConfig, modelForProvider, saveAgentConfig } from '../../lib/agent-config'
import { SessionManager } from '../../app/session-manager'
import { createProviderRegistry } from '../../app/provider-registry'
import { TIER_PROFILES } from '../../domain/user-tier'
import { makeSessionStore } from '../../adapters/store/session-store'
import { openTestDb } from '../../lib/db'
import type { Mode } from '../../domain/conversation'
import type { AgentEvent, SpawnContext } from '../../ports/agent-provider'

function routesWith(deps: Record<string, unknown>) {
  return makeRoutes({ deps: deps as never, getDelegate: () => null, maybePrefix: (_c, t) => t })
}

function modelManager(stateDir: string) {
  const db = openTestDb()
  const store = makeSessionStore(db)
  const registry = createProviderRegistry()
  const manager = new SessionManager({
    registry, sessionStore: store, maxConcurrent: 10, idleEvictMs: 60_000,
    currentModelFor: provider => modelForProvider(loadAgentConfig(stateDir), provider),
  })
  return { db, store, registry, manager, changeModel: manager.changeModel.bind(manager) }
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
      expect(activeModel(cfg)).toBe('claude-opus-4-8')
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
      expect(loadAgentConfig(dir).claudeModel).toBe('claude-opus-5')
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
      const { db, manager, changeModel } = modelManager(dir)
      try {
        vi.spyOn(manager, 'list').mockReturnValue(sessions.map(s => ({ ...s, path: dir })))
        vi.spyOn(manager, 'release').mockImplementation(async ({ alias, providerId, chatId }) => { released.push({ alias, providerId, chatId }) })
        const r = routesWith({ stateDir: dir, changeModel })
        const res = await r['POST /v1/model']!(new URLSearchParams(), { model: 'claude-opus-5', provider: 'claude' })
        expect(res.body).toMatchObject({ ok: true, released: 2 })
        expect(released).toEqual([
          { alias: '_default', providerId: 'claude', chatId: 'A' },
          { alias: '_default', providerId: 'claude', chatId: 'B' },
        ])
      } finally { db.close() }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  // 光放掉活 session 不够:下一次 spawn 会 resume 回存档里的会话,而续接的会话
  // 沿用它开张时的模型(ACP session/load 不带模型)⇒ 换模型在续接的对话上是空操作。
  it('POST also drops that provider\'s resume rows so the next spawn cold-starts and pins the new model', async () => {
    const dir = stateDirWith({ provider: 'cursor', cursorModel: 'composer-1' })
    try {
      const { db, store, changeModel } = modelManager(dir)
      try {
        const forgetProviderSessions = vi.spyOn(store, 'deleteProvider').mockReturnValue(3)
        const r = routesWith({ stateDir: dir, changeModel })
        const res = await r['POST /v1/model']!(new URLSearchParams(), { model: 'composer-2', provider: 'cursor' })
        expect(forgetProviderSessions).toHaveBeenCalledWith('cursor')
        expect(res.body).toMatchObject({ ok: true, provider: 'cursor', forgotten: 3 })
      } finally { db.close() }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('fails an idle switch when clearing resume records fails, keeps the previous spawn model, and retries', async () => {
    const dir = stateDirWith({ provider: 'claude', model: 'claude-opus-4-8' })
    const { db, store, manager, registry, changeModel } = modelManager(dir)
    const post = routesWith({ stateDir: dir, changeModel })['POST /v1/model']!
    const key = { alias: '_default', providerId: 'claude', chatId: 'owner' }
    const spawn = vi.fn(async (_project: unknown, _ctx: SpawnContext) => ({
      async *dispatch(): AsyncGenerator<AgentEvent> {},
      close: async () => {},
    }))
    registry.register('claude', { spawn }, { displayName: 'Claude', canResume: () => true })
    const input = { model: 'claude-opus-5', provider: 'claude' }
    try {
      store.set({ alias: key.alias, provider: key.providerId, chatId: key.chatId, sessionId: 'old-session' })
      vi.spyOn(store, 'deleteProvider').mockImplementationOnce(() => { throw new Error('db gone') })
      expect(await post(new URLSearchParams(), input)).toEqual({ status: 503, body: { error: 'model_resume_clear_failed' } })
      expect(activeModel(loadAgentConfig(dir))).toBe('claude-opus-4-8')
      const acquire = () => manager.acquire({ ...key, path: dir, tierProfile: TIER_PROFILES.admin, permissionMode: 'strict' })
      await acquire()
      expect(spawn.mock.lastCall?.[1]).toMatchObject({ model: 'claude-opus-4-8', resumeSessionId: 'old-session' })
      expect((await post(new URLSearchParams(), input)).body).toMatchObject({ ok: true, forgotten: 1, released: 1 })
      await acquire()
      expect(spawn.mock.lastCall?.[1]).toMatchObject({ model: 'claude-opus-5' })
      expect(spawn.mock.lastCall?.[1]).not.toHaveProperty('resumeSessionId')
    } finally { await manager.shutdown(); db.close(); rmSync(dir, { recursive: true, force: true }) }
  })

  it('writes both WeChat model_set pins independently and migrates the old shared field', async () => {
    const dir = stateDirWith({ provider: 'claude', model: 'legacy-1' })
    const { db, changeModel } = modelManager(dir)
    try {
      const routes = routesWith({ stateDir: dir, changeModel })
      const post = routes['POST /v1/model']!
      expect((await post(new URLSearchParams(), { provider: 'codex', model: 'codex-2' })).status).toBe(200)
      expect(loadAgentConfig(dir)).toMatchObject({ provider: 'claude', claudeModel: 'legacy-1', codexModel: 'codex-2' })
      expect((await post(new URLSearchParams(), { provider: 'claude', model: 'claude-3' })).status).toBe(200)
      expect(loadAgentConfig(dir)).toMatchObject({ provider: 'claude', claudeModel: 'claude-3', codexModel: 'codex-2' })
      expect(loadAgentConfig(dir)).not.toHaveProperty('model')
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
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
    vi.stubEnv('CODEX_MODEL', undefined)
    const modelCatalog = vi.fn().mockResolvedValueOnce(catalog).mockRejectedValueOnce(new Error('offline'))
    const get = routesWith({ stateDir, modelCatalog })['GET /v1/model']!
    try {
      expect((await get(catalogQuery, undefined, wechat)).body).toEqual({ provider, model: 'currently-1' })
      expect(modelCatalog).not.toHaveBeenCalled()
      expect((await get(catalogQuery, undefined, operator)).body).toEqual({ provider, model: 'currently-1', cliLabel, catalog })
      expect(modelCatalog).toHaveBeenCalledExactlyOnceWith(provider)
      expect((await get(catalogQuery, undefined, operator)).body).toEqual({ provider, model: 'currently-1', cliLabel })
    } finally { vi.unstubAllEnvs(); rmSync(stateDir, { recursive: true, force: true }) }
  })

  it('edits a connected provider independently and accepts manual IDs only for providers without discovery', async () => {
    const stateDir = stateDirWith({ provider: 'codex', codexModel: 'codex-1', agyModel: 'carbon-1', openaiModel: 'api/old' })
    const modelCatalog = vi.fn(async (provider: string) => {
      if (provider === 'claude') throw new Error('offline')
      return provider === 'agy' ? { source: 'native' as const, models: [{ id: 'hydrogen-2', displayName: 'Hydrogen', reasoningEfforts: [] }] } : undefined
    })
    const routes = routesWith({ stateDir, modelCatalog, llmRegistered: () => ['codex', 'agy', 'openai', 'claude', 'custom-acp'],
      manualModelSetting: (provider: string) => provider === 'openai' })
    const get = routes['GET /v1/model']!
    const post = routes['POST /v1/model']!
    const save = (provider: string, model: string) => post(settings, { scope: 'provider', provider, model }, operator)
    try {
      expect((await get(new URLSearchParams('catalog=1&provider=openai'), undefined, operator)).body).toMatchObject({
        provider: 'openai', model: 'api/old', providers: ['codex', 'agy', 'openai', 'claude'], manual: true,
      })
      expect((await save('agy', 'invalid-3')).status).toBe(400)
      expect((await save('agy', 'hydrogen-2')).status).toBe(200)
      expect((await save('openai', 'org/model')).status).toBe(200)
      expect((await save('openai', 'two words')).status).toBe(400)
      expect((await save('claude', 'unlisted-4')).status).toBe(503)
      expect((await save('gemini', 'offline-5')).status).toBe(409)
      expect(loadAgentConfig(stateDir)).toMatchObject({ provider: 'codex', codexModel: 'codex-1', agyModel: 'hydrogen-2', openaiModel: 'org/model' })
    } finally { rmSync(stateDir, { recursive: true, force: true }) }
  })

  it('自定义网关:列得出模型就给菜单,列不出才手写', async () => {
    const stateDir = stateDirWith({ provider: 'codex', openaiModel: 'api/old' })
    let offline = false
    const modelCatalog = vi.fn(async () => { if (offline) throw new Error('offline'); return { source: 'native' as const, models: [{ id: 'Qwen3.8', displayName: 'Qwen3.8', reasoningEfforts: [] }] } })
    const routes = routesWith({ stateDir, modelCatalog, llmRegistered: () => ['codex', 'openai'], manualModelSetting: () => 'fallback' })
    const read = async (extra = '') => (await routes['GET /v1/model']!(new URLSearchParams(`catalog=1&provider=openai${extra}`), undefined, operator)).body
    try {
      expect(await read()).toMatchObject({ catalog: { models: [{ id: 'Qwen3.8' }] } })
      expect(await read()).not.toHaveProperty('manual')
      expect(await read('&status=1')).not.toHaveProperty('manual')
      offline = true
      expect(await read()).toMatchObject({ manual: true })
      expect((await routes['POST /v1/model']!(settings, { scope: 'provider', provider: 'openai', model: 'typed/one' }, operator)).status).toBe(200)
    } finally { rmSync(stateDir, { recursive: true, force: true }) }
  })

  it('saves a CLI selection, releases only its provider, and clears the pin for default', async () => {
    const stateDir = stateDirWith({ provider: 'claude', model: 'old-1' })
    const own = { providerId: 'claude', alias: '_default', chatId: 'owner' }
    const { manager, store, db, changeModel } = modelManager(stateDir)
    const releaseSession = vi.spyOn(manager, 'release').mockResolvedValue(undefined)
    const forgetProviderSessions = vi.spyOn(store, 'deleteProvider').mockReturnValue(1)
    vi.spyOn(manager, 'list').mockReturnValue([own, { ...own, providerId: 'codex' }].map(s => ({ ...s, path: stateDir, lastUsedAt: 0 })))
    const modelCatalog = vi.fn(async () => ({ source: 'native', models: [{ id: 'opus', displayName: 'CLI Opus', reasoningEfforts: [] }] }))
    const post = routesWith({ stateDir, changeModel, modelCatalog })['POST /v1/model']!
    try {
      expect((await post(settings, { provider: 'claude', model: 'opus' }, wechat)).status).toBe(400)
      expect((await post(settings, { provider: 'claude', model: null }, wechat)).status).toBe(400)
      expect((await post(settings, { provider: 'codex', model: 'wrong-2' }, operator)).status).toBe(409)
      expect(loadAgentConfig(stateDir).model).toBe('old-1')
      expect((await post(settings, { provider: 'claude', model: 'opus' }, operator)).body)
        .toEqual({ ok: true, provider: 'claude', model: 'opus', released: 1, forgotten: 1 })
      expect(loadAgentConfig(stateDir).claudeModel).toBe('opus')
      expect(releaseSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(own))
      expect(forgetProviderSessions).toHaveBeenCalledExactlyOnceWith('claude')
      expect((await post(settings, { provider: 'claude', model: null }, operator)).body)
        .toEqual({ ok: true, provider: 'claude', model: null, released: 1, forgotten: 1 })
      expect(activeModel(loadAgentConfig(stateDir))).toBeUndefined()
    } finally { db.close(); rmSync(stateDir, { recursive: true, force: true }) }
  })
})

it.each([false, true])('saves immediately but finishes at the approval and result boundary (resume failure=%s)', async fail => {
  const stateDir = stateDirWith({ provider: 'claude', model: 'old-1' })
  const { db, manager, store, registry, changeModel } = modelManager(stateDir)
  const approval = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  const close = vi.fn(async () => {})
  const spawn = vi.fn(async (_project: unknown, _ctx: SpawnContext) => ({
    async *dispatch(): AsyncGenerator<AgentEvent> {
      waiting.resolve()
      await approval.promise
      yield { kind: 'text', text: 'this turn continued' }
      yield { kind: 'result', sessionId: 'late-old-session', numTurns: 1, durationMs: 1 }
    },
    close,
  }))
  registry.register('claude', { spawn }, { displayName: 'Claude', canResume: () => true })
  const key = { alias: '_default', providerId: 'claude', chatId: 'owner' }
  const row = { alias: key.alias, provider: key.providerId, chatId: key.chatId }
  const acquire = () => manager.acquire({ ...key, path: stateDir, tierProfile: TIER_PROFILES.admin, permissionMode: 'strict' })
  const forget = vi.spyOn(store, 'deleteProvider')
  if (fail) forget.mockImplementationOnce(() => { throw new Error('resume unavailable') })
  const modelCatalog = vi.fn(async () => ({ source: 'native', models: [{ id: 'new-2', displayName: 'New', reasoningEfforts: [] }] }))
  const routes = routesWith({ stateDir, changeModel, modelCatalog })
  const operator = { origin: 'operator', tier: 'admin' } as const
  const get = () => routes['GET /v1/model']!(new URLSearchParams('catalog=1&status=1'), undefined, operator)
  const post = () => routes['POST /v1/model']!(new URLSearchParams('settings=1'), { provider: 'claude', model: 'new-2' }, operator)
  let received = ''
  const first = manager.runModelTurn(['claude'], key.chatId, async () => {
    for await (const event of (await acquire()).dispatch('hello')) {
      if (event.kind === 'text') received += event.text
    }
  })
  try {
    store.set({ ...row, sessionId: 'old-session' })
    await waiting.promise
    expect(manager.isInFlight(key)).toBe(true)
    expect((await post()).body).toMatchObject({ ok: true, pending: true, model: 'new-2' })
    expect(activeModel(loadAgentConfig(stateDir))).toBe('new-2')
    expect((await get()).body).toMatchObject({ change: { pending: true } })
    expect(modelCatalog).toHaveBeenCalledTimes(1)
    expect(store.get(row)?.session_id).toBe('old-session')
    expect(close).not.toHaveBeenCalled()
    expect(forget).not.toHaveBeenCalled()
    const next = vi.fn(acquire)
    const queued = manager.runModelTurn(['claude'], key.chatId, next)
    expect(next).not.toHaveBeenCalled()
    approval.resolve()
    await first
    await queued
    expect(received).toBe('this turn continued')
    expect(forget).toHaveBeenCalledExactlyOnceWith('claude')
    if (fail) {
      expect((await get()).body).toMatchObject({ model: 'old-1', change: { error: 'model_resume_clear_failed' } })
      expect(close).not.toHaveBeenCalled()
      expect(store.get(row)?.session_id).toBe('late-old-session')
      expect((await post()).body).toMatchObject({ ok: true, forgotten: 1, released: 1 })
      await acquire()
    } else {
      expect((await get()).body).not.toHaveProperty('change')
      expect(close).toHaveBeenCalledTimes(1)
    }
    expect(spawn.mock.lastCall?.[1]).toMatchObject({ model: 'new-2' })
    expect(spawn.mock.lastCall?.[1]).not.toHaveProperty('resumeSessionId')
    expect(store.get(row)).toBeNull()
  } finally {
    approval.resolve()
    await first
    await manager.shutdown()
    db.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

it('edits and clears the owner Codex pin separately from the default Claude and other Codex conversations', async () => {
  const stateDir = stateDirWith({ provider: 'claude', model: 'claude-1', codexModel: 'codex-2' })
  const { db, store, changeModel } = modelManager(stateDir)
  let mode: Mode = { kind: 'solo', provider: 'codex', model: 'owner-3' }
  let chatId = 'owner'
  const modelCatalog = vi.fn(async () => ({ source: 'native', models: ['owner-4', 'claude-5'].map(id => ({ id, displayName: id, reasoningEfforts: [] })) }))
  const routes = routesWith({ stateDir, changeModel, modelCatalog,
    ownerModelSettings: () => ({ provider: 'codex', chatId, mode }),
    setOwnerModel: (_chat: string, updated: Mode) => { mode = updated },
  })
  const operator = { origin: 'operator', tier: 'admin' } as const
  const settings = new URLSearchParams('settings=1')
  const body = { provider: 'codex', chatId, scope: 'conversation' }
  const post = routes['POST /v1/model']!
  try {
    store.set({ alias: 'p', provider: 'codex', chatId: 'owner', sessionId: 'owner-old' })
    store.set({ alias: 'p', provider: 'codex', chatId: 'other', sessionId: 'other-old' })
    const owner = await routes['GET /v1/model']!(new URLSearchParams('catalog=1&scope=owner'), undefined, operator)
    expect(owner.body).toMatchObject({ provider: 'codex', scope: 'conversation', model: 'owner-3', providerModel: 'codex-2' })
    expect(modelCatalog).toHaveBeenCalledExactlyOnceWith('codex')
    expect((await post(settings, { provider: 'claude', model: 'claude-5' }, operator)).status).toBe(200)
    expect(mode).toMatchObject({ model: 'owner-3' })
    expect((await post(settings, { ...body, model: 'owner-4' }, operator)).body).toMatchObject({ ok: true, forgotten: 1 })
    expect(mode).toMatchObject({ model: 'owner-4' })
    expect(store.get({ alias: 'p', provider: 'codex', chatId: 'other' })?.session_id).toBe('other-old')
    expect((await post(settings, { ...body, model: null }, operator)).status).toBe(200)
    expect(mode).toEqual({ kind: 'solo', provider: 'codex' })
    expect(loadAgentConfig(stateDir)).toMatchObject({ codexModel: 'codex-2', claudeModel: 'claude-5' })
    chatId = 'changed'
    expect((await post(settings, { ...body, model: 'owner-4' }, operator)).status).toBe(409)
  } finally { db.close(); rmSync(stateDir, { recursive: true, force: true }) }
})

it('rechecks every new desktop pin in the native catalog, including versioned IDs', async () => {
  const stateDir = stateDirWith({ provider: 'claude', model: 'old-1' })
  const modelCatalog = vi.fn()
    .mockResolvedValueOnce({ source: 'native', models: [{ id: 'retired-2', displayName: 'Old listing' }] })
    .mockResolvedValueOnce({ source: 'native', models: [] })
    .mockRejectedValue(new Error('offline'))
  const routes = routesWith({ stateDir, modelCatalog })
  const operator = { origin: 'operator', tier: 'admin' } as const
  const settings = new URLSearchParams('settings=1')
  const post = (model: string | null) => routes['POST /v1/model']!(settings, { provider: 'claude', model }, operator)
  try {
    await routes['GET /v1/model']!(new URLSearchParams('catalog=1'), undefined, operator)
    expect(await post('retired-2')).toEqual({ status: 400, body: { error: 'model_not_in_catalog' } })
    expect(await post('new-3')).toEqual({ status: 503, body: { error: 'model_catalog_unavailable' } })
    expect(activeModel(loadAgentConfig(stateDir))).toBe('old-1')
    expect((await post('old-1')).status).toBe(200)
    expect(modelCatalog).toHaveBeenCalledTimes(3)
    expect((await post(null)).status).toBe(200)
    expect(activeModel(loadAgentConfig(stateDir))).toBeUndefined()
  } finally { rmSync(stateDir, { recursive: true, force: true }) }
})

it('reports the Codex default source only to desktop settings, including an environment override', async () => {
  const stateDir = stateDirWith({ provider: 'codex', model: 'pin-1' })
  const get = routesWith({ stateDir })['GET /v1/model']!
  const operator = { origin: 'operator', tier: 'admin' } as const
  try {
    vi.stubEnv('CODEX_MODEL', 'env-model-2')
    expect((await get(new URLSearchParams('catalog=1'), undefined, operator)).body).toMatchObject({
      model: 'pin-1', defaultSource: 'CODEX_MODEL', defaultModel: 'env-model-2',
    })
    expect((await get(new URLSearchParams('catalog=1'), undefined)).body).toEqual({ provider: 'codex', model: 'pin-1' })
    vi.stubEnv('CODEX_MODEL', undefined)
    expect((await get(new URLSearchParams('catalog=1'), undefined, operator)).body).not.toHaveProperty('defaultSource')
  } finally { vi.unstubAllEnvs(); rmSync(stateDir, { recursive: true, force: true }) }
})
