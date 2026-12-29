import { describe, expect, it, vi } from 'vitest'
import { makeAdminCommands } from './admin-commands'
import { makeSessionStateStore } from '../adapters/store/session-state'
import { openTestDb } from '../lib/db'
import { MULTI_MODEL_ON_DESKTOP, makeModeCommands } from './mode-commands'
import type { Mode, ProviderId } from '../domain/conversation'
import type { InboundMsg } from '../domain/prompt-format'
import type { UserTier } from '../domain/user-tier'

function inbound(text: string, chatId = 'chat-1'): InboundMsg {
  return { chatId, userId: chatId, text, msgType: 'text', createTimeMs: 0, accountId: 'a' }
}

function setup(opts: {
  registered?: ProviderId[]
  defaultProviderId?: ProviderId
  initialMode?: Mode
  initialUserName?: string
  isAdmin?: (userId: string) => boolean
  tier?: UserTier
  config?: { openaiBaseUrl?: string; openaiModel?: string; openaiAliases?: Record<string, string>; cheapEvalProvider?: string; trusted_providers?: string[] }
  models?: { models: string[]; error?: string; fromCache?: boolean }
  notes?: Partial<Record<ProviderId, string>>
  displayNames?: Partial<Record<ProviderId, string>>
  cancel?: () => boolean
  initiativeJobTimes?: Array<{ label: string; at: string }>
  requestRestart?: (reason: string) => void
  delegatePeers?: Partial<Record<string, string>>
  socialState?: 'ok' | 'off' | 'degraded' | 'pending'
} = {}) {
  const registered = opts.registered ?? ['claude', 'codex']
  const set = vi.fn<(chatId: string, mode: Mode) => void>()
  let stored: Mode | null = opts.initialMode ?? null
  let storedName: { chat: string; name: string } | null = null
  const sentMessages: Array<[string, string]> = []
  const sendMessage = vi.fn(async (chatId: string, text: string) => {
    sentMessages.push([chatId, text])
    return { msgId: 'm-1' }
  })
  // /api list · alias · /set cheap 的读写面(内存版 agent-config)
  const cfg: { openaiBaseUrl?: string; openaiModel?: string; openaiAliases?: Record<string, string>; cheapEvalProvider?: string; trusted_providers?: string[] } = { ...(opts.config ?? {}) }
  const setOpenaiAlias = vi.fn((alias: string, model: string | null) => {
    const next = { ...(cfg.openaiAliases ?? {}) }
    if (model === null) delete next[alias]; else next[alias] = model
    cfg.openaiAliases = next
  })
  const setConfig = vi.fn(async (key: string, value: string) => {
    if (key === 'cheap_eval_provider') { if (value === 'auto') delete cfg.cheapEvalProvider; else cfg.cheapEvalProvider = value; return { ok: true as const } }
    if (key === 'trusted_providers') { if (value === 'all' || value.trim() === '') delete cfg.trusted_providers; else cfg.trusted_providers = value.split(',').map(x => x.trim()).filter(Boolean); return { ok: true as const } }
    if (key === 'provider') { (cfg as Record<string, unknown>).provider = value; return { ok: true as const } }
    return { ok: false as const, error: 'unknown_key' }
  })
  const openaiModels = { list: vi.fn(async () => opts.models ?? { models: ['DeepSeek', 'KIMI', 'Qwen3.8'] }) }
  // 旧的 pinModel 已删(/api <model> 现在按对话钉);留个永不该被调的哨兵,
  // 老测试断言 not.toHaveBeenCalled 仍成立。
  const pinModel = vi.fn()
  const prefsData = new Map<string, { split?: boolean; care?: 'off' | 'low' | 'high'; stickers?: boolean; hunt?: boolean }>()
  const chatPrefs = {
    get: (c: string) => prefsData.get(c) ?? {},
    set: (c: string, p: { split?: boolean; care?: 'off' | 'low' | 'high'; stickers?: boolean; hunt?: boolean }) => { const n = { ...(prefsData.get(c) ?? {}), ...p }; prefsData.set(c, n); return n },
  }
  const cmds = makeModeCommands({
    ...(opts.socialState ? { socialState: () => opts.socialState! } : {}),
    ...(opts.initiativeJobTimes ? { initiativeJobTimes: () => opts.initiativeJobTimes! } : {}),
    coordinator: {
      getMode: () => stored ?? { kind: 'solo', provider: opts.defaultProviderId ?? 'claude' },
      setMode: (chatId, mode) => { stored = mode; set(chatId, mode) },
      cancel: opts.cancel ?? (() => false),
    },
    registry: {
      has: (id: string) => registered.includes(id),
      get: (id: string) => registered.includes(id)
        ? { provider: {} as never, opts: { displayName: opts.displayNames?.[id], canResume: () => true } }
        : null,
      list: () => registered,
    },
    defaultProviderId: opts.defaultProviderId ?? 'claude',
    delegatePeers: opts.delegatePeers ?? { claude: 'codex', codex: 'claude', cursor: 'claude', openai: 'claude' },
    agentConfig: { provider: 'claude' as const, dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false },
    sendMessage: sendMessage as unknown as Parameters<typeof makeModeCommands>[0]['sendMessage'],
    setUserName: vi.fn(async (chat: string, name: string) => { storedName = { chat, name } }),
    getUserName: vi.fn(() => opts.initialUserName ?? null),
    readConfig: () => cfg,
    providerNotes: () => opts.notes ?? {},
    ...(opts.requestRestart ? { requestRestart: opts.requestRestart } : {}),
    setOpenaiAlias,
    setConfig,
    openaiModels,
    chatPrefs,
    log: () => {},
    isAdmin: opts.isAdmin,
    resolveTier: () => opts.tier ?? 'admin',
  })
  return { cmds, set, sendMessage, sentMessages, pinModel, chatPrefs, prefsData, cfg, setOpenaiAlias, setConfig, openaiModels, getStored: () => stored, getStoredName: () => storedName }
}

