import { makeCodexChatGate } from '../adapters/executors/codex/codex-chat-gate'
import { TIER_PROFILES } from '../domain/user-tier'
import type { SpawnContext } from '../ports/agent-provider'
import { renderChatApprovalPrompt } from '../adapters/executors/chat-approval'
import { makeProjects } from './projects'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { makeIlinkAdapter, loadAllAccounts, type Account } from './ilink-glue'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDb, type Db } from '../lib/db'
import { makeConversationStore } from '../adapters/store/conversation-store'
import type { ConversationStore } from '../ports/conversation-store'

// Test factory: every makeIlinkAdapter call now requires a conversationStore
// (PR5 Task 21 — nameStore deprecation). We co-locate db + store creation
// here so individual tests stay terse. Each call returns a fresh in-memory
// SQLite db, so call sites stay independent.
function newAdapterDeps(): { db: Db; conversationStore: ConversationStore } {
  const db = openTestDb()
  const conversationStore = makeConversationStore(db)
  return { db, conversationStore }
}

afterEach(() => vi.restoreAllMocks())

function fakeApprovalWire(adapter: ReturnType<typeof makeIlinkAdapter>, chatId: string, sent: string[] = []) {
  adapter.captureContextToken(chatId, 'fixture-context')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const text = JSON.parse(String(init?.body)).msg.item_list[0].text_item.text
    sent.push(text)
    return Response.json({ errcode: 0 })
  })
  return vi.spyOn(adapter, 'sendMessage')
}

describe('loadAllAccounts', () => {
  it('returns empty array when accounts/ dir does not exist', async () => {
    const state = mkdtempSync(join(tmpdir(), 'wcc-state-'))
    const accts = await loadAllAccounts(state)
    expect(accts).toEqual([])
  })

  it('reads each subdir under accounts/ as an account', async () => {
    const state = mkdtempSync(join(tmpdir(), 'wcc-state-'))
    const acct = join(state, 'accounts', 'A1')
    mkdirSync(acct, { recursive: true })
    writeFileSync(join(acct, 'account.json'), JSON.stringify({ botId: 'b', userId: 'u', baseUrl: 'https://x' }))
    writeFileSync(join(acct, 'token'), 'TOKEN\n')
    const accts = await loadAllAccounts(state)
    expect(accts).toHaveLength(1)
    expect(accts[0]!.id).toBe('A1')
    expect(accts[0]!.botId).toBe('b')
    expect(accts[0]!.userId).toBe('u')
    expect(accts[0]!.baseUrl).toBe('https://x')
    expect(accts[0]!.token).toBe('TOKEN')
    expect(accts[0]!.syncBuf).toBe('')
  })

  it('reads sync_buf when present', async () => {
    const state = mkdtempSync(join(tmpdir(), 'wcc-state-'))
    const acct = join(state, 'accounts', 'A2')
    mkdirSync(acct, { recursive: true })
    writeFileSync(join(acct, 'account.json'), JSON.stringify({ botId: 'b', userId: 'u', baseUrl: 'https://x' }))
    writeFileSync(join(acct, 'token'), 'T')
    writeFileSync(join(acct, 'sync_buf'), 'opaque-sync-buf-contents')
    const accts = await loadAllAccounts(state)
    expect(accts[0]!.syncBuf).toBe('opaque-sync-buf-contents')
  })

  it('skips subdirs missing account.json or token', async () => {
    const state = mkdtempSync(join(tmpdir(), 'wcc-state-'))
    const complete = join(state, 'accounts', 'good')
    const partial = join(state, 'accounts', 'bad')
    mkdirSync(complete, { recursive: true })
    mkdirSync(partial, { recursive: true })
    writeFileSync(join(complete, 'account.json'), JSON.stringify({ botId: 'b', userId: 'u', baseUrl: 'https://x' }))
    writeFileSync(join(complete, 'token'), 'T')
    // partial has no files
    const accts = await loadAllAccounts(state)
    expect(accts.map(a => a.id)).toEqual(['good'])
  })
})