describe('makeModeCommands', () => {
  it('returns false for non-slash messages (passes through to next handler)', async () => {
    const { cmds, sendMessage } = setup()
    const consumed = await cmds.handle(inbound('hello, this is just a normal message'))
    expect(consumed).toBe(false)
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('/cc switches mode to solo+claude and replies', async () => {
    const { cmds, set, sentMessages } = setup({ defaultProviderId: 'codex' })
    const consumed = await cmds.handle(inbound('/cc'))
    expect(consumed).toBe(true)
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'solo', provider: 'claude' })
    expect(sentMessages[0]?.[1]).toContain('Claude')
    expect(sentMessages[0]?.[1]).toContain('开始只由')
  })

  it('/codex switches mode to solo+codex', async () => {
    const { cmds, set } = setup()
    await cmds.handle(inbound('/codex'))
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'solo', provider: 'codex' })
  })

  // 「Codex 对话逐条问」(2026-10-26):主人自己的对话里 codex 逐条问 ⇒ 不再说「它不会逐条问你」;信任的对话照旧说。
  it('/codex: the "it will not ask you" notice follows the chat tier', async () => {
    const admin = setup()
    await admin.cmds.handle(inbound('/codex'))
    expect(admin.sentMessages[0]?.[1]).not.toContain('不会逐条问')
    const trusted = setup({ tier: 'trusted' })
    await trusted.cmds.handle(inbound('/codex'))
    expect(trusted.sentMessages[0]?.[1]).toContain('提醒：它不会逐条问你，删东西也不会。')
  })

  it('/cursor switches mode to solo+cursor', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'cursor'] })
    const consumed = await cmds.handle(inbound('/cursor'))
    expect(consumed).toBe(true)
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'solo', provider: 'cursor' })
    expect(sentMessages[0]?.[1]).toContain('Cursor')
    expect(sentMessages[0]?.[1]).toContain('开始只由')
  })

  it('/api switches mode to solo+openai (the OpenAI-compatible backend)', async () => {
    const { cmds, set, sentMessages, pinModel } = setup({ registered: ['claude', 'codex', 'openai'] })
    const consumed = await cmds.handle(inbound('/api'))
    expect(consumed).toBe(true)
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'solo', provider: 'openai' })
    expect(sentMessages[0]?.[1]).toContain('开始只由')
    // Bare /api (no model tail) does NOT pin a model — only switches provider.
    expect(pinModel).not.toHaveBeenCalled()
  })

  it('/api replies 还没接上 when the openai provider is not configured', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex'] })
    const consumed = await cmds.handle(inbound('/api'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('还没接上')
  })

  // ── /api <model> — switch + pin the openai-compatible model in one go ──

  it('/mode shows the per-chat pinned model', async () => {
    const { cmds, sentMessages } = setup({ registered: ['claude', 'openai'], initialMode: { kind: 'solo', provider: 'openai', model: 'DeepSeek' } })
    await cmds.handle(inbound('/mode'))
    expect(sentMessages[0]?.[1]).toContain('现在：API 来答（模型 DeepSeek）')
  })

  it('/api deepseek-chat pins the model AND switches to solo+openai', async () => {
    // 名字要在网关列表里才切(2026-09-10 起);这里把它放进列表。
    const { cmds, set, sentMessages, pinModel } = setup({ registered: ['claude', 'codex', 'openai'], models: { models: ['deepseek-chat', 'DeepSeek', 'KIMI'] } })
    const consumed = await cmds.handle(inbound('/api deepseek-chat'))
    expect(consumed).toBe(true)
    // 按对话钉:写进 Mode.solo.model,不再动全局 agent-config(pinModel)。
    expect(pinModel).not.toHaveBeenCalled()
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'solo', provider: 'openai', model: 'deepseek-chat' })
    expect(sentMessages[0]?.[1]).toContain('deepseek-chat')
    expect(sentMessages[0]?.[1]).toContain('只对这个对话')
  })

  it('/api Kimi accepts a bare model name with no version digit', async () => {
    // Unlike /v1/model (which rejects bare aliases), the openai-compatible
    // backends this feature targets DO have bare names like `Kimi` /
    // `DeepSeek` — the digit requirement would wrongly reject those.
    const { cmds, set, pinModel, sentMessages } = setup({ registered: ['claude', 'codex', 'openai'] })
    const consumed = await cmds.handle(inbound('/api Kimi'))
    expect(consumed).toBe(true)
    expect(pinModel).not.toHaveBeenCalled()
    // 网关列表里的拼法是 KIMI:大小写不同按网关归一,回复里说明主人输的是什么。
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'solo', provider: 'openai', model: 'KIMI' })
    expect(sentMessages[0]?.[1]).toContain('KIMI（按网关拼法，你输的是 Kimi）')
  })

  it('/api bad name rejects a model id containing a space — no switch, no pin', async () => {
    const { cmds, set, pinModel, sentMessages } = setup({ registered: ['claude', 'codex', 'openai'] })
    const consumed = await cmds.handle(inbound('/api bad name'))
    expect(consumed).toBe(true)
    expect(pinModel).not.toHaveBeenCalled()
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('无效')
  })

  it('/api <model> replies 还没接上 when the openai provider is not configured — no pin', async () => {
    const { cmds, set, pinModel, sentMessages } = setup({ registered: ['claude', 'codex'] })
    const consumed = await cmds.handle(inbound('/api deepseek-chat'))
    expect(consumed).toBe(true)
    expect(pinModel).not.toHaveBeenCalled()
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('还没接上')
  })

  it('/cc deepseek-chat (non-openai provider with a non-"+peer" tail) keeps the existing unsupported-argument error, does NOT pin', async () => {
    const { cmds, set, pinModel, sentMessages } = setup({ registered: ['claude', 'codex'] })
    const consumed = await cmds.handle(inbound('/cc deepseek-chat'))
    expect(consumed).toBe(true)
    expect(pinModel).not.toHaveBeenCalled()
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('不支持参数')
  })

  it('/cursor rejects with helpful message when cursor is not registered', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex'] })
    const consumed = await cmds.handle(inbound('/cursor'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('还没接上')
    expect(sentMessages[0]?.[1]).toContain('还没接上 Cursor。到电脑上点一下接入。现在能用：Claude、Codex。')
  })

  it('/cc and /codex are case-insensitive on the slash word', async () => {
    const { cmds, set } = setup()
    await cmds.handle(inbound('/CC'))
    expect(set).toHaveBeenLastCalledWith('chat-1', { kind: 'solo', provider: 'claude' })
    await cmds.handle(inbound('/Codex'))
    expect(set).toHaveBeenLastCalledWith('chat-1', { kind: 'solo', provider: 'codex' })
  })

  it('/cc rejects with helpful message when claude is not registered', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['codex'] })
    const consumed = await cmds.handle(inbound('/cc'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('还没接上')
    expect(sentMessages[0]?.[1]).toContain('还没接上 Claude。到电脑上点一下接入。现在能用：Codex。')
  })

  it('/solo reverts to default provider', async () => {
    const { cmds, set, sentMessages } = setup({ defaultProviderId: 'claude' })
    await cmds.handle(inbound('/solo'))
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'solo', provider: 'claude' })
    expect(sentMessages[0]?.[1]).toBe('这个对话回到默认，由 Claude 来答。')
  })

  it('/mode shows current mode + registered providers + default', async () => {
    const { cmds, sentMessages } = setup({
      defaultProviderId: 'codex',
      initialMode: { kind: 'solo', provider: 'claude' },
    })
    await cmds.handle(inbound('/mode'))
    const text = sentMessages[0]?.[1] ?? ''
    expect(text).toContain('现在：Claude 来答')   // current
    expect(text).toContain('能用的：Claude、Codex') // registered
    expect(text).toContain('默认：Codex')         // default
  })

  it('/mode、/solo、/stop 用微信里好读的文字', async () => {
    const { cmds, sentMessages } = setup({
      registered: ['claude', 'codex', 'agy'],
      config: { trusted_providers: ['claude', 'codex'] },
      notes: { codex: '版本不同,首次使用时确认' },
      cancel: () => true,
    })
    for (const command of ['/mode', '/solo', '/stop']) {
      expect(await cmds.handle(inbound(command)), command).toBe(true)
      const text = sentMessages.at(-1)![1]
      // /solo is a command in the last line, separate from the old mode label.
      expect.soft(text, command).not.toMatch(/\b(?:in-flight|turn|provider|trusted|guest)\b|(?<!\/)solo ·|\*\*/)
      expect.soft(text, command).not.toMatch(/\p{Script=Han}\s*[,;:]|[,;:]\s*\p{Script=Han}/u)
    }
  })

  it.each([
    [{ kind: 'primary_tool', primary: 'claude' }, '主答 来答，需要时叫 帮手 帮忙'],
    [{ kind: 'parallel' }, '几家一起答'],
    [{ kind: 'chatroom' }, '几家一起讨论'],
    [{ kind: 'solo', provider: 'custom-executor' }, 'custom-executor 来答'],
  ] satisfies Array<[Mode, string]>)('/mode describes %j in plain language', async (initialMode, description) => {
    const { cmds, sentMessages } = setup({ initialMode, displayNames: { claude: '主答', codex: '帮手' } })
    await cmds.handle(inbound('/mode'))
    expect(sentMessages[0]?.[1].split('\n')[0]).toBe(`现在：${description}`)
  })

  // ── /both /parallel /chat:10-21 起不在微信里开(主人定:多 agent 交给软件) ──

  it('/both /parallel /chat — with or without participants — are consumed with the "open it on the desktop" copy, and never switch the mode', async () => {
    for (const text of ['/both', '/parallel', '/chat', '/chat claude codex', '/both claude cursor', '/CHAT']) {
      const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'cursor'] })
      expect(await cmds.handle(inbound(text))).toBe(true)
      expect(set).not.toHaveBeenCalled()
      expect(sentMessages[0]?.[1]).toBe(MULTI_MODEL_ON_DESKTOP)
    }
  })

  // ── /stop — exit any mode, revert to default ──────────────────────────

  it('/stop reverts to default solo (alias for /solo)', async () => {
    const { cmds, set, sentMessages } = setup({
      defaultProviderId: 'codex',
      initialMode: { kind: 'chatroom' },
    })
    const consumed = await cmds.handle(inbound('/stop'))
    expect(consumed).toBe(true)
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'solo', provider: 'codex' })
    expect(sentMessages[0]?.[1]).toBe('已退出，回到默认，由 Codex 来答。')
  })

  it('/stop also calls coordinator.cancel and notifies on an in-flight turn (RFC 03 review #11; generic copy — not chatroom-specific, since cancel() also fires for solo/parallel)', async () => {
    const sentMessages: Array<[string, string]> = []
    const sendMessage = vi.fn(async (chatId: string, text: string) => {
      sentMessages.push([chatId, text]); return { msgId: 'm' }
    })
    const cancel = vi.fn(() => true)  // signals an in-flight loop
    const cmds = makeModeCommands({
      coordinator: {
        getMode: () => ({ kind: 'chatroom' }),
        setMode: () => {},
        cancel,
      },
      registry: {
        has: () => true,
        get: () => ({ provider: {} as never, opts: { displayName: 'Claude', canResume: () => true } }),
        list: () => ['claude', 'codex'],
      },
      defaultProviderId: 'claude',
      delegatePeers: { claude: 'codex', codex: 'claude' },
      agentConfig: { provider: 'claude' as const, dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false },
      sendMessage: sendMessage as unknown as Parameters<typeof makeModeCommands>[0]['sendMessage'],
      setUserName: async () => {},
      getUserName: () => null,
      chatPrefs: { get: () => ({}), set: (_c: string, p: { split?: boolean }) => p },
      log: () => {},
      resolveTier: () => 'admin' as const,
    })
    await cmds.handle(inbound('/stop'))
    expect(cancel).toHaveBeenCalledWith('chat-1')
    expect(sentMessages[0]?.[1]).toContain('正在回的那一轮已经叫它停了，可能还会收到一点已经在路上的话。')
    expect(sentMessages[0]?.[1]).not.toContain('chatroom')
  })

  it('/stop without in-flight loop does NOT mention cancel suffix', async () => {
    const sentMessages: Array<[string, string]> = []
    const sendMessage = vi.fn(async (chatId: string, text: string) => {
      sentMessages.push([chatId, text]); return { msgId: 'm' }
    })
    const cmds = makeModeCommands({
      coordinator: {
        getMode: () => ({ kind: 'solo', provider: 'claude' }),
        setMode: () => {},
        cancel: () => false,  // nothing in flight
      },
      registry: {
        has: () => true,
        get: () => ({ provider: {} as never, opts: { displayName: 'Claude', canResume: () => true } }),
        list: () => ['claude', 'codex'],
      },
      defaultProviderId: 'claude',
      delegatePeers: { claude: 'codex', codex: 'claude' },
      agentConfig: { provider: 'claude' as const, dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false },
      sendMessage: sendMessage as unknown as Parameters<typeof makeModeCommands>[0]['sendMessage'],
      setUserName: async () => {},
      getUserName: () => null,
      chatPrefs: { get: () => ({}), set: (_c: string, p: { split?: boolean }) => p },
      log: () => {},
      resolveTier: () => 'admin' as const,
    })
    await cmds.handle(inbound('/stop'))
    expect(sentMessages[0]?.[1]).toBe('已退出，回到默认，由 Claude 来答。')
  })

  it('/mode lists /stop and /cc + codex, and says multi-model discussion is on the desktop (no /both /chat to type)', async () => {
    const { cmds, sentMessages } = setup()
    await cmds.handle(inbound('/mode'))
    const text = sentMessages[0]?.[1] ?? ''
    expect(text).toContain('/stop')
    expect(text).toContain('/cc + codex')
    expect(text).toContain('/codex + cc')
    expect(text).toContain('几家一起讨论在桌面上开')
    expect(text).not.toMatch(/\/both|\/chat\b/)
  })

  // ── /cc + codex / /codex + cc — primary_tool (RFC 03 P4) ─────────────

  it('/cc + codex switches to primary_tool with claude primary', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex'] })
    const consumed = await cmds.handle(inbound('/cc + codex'))
    expect(consumed).toBe(true)
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'primary_tool', primary: 'claude' })
    expect(sentMessages[0]?.[1]).toContain('已切换：Claude 来答')
    expect(sentMessages[0]?.[1]).toContain('Claude')
    expect(sentMessages[0]?.[1]).toContain('需要时叫 Codex 帮忙')
  })

  it('/codex + cc switches to primary_tool with codex primary', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex'] })
    await cmds.handle(inbound('/codex + cc'))
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'primary_tool', primary: 'codex' })
    expect(sentMessages[0]?.[1]).toContain('Codex')
    expect(sentMessages[0]?.[1]).toContain('需要时叫 Claude 帮忙')
  })

  it('/cc + codex tolerates whitespace variations', async () => {
    const { cmds, set } = setup({ registered: ['claude', 'codex'] })
    await cmds.handle(inbound('/cc +codex'))
    expect(set).toHaveBeenLastCalledWith('chat-1', { kind: 'primary_tool', primary: 'claude' })
    await cmds.handle(inbound('/cc +   codex   '))
    expect(set).toHaveBeenLastCalledWith('chat-1', { kind: 'primary_tool', primary: 'claude' })
  })

  it('声明的那家停用了、换了替补 ⇒ 照真接上的那家说;一家都没有 ⇒ 不答应', async () => {
    const swapped = setup({ registered: ['openai', 'codex'], delegatePeers: { openai: 'codex' } })
    await swapped.cmds.handle(inbound('/api + codex'))
    expect(swapped.set).toHaveBeenCalledWith(expect.any(String), { kind: 'primary_tool', primary: 'openai' })
    const alone = setup({ registered: ['openai', 'codex'], delegatePeers: {} })
    await alone.cmds.handle(inbound('/api + codex'))
    expect(alone.set).not.toHaveBeenCalled()
    expect(alone.sentMessages[0]![1]).toContain('没有别家能给')
  })

  it('/cc + cc rejects same-provider self-delegation', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex'] })
    await cmds.handle(inbound('/cc + cc'))
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('两边不能是同一家（你写的是 /cc + cc）')
  })

  it('/cc + foo rejects unknown peer with hint', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex'] })
    await cmds.handle(inbound('/cc + foo'))
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('没认出「foo」是哪家。可以试试 cc、codex、cursor 或 gemini。')
  })

  it('/cc + codex surfaces validation error when peer missing from registry', async () => {
    const sentMessages: Array<[string, string]> = []
    const sendMessage = vi.fn(async (chatId: string, text: string) => {
      sentMessages.push([chatId, text]); return { msgId: 'm' }
    })
    const cmds = makeModeCommands({
      coordinator: {
        getMode: () => ({ kind: 'solo', provider: 'claude' }),
        setMode: () => { throw new Error("mode 'primary_tool' requires both providers claude, codex; missing: codex") },
        cancel: () => false,
      },
      registry: {
        has: (id: string) => id === 'claude',
        get: (id) => id === 'claude' ? { provider: {} as never, opts: { displayName: 'Claude', canResume: () => true } } : null,
        list: () => ['claude'],
      },
      defaultProviderId: 'claude',
      delegatePeers: { claude: 'codex', codex: 'claude' },
      agentConfig: { provider: 'claude' as const, dangerouslySkipPermissions: true, autoStart: true, closeStopsDaemon: false },
      sendMessage: sendMessage as unknown as Parameters<typeof makeModeCommands>[0]['sendMessage'],
      setUserName: async () => {},
      getUserName: () => null,
      chatPrefs: { get: () => ({}), set: (_c: string, p: { split?: boolean }) => p },
      log: () => {},
      resolveTier: () => 'admin' as const,
    })
    await cmds.handle(inbound('/cc + codex'))
    expect(sentMessages[0]?.[1]).toContain('启用失败')
    expect(sentMessages[0]?.[1]).toContain('还没接上 Codex')
  })

  it('/cc + cursor is rejected — delegate peer is wired to codex, not cursor (asymmetric bootstrap wiring)', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'cursor'] })
    const consumed = await cmds.handle(inbound('/cc + cursor'))
    expect(consumed).toBe(true)
    // setMode must NOT be called — would silently substitute the wrong peer.
    expect(set).not.toHaveBeenCalled()
    // Reply explains the wired peer.
    expect(sentMessages[0]?.[1]).toContain('Claude 主答时只能请 Codex 帮忙')
    expect(sentMessages[0]?.[1]).toContain('不能请 Cursor')
  })

  it('/codex + cursor is rejected — same asymmetry (codex session has delegate_claude)', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'cursor'] })
    const consumed = await cmds.handle(inbound('/codex + cursor'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('Codex 主答时只能请 Claude 帮忙')
  })

  it('/cursor + cc is rejected — cursor cannot delegate (B2, supportsDelegation=false)', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'cursor'] })
    const consumed = await cmds.handle(inbound('/cursor + cc'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('不能当主答再叫别家帮忙，这个对话照旧')
  })

  it('/cursor + codex is rejected — cursor cannot delegate (B2, supportsDelegation=false)', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'cursor'] })
    const consumed = await cmds.handle(inbound('/cursor + codex'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('不能当主答再叫别家帮忙，这个对话照旧')
  })

  it('/gemini switches mode to solo+gemini', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'gemini'] })
    const consumed = await cmds.handle(inbound('/gemini'))
    expect(consumed).toBe(true)
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'solo', provider: 'gemini' })
    expect(sentMessages[0]?.[1]).toContain('Gemini')
    expect(sentMessages[0]?.[1]).toContain('开始只由')
  })

  it('/gemini rejects with helpful message when gemini is not registered', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex'] })
    const consumed = await cmds.handle(inbound('/gemini'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('还没接上')
    expect(sentMessages[0]?.[1]).toContain('还没接上 Gemini')
  })

  it('/gemini + cc is rejected — gemini cannot delegate (B2, supportsDelegation=false)', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'gemini'] })
    const consumed = await cmds.handle(inbound('/gemini + cc'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('不能当主答再叫别家帮忙，这个对话照旧')
  })

  it('/gemini + codex is rejected — gemini cannot delegate (B2, supportsDelegation=false)', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'gemini'] })
    const consumed = await cmds.handle(inbound('/gemini + codex'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('不能当主答再叫别家帮忙，这个对话照旧')
  })

  // ── /agy — tier-C guest gate (spec 2026-08-17-agy-provider-design.md §3) ──

  it('/agy switches mode to solo+agy for an admin/trusted chat', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'agy'], tier: 'admin' })
    const consumed = await cmds.handle(inbound('/agy'))
    expect(consumed).toBe(true)
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'solo', provider: 'agy' })
    expect(sentMessages[0]?.[1]).toContain('Gemini')  // 收敛清单 ⑥:agy 对外叫 Gemini
    expect(sentMessages[0]?.[1]).toContain('开始只由')
  })

  it('/agy <model> pins the model AND switches to solo+agy for a trusted chat', async () => {
    const { cmds, set, sentMessages, pinModel } = setup({ registered: ['claude', 'codex', 'agy'], tier: 'trusted' })
    const consumed = await cmds.handle(inbound('/agy gemini-3.7-flash-high'))
    expect(consumed).toBe(true)
    expect(pinModel).not.toHaveBeenCalled()
    expect(set).toHaveBeenCalledWith('chat-1', { kind: 'solo', provider: 'agy', model: 'gemini-3.7-flash-high' })
    expect(sentMessages[0]?.[1]).toContain('gemini-3.7-flash-high')
  })

  it('/agy is rejected for a guest chat (bare form) — MCP token has no per-session isolation', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'agy'], tier: 'guest' })
    const consumed = await cmds.handle(inbound('/agy'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toBe('访客不能用 /agy：所有对话共用一把钥匙，没法给访客单独设权限。')
  })

  it('/agy <model> is rejected for a guest chat (model-pin form) — no pin, no switch', async () => {
    const { cmds, set, sentMessages, pinModel } = setup({ registered: ['claude', 'codex', 'agy'], tier: 'guest' })
    const consumed = await cmds.handle(inbound('/agy gemini-3.7-flash-high'))
    expect(consumed).toBe(true)
    expect(pinModel).not.toHaveBeenCalled()
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toBe('访客不能用 /agy：所有对话共用一把钥匙，没法给访客单独设权限。')
  })

  it('/agy replies 还没接上 when the agy provider is not configured (non-guest chat)', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex'], tier: 'admin' })
    const consumed = await cmds.handle(inbound('/agy'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('还没接上')
    expect(sentMessages[0]?.[1]).toContain('还没接上 Gemini')
  })

  it('/agy + codex is rejected — agy cannot delegate (B2, supportsDelegation=false)', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'codex', 'agy'], tier: 'admin' })
    const consumed = await cmds.handle(inbound('/agy + codex'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('不能当主答再叫别家帮忙，这个对话照旧')
  })

  // A3 (spec §A3): mw-admin runs BEFORE mw-mode in the real pipeline (see
  // src/daemon/inbound/build.ts), so a real /health message never reaches
  // mode-commands at all — admin-commands always claims it first, even for
  // non-admins (it replies "not an admin", but still consumes). Called in
  // isolation here (as every other test in this file does), mode-commands
  // genuinely doesn't recognise `/health` — the unknown-command catch below
  // now surfaces a hint instead of silently falling through to the LLM.
  it('/health (unrecognised by mode-commands itself) is caught by the unknown-command hint', async () => {
    const { cmds, sentMessages } = setup()
    const consumed = await cmds.handle(inbound('/health'))
    expect(consumed).toBe(true)
    expect(sentMessages[0]?.[1]).toBe('不认识 /health。看全部命令发 /help。')
  })

  // ── unknown pure-slash commands (A3 — spec §A3) ───────────────────────
  // Deliberately narrow: only a bare ASCII word (no args, no Chinese, 2-16
  // letters) that isn't one of this file's known commands gets the hint.
  // Everything else — arguments, Chinese, length outside the range, known
  // commands — falls through unchanged (the user might be talking, not
  // commanding).

  it('/foobar (unknown bare slash word) is consumed with the exact hint copy', async () => {
    const { cmds, sentMessages } = setup()
    const consumed = await cmds.handle(inbound('/foobar'))
    expect(consumed).toBe(true)
    expect(sentMessages[0]?.[1]).toBe('不认识 /foobar。看全部命令发 /help。')
  })

  it('/foobar with an argument falls through unchanged (not consumed)', async () => {
    const { cmds, sendMessage } = setup()
    const consumed = await cmds.handle(inbound('/foobar 参数'))
    expect(consumed).toBe(false)
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('/中文 (non-ASCII slash word) falls through unchanged', async () => {
    const { cmds, sendMessage } = setup()
    const consumed = await cmds.handle(inbound('/中文'))
    expect(consumed).toBe(false)
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('/cc (a known command) is unaffected by the unknown-command catch', async () => {
    const { cmds, sentMessages } = setup()
    const consumed = await cmds.handle(inbound('/cc'))
    expect(consumed).toBe(true)
    expect(sentMessages[0]?.[1]).not.toContain('不认识')
  })

  // ── /name <nick> — user self-rename (PR2 #17) ────────────────────────

  it('/name <nick> sets the nickname and confirms', async () => {
    const { cmds, sentMessages, getStoredName } = setup()
    const consumed = await cmds.handle(inbound('/name Nate'))
    expect(consumed).toBe(true)
    expect(getStoredName()).toEqual({ chat: 'chat-1', name: 'Nate' })
    expect(sentMessages[0]?.[1]).toContain('Nate')
  })

  it('/name accepts multi-word nicknames', async () => {
    const { cmds, getStoredName } = setup()
    await cmds.handle(inbound('/name 张 三'))
    expect(getStoredName()).toEqual({ chat: 'chat-1', name: '张 三' })
  })

  it('/name with empty arg replies usage', async () => {
    const { cmds, sentMessages, getStoredName } = setup()
    const consumed = await cmds.handle(inbound('/name'))
    expect(consumed).toBe(true)
    expect(getStoredName()).toBeNull()
    expect(sentMessages[0]?.[1]).toMatch(/用法|usage/i)
  })

  it('/name rejects an over-long nickname (does NOT persist)', async () => {
    const { cmds, sentMessages, getStoredName } = setup()
    const consumed = await cmds.handle(inbound('/name ' + 'x'.repeat(25)))  // > NICKNAME_MAX_LEN (24)
    expect(consumed).toBe(true)
    expect(getStoredName()).toBeNull()
    expect(sentMessages[0]?.[1]).toMatch(/太长|最多|long/)
  })

  it('/name rejects a nickname with disallowed characters (does NOT persist)', async () => {
    const { cmds, sentMessages, getStoredName } = setup()
    const consumed = await cmds.handle(inbound('/name <script>'))
    expect(consumed).toBe(true)
    expect(getStoredName()).toBeNull()
    expect(sentMessages[0]?.[1]).toMatch(/只支持|字符/)
  })

  // ── /whoami — identity dump (PR2 #17) ────────────────────────────────

  it('/whoami dumps nickname + WeChat identity + bot name + chat id', async () => {
    const { cmds, sentMessages } = setup({ initialUserName: 'Nate', defaultProviderId: 'claude' })
    const consumed = await cmds.handle({
      chatId: 'chat1234567890',
      userId: 'wxid_abc123def',
      userName: '张三',
      accountId: '8ca10d158998-im-bot',
      text: '/whoami',
      msgType: 'text',
      createTimeMs: 0,
    })
    expect(consumed).toBe(true)
    const reply = sentMessages[0]?.[1] ?? ''
    expect(reply).toContain('Nate')
    expect(reply).toContain('张三')
    expect(reply).toContain('wxid_abc123')   // userId truncated prefix visible
    expect(reply).toContain('8ca10d158998')  // accountId truncated prefix visible
    expect(reply).toContain('当前回应: cc (Claude 来答)') // bot name and who answers
    expect(reply).toContain('chat12345')     // chatId truncated prefix visible
  })

  it('/whoami without nickname hints at /name', async () => {
    const { cmds, sentMessages } = setup()  // no initialUserName → null
    await cmds.handle({
      chatId: 'c1', userId: 'u1', userName: undefined,
      accountId: 'a1', text: '/whoami',
      msgType: 'text', createTimeMs: 0,
    })
    expect(sentMessages[0]?.[1]).toMatch(/还没.*昵称|尚未.*告诉|\/name/)
  })

  // ── /help (= /帮助) — user-facing command reference ──────────────────

  it('/help is consumed (returns true)', async () => {
    const { cmds } = setup()
    const consumed = await cmds.handle(inbound('/help'))
    expect(consumed).toBe(true)
  })

  it('/help from non-admin contains mode-switch section but NOT admin section', async () => {
    const { cmds, sentMessages } = setup({ isAdmin: () => false })
    await cmds.handle(inbound('/help'))
    const text = sentMessages[0]?.[1] ?? ''
    expect(text).toContain('模式切换')
    expect(text).not.toContain('管理员命令')
  })

  // A3 (spec §A3): /help's mode-switch line had fallen behind /mode's list
  // by two providers (/gemini /agy missing) — pin both providers present so
  // that regression can't silently recur.
  it('/help mode-switch line includes /gemini and /agy (aligned with /mode)', async () => {
    const { cmds, sentMessages } = setup()
    await cmds.handle(inbound('/help'))
    const text = sentMessages[0]?.[1] ?? ''
    expect(text).toContain('/gemini')
    expect(text).toContain('/agy')
  })

  it('/help from admin contains both mode-switch and admin sections', async () => {
    const { cmds, sentMessages } = setup({ isAdmin: () => true })
    await cmds.handle(inbound('/help'))
    const text = sentMessages[0]?.[1] ?? ''
    expect(text).toContain('模式切换')
    expect(text).toContain('管理员命令')
    expect(text).toContain('/health')
    expect(text).toContain('/reset')
    // Memory + delegation features are discoverable from /help, not just docs.
    expect(text).toContain('整理记忆')
    expect(text).toContain('让<名字>执行')
  })

  it('/help tells non-guests that /gemini (API key) is deprecated and points at /agy (2026-09-27 owner ruling: keep, mark)', async () => {
    const { cmds, sentMessages } = setup({ isAdmin: () => false })
    await cmds.handle(inbound('/help'))
    const text = sentMessages[0]?.[1] ?? ''
    expect(text).toContain('/gemini 是 API key 版（已弃用')
    expect(text).toContain('新接入请用 /agy')
  })

  it('/help has no Markdown markers (WeChat shows them literally) and uses full-width punctuation in its Chinese lines', async () => {
    for (const admin of [true, false]) {
      const { cmds, sentMessages } = setup({ isAdmin: () => admin })
      await cmds.handle(inbound('/help'))
      const text = sentMessages[0]?.[1] ?? ''
      expect(text).not.toContain('**')
      expect(text).toContain('【模式切换】')
      expect(text).not.toMatch(/[\u4e00-\u9fff][,;:]|[,;:][\u4e00-\u9fff]/)
    }
  })

  it('/帮助 is an alias for /help and produces the same output', async () => {
    const { cmds: cmdsAdmin, sentMessages: msgsAdmin } = setup({ isAdmin: () => true })
    const { cmds: cmdsUser, sentMessages: msgsUser } = setup({ isAdmin: () => false })
    await cmdsAdmin.handle(inbound('/帮助'))
    await cmdsUser.handle(inbound('/帮助'))
    expect(msgsAdmin[0]?.[1]).toContain('管理员命令')
    expect(msgsUser[0]?.[1]).not.toContain('管理员命令')
    expect(msgsUser[0]?.[1]).toContain('模式切换')
  })

  // ── /help tiering (spec §5): resolveTier === 'guest', NOT isAdmin ────

  it('/help for a guest tier chat shows only the guest-usable blocks (whoami/name, /set split, files) — asserts the hidden blocks are absent', async () => {
    const { cmds, sentMessages } = setup({ tier: 'guest' })
    await cmds.handle(inbound('/help'))
    const text = sentMessages[0]?.[1] ?? ''
    // Present: opening blurb, identity, /set split, files.
    expect(text).toContain('这里是微信，直接跟我说话就行')
    expect(text).toContain('/whoami')
    expect(text).toContain('/name <昵称>')
    expect(text).toContain('/set split')
    expect(text).toContain('拖图片/文件给我即可')
    // Absent: provider switching, /set care (and the rest of /set), 陪伴/配对.
    expect(text).not.toContain('模式切换')
    expect(text).not.toContain('/cc ')
    expect(text).not.toContain('/codex')
    expect(text).not.toContain('/cursor')
    expect(text).not.toContain('/both')
    expect(text).not.toContain('/chat ')
    expect(text).not.toContain('/mode')
    expect(text).not.toContain('主动关心')
    expect(text).not.toContain('care')
    expect(text).not.toContain('关心')
    expect(text).not.toContain('表情包')
    expect(text).not.toContain('打猎')
    expect(text).not.toContain('陪伴')
    expect(text).not.toContain('配对')
    expect(text).not.toContain('切到 <项目>')
    // Guest is never admin — admin section stays hidden even if isAdmin
    // somehow said true for this chat's userId (defense-in-depth).
    expect(text).not.toContain('管理员命令')
  })

  it('/help for a guest tier chat is consumed even when isAdmin(userId) reports true (resolveTier wins, not isAdmin)', async () => {
    const { cmds, sentMessages } = setup({ tier: 'guest', isAdmin: () => true })
    await cmds.handle(inbound('/help'))
    const text = sentMessages[0]?.[1] ?? ''
    expect(text).not.toContain('管理员命令')
    expect(text).not.toContain('模式切换')
  })

  it('/help for admin tier is byte-identical to the pre-tiering output (snapshot-style assertion)', async () => {
    const { cmds, sentMessages } = setup({ tier: 'admin', isAdmin: () => true })
    await cmds.handle(inbound('/help'))
    expect(sentMessages[0]?.[1]).toMatchSnapshot()
  })

  it('/help for trusted tier (non-admin) is byte-identical to the pre-tiering output, and matches admin\'s output minus the admin section', async () => {
    const { cmds: cmdsTrusted, sentMessages: msgsTrusted } = setup({ tier: 'trusted', isAdmin: () => false })
    const { cmds: cmdsAdmin, sentMessages: msgsAdmin } = setup({ tier: 'admin', isAdmin: () => true })
    await cmdsTrusted.handle(inbound('/help'))
    await cmdsAdmin.handle(inbound('/help'))
    const trustedText = msgsTrusted[0]?.[1] ?? ''
    const adminText = msgsAdmin[0]?.[1] ?? ''
    expect(trustedText).toMatchSnapshot()
    // Same core content as admin's — admin's output is exactly the trusted
    // output plus the appended admin section.
    expect(adminText.startsWith(trustedText)).toBe(true)
    expect(adminText.slice(trustedText.length)).toContain('管理员命令')
  })

  // ── /set — per-chat preferences (settings layer seed) ────────────────

  it('/set shows current prefs for this chat', async () => {
    const { cmds, sentMessages } = setup()
    expect(await cmds.handle(inbound('/set'))).toBe(true)
    expect(sentMessages[0]?.[1]).toContain('split')
    expect(sentMessages[0]?.[1]).toContain('on') // default ON when unset
  })

  it('/set split off persists and confirms', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    expect(await cmds.handle(inbound('/set split off'))).toBe(true)
    expect(prefsData.get('chat-1')).toEqual({ split: false })
    expect(sentMessages[0]?.[1]).toContain('关闭')
  })

  it('/set 拆分 开 (Chinese alias) turns it on', async () => {
    const { cmds, prefsData } = setup()
    await cmds.handle(inbound('/set 拆分 开'))
    expect(prefsData.get('chat-1')).toEqual({ split: true })
  })

  it('/set with an unknown key replies usage, does not write', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    await cmds.handle(inbound('/set volume 11'))
    expect(prefsData.size).toBe(0)
    expect(sentMessages[0]?.[1]).toContain('split')
  })

  // ── /set care|关心 — proactive care level (Task 3) ────────────────────

  it('/set care high persists {care:"high"} and confirms', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    expect(await cmds.handle(inbound('/set care high'))).toBe(true)
    expect(prefsData.get('chat-1')).toEqual({ care: 'high' })
    expect(sentMessages[0]?.[1]).toContain('high')
  })

  it('/set 关心 关 (Chinese alias + value) maps to {care:"off"}', async () => {
    const { cmds, prefsData } = setup()
    await cmds.handle(inbound('/set 关心 关'))
    expect(prefsData.get('chat-1')).toEqual({ care: 'off' })
  })

  it('/set 关心 低 maps to {care:"low"}', async () => {
    const { cmds, prefsData } = setup()
    await cmds.handle(inbound('/set 关心 低'))
    expect(prefsData.get('chat-1')).toEqual({ care: 'low' })
  })

  it('/set care maybe is a usage error and does not write', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    await cmds.handle(inbound('/set care maybe'))
    expect(prefsData.size).toBe(0)
    expect(sentMessages[0]?.[1]).toContain('care')
  })

  it('/set care on is a usage error (care is 3-level, not on/off) and does not write', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    await cmds.handle(inbound('/set care on'))
    expect(prefsData.size).toBe(0)
    expect(sentMessages[0]?.[1]).toContain('care')
  })

  it('bare /set output contains both split and 关心 states', async () => {
    const { cmds, sentMessages } = setup()
    await cmds.handle(inbound('/set'))
    const text = sentMessages[0]?.[1] ?? ''
    expect(text).toContain('split')
    expect(text).toContain('关心')
  })

  it('bare /set shows 未设置 when care is unset, and the raw stored value when set', async () => {
    const { cmds, sentMessages } = setup()
    await cmds.handle(inbound('/set'))
    expect(sentMessages[0]?.[1]).toContain('未设置')
    await cmds.handle(inbound('/set care low'))
    await cmds.handle(inbound('/set'))
    expect(sentMessages[2]?.[1]).toContain('low')
  })

  // ── /set stickers|表情 — sticker-reply toggle (Task 4) ────────────────

  it('/set stickers off persists {stickers:false} and confirms', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    expect(await cmds.handle(inbound('/set stickers off'))).toBe(true)
    expect(prefsData.get('chat-1')).toEqual({ stickers: false })
    expect(sentMessages[0]?.[1]).toContain('关闭')
  })

  it('/set stickers on persists {stickers:true} and confirms', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    expect(await cmds.handle(inbound('/set stickers on'))).toBe(true)
    expect(prefsData.get('chat-1')).toEqual({ stickers: true })
    expect(sentMessages[0]?.[1]).toContain('开启')
  })

  it('/set 表情 开 (Chinese alias) turns it on', async () => {
    const { cmds, prefsData } = setup()
    await cmds.handle(inbound('/set 表情 开'))
    expect(prefsData.get('chat-1')).toEqual({ stickers: true })
  })

  it('/set 表情 关 (Chinese alias) turns it off', async () => {
    const { cmds, prefsData } = setup()
    await cmds.handle(inbound('/set 表情 关'))
    expect(prefsData.get('chat-1')).toEqual({ stickers: false })
  })

  it('/set stickers maybe is a usage error and does not write', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    await cmds.handle(inbound('/set stickers maybe'))
    expect(prefsData.size).toBe(0)
    expect(sentMessages[0]?.[1]).toContain('stickers')
  })

  it('bare /set output contains 表情', async () => {
    const { cmds, sentMessages } = setup()
    await cmds.handle(inbound('/set'))
    expect(sentMessages[0]?.[1]).toContain('表情')
  })

  it('bare /set shows 未设置 when stickers is unset, and the raw on|off when set', async () => {
    const { cmds, sentMessages } = setup()
    await cmds.handle(inbound('/set'))
    expect(sentMessages[0]?.[1]).toContain('未设置')
    await cmds.handle(inbound('/set stickers off'))
    await cmds.handle(inbound('/set'))
    expect(sentMessages[2]?.[1]).toContain('表情包：off')
  })

  // ── /set hunt|打猎 — daily hunt toggle (Task 2) ────────────────────────

  // ── /set avoid|别聊 — 主人不希望 CC 主动提起的话题(10-20)──────────
  it('/set 别聊 健康,家人 persists the topics and confirms with labels', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    expect(await cmds.handle(inbound('/set 别聊 健康,家人'))).toBe(true)
    expect(prefsData.get('chat-1')).toEqual({ avoid: ['health', 'family'] })
    expect(sentMessages[0]?.[1]).toContain('健康、家人')
  })
  it('/set avoid none clears; unknown topic explains the choices and stores nothing', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    await cmds.handle(inbound('/set avoid money'))
    await cmds.handle(inbound('/set avoid none'))
    expect(prefsData.get('chat-1')).toEqual({ avoid: [] })
    await cmds.handle(inbound('/set avoid 星座'))
    expect(prefsData.get('chat-1')).toEqual({ avoid: [] })
    expect(sentMessages.at(-1)?.[1]).toContain('星座')
  })
  it('bare /set shows the avoided topics', async () => {
    const { cmds, sentMessages } = setup()
    await cmds.handle(inbound('/set avoid 钱'))
    await cmds.handle(inbound('/set'))
    expect(sentMessages.at(-1)?.[1]).toContain('别主动聊：钱')
  })

  // ── /set 免打扰 — 主人定的一段时间里 CC 不主动找他(10-20,第二轮对标 #5)──
  it('/set 免打扰 23:00-8:00 persists the window; /set 免打扰 关 clears it; junk explains the syntax', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    expect(await cmds.handle(inbound('/set 免打扰 23:00-8:00'))).toBe(true)
    expect(prefsData.get('chat-1')).toEqual({ quiet: { from: '23:00', to: '08:00' } })
    expect(sentMessages.at(-1)?.[1]).toContain('23:00–08:00')
    expect(sentMessages.at(-1)?.[1]).toContain('提醒')
    await cmds.handle(inbound('/set quiet off'))
    expect(prefsData.get('chat-1')).toEqual({})
    await cmds.handle(inbound('/set 免打扰 晚上'))
    expect(sentMessages.at(-1)?.[1]).toContain('/set 免打扰 23:00-8:00')
  })
  it('/set 免打扰 撞上了早报 / 周报的时间 ⇒ 当场说「会跳过」;没撞上就不提(整合者评审 #509)', async () => {
    const { cmds, sentMessages } = setup({ initiativeJobTimes: [{ label: '早报', at: '07:30' }, { label: '周报', at: '20:00' }] })
    await cmds.handle(inbound('/set 免打扰 23:00-8:00'))
    expect(sentMessages.at(-1)?.[1]).toContain('早报(07:30)落在这段里,到点会跳过')
    expect(sentMessages.at(-1)?.[1]).not.toContain('周报(20:00)')
    await cmds.handle(inbound('/set 免打扰 1:00-6:00'))
    expect(sentMessages.at(-1)?.[1]).not.toContain('会跳过')
  })
  it('bare /set shows the quiet window', async () => {
    const { cmds, sentMessages } = setup()
    await cmds.handle(inbound('/set 免打扰 22-7'))
    await cmds.handle(inbound('/set'))
    expect(sentMessages.at(-1)?.[1]).toContain('免打扰：22:00–07:00')
  })

  it('/set hunt off persists {hunt:false} and confirms', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    expect(await cmds.handle(inbound('/set hunt off'))).toBe(true)
    expect(prefsData.get('chat-1')).toEqual({ hunt: false })
    expect(sentMessages[0]?.[1]).toContain('关闭')
  })

  it('/set hunt on persists {hunt:true} and confirms', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    expect(await cmds.handle(inbound('/set hunt on'))).toBe(true)
    expect(prefsData.get('chat-1')).toEqual({ hunt: true })
    expect(sentMessages[0]?.[1]).toContain('开启')
  })

  it('/set 打猎 开 (Chinese alias) turns it on', async () => {
    const { cmds, prefsData } = setup()
    await cmds.handle(inbound('/set 打猎 开'))
    expect(prefsData.get('chat-1')).toEqual({ hunt: true })
  })

  it('/set 打猎 关 (Chinese alias) turns it off', async () => {
    const { cmds, prefsData } = setup()
    await cmds.handle(inbound('/set 打猎 关'))
    expect(prefsData.get('chat-1')).toEqual({ hunt: false })
  })

  it('/set hunt maybe is a usage error and does not write', async () => {
    const { cmds, sentMessages, prefsData } = setup()
    await cmds.handle(inbound('/set hunt maybe'))
    expect(prefsData.size).toBe(0)
    expect(sentMessages[0]?.[1]).toContain('hunt')
  })

  it('bare /set output contains 打猎', async () => {
    const { cmds, sentMessages } = setup()
    await cmds.handle(inbound('/set'))
    expect(sentMessages[0]?.[1]).toContain('打猎')
  })

  it('bare /set shows 未设置 when hunt is unset, and the raw on|off when set', async () => {
    const { cmds, sentMessages } = setup()
    await cmds.handle(inbound('/set'))
    expect(sentMessages[0]?.[1]).toContain('未设置')
    await cmds.handle(inbound('/set hunt off'))
    await cmds.handle(inbound('/set'))
    expect(sentMessages[2]?.[1]).toContain('每日打猎：off')
  })

  it('/help line mentions 每日打猎', async () => {
    const { cmds, sentMessages } = setup()
    await cmds.handle(inbound('/help'))
    expect(sentMessages[0]?.[1]).toContain('每日打猎')
  })

  it('发给微信的设置、切换和状态回复用大白话和全角标点', async () => {
    const { cmds, sentMessages } = setup({ isAdmin: () => true })
    const allowedLiterals = [
      '/set providers', '/set provider',
      'WECHAT_OPENAI_API_KEY', 'daemon.env', 'openaiBaseUrl', 'openaiModel',
    ]
    const checkReply = (reply: string, expected: string) => {
      expect(reply).toContain(expected)
      const prose = allowedLiterals.reduce((body, literal) => body.replaceAll(literal, ''), reply)
      expect(prose).not.toMatch(/provider|daemon|guest|in-flight|\*\*/i)
      expect(prose).not.toMatch(/\p{Script=Han}[ \t]*[,;:]|[,;:][ \t]*\p{Script=Han}/u)
    }

    for (const [command, expected] of [
      ['/cursor', '还没接上 Cursor。到电脑上点一下接入。现在能用：Claude、Codex。'],
      ['/cursor + cc', 'Cursor 不能当主答再叫别家帮忙，这个对话照旧。'],
      ['/cc + cc', '两边不能是同一家'],
      ['/api list', '把 WECHAT_OPENAI_API_KEY 写进 daemon.env'],
      ['/set volume 11', '不认识这个设置。可以这样改：'],
      ['/set provider codex', '要重启 CC 才生效。'],
      ['/set providers claude,codex', '别人（非管理员）现在只能用：Claude、Codex。马上生效。访客仍不能用 /agy。'],
      ['/set cheap claude', '后台判断改用 Claude'],
      ['/set', '别人（非管理员）能用哪几家（所有对话）：Claude、Codex'],
      ['/set providers all', '别人（非管理员）可以用所有已接上的服务。访客仍不能用 /agy。'],
    ] as const) {
      expect(await cmds.handle(inbound(command))).toBe(true)
      checkReply(sentMessages.at(-1)![1], expected)
    }

    const db = openTestDb()
    try {
      const admin = makeAdminCommands({
        stateDir: '',
        isAdmin: () => true,
        sessionState: makeSessionStateStore(db),
        pollHandle: { running: () => [], stopAccount: () => {}, stopAccountAndWait: async () => {} },
        resolveUserName: () => undefined,
        sendMessage: async (chatId, text) => { sentMessages.push([chatId, text]); return { msgId: 'm-1' } },
        log: () => {},
        startedAt: '2026-04-24T00:00:00Z',
        resolveProject: () => ({ alias: 'demo', path: '/demo' }),
        registry: { list: () => [] },
        sessionManager: { release: async () => {}, list: () => [] },
        sessionStore: { get: () => null, delete: () => {} },
        getBotName: () => null,
        setBotName: async () => {},
        botNameFallback: () => 'CC',
      })
      expect(await admin.handle(inbound('/health'))).toBe(true)
      checkReply(sentMessages.at(-1)![1], 'CC 运行状态')
      expect(await admin.handle(inbound('/health ai'))).toBe(true)
      const health = sentMessages.at(-1)![1]
      checkReply(health, '还没接上任何一家。可以到电脑上查看 CC 的启动日志。')
      expect(health).toContain('发 /reset 清掉各家在这个对话里的上下文，下一条消息从头开始聊。')
    } finally {
      db.close()
    }
  })
})

// ── /api list · alias · unalias — 网关一整面模型,让人记得住 ─────────────
describe('/api list / alias / unalias', () => {
  const reg = ['claude', 'openai']
  it('/api list shows this chat\'s pin, the global default, aliases, and what the gateway has', async () => {
    const { cmds, sentMessages } = setup({
      registered: reg,
      initialMode: { kind: 'solo', provider: 'openai', model: 'Qwen3.8' },
      config: { openaiBaseUrl: 'https://llm.example/v1', openaiModel: 'DeepSeek', openaiAliases: { ds: 'DeepSeek', kimi: 'kimi-k2.7-code' } },
    })
    expect(await cmds.handle(inbound('/api list'))).toBe(true)
    const t = sentMessages[0]![1]
    expect(t).toContain('https://llm.example/v1')
    expect(t).toContain('本对话当前：Qwen3.8')
    expect(t).toContain('全局默认 DeepSeek')
    expect(t).toContain('ds → DeepSeek')
    expect(t).toContain('kimi → kimi-k2.7-code')
    expect(t).toContain('网关上有（3）：DeepSeek、KIMI、Qwen3.8')
    expect(t).toContain('/api alias')
  })
  it('/api list degrades gracefully: gateway unreachable → says so, still lists aliases; provider unregistered → says what\'s missing', async () => {
    const { cmds, sentMessages } = setup({ registered: ['claude'], config: { openaiAliases: { ds: 'DeepSeek' } }, models: { models: [], error: '连不上网关:ECONNREFUSED' } })
    await cmds.handle(inbound('/api list'))
    const t = sentMessages[0]![1]
    expect(t).toContain('还没接上')
    expect(t).toContain('WECHAT_OPENAI_API_KEY')
    expect(t).toContain('网关列表拿不到：连不上网关:ECONNREFUSED')
    expect(t).toContain('ds → DeepSeek')
  })
  it('/api alias ds=DeepSeek persists; /api ds then resolves the alias into the per-chat pin', async () => {
    const { cmds, set, sentMessages, cfg } = setup({ registered: reg, isAdmin: () => true })
    await cmds.handle(inbound('/api alias ds=DeepSeek'))
    expect(cfg.openaiAliases).toEqual({ ds: 'DeepSeek' })
    expect(sentMessages[0]![1]).toContain('ds')
    await cmds.handle(inbound('/api ds'))
    expect(set).toHaveBeenLastCalledWith('chat-1', { kind: 'solo', provider: 'openai', model: 'DeepSeek' })
    expect(sentMessages[1]![1]).toContain('DeepSeek（别名 ds）')
  })
  it('/api alias accepts `a = b` and `a b` spellings; rejects a subcommand name as alias', async () => {
    const { cmds, cfg, sentMessages } = setup({ registered: reg, isAdmin: () => true })
    await cmds.handle(inbound('/api alias qwen = Qwen3.8-Instruct'))
    await cmds.handle(inbound('/api alias k kimi-k2.7-code'))
    expect(cfg.openaiAliases).toEqual({ qwen: 'Qwen3.8-Instruct', k: 'kimi-k2.7-code' })
    await cmds.handle(inbound('/api alias list=DeepSeek'))
    expect(sentMessages[2]![1]).toContain('子命令')
    expect(cfg.openaiAliases).not.toHaveProperty('list')
  })
  // 2026-10-10 评审:别名是全局配置(每个对话的 /api <短名> 都按它解析),访客原先也能改 / 删。
  it('/api alias / unalias 是全局设置:非管理员 ⇒ 拒绝,配置不动', async () => {
    const { cmds, cfg, sentMessages } = setup({ registered: reg, isAdmin: () => false, config: { openaiAliases: { ds: 'DeepSeek' } } })
    await cmds.handle(inbound('/api alias ds=SomethingPricey'))
    await cmds.handle(inbound('/api unalias ds'))
    expect(cfg.openaiAliases).toEqual({ ds: 'DeepSeek' })
    expect(sentMessages[0]![1]).toContain('仅管理员')
  })
  it('/api unalias removes; unknown alias is reported with the existing ones', async () => {
    const { cmds, cfg, sentMessages } = setup({ registered: reg, isAdmin: () => true, config: { openaiAliases: { ds: 'DeepSeek', k: 'kimi' } } })
    await cmds.handle(inbound('/api unalias ds'))
    expect(cfg.openaiAliases).toEqual({ k: 'kimi' })
    await cmds.handle(inbound('/api unalias nope'))
    expect(sentMessages[1]![1]).toContain('没有叫')
    expect(sentMessages[1]![1]).toContain('k')
  })
  it('an unaliased name that the gateway lists passes through verbatim (gateway原名照样能用)', async () => {
    const { cmds, set } = setup({ registered: reg, config: { openaiAliases: { ds: 'DeepSeek' } }, models: { models: ['DeepSeek', 'GLM-FLASH'] } })
    await cmds.handle(inbound('/api GLM-FLASH'))
    expect(set).toHaveBeenLastCalledWith('chat-1', { kind: 'solo', provider: 'openai', model: 'GLM-FLASH' })
  })

  // ── 打错字(2026-09-10 主人 `/api jimi` 被原样钉上,下一条消息才报错)──
  it('a typo that is neither an alias nor on the gateway is rejected with near matches; no switch', async () => {
    const { cmds, set, sentMessages } = setup({ registered: reg, config: { openaiAliases: { kimi: 'KIMI', ds: 'DeepSeek' } }, models: { models: ['DeepSeek', 'KIMI', 'Qwen3.8'] } })
    const consumed = await cmds.handle(inbound('/api jimi'))
    expect(consumed).toBe(true)
    expect(set).not.toHaveBeenCalled()
    const text = sentMessages[0]?.[1] ?? ''
    expect(text).toContain('网关上没有 `jimi`')
    expect(text).toContain('`kimi`')          // 别名,编辑距离 1
    expect(text).toContain('`KIMI`')          // 网关名,编辑距离 1
    expect(text).not.toContain('DeepSeek')    // 不相近的不列
    expect(text).toContain('/api list')
  })
  it('a typo with nothing near it still says so, without inventing suggestions', async () => {
    const { cmds, set, sentMessages } = setup({ registered: reg, models: { models: ['DeepSeek', 'KIMI'] } })
    await cmds.handle(inbound('/api zzzzzz'))
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]?.[1]).toContain('网关上没有 `zzzzzz`。看全部:/api list')
  })
  it('an alias typed in the wrong case resolves to the alias target', async () => {
    const { cmds, set } = setup({ registered: reg, config: { openaiAliases: { ds: 'DeepSeek' } }, models: { models: ['DeepSeek', 'KIMI'] } })
    await cmds.handle(inbound('/api DS'))
    expect(set).toHaveBeenLastCalledWith('chat-1', { kind: 'solo', provider: 'openai', model: 'DeepSeek' })
  })
  it('when the gateway list is unavailable the name passes through, and the reply says it was not verified', async () => {
    const { cmds, set, sentMessages } = setup({ registered: reg, models: { models: [], error: 'timeout' } })
    await cmds.handle(inbound('/api GLM-FLASH'))
    expect(set).toHaveBeenLastCalledWith('chat-1', { kind: 'solo', provider: 'openai', model: 'GLM-FLASH' })
    expect(sentMessages[0]?.[1]).toContain('没核对这个名字')
  })
})