describe('makeIlinkAdapter (composed)', () => {
  function newStateDir(): string {
    return mkdtempSync(join(tmpdir(), 'wcc-adapter-'))
  }
  const acct: Account = { id: 'A1', botId: 'b', userId: 'ubot', baseUrl: 'https://x', token: 'T', syncBuf: '' }

  it('exposes all IlinkAdapter methods', () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    expect(typeof a.sendMessage).toBe('function')
    expect(typeof a.sendFile).toBe('function')
    expect(typeof a.editMessage).toBe('function')
    expect(typeof a.broadcast).toBe('function')
    expect(typeof a.sharePage).toBe('function')
    expect(typeof a.resurfacePage).toBe('function')
    expect(typeof a.setUserName).toBe('function')
    expect(typeof a.askUser).toBe('function')
    expect(typeof a.lastActiveChatId).toBe('function')
    expect(typeof a.flush).toBe('function')
    expect(typeof a.handlePermissionReply).toBe('function')
    expect(typeof a.markChatActive).toBe('function')
    expect(typeof a.captureContextToken).toBe('function')
    expect(typeof a.resolveUserName).toBe('function')
    // 项目登记不在 ilink 上了(架构终态 A6,src/daemon/projects.ts)
    expect('projects' in a).toBe(false)
    expect('loadProjects' in a).toBe(false)
  })

  it('setUserName persists through conversationStore (PR5 Task 21)', async () => {
    // Pre-PR5 this test asserted on user_names.json file contents; the
    // standalone nameStore was retired and the adapter now delegates
    // to conversations.last_user_name. We reuse the same conversationStore
    // instance to verify the write reached the shared SQLite row.
    const deps = newAdapterDeps()
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...deps })
    await a.setUserName('chat-1', '小白')
    await a.flush()
    expect(deps.conversationStore.getIdentity('chat-1')?.last_user_name).toBe('小白')
  })

  it('resolveUserName returns name after setUserName', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    await a.setUserName('chat-2', '测试用户')
    expect(a.resolveUserName('chat-2')).toBe('测试用户')
    expect(a.resolveUserName('chat-unknown')).toBeUndefined()
  })

  it('lastActiveChatId returns null when no activity recorded', () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    expect(a.lastActiveChatId()).toBeNull()
  })

  it('markChatActive updates lastActiveChatId', () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    expect(a.lastActiveChatId()).toBeNull()
    a.markChatActive('chat-99')
    expect(a.lastActiveChatId()).toBe('chat-99')
    a.markChatActive('chat-100')
    expect(a.lastActiveChatId()).toBe('chat-100')
  })

  it('captureContextToken persists per-chat ilink context_token', async () => {
    const stateDir = newStateDir()
    const a = makeIlinkAdapter({ stateDir, accounts: [acct], ...newAdapterDeps() })
    a.captureContextToken('chat-7', 'tok-xyz')
    await a.flush()
    const { readFileSync } = await import('node:fs')
    const tokens = JSON.parse(readFileSync(join(stateDir, 'context_tokens.json'), 'utf8'))
    expect(tokens['chat-7']).toBe('tok-xyz')
  })

  it('captureContextToken is a no-op when token is empty/undefined', async () => {
    const stateDir = newStateDir()
    const a = makeIlinkAdapter({ stateDir, accounts: [acct], ...newAdapterDeps() })
    a.captureContextToken('chat-8', undefined)
    a.captureContextToken('chat-8', '')
    await a.flush()
    const { existsSync, readFileSync } = await import('node:fs')
    const path = join(stateDir, 'context_tokens.json')
    if (existsSync(path)) {
      const tokens = JSON.parse(readFileSync(path, 'utf8'))
      expect(tokens['chat-8']).toBeUndefined()
    }
  })

  it('projects.load() returns {projects: {}, current: null} when projects.json missing', () => {
    const snap = makeProjects(newStateDir()).load()
    expect(snap.projects).toEqual({})
    expect(snap.current).toBeNull()
  })

  it('handlePermissionReply returns false for non-permission text', () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    expect(a.handlePermissionReply('hello world')).toBe(false)
    expect(a.handlePermissionReply('y')).toBe(false)
    expect(a.handlePermissionReply('n abc')).toBe(false)
  })

  it('handlePermissionReply returns false when hash not registered', () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    // Valid format but no pending entry registered
    expect(a.handlePermissionReply('y abc12')).toBe(false)
  })

  it('handlePermissionReply consumes a registered permission entry', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const wire = fakeApprovalWire(a, 'chat-1')
    const p = a.askUser('chat-1', 'test prompt', 'ab123', 60_000)
    await wire.mock.results[0]!.value
    const consumed = a.handlePermissionReply('y ab123', 'chat-1')
    expect(consumed).toBe(true)
    const decision = await p
    expect(decision).toBe('allow')
    await a.flush()
  })

  it('权限卡经 CC 开口那道门记一行账(permission_ask,只记账不拦);门没接上 / 记账抛错 ⇒ 卡照样登记、照样能批', async () => {
    const asks: Array<[string, string]> = []
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps(), speech: () => ({ ask: (req: { kind: string; chatId: string }) => { asks.push([req.kind, req.chatId]); return { allow: true as const, channel: 'wechat' as const } } }) })
    const wire = fakeApprovalWire(a, 'chat-1')
    const p = a.askUser('chat-1', 'test prompt', 'ab124', 60_000)
    await wire.mock.results[0]!.value
    expect(asks).toEqual([['permission_ask', 'chat-1']])
    expect(a.handlePermissionReply('y ab124', 'chat-1')).toBe(true)
    expect(await p).toBe('allow')
    for (const speech of [() => null, () => ({ ask: () => { throw new Error('ledger down') } })]) {
      const b = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps(), speech })
      const wire = fakeApprovalWire(b, 'chat-1')
      const q = b.askUser('chat-1', 'test prompt', 'ab125', 60_000)
      await wire.mock.results[0]!.value
      expect(b.handlePermissionReply('y ab125', 'chat-1')).toBe(true)
      expect(await q).toBe('allow')
      await b.flush()
    }
    await a.flush()
  })

  it('handlePermissionReply handles deny decision', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const p = a.askUser('chat-1', 'test prompt', 'zz999', 60_000)
    const consumed = a.handlePermissionReply('n zz999', 'chat-1')
    expect(consumed).toBe(true)
    const decision = await p
    expect(decision).toBe('deny')
    await a.flush()
  })

  it('拍板权归当初被问的那个 chat:别人发同一个 hash 不算数,条目还挂着(CC 桌宠 Phase B 安全修)', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const p = a.askUser('chat-1', 'test prompt', 'qq111', 60_000)
    // hash 现在经 GET /v1/companion/pet 对所有 trusted 调用方可见 —— 一个
    // 别的 chat 读到它,不该能替 chat-1 批准。
    expect(a.handlePermissionReply('y qq111', 'chat-2')).toBe(false)
    // 不带来源的老调用姿势同样不算数(条目带 meta)。
    expect(a.handlePermissionReply('y qq111')).toBe(false)
    // 条目仍然挂着,主人自己还能拍。
    expect(a.handlePermissionReply('n qq111', 'chat-1')).toBe(true)
    expect(await p).toBe('deny')
    await a.flush()
  })

  it('askUser fails fast to undelivered when the prompt can’t be sent (was: dead-waited to timeout)', async () => {
    // Regression (2026-08-27 用户反馈:没给权限就整轮卡死). Sending to an
    // unroutable chat makes sendMessage return { error } — the same shape as
    // a closed proactive-push window (errcode=-2), which is the real-world
    // trigger: the approver is usually NOT the chat that started the turn, so
    // their push window is often closed. askUser must resolve 'undelivered'
    // AT ONCE, not dead-wait the full timeout (which raced the turn's own
    // no-activity kill → user got nothing). Pre-fix this returned 'timeout'
    // only after burning the whole window.
    vi.useFakeTimers()
    try {
      const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
      const p = a.askUser('chat-1', 'test', 'abc12', 600_000)
      // Process the send's microtasks; the fail-fast resolves WELL before the
      // 600s timeout (if it regressed, only the sweep at 600s would resolve).
      await vi.advanceTimersByTimeAsync(100)
      await expect(p).resolves.toBe('undelivered')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([true, false])('waits for an in-flight resend after initial failure (resend succeeds: %s)', async succeeds => {
    vi.useFakeTimers()
    try {
      const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
      a.captureContextToken('chat-1', 'fixture-context')
      const first = Promise.withResolvers<Response>()
      const resend = Promise.withResolvers<Response>()
      const wire = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(first.promise).mockReturnValueOnce(resend.promise)
      const decision = a.askUser('chat-1', 'offline approval fixture', 'race1', 60_000)
      const approve = a.handlePermissionReply('y 01', 'chat-1', undefined, undefined, 'first-reply')
      expect(wire).toHaveBeenCalledTimes(2)
      first.resolve(Response.json({ errcode: -2 }))
      await vi.advanceTimersByTimeAsync(0)
      const stillPending = a.listPendingPermissions().some(item => item.hash === 'race1')
      resend.resolve(Response.json({ errcode: succeeds ? 0 : -2 }))
      expect(await approve).toBe(succeeds)
      expect(stillPending).toBe(true)
      if (succeeds) expect(a.handlePermissionReply('y 01', 'chat-1', undefined, undefined, 'next-reply')).toBe(true)
      await expect(decision).resolves.toBe(succeeds ? 'allow' : 'undelivered')
      expect(a.listPendingPermissions()).toHaveLength(0)
      await a.flush()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['complete', 'clipped', 'spaces', 'indentation'] as const)('checks the rendered Codex plan on WeChat (%s)', async variant => {
    const clipped = variant === 'clipped'
    const whitespace = variant === 'spaces' ? '核对 notes  draft.txt。' : variant === 'indentation' ? '核对片段：\n  nested: value' : ''
    const incomplete = clipped || Boolean(whitespace)
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const sent: string[] = []
    a.captureContextToken('chat-1', 'fixture-context')
    const first = Promise.withResolvers<Response>()
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      sent.push(JSON.parse(String(init?.body)).msg.item_list[0].text_item.text)
      return sent.length === 1 ? first.promise : Promise.resolve(Response.json({ errcode: 0 }))
    })
    const approve = makeCodexChatGate({
      askUser: a.askUser, adminFor: () => 'chat-1', log: () => {},
      resolveMatterPlan: () => ({ target: { kind: 'managed' }, projectName: 'Plan fixture', projectPath: '/tmp/plan-fixture' }),
    })({ chatId: 'chat-1', tierProfile: TIER_PROFILES.admin, permissionMode: 'strict' } as SpawnContext)
    const brief = '资料'.repeat(clipped ? 200 : 180) + whitespace + '要求末尾'
    const input = { title: '离线计划', legs: [{ executor: 'codex', brief }] }
    const description = JSON.stringify(input).padEnd(900)
    expect(description.length).toBeGreaterThan(800)
    const result = approve({ tool: 'mcp__wechat__matter_plan', input, description }, new AbortController().signal)
    try {
      await expect.poll(() => sent.length > 0).toBe(true)
      expect(await a.handlePermissionReply('y 01', 'chat-1', undefined, undefined, 'show-plan')).toBe(true)
      expect(a.listPendingPermissions()).toHaveLength(1)
      const shown = sent[1] ?? ''
      expect(shown.includes(brief)).toBe(!incomplete)
      expect(shown.includes('看完回「y 01」就批。')).toBe(!incomplete)
      expect(shown.includes('内容在微信里看不全')).toBe(incomplete)
      expect(await a.handlePermissionReply('y 01', 'chat-1', undefined, undefined, 'decide-plan')).toBe(true)
      if (incomplete) {
        expect(a.listPendingPermissions()).toHaveLength(1)
        expect(a.handlePermissionReply('n 01', 'chat-1')).toBe(true)
      }
      await expect(result).resolves.toBe(!incomplete)
    } finally {
      first.resolve(Response.json({ errcode: 0 }))
      a.handlePermissionReply('n 01', 'chat-1')
      await a.flush()
    }
  })

  it('askUser keepOnUndelivered:卡片没送到也不作废码 —— 别的面(手机)还能拍板', async () => {
    vi.useFakeTimers()
    try {
      const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
      const p = a.askUser('chat-1', 'test', 'kee12', 600_000, { keepOnUndelivered: true })
      let settled: string | null = null
      void p.then(d => { settled = d })
      await vi.advanceTimersByTimeAsync(100)
      expect(settled).toBeNull()
      expect(a.listPendingPermissions().map(x => x.hash)).toContain('kee12')
      expect(a.resolvePermission('kee12', 'allow')).toBe(true)
      await expect(p).resolves.toBe('allow')
    } finally {
      vi.useRealTimers()
    }
  })

  it('projects.list() returns empty array when projects.json missing', () => {
    expect(makeProjects(newStateDir()).list()).toEqual([])
  })

  it('voice.configStatus returns configured:false when voice-config.json absent', () => {
    const adapter = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    expect(adapter.voice.configStatus()).toEqual({ configured: false })
  })

  it('voice.configStatus reflects saved config (http_tts, no api_key leak)', async () => {
    const stateDir = newStateDir()
    const { saveVoiceConfig } = await import('../features/voice/voice-config')
    await saveVoiceConfig(stateDir, {
      provider: 'http_tts',
      base_url: 'http://mac:8000/v1/audio/speech',
      model: 'openbmb/VoxCPM2',
      default_voice: 'default',
      saved_at: '2026-04-22T00:00:00Z',
    })
    const adapter = makeIlinkAdapter({ stateDir, accounts: [acct], ...newAdapterDeps() })
    const status = adapter.voice.configStatus()
    expect(status).toMatchObject({
      configured: true, provider: 'http_tts',
      base_url: 'http://mac:8000/v1/audio/speech',
      model: 'openbmb/VoxCPM2',
    })
    // no api_key ever returned
    expect((status as any).api_key).toBeUndefined()
  })

  it('voice.saveConfig rejects http_tts without base_url', async () => {
    const adapter = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const r = await adapter.voice.saveConfig({ provider: 'http_tts', model: 'm' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toMatch(/invalid|base_url/i)
  })

  it('voice.saveConfig rejects qwen without api_key', async () => {
    const adapter = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const r = await adapter.voice.saveConfig({ provider: 'qwen' })
    expect(r.ok).toBe(false)
  })

  it('voice.replyVoice returns not_configured when no config', async () => {
    const adapter = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const r = await adapter.voice.replyVoice('chat-1', 'hello')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toBe('not_configured')
  })

  it('voice.replyVoice rejects unknown chat_id with actionable error (no TTS spent)', async () => {
    // Set up voice config so the not_configured branch doesn't short-circuit.
    const stateDir = newStateDir()
    const { saveVoiceConfig } = await import('../features/voice/voice-config')
    await saveVoiceConfig(stateDir, {
      provider: 'http_tts',
      base_url: 'http://invalid.local/v1',
      model: 'fake',
      default_voice: 'default',
      saved_at: '2026-05-01T00:00:00Z',
    })
    const adapter = makeIlinkAdapter({ stateDir, accounts: [acct], ...newAdapterDeps() })
    const r = await adapter.voice.replyVoice('stranger@chat', 'hello')
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.reason).toMatch(/unknown chat_id stranger@chat/)
      expect(r.reason).toMatch(/send a WeChat message to the bot first/)
    }
  })

  it('sendFile throws actionable error for unknown chat_id (preflight before CDN upload)', async () => {
    const adapter = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    // Use a real tmp file so assertSendable passes — error must come from
    // the routing preflight, not the file-existence check.
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const dir = mkdtempSync(join(tmpdir(), 'wcc-sendfile-'))
    const tmpFile = join(dir, 'note.txt')
    writeFileSync(tmpFile, 'hi')
    await expect(adapter.sendFile('stranger@chat', tmpFile))
      .rejects.toThrow(/unknown chat_id stranger@chat.*send a WeChat message to the bot first/)
  })

  it('companion.enable creates config + returns welcome on first call (no personas)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'wcc-comp-'))
    const adapter = makeIlinkAdapter({ stateDir, accounts: [acct], ...newAdapterDeps() })
    const r = await adapter.companion.enable()
    expect(r.ok).toBe(true)
    if (!('already_configured' in r)) {
      expect(r.welcome_message).toContain('主动关心')
      expect(r.welcome_message).toContain('memory')
    }
    const fs = await import('node:fs')
    expect(fs.existsSync(join(stateDir, 'companion', 'config.json'))).toBe(true)
    // v2 does NOT scaffold personas/profile.md — Claude owns memory/ instead
    expect(fs.existsSync(join(stateDir, 'companion', 'profile.md'))).toBe(false)
    expect(fs.existsSync(join(stateDir, 'companion', 'personas'))).toBe(false)
  })

  it('companion.enable is idempotent', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'wcc-comp-'))
    const adapter = makeIlinkAdapter({ stateDir, accounts: [acct], ...newAdapterDeps() })
    await adapter.companion.enable()
    const r2 = await adapter.companion.enable()
    expect('already_configured' in r2 ? r2.already_configured : false).toBe(true)
  })

  it('companion.disable flips enabled=false', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'wcc-comp-'))
    const adapter = makeIlinkAdapter({ stateDir, accounts: [acct], ...newAdapterDeps() })
    await adapter.companion.enable()
    const r = await adapter.companion.disable()
    expect(r).toEqual({ ok: true, enabled: false })
    expect(adapter.companion.status().enabled).toBe(false)
  })

  it('companion.setImportLocal flips import_local_history (reflected in status)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'wcc-comp-il-'))
    const adapter = makeIlinkAdapter({ stateDir, accounts: [acct], ...newAdapterDeps() })
    await adapter.companion.enable()
    expect(adapter.companion.status().import_local_history).toBe(false)
    const on = await adapter.companion.setImportLocal(true)
    expect(on).toEqual({ ok: true, import_local_history: true })
    expect(adapter.companion.status().import_local_history).toBe(true)
    const off = await adapter.companion.setImportLocal(false)
    expect(off).toEqual({ ok: true, import_local_history: false })
    expect(adapter.companion.status().import_local_history).toBe(false)
  })

  it('companion.status returns minimal v2 shape (enabled/tz/chat_id/snooze)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'wcc-comp-'))
    const adapter = makeIlinkAdapter({ stateDir, accounts: [acct], ...newAdapterDeps() })
    await adapter.companion.enable()
    const s = adapter.companion.status()
    expect(s.enabled).toBe(true)
    expect(typeof s.timezone).toBe('string')
    expect('snooze_until' in s).toBe(true)
    expect('default_chat_id' in s).toBe(true)
    // Auto-import opt-in flag is observable here (default off after enable).
    expect(s.import_local_history).toBe(false)
    // v2 dropped: per_project_persona, personas_available, triggers, pushes_*
    expect('triggers' in s).toBe(false)
    expect('personas_available' in s).toBe(false)
  })

  it('companion.snooze writes snooze_until in future', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'wcc-comp-'))
    const adapter = makeIlinkAdapter({ stateDir, accounts: [acct], ...newAdapterDeps() })
    await adapter.companion.enable()
    const before = Date.now()
    const r = await adapter.companion.snooze(60)
    const until = new Date(r.until).getTime()
    expect(until).toBeGreaterThan(before + 59 * 60_000)
    expect(until).toBeLessThan(before + 61 * 60_000)
  })

  describe('permission surface for the desktop (CC 桌宠 Phase B)', () => {
    it('askUser 注册后 listPendingPermissions 能看到 prompt;resolvePermission 走同一个 consume', async () => {
      const adapter = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
      const p = adapter.askUser('owner', 'Bash: ls', 'abcde', 60_000)
      expect(adapter.listPendingPermissions()).toMatchObject([{ hash: 'abcde', chatId: 'owner', prompt: 'Bash: ls' }])
      expect(adapter.resolvePermission('abcde', 'deny')).toBe(true)
      expect(await p).toBe('deny')
      expect(adapter.listPendingPermissions()).toEqual([])
      expect(adapter.resolvePermission('abcde', 'allow')).toBe(false)   // 已经没了
    })

    // 自改流水线要的口子:只登记、不发卡。askUser 外发失败时会 pending.fail
    // 把条目删掉(一轮工具调用该这样),但自改还有桌面卡和 `--approve` 两条路,
    // 所以它自己登记、自己发卡、发不出去也不动条目(2026-09-18 真机 errcode=-2)。
    it('registerPendingPermission 只登记不发卡;条目和 askUser 的进同一个登记处', async () => {
      const adapter = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
      const sent: string[] = []
      const spy = vi.spyOn(adapter, 'sendMessage').mockImplementation(async (_c, t) => { sent.push(t); return { msgId: 'm' } })
      const p = adapter.registerPendingPermission('sc001', 60_000, { chatId: 'owner', prompt: '自改 #ab 请拍板' })
      expect(sent).toEqual([])   // 一张卡都没发
      expect(adapter.listPendingPermissions()).toMatchObject([{ hash: 'sc001', chatId: 'owner', prompt: '自改 #ab 请拍板' }])
      expect(adapter.pendingPermissionCodeOf('sc001')).toMatch(/^0[1-9]$/)
      expect(adapter.resolvePermission('sc001', 'allow')).toBe(true)
      expect(await p).toBe('allow')
      spy.mockRestore(); await adapter.flush()
    })

    it('sweepPendingPermissions 把过期的落成 timeout', async () => {
      const adapter = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
      const p = adapter.registerPendingPermission('sc002', 0, { chatId: 'owner', prompt: 'p' })
      adapter.sweepPendingPermissions()
      expect(await p).toBe('timeout')
      expect(adapter.listPendingPermissions()).toEqual([])
      await adapter.flush()
    })
  })
})