// ── /set cheap — 后台评估用哪家(全局,管理员) ─────────────────────────
describe('/set cheap', () => {
  it('admin: writes cheap_eval_provider through the config surface and confirms; auto clears it', async () => {
    const { cmds, cfg, sentMessages, setConfig } = setup({ registered: ['claude', 'agy'], isAdmin: () => true })
    await cmds.handle(inbound('/set cheap agy'))
    expect(setConfig).toHaveBeenCalledWith('cheap_eval_provider', 'agy')
    expect(cfg.cheapEvalProvider).toBe('agy')
    expect(sentMessages[0]![1]).toContain('后台判断改用 Gemini')
    expect(sentMessages[0]![1]).toContain('不用重启')
    await cmds.handle(inbound('/set cheap auto'))
    expect(cfg.cheapEvalProvider).toBeUndefined()
    expect(sentMessages[1]![1]).toContain('自动选。CC 会先试 API、Gemini（账号连接）、Claude、Codex、Gemini（密钥连接）')
  })
  it('non-admin is refused (it is a global knob)', async () => {
    const { cmds, setConfig, sentMessages } = setup({ isAdmin: () => false })
    await cmds.handle(inbound('/set cheap agy'))
    expect(setConfig).not.toHaveBeenCalled()
    expect(sentMessages[0]![1]).toContain('仅管理员')
  })
  it('/set overview shows the global cheap line to admins only', async () => {
    const a = setup({ isAdmin: () => true, config: { cheapEvalProvider: 'agy' } })
    await a.cmds.handle(inbound('/set'))
    expect(a.sentMessages[0]![1]).toContain('后台判断用哪家（所有对话）：Gemini')
    const g = setup({ isAdmin: () => false, config: { cheapEvalProvider: 'agy' } })
    await g.cmds.handle(inbound('/set'))
    expect(g.sentMessages[0]![1]).not.toContain('后台判断用哪家')
  })
})

// ── provider policy(core/provider-policy.ts)——共享钥匙拒 guest;管理员限定非管理员 ──
describe('provider policy in slash commands', () => {
  it('/agy is rejected for a guest chat — shared-token gate (its MCP config is one static trusted token for every session)', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'agy'], tier: 'guest' })
    await cmds.handle(inbound('/agy'))
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]![1]).toBe('访客不能用 /agy：所有对话共用一把钥匙，没法给访客单独设权限。')
  })
  it('/cursor is refused for a guest chat — ACP Cursor edits the workspace without a permission card, so a guest tier cannot confine it (guestSafe:false)', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'cursor'], tier: 'guest' })
    await cmds.handle(inbound('/cursor'))
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]![1]).toBe('Cursor 对访客不开放：它在工作区内的文件编辑不经过权限卡，访客的权限约束不到它。')
  })
  it('/cursor stays available to a trusted chat', async () => {
    const { cmds, set } = setup({ registered: ['claude', 'cursor'], tier: 'trusted' })
    await cmds.handle(inbound('/cursor'))
    expect(set).toHaveBeenLastCalledWith('chat-1', { kind: 'solo', provider: 'cursor' })
  })
  it('trusted chat: providers outside the admin allowlist are refused with the allowed list; inside is fine', async () => {
    const { cmds, set, sentMessages } = setup({ registered: ['claude', 'agy', 'openai'], tier: 'trusted', config: { trusted_providers: ['claude', 'openai'] } })
    await cmds.handle(inbound('/agy'))
    expect(set).not.toHaveBeenCalled()
    expect(sentMessages[0]![1]).toContain('没把 /agy 开放给别人（非管理员）')
    expect(sentMessages[0]![1]).toContain('现在能用：Claude、API')
    await cmds.handle(inbound('/api'))
    expect(set).toHaveBeenLastCalledWith('chat-1', { kind: 'solo', provider: 'openai' })
  })
  it('admin ignores the allowlist', async () => {
    const { cmds, set } = setup({ registered: ['claude', 'agy'], tier: 'admin', config: { trusted_providers: ['claude'] } })
    await cmds.handle(inbound('/agy'))
    expect(set).toHaveBeenLastCalledWith('chat-1', { kind: 'solo', provider: 'agy' })
  })
  it('/set providers (admin) writes trusted_providers; all clears; non-admin refused', async () => {
    const a = setup({ registered: ['claude', 'agy'], isAdmin: () => true })
    await a.cmds.handle(inbound('/set providers claude,openai'))
    expect(a.setConfig).toHaveBeenCalledWith('trusted_providers', 'claude,openai')
    expect(a.sentMessages[0]![1]).toContain('别人（非管理员）现在只能用：Claude、API')
    await a.cmds.handle(inbound('/set providers all'))
    expect(a.sentMessages[1]![1]).toContain('可以用所有已接上的服务')
    const g = setup({ isAdmin: () => false })
    await g.cmds.handle(inbound('/set providers claude'))
    expect(g.setConfig).not.toHaveBeenCalled()
    expect(g.sentMessages[0]![1]).toContain('仅管理员')
  })
  it('/mode says which providers share one key and what non-admins may use; /help lists what is actually registered', async () => {
    const { cmds, sentMessages } = setup({ registered: ['claude', 'agy'], config: { trusted_providers: ['claude'] } })
    await cmds.handle(inbound('/mode'))
    expect(sentMessages[0]![1]).toContain('/agy 用的是订阅 CLI：所有对话共用一把钥匙，没法按对话分权限；访客不能用。')
    expect(sentMessages[0]![1]).toContain('别人（非管理员）能用的：Claude（管理员设的）')
    await cmds.handle(inbound('/help'))
    expect(sentMessages[1]![1]).toContain('现在能用：/cc /agy')
    expect(sentMessages[1]![1]).toContain('订阅 CLI')
  })
})