describe('微信拍板的省事路径(2026-09-10:手机上「y og0ez」太难打)', () => {
  function newStateDir(): string { return mkdtempSync(join(tmpdir(), 'wcc-state-')) }
  const acct: Account = { id: 'A1', botId: 'b', userId: 'ubot', baseUrl: 'https://x', token: 'T', syncBuf: '' }
  it('卡片统一带「怎么回」一行,码是两位数', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const sent: string[] = []
    const spy = vi.spyOn(a, 'sendMessage').mockImplementation(async (_c, text) => { sent.push(text); return { msgId: 'm' } })
    void a.askUser('chat-1', '✋ 要批这个', 'k3x9z', 120_000)
    expect(sent[0]).toContain('✋ 要批这个')
    expect(sent[0]).toContain('回「y」放行、「n」拒绝')
    expect(sent[0]).toMatch(/「y 0[1-9]」/)
    expect(sent[0]).toContain('120 秒内有效')
    spy.mockRestore(); await a.flush()
  })
  it('只有一条待批:回「y」不带码就放行;别的 chat 回「y」不算', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const wire = fakeApprovalWire(a, 'chat-1')
    const p = a.askUser('chat-1', 'p', 'aaaaa', 60_000)
    await wire.mock.results[0]!.value
    expect(a.handlePermissionReply('y', 'chat-2')).toBe(false)   // chat-2 名下没有待批 → 当普通消息
    expect(a.handlePermissionReply('同意', 'chat-1')).toBe(true)
    expect(await p).toBe('allow')
    await a.flush()
  })
  it('没有待批时「y」不是拍板,交给后面的中间件', () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    expect(a.handlePermissionReply('y', 'chat-1')).toBe(false)
  })
  it('多条待批:不带码 → 回一条清单让主人带码,两条都还挂着;「n 02」按码拒绝第二条', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const sent: string[] = []
    const wire = fakeApprovalWire(a, 'chat-1', sent)
    const p1 = a.askUser('chat-1', 'Bash: rm -rf ./tmp', 'h0001', 60_000)
    const p2 = a.askUser('chat-1', 'Write: notes.md', 'h0002', 60_000)
    await Promise.all(wire.mock.results.map(result => result.value))
    expect(await a.handlePermissionReply('y', 'chat-1')).toBe(true)      // 吃掉了,但没批
    expect(sent[sent.length - 1]).toContain('有 2 条在等你')
    expect(sent[sent.length - 1]).toContain('01:Bash: rm -rf ./tmp')
    expect(sent[sent.length - 1]).toContain('02:Write: notes.md')
    expect(a.listPendingPermissions()).toHaveLength(2)
    expect(a.handlePermissionReply('n 02', 'chat-1')).toBe(true)
    expect(await p2).toBe('deny')
    expect(a.handlePermissionReply('y01', 'chat-1')).toBe(true)
    expect(await p1).toBe('allow')
    await a.flush()
  })
  it('前一张没答就作废了,又来一张:光回「y」不算到新的头上,带码才批;答过一次就恢复', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const sent: string[] = []
    const wire = fakeApprovalWire(a, 'chat-1', sent)
    let until = Date.now() + 60_000
    const p1 = a.askUser('chat-1', 'Bash: ls', 'h0001', 60_000, { deadline: () => until })
    await Promise.all(wire.mock.results.map(result => result.value))
    until = 0                      // 主人回到电脑前,中继收卡
    a.sweepPendingPermissions()
    expect(await p1).toBe('timeout')
    const p2 = a.askUser('chat-1', 'Bash: rm -rf dist', 'h0002', 60_000)
    await Promise.all(wire.mock.results.map(result => result.value))
    expect(await a.handlePermissionReply('y', 'chat-1')).toBe(true)
    expect(sent.at(-1)).toContain('已经作废了')
    expect(sent.at(-1)).toContain('02:Bash: rm -rf dist')
    expect(a.listPendingPermissions()).toHaveLength(1)
    expect(a.handlePermissionReply('y 02', 'chat-1')).toBe(true)
    expect(await p2).toBe('allow')
    const p3 = a.askUser('chat-1', 'Bash: pwd', 'h0003', 60_000)
    await Promise.all(wire.mock.results.map(result => result.value))
    expect(a.handlePermissionReply('y', 'chat-1')).toBe(true)
    expect(await p3).toBe('allow')
    await a.flush()
  })
  it('未知的码不认', () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    expect(a.handlePermissionReply('y 42', 'chat-1')).toBe(false)
  })
})

describe('引用卡片回「y」', () => {
  function newStateDir(): string { return mkdtempSync(join(tmpdir(), 'wcc-state-')) }
  const acct: Account = { id: 'A1', botId: 'b', userId: 'ubot', baseUrl: 'https://x', token: 'T', syncBuf: '' }
  it('多条待批时引用其中一张回「y」,批的就是那张;引用的不是卡片则退回按条数处理', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const sent: string[] = []
    const wire = fakeApprovalWire(a, 'chat-1', sent)
    const p1 = a.askUser('chat-1', 'Bash: rm -rf ./tmp', 'h0001', 60_000)
    const p2 = a.askUser('chat-1', 'Write: notes.md', 'h0002', 60_000)
    await Promise.all(wire.mock.results.map(result => result.value))
    const card2 = sent[1]!
    expect(a.handlePermissionReply('y', 'chat-1', card2)).toBe(true)
    expect(await p2).toBe('allow')
    expect(a.listPendingPermissions().map(x => x.hash)).toEqual(['h0001'])
    // 引用的是无关消息:名下只剩一条,照「一条就是它」
    expect(a.handlePermissionReply('n', 'chat-1', '昨天的天气真好')).toBe(true)
    expect(await p1).toBe('deny')
    await a.flush()
  })
  it('revoked card quotes never approve the next same-tool card or fall back to a bare approval', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const sent: string[] = []
    vi.spyOn(a, 'sendMessage').mockImplementation(async (_c, text) => { sent.push(text); return { msgId: 'm' } })
    const old = a.askUser('chat-1', 'Claude wants to run Bash\nold operation', 'old01', 60_000)
    const oldCard = sent[0]!
    expect(a.resolvePermission('old01', 'deny')).toBe(true); expect(await old).toBe('deny')
    const next = a.askUser('chat-1', 'Claude wants to run Bash\nnew operation', 'new01', 60_000)
    expect(a.probePermissionReply('y', 'chat-1', oldCard)).toBe(false)
    expect(a.handlePermissionReply('y', 'chat-1', oldCard)).toBe(false)
    expect(a.listPendingPermissions().map(p => p.hash)).toEqual(['new01'])
    a.resolvePermission('new01', 'deny'); expect(await next).toBe('deny')
    await a.flush()
  })
  it('a truncated shared card header binds only its own request, including after stop and a new turn', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const sent: string[] = []
    const wire = fakeApprovalWire(a, 'chat-1', sent)
    const old = a.askUser('chat-1', renderChatApprovalPrompt('Claude', 'Bash', { command: 'old offline action' }, 'old02').prompt, 'old02', 60000)
    await wire.mock.results[0]!.value
    const oldHeader = sent[0]!.split('\n')[0]!
    a.resolvePermission('old02', 'deny'); await old
    const next = a.askUser('chat-1', renderChatApprovalPrompt('Claude', 'Bash', { command: 'new offline action' }, 'new02').prompt, 'new02', 60000)
    await wire.mock.results[1]!.value
    expect(a.probePermissionReply('y', 'chat-1', oldHeader)).toBe(false)
    expect(a.handlePermissionReply('y', 'chat-1', oldHeader)).toBe(false)
    expect(a.listPendingPermissions().map(p => p.hash)).toEqual(['new02'])
    expect(a.handlePermissionReply('y', 'chat-1', sent[1]!.split('\n')[0]!)).toBe(true)
    expect(await next).toBe('allow')
    await a.flush()
  })
  it('引用卡片但从别的 chat 回,不算', async () => {
    const a = makeIlinkAdapter({ stateDir: newStateDir(), accounts: [acct], ...newAdapterDeps() })
    const sent: string[] = []
    vi.spyOn(a, 'sendMessage').mockImplementation(async (_c, text) => { sent.push(text); return { msgId: 'm' } })
    void a.askUser('chat-1', 'Bash: ls', 'h0009', 60_000)
    expect(a.handlePermissionReply('y', 'chat-2', sent[0])).toBe(false)
    expect(a.listPendingPermissions()).toHaveLength(1)
    await a.flush()
  })
})