describe('/mode provider notes', () => {
  it('shows per-provider status lines from bootstrap (codex version gap + probe result)', async () => {
    const { cmds, sentMessages } = setup({ registered: ['claude', 'codex'], notes: { codex: '你的 CLI 0.153.4(与 SDK 0.144.4 不同版,首次使用时真跑一句探测) · 未探测' } })
    await cmds.handle(inbound('/mode'))
    expect(sentMessages[0]![1]).toContain('Codex：你的 CLI 0.153.4(与 SDK 0.144.4 不同版，首次使用时真跑一句探测) · 未探测')
  })
})

describe('/set provider — 全局默认大脑(管理员)', () => {
  it('writes provider via config surface, tells the owner, and requests a restart; cc/api aliases resolve', async () => {
    const requestRestart = vi.fn()
    const { cmds, setConfig, sentMessages } = setup({ registered: ['claude', 'agy', 'openai'], isAdmin: () => true, requestRestart })
    await cmds.handle(inbound('/set provider agy'))
    expect(setConfig).toHaveBeenCalledWith('provider', 'agy')
    expect(sentMessages[0]![1]).toContain('默认改由 Gemini 来答')
    expect(sentMessages[0]![1]).toContain('重启')
    expect(requestRestart).toHaveBeenCalledWith('provider-change')
    await cmds.handle(inbound('/set provider api'))
    expect(setConfig).toHaveBeenLastCalledWith('provider', 'openai')
  })
  it('refuses unregistered / non-admin; no-op when already default', async () => {
    const a = setup({ registered: ['claude', 'agy'], isAdmin: () => true })
    await a.cmds.handle(inbound('/set provider cursor'))
    expect(a.sentMessages[0]![1]).toContain('还没接上')
    await a.cmds.handle(inbound('/set provider cc'))
    expect(a.sentMessages[1]![1]).toContain('默认已经由 Claude 来答')
    const g = setup({ isAdmin: () => false })
    await g.cmds.handle(inbound('/set provider agy'))
    expect(g.sentMessages[0]![1]).toContain('仅管理员')
  })
})

describe('probe(路由探针:只读)', () => {
  it('认得 /帮助 与模式命令,不认普通聊天', () => {
    const h = makeModeCommands({ getMode: () => ({ kind: 'solo', provider: 'claude' } as unknown as Mode), setMode: async () => {}, providers: () => ['claude' as ProviderId], tierOf: () => 'admin' as UserTier, sendMessage: async () => ({}) } as unknown as Parameters<typeof makeModeCommands>[0])
    for (const t of ['/帮助', '/both', '/chat', '/solo claude']) expect(h.probe(inbound(t)), t).toBe(true)
    for (const t of ['今天天气不错', '帮助', '任务 列表']) expect(h.probe(inbound(t)), t).toBe(false)
  })
})

describe('/set visit:社交不在时照存,但不说成「已开启」就完了(第三批 3b 第 3 步 3-2)', () => {
  it('社交好好的 ⇒ 照旧「每日串门已开启」', async () => {
    const { cmds, sentMessages, prefsData } = setup({ socialState: 'ok' })
    await cmds.handle(inbound('/set visit on'))
    expect(sentMessages.at(-1)?.[1]).toBe('每日串门已开启。')
    expect(prefsData.get('chat-1')).toMatchObject({ visit: true })
  })
  it('**社交关着 ⇒ 照存,并说开了社交才会去串门**(以前回「已开启」,等于说它会去,其实不会)', async () => {
    const { cmds, sentMessages, prefsData } = setup({ socialState: 'off' })
    await cmds.handle(inbound('/set 串门 开'))
    expect(prefsData.get('chat-1')).toMatchObject({ visit: true })
    expect(sentMessages.at(-1)?.[1]).toBe('记下了:每日串门开。不过社交现在关着,去设置里打开,开了社交才会去串门。')
  })
  it('社交开着却没起来 ⇒ 说没起来、去哪看,不劝他去开', async () => {
    const { cmds, sentMessages } = setup({ socialState: 'degraded' })
    await cmds.handle(inbound('/set visit on'))
    expect(sentMessages.at(-1)?.[1]).toBe('记下了:每日串门开。不过社交开着,但现在没起来,原因在「CC 现在怎么样」里。')
  })
  it('社交刚打开、还没重启 ⇒ 说重启后才生效', async () => {
    const { cmds, sentMessages } = setup({ socialState: 'pending' })
    await cmds.handle(inbound('/set visit on'))
    expect(sentMessages.at(-1)?.[1]).toBe('记下了:每日串门开。不过社交刚打开,重启 CC 后才生效。')
  })
  it('关串门不用提社交', async () => {
    const { cmds, sentMessages } = setup({ socialState: 'off' })
    await cmds.handle(inbound('/set visit off'))
    expect(sentMessages.at(-1)?.[1]).toBe('每日串门已关闭。')
  })
})

describe('斜杠命令一条一行(第三批 3d)', () => {
  it('认的斜杠词从命令行表推出来,跟以前手写的那份一字不差(没有新的被当成「不认识」,也没有悄悄多认)', () => {
    const { cmds } = setup()
    expect([...cmds.slashWords()].sort()).toEqual(['agy', 'api', 'both', 'cc', 'chat', 'codex', 'cursor', 'gemini', 'grok', 'help', 'mode', 'name', 'parallel', 'set', 'solo', 'stop', 'whoami'])
  })
  it('**主人的 /help 提到了每个认的词**(加了命令不写进 /help 就红);不提的几个写明为什么', async () => {
    // 不在 /help 里的:help 自己;both / parallel / chat 是 10-21 从微信退掉的(只回一句「去桌面开」),不该再招呼主人用
    const NOT_IN_HELP: Record<string, string> = { help: '就是它自己', both: '微信里已退役', parallel: '微信里已退役', chat: '微信里已退役' }
    const { cmds, sentMessages } = setup({ isAdmin: () => true })
    await cmds.handle(inbound('/help'))
    const help = sentMessages.at(-1)![1]
    const missing = cmds.slashWords().filter(w => !(w in NOT_IN_HELP) && !new RegExp(`/${w}\\b`, 'i').test(help))
    expect(missing).toEqual([])
  })
  it('命令表里的行:mode.<行>,最后是 /词兜底 mode.unknown;group 都是 mode', () => {
    const { cmds } = setup()
    const rows = cmds.commands()
    expect(rows.map(r => r.id)).toEqual(['mode.provider', 'mode.set', 'mode.solo', 'mode.mode', 'mode.multi', 'mode.stop', 'mode.whoami', 'mode.name', 'mode.help', 'mode.unknown'])
    expect(rows.filter(r => r.slashCatchAll).map(r => r.id)).toEqual(['mode.unknown'])
    expect(new Set(rows.map(r => r.group))).toEqual(new Set(['mode']))
  })
  it('除了兜底,任何一句话最多一行认领(先后因此无关紧要)', async () => {
    const { COMMAND_EXAMPLES, CHAT } = await import('./inbound/command-corpus')
    const { cmds } = setup()
    const rows = cmds.commands().filter(r => !r.slashCatchAll)
    const overlaps = [...COMMAND_EXAMPLES, ...CHAT, '/帮助', '/both', '/solo x', '/name 小明'].flatMap(t => {
      const claimed = rows.filter(r => { try { return r.probe(inbound(t)) } catch { return false } }).map(r => r.id)
      return claimed.length > 1 ? [`「${t}」 ⇒ ${claimed.join(', ')}`] : []
    })
    expect(overlaps).toEqual([])
  })
})

it.each(['/cc', '/codex', '/cursor', '/agy', '/grok'])('%s not connected sends the desktop handoff without install commands', async text => {
  const { cmds, sentMessages } = setup({ registered: [], tier: 'admin' })
  await cmds.handle(inbound(text))
  expect(sentMessages[0]?.[1]).toContain('到电脑上点一下接入')
  expect(sentMessages[0]?.[1]).not.toMatch(/curl|npm|HOME=| login/)
})
