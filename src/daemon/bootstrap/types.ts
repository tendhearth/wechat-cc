import type { SessionManager } from '../../app/session-manager'
import type { TierProfile } from '../../domain/user-tier'
import type { ProviderRegistry } from '../../app/provider-registry'
import type { ConversationCoordinator, TurnRecord } from '../../app/conversation-coordinator'
import type { ConversationStore } from '../../ports/conversation-store'
import { formatInbound } from '../../domain/prompt-format'
import type { ProviderId, Mode } from '../../domain/conversation'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import type { WechatSend, WechatPermissions, WechatCompanionControls } from '../../ports/wechat'
import type { Db } from '../../lib/db'
import type { AgentConfig, AgentProviderKind } from '../../lib/agent-config'
import type { AppendInput } from '../../adapters/store/a2a-events-store'
import type { YiHub } from '../../app/yi-hub'
import type { DelegateDispatch } from './delegate'
import type { SendAssistantText } from './fallback-reply'
import type { HealthRuntime } from '../health'

export interface BootstrapDeps {
  noteMatterApproval?:import('../../adapters/executors/chat-approval').ChatApprovalChannel['noteMatterApproval']
  resolveMatterPlan?:import('../../adapters/executors/chat-approval').MatterPlanResolver
  resolveTerminalParticipation?:import('../../adapters/executors/chat-approval').TerminalParticipationResolver
  makeContextRotation?: (parts: {resolve(chatId:string):{alias:string;path:string}|null;registry:ProviderRegistry; getMode(chatId:string):Mode|undefined;holdBusy(label:string):()=>void;effectiveTarget(key:import('../../app/session-manager').InFlightKey,model?:string):import('../../lib/network-gate').CallTarget}) => import('../../app/context-rotation').ContextRotation

  stateDir: string
  /** 只当手(--hand-only):不接微信、不向全局 CLI 注入指向本机空壳库的 wechat MCP。 */
  handOnly?: boolean
  /**
   * 网络闸门(2026-10-02,main.ts 建):provider registry / SessionManager / 协调器都接它。
   * 缺省 = 不拦(测试 / 最小嵌入)。
   */
  networkGate?: import('../../lib/network-gate').NetworkGate
  /** 工作台正占着这个目录 / 原生会话 ⇒ 会话管理拒 acquire(SessionManagerOptions.executionGuard);缺省 = 不冲突。 */
  executionGuard?: (path: string, providerId: string, nativeId: string | null) => boolean
  /** 微信那一侧只用这几样(架构终态 A6 窄口,src/ports/wechat.ts):回复 / 通知、发文件、工具权限卡、提示词里「主动关心开没开」。 */
  ilink: Pick<WechatSend, 'sendMessage' | 'sendFile'> & Pick<WechatPermissions, 'askUser' | 'resolvePermission'> & { companion: WechatCompanionControls }
  loadProjects: () => { projects: Record<string, { path: string; last_active: number }>; current: string | null }
  lastActiveChatId: () => string | null
  /** Third `fields` arg lands in the JSONL sidecar (channel.log.jsonl) for
   *  programmatic/AI consumers — the real daemon log impl accepts it; the
   *  coordinator already relies on it for auth_failed + turn records. */
  log: (tag: string, line: string, fields?: Record<string, unknown>) => void
  /**
   * Optional persistence sink for the coordinator's per-turn TurnRecord.
   * main.ts wires this to the SQLite turn_records store so internal-api's
   * GET /v1/turns can serve them and they survive a daemon restart. Omitted
   * in tests / minimal embeddings — the JSONL log line still happens.
   */
  onTurnRecord?: (record: TurnRecord) => void
  /** Mint/invalidate per-session internal-api tokens — main.ts wires these to
   *  the internal-api token registry so each session's MCP children carry the
   *  caller's tier. Omitted in tests / minimal embeddings. */
  mintSessionToken?: (tier: import('../../domain/user-tier').UserTier, sessionKey: string, limits?: { routeAllow: ReadonlySet<string> }) => string
  invalidateSession?: (sessionKey: string) => void
  /**
   * Test/harness override for agy's tier-C global MCP config target dir
   * (ProviderDeps['agyGeminiConfigDir'], threaded straight through to
   * `setupAgyGlobalMcp`). Always undefined in production — never wire this
   * from main.ts. Exists so a test that wants to exercise the real
   * ~/.gemini/config write path can point it at a mkdtemp'd dir instead;
   * omitted under a test runner, that write is skipped entirely rather
   * than defaulting to the operator's real home dir.
   */
  agyGeminiConfigDir?: string
  /**
   * Used when projects.current is unset. Prevents silent message drops on
   * fresh installs — matches v0.x UX where messages routed to the daemon's
   * launch cwd by default.
   */
  fallbackProject?: () => { alias: string; path: string } | null
  dangerouslySkipPermissions?: boolean
  /**
   * 主人自己的对话走放行规则(2026-10-25,core/permission-rules/chat.ts):Claude 的 canUseTool、Gemini gate、openai gate
   * 每次调用现取。规则那一层(终端会话功能里的 permission-gate)和回复交付都比 bootstrap 晚 / 在外面接线,所以是个函数。
   * 不给 / 回 null ⇒ 对话不看规则(测试 / 最小嵌入和以前一样)。
   */
  chatOwnerRules?: () => import('../../adapters/permission-rules/chat').ChatOwnerRules | null
  agentProviderKind?: AgentProviderKind
  /**
   * When provided, the standalone wechat-mcp stdio MCP server (RFC 03 §5)
   * is registered with both providers as `wechat`. The MCP child
   * process gets these env vars on spawn:
   *    WECHAT_INTERNAL_API        = baseUrl
   *    WECHAT_INTERNAL_TOKEN_FILE = tokenFilePath
   * Without this field, providers run with only the legacy in-process
   * `wechat` MCP — the stdio path is purely additive in P1.A. (P1.B
   * migrates the in-process tools and removes the legacy server.)
   */
  internalApi?: {
    baseUrl: string
    tokenFilePath: string
  }
  /**
   * Caller may inject a pre-built ConversationStore so the same instance
   * is shared with internal-api's reply-prefix lookup (RFC 03 P3). When
   * omitted, buildBootstrap creates its own — preserves test-time isolation
   * but means main.ts's internal-api can't see mode flips.
   */
  conversationStore?: ConversationStore
  /**
   * Daemon-owned SQLite connection (PR7). buildBootstrap doesn't open
   * its own — main.ts does and threads it in so all stores share one
   * file + one process-wide writer.
   */
  db: Db
  /**
   * Resolve a chat's effective proactive-care level (proactive-care design
   * §5/§7): chat-prefs override ∪ default_chat_id fallback. Read per-spawn
   * (like `careLevelFor`'s siblings `currentModelFor` / `buildInstructions`
   * itself) so a `/set care` flip applies without a daemon restart. Absent
   * ⇒ the care prompt section is NEVER included for any chat — tests and
   * minimal embeddings that don't wire this stay byte-identical to before
   * the care feature existed. Wiring the actual thunk (chat-prefs +
   * companion default_chat_id) happens in main.ts (Task 7).
   */
  careLevelFor?: (chatId: string) => 'off' | 'low' | 'high'
  /**
   * Resolve a chat's local sticker library tags (image-stickers design §5),
   * tri-state (owner-onboarding design §C2 — see
   * `BuildSystemPromptArgs.stickerTags` for the full contract): `null` means
   * sticker prefs are OFF for this chat (no section at all); `[]` means
   * prefs are ON but the library is empty (cold-start unlock variant); a
   * non-empty array means prefs are ON and the library has tags (normal
   * section). Read per-spawn (like `careLevelFor`'s siblings) so a
   * newly-saved sticker (or a `/set stickers` flip) shows up in the prompt
   * without a daemon restart. Absent thunk ⇒ `index.ts` defaults to `null`
   * ⇒ NEITHER sticker section is ever included for any chat — tests and
   * minimal embeddings that don't wire this stay byte-identical to before
   * the sticker feature existed. Wiring the actual thunk (sticker store
   * lookup, disambiguating pref-off from empty-library) happens in main.ts.
   */
  stickerTagsFor?: (chatId: string) => string[] | null
  /**
   * Resolve a chat's persona content + whether it may cultivate persona.md
   * (persona design §2). Read per-spawn (like `careLevelFor`'s siblings) so
   * a hand-edited persona.md shows up in the prompt without a daemon
   * restart. Absent ⇒ BOTH the persona identity section and the
   * persona-cultivation section are NEVER included for any chat — tests and
   * minimal embeddings that don't wire this stay byte-identical to before
   * the persona feature existed. Wiring the actual thunk (owner-chat
   * memory/persona.md read via `default_chat_id`) happens in main.ts.
   */
  personaFor?: (chatId: string) => { content?: string; cultivate?: boolean }
  /**
   * Resolve a chat's core-memory block — a small, always-loaded excerpt of
   * THIS chat's own profile.md (core-memory-injection design §2). Read
   * per-spawn (like `careLevelFor`'s siblings) so a memory_write update to
   * profile.md shows up on the very next turn without a daemon restart.
   * Unlike `personaFor` (which reads the OWNER chat's persona.md via
   * `default_chat_id`), this reads the CALLING chat's OWN dir — each chat
   * gets its own core memory, not the owner's. Absent ⇒ the core-memory
   * section is NEVER included for any chat — tests and minimal embeddings
   * that don't wire this stay byte-identical to before this feature
   * existed. Wiring the actual thunk (per-chat memory/profile.md read,
   * capped to CORE_MEMORY_MAX_CHARS) happens in main.ts.
   */
  coreMemoryFor?: (chatId: string) => string
  /**
   * Resolve a chat's curated long-term memory (memory.md), nightly-curated
   * and rendered for the prompt (Task 1's `renderForPrompt`, trailer
   * stripped). When present, `buildSystemPrompt` injects this INSTEAD of
   * `coreMemoryFor`'s profile excerpt (nightly memory tidy design, Task 8).
   * Absent ⇒ falls back to `coreMemoryFor` — byte-identical to before this
   * feature existed.
   */
  curatedMemoryFor?: (chatId: string) => string
  /** 主人原话 owner.md(记忆编辑设计稿 2026-10-23 §1):只对主人自己的对话返回内容,其余 ''。Absent ⇒ 不注入。 */
  ownerMemoryFor?: (chatId: string) => string
  /**
   * 今天的草稿 today-draft.md(同日失忆修复,2026-10-01):CC 白天写进 profile.md 的新行,
   * 由 internal-api 的 memory/write 路由派生。只随 curatedMemoryFor 注入。Absent ⇒ 不注入。
   */
  todayDraftFor?: (chatId: string) => string
  /**
   * Daemon-distilled objective plugin knowledge for this chat (knowledge.md),
   * read fresh per spawn + capped. Injected right after core memory. Absent
   * thunk / empty ⇒ section omitted (knowledge-distillation design, D1).
   */
  knowledgeMemoryFor?: (chatId: string) => string
  /**
   * Resolve whether a chat is still in the "刚认识" (just-met) phase
   * (onboarding-curiosity design §2). Read per-spawn (like `careLevelFor`'s
   * siblings) so the section drops off mid-conversation once the message
   * count crosses the threshold, with no daemon restart. Absent ⇒ the
   * new-relationship prompt section is NEVER included for any chat — tests
   * and minimal embeddings that don't wire this stay byte-identical to
   * before this feature existed. Wiring the actual thunk (sync message
   * count vs. NEW_RELATIONSHIP_MSG_COUNT) happens in main.ts.
   */
  newRelationshipFor?: (chatId: string) => boolean
  /**
   * Resolve whether the companion-offer prompt section (owner-onboarding
   * design §C1) should be added for this chat: owner chat AND companion
   * proactive-tick is off AND this chat's inbound message count has
   * crossed `NEW_RELATIONSHIP_MSG_COUNT` — i.e. exactly the chats where
   * `newRelationshipFor` has ALREADY flipped to false (same threshold,
   * opposite side), so the two sections are naturally mutually exclusive.
   * "Owner chat" here is `resolveAdminChatId`'s admins-membership-based
   * resolution (NOT `default_chat_id` compared directly — that field is
   * ONLY ever set inside `companion_enable`, so on a fresh install it's
   * null, and a direct compare would deadlock: the offer could never fire
   * until companion had already been enabled once and later disabled). See
   * `companion/offer-eligibility.ts`'s `companionOfferEligible` (fix round
   * 1) for the actual predicate main.ts's thunk delegates to — that's what
   * makes this admins-membership-based, hence guest-safe by construction
   * even though the section carries no separate tier gate. Read per-spawn
   * (like `careLevelFor`'s siblings) so an `/companion_enable` call or
   * crossing the threshold mid-conversation applies without a daemon
   * restart. Absent ⇒ the companion-offer prompt section is NEVER included
   * for any chat — tests and minimal embeddings that don't wire this stay
   * byte-identical to before this feature existed.
   */
  companionOfferFor?: (chatId: string) => boolean
  /**
   * Resolve whether the bubble-replies prompt section (行为流式气泡回复
   * design) should be added for this chat. Read per-spawn (like
   * `careLevelFor`'s siblings) so a `/set split off` flip applies without a
   * daemon restart. Absent ⇒ the bubble-replies section is NEVER included
   * for any chat — tests and minimal embeddings that don't wire this stay
   * byte-identical to before this feature existed. Unlike `careLevelFor`,
   * there is deliberately NO tier gate here: `reply` is guest-allowed (it's
   * not a memory_write-gated capability), so a guest chat gets the same
   * bubble guidance as an owner chat. Wiring the actual thunk (chatPrefs
   * `split` — same pref that gates route-level mechanical splitting)
   * happens in main.ts.
   */
  bubbleRepliesFor?: (chatId: string) => boolean
  /**
   * App-conversation-channel reply-sink registry (session-serialization
   * design, Task 2 Part B) — the SAME shared instance main.ts passes to
   * internal-api (its `POST /v1/wechat/reply` route) and to
   * wireMain/pipeline-deps (companionConverse's open/close). Only
   * `capture` is used here, threaded into the coordinator's
   * sendAssistantText fallback so plain-text app-turn replies (no `reply`
   * tool call) land in the open sink instead of leaking to WeChat. Absent
   * ⇒ fallback text always ilink-sends (tests / minimal embeddings stay
   * byte-identical to before this feature existed).
   */
  replySinks?: { capture: (chatId: string, text: string) => boolean }
  /** 旁听(不改道)—— 让 sendAssistantText 的 fallback 路径也进战利品清单。 */
  outboundTaps?: { observe: (chatId: string, text: string) => void }
  /**
   * 回复交付(spec 2026-10-03-reply-delivery)—— main.ts 里造的**同一个**实例,也传给
   * internal-api(attach / message 路由)和 wireMain(伙伴推送、app 轮)。
   * 不接(测试 / 最小嵌入)⇒ wire-coordinator 就地造一个只会直发微信的(交付只有这一条路,D3)。
   */
  replyDelivery?: import('../reply-delivery').ReplyDeliveryRuntime
  /**
   * 桌宠信号(spec 2026-09-05-cc-desktop-pet §5.1)—— main.ts 里造的**同一个**
   * 实例,也传给 wireMain/pipeline-deps(读的那一头在 GET /v1/companion/pet)。
   * bootstrap 只写两笔:coordinator 的 onTurnEvent 里的 tool_call,和 recordTurn
   * 末尾的回合结束。可选:不接就整套不写不读,老 fixture 逐字节不变。
   */
  petSignals?: import('../pet-signals').PetSignals
  /**
   * self-restart (spec 2026-08-03-daemon-self-restart-on-stale-code) —
   * graceful-shutdown-then-exit(0) so launchd's KeepAlive respawns a fresh
   * process with fresh code. main.ts wires this to the SAME closure it
   * passes to internal-api's requestRestart (POST /v1/daemon/restart).
   * Optional and deliberately so: when omitted, buildBootstrap skips the
   * self-restart mechanism entirely — no HEAD read, no activity marker, no
   * check added to the idle-sweep tick. Tests / minimal embeddings that
   * don't wire this stay byte-identical to before this feature existed.
   */
  requestRestart?: () => void
  /**
   * CC 开口那道门(第三批 3a)。门在 wireMain 里才造(它要 App 那条路),比 bootstrap 晚;社交那几条通知都在运行时才发,
   * 所以这里给懒取(main.ts 的 Ref,只 set 一次)。取不到 ⇒ 那句通知不发、记一行,**不退回直接发**。
   */
  speech?: () => import('../speech/policy').SpeechPolicy | null
}

export interface Bootstrap {
  contextRotation?: import('../../app/context-rotation').ContextRotation
  sessionManager: SessionManager
  sessionStore: import('../../ports/session-store').SessionStore
  conversationStore: ConversationStore
  registry: ProviderRegistry
  coordinator: ConversationCoordinator
  resolve: (chatId: string) => { alias: string; path: string } | null
  formatInbound: typeof formatInbound
  sdkOptionsForProject: (alias: string, path: string, tierProfile: TierProfile, chatId: string, mcpEnv?: Record<string, string>, appendInstructions?: string, spawnContext?: { permissionMode: import('../../domain/capability-matrix').PermissionMode; conversationMcp?: boolean }) => Promise<Options>
  /**
   * The single provider-agnostic system-prompt assembler. SessionManager calls
   * it once per spawn and forwards the result via SpawnContext.appendInstructions;
   * each provider injects it through its own transport. `chatId` gates the
   * per-chat sections (currently: the care section, via `deps.careLevelFor`).
   * Exposed for tests.
   */
  buildInstructions: (providerId: ProviderId, tierProfile: TierProfile, chatId: string, model?: string, actualMcp?: { wechat: boolean; delegate: boolean }) => string
  /** 这家执行者现在用哪个模型(session-manager 起会话时问的同一个;输出评测也照它起会话)。可选:测试里的假 boot 没有它。 */
  currentModelFor?: (providerId: ProviderId) => string | undefined
  /** Daemon-default provider id — what new chats get until user runs `/cc` or `/codex`. */
  defaultProviderId: ProviderId
  /** 各 provider 一句话状态(/mode 显示)。可选:测试里的假 boot 没有它。 */
  providerNotes?: () => Partial<Record<ProviderId, string>>
  /** 启动时加载的 git commit;打包版 / 非仓库为 null。health.version 用。可选:测试里的假 boot 没有它。 */
  codeHead?: string | null
  /** 启动时实际加载的插件快照(GET /v1/health.plugins)。可选:测试里的假 boot 没有它。 */
  pluginsHealth?: import('../plugins/health').PluginsHealth
  /** 开机 `--version` 探测失败、正在退避重探(或已晚注册)的外部 CLI provider(2026-10-04)。
   *  GET /v1/health.provider_probes。可选:测试里的假 boot 没有它。 */
  providerProbes?: () => import('./provider-probe').ProbeRetryStatus[]
  /** daemon 关停时清掉重探计时器。可选:测试里的假 boot 没有它。 */
  stopProviderProbes?: () => void
  /** 立刻重探一家开机探测失败的 provider(CLI 自动升级器升完时用)。可选:测试里的假 boot 没有它。 */
  refreshInstalledProvider?: (id: string) => Promise<boolean>
  reprobeProvider?: (id: string) => Promise<boolean | null>
  /** Backward-compat alias for defaultProviderId. Pre-P2 callers expected this name. */
  agentProviderKind: ProviderId
  /**
   * RFC 03 P4 — one-shot delegate dispatcher. main.ts wires this into
   * internal-api via setDelegate() right after buildBootstrap returns.
   * Optional `cwd` per RFC 03 review #10.
   */
  dispatchDelegate: DelegateDispatch
  /**
   * A2A deps — instantiated by bootstrap so main.ts can late-bind them
   * into internal-api via setA2A(). Undefined when a2a_listen is not
   * configured (a2aServer is null in that case too). Also undefined ⇔
   * a2a-server 子系统降级(wireA2aServer 抛错,spec 2026-08-17).
   */
  a2aDeps?: {
    registry: import('../../ports/a2a').A2ARegistry
    client: import('../../ports/a2a').A2AClient
    eventsStore: import('../../adapters/store/a2a-events-store').A2AEventsStore
    recordEvent: (event: AppendInput) => void
    serverEnabled: boolean
    baseUrl: string | null
  }
  /**
   * Running A2A HTTP server — null when a2a_listen is not configured.
   * Stopped by its module's own (bootstrap/wire-a2a-server.ts a2aServerModule) — the container stops it,
   * also when boot didn't finish. Tests that build a bootstrap and never stop the container stop it themselves.
   */
  a2aServer: import('../../adapters/a2a/a2a-server').A2AServer | null
  /**
   * 乙 v2 BRAIN hub — present only when yi_hub_listen is configured.
   * pipeline-deps reads this to route ws-transport hands via the hub.
   */
  yiHub?: YiHub
  /** 手端复用交办任务的加密连接，只有握手成功后才能发终端消息。 */
  yiCli?: import('../../app/yi-hand').YiCliClient
  /** 手端桌面主入口 RPC 客户端（Step 3）。 */
  yiHand?: import('../../app/yi-hand').YiHand
  /** 手和家里那台的连接现在通不通。类型写在这里,不从 yi-relay-client 引:那样会绕成循环依赖。 */
  homeConnection?: () => 'connected' | 'disconnected' | 'unknown'
  /**
   * Loaded agent config — the same in-memory reference used by wiring closures.
   * Mutations (e.g. setBotName) are visible to all closures that hold this ref.
   */
  agentConfig: AgentConfig
  /**
   * Fallback-reply sender — same closure the coordinator's fallback path
   * uses (see `sendAssistantText` local in `buildBootstrap`). Exposed here
   * so wiring seams OUTSIDE the coordinator turn loop (e.g. pipeline-deps'
   * "揭晓 <id>" reveal dispatch) can push a one-off operator-facing message
   * without a full agent turn. `undefined` only when no ilink.sendMessage
   * was wired (rare test/embedding harnesses) — see makeSendAssistantText.
   */
  sendAssistantText?: SendAssistantText
  /**
   * 社交(spec 2026-09-04-wish-postcard 之后的形状)— present only when
   * `social_enabled` + `social_disclosure_policy` are both configured (and at
   * least one registered provider offers a cheapEval). Undefined otherwise —
   * the feature stays fully inert (no /a2a/letter handler, no /v1/social/*).
   *
   * 两块,一块信道一块心愿:`penpal` 是笔友信道本身(写信 / 串门),`wish`
   * 是派心愿 / 收明信片,late-bound 进 internal-api by main.ts(mirrors
   * `a2aDeps`/`setA2A`)。
   */
  social?: {
    penpal: {
      sendLetter(channel: string, text: string): Promise<{ ok: boolean; error?: string; letter_id?: string }>
      resendLetter(letterId: string): Promise<{ ok: boolean; error?: string; letter_id?: string }>
      channelStore: import('../../ports/penpal-channel').ChannelStore
      letterStore: import('../../features/social').LetterStore
      startVisit(channelRowId?: string): Promise<{ ok: true; id: string; channel: string } | { ok: false; reason: string }>
      /** 进行中的串门(spec 2026-09-03-companion-presence)。 */
      activeVisit(): import('../../domain/companion-presence').ActiveVisit | null
      /** 可自动串门的真信道(spec 2026-09-05-companion-plan)。 */
      provenChannels(): Array<{ id: string; label: string }>
    }
    /** 派心愿 / 收明信片(spec 2026-09-04-wish-postcard)。onInbound 留在
     *  wire-social 内部 —— 信封只从 correspondent 一个口进来。 */
    wish: Omit<import('../../features/social').WishService, 'onInbound'>
    /** 介绍(spec 2026-09-04-introduction)。onInbound 留在 wire-social 内部 ——
     *  信封只从 correspondent 一个口进来。 */
    intro: Omit<import('../../features/social').IntroService, 'onInbound'>
  }
  /**
   * Anonymous pen-pal channel (Task 8/10/11) — present only once a channel
   * has been opened via the reveal flow. Undefined otherwise, so the "回信
   * <channel> <text>" dispatch seam in pipeline-deps.ts stays a clean no-op
   * (falls through to a normal turn) until Task 11 wires the real
   * correspondent in.
   */
  penpal?: {
    sendLetter(channel: string, text: string): Promise<{ ok: boolean; error?: string }>
  }
  /**
   * This daemon's stable-unique self slug (pairing-code design §2), resolved
   * exactly ONCE at boot via `resolveSelfAgentId` and shared by every wiring
   * seam that self-reports an agent_id to a peer — wireSocial's outbound
   * a2a_id, wirePairing's own-card `self_id`, and pipeline-deps'
   * exec/hands delegate path (`delegateToHand`). A single shared value is
   * what stops a slug-minting daemon from broadcasting two different
   * identities to its peers.
   */
  selfId: string
  /**
   * 配对码 (spec §7) — the daemon-side pairing engine. Present only when
   * mailbox_relays is configured (the rendezvous relay is the daemon's own
   * `mailbox_relays[0]`). The WeChat 「配对」 dispatch seam (pipeline-deps)
   * and internal-api /v1/pair/* routes read this; undefined ⇒ inert (no-op /
   * 503), same posture as `boot.social`/`boot.penpal`.
   */
  pairing?: import('../../app/pairing').PairingEngine
  /**
   * Knowledge Kernel (Phase 01, T5) — the daemon-owned KnowledgeStore + the
   * Query-face `semanticSearch` function, present only when
   * `knowledge_enabled` is configured (default off — opt-in during the
   * walking-skeleton slice; see docs/superpowers/plans/2026-07-12-knowledge-
   * kernel-phase01.md Task 5). Unlike `social`/`a2aDeps`, this needs no
   * main.ts late-bind: `openKnowledge` only needs `stateDir`, which is
   * available before `buildBootstrap` runs, so main.ts can pass this same
   * shape straight into `registerInternalApi`'s `knowledge` dep (T3).
   * Exposed here so bootstrap tests can assert the config gate and so the
   * store can be closed in test teardown. In production it is closed by the
   * knowledge module (wire-knowledge.ts) when the container stops, like the A2A
   * server — tests that never stop the container close it themselves.
   *
   * Agent-facing Search (Task 2) — `embedder` is the ONE shared, long-lived
   * embed-subprocess service (../../adapters/knowledge/embedder-service.ts)
   * used by both the indexer (this file's knowledge cycle) and the query
   * path (internal-api's `embedQuery`); it is NOT closed between cycles,
   * only on daemon shutdown (main.ts). Exposed here (mirrors `store` above)
   * so main.ts can close it. `embedQuery` mirrors
   * InternalApiDeps['knowledge']['embedQuery'] — see that doc comment.
   * Both undefined when `knowledge_enabled` is on but no embed script
   * resolved (store/search are still present in that case).
   */
  knowledge?: {
    store: import('../../ports/knowledge').KnowledgeStore
    search: typeof import('../../domain/knowledge/search').semanticSearch
    embedder?: import('../../adapters/knowledge/embedder-service').EmbedderService
    embedQuery?: (t: string) => Promise<number[]>
    /** 实际在用的向量化路径(2026-10-06,状态总览):js 起不来退回 Python 时是 js_fell_back;没有向量化是 none。 */
    embedStatus?: () => 'js' | 'python' | 'js_fell_back' | 'none'
    /**
     * Graph Query (Knowledge Graph inproc, Task 5) — the store-backed
     * accessor over graph.db, built by `core/knowledge/graph-query.ts`'s
     * `makeGraphQueryApi`. Unlike `embedder`/`embedQuery`, present
     * unconditionally whenever `knowledge_enabled` is on (graph rebuild
     * needs no embed script) — see the field's doc comment on
     * `InternalApiDeps['knowledge']` for the full rationale, which this
     * mirrors.
     */
    graph?: import('../../domain/knowledge/graph-query').GraphQueryApi
    /**
     * Facts + Person (Knowledge Facts/Person inproc, Task 5) — mirrors
     * `InternalApiDeps['knowledge'].facts`/`.person` (internal-api/types.ts):
     * the candidate-feed/record/query API over facts.db built by
     * `core/knowledge/facts.ts`'s `makeFactsApi`, and the unified
     * per-contact brief composite built by `core/knowledge/person.ts`'s
     * `makePersonApi`. Same posture as `graph` above: present whenever
     * `knowledge_enabled` is configured.
     */
    facts?: import('../../domain/knowledge/facts').FactsApi
    person?: import('../../domain/knowledge/person').PersonApi
  }
  /**
   * Connection-health runtime (connection-health design, Task 7) — wraps the
   * two-state health machine + failure classifier + incident store + notify
   * policy behind two entry points, `onFailure`/`onSuccess`. Constructed
   * unconditionally via `./wire-health.ts` so it exists BEFORE
   * `registerPolling` starts the long-poll loops (main.ts wires
   * `health.onSuccess`/`onFailure` into `startLongPollLoops`'s `health` dep,
   * and `health.health.shouldSuspend` into `buildTickBodies`'s `health` dep).
   */
  health: HealthRuntime
  /**
   * busy-registry hold (spec 2026-08-11 §1/§2) — "work is happening" signal
   * for long tasks that don't go through SessionManager (A2A delegate,
   * customer-review, social forage/respond, internal-api non-GET requests,
   * companion push/ingest/introspect ticks). Each caller wraps its run with
   * `const release = boot.holdBusy(label); try { ... } finally { release() }`
   * (or the fire-and-forget `.finally(release)` shape used by the
   * background coroutines). Always present — the underlying registry
   * (src/daemon/busy-registry.ts) is constructed unconditionally in
   * buildBootstrap, independent of whether self-restart itself is enabled
   * via `deps.requestRestart`. The self-restart idle check reads
   * `busyRegistry.busy()` directly (see ./wire-self-restart.ts), so a held
   * token here is exactly what stops the idle self-restart from killing a
   * long task mid-flight.
   */
  holdBusy: (label: string) => () => void
  /** busy-registry label 快照(spec 2026-09-03-companion-presence)。 */
  busyLabels: () => string[]
  /**
   * self-restart (spec 2026-08-03-daemon-self-restart-on-stale-code) — mark
   * "inbound activity happened now". Wired by main.ts's wireMain (via
   * pipeline-deps' `messages` dep) into mw-messages' `markInboundActivity`,
   * so the self-restart check's `quietFor()` signal reflects real traffic
   * instead of staying at Infinity forever. Present only when
   * `deps.requestRestart` was provided to buildBootstrap (self-restart
   * enabled); undefined otherwise — mw-messages already treats
   * `markInboundActivity` as optional, so this stays a clean no-op.
   */
  markInboundActivity?: () => void
}

/**
 * bootstrap 拆分(spec 2026-09-27-bootstrap-split §2)—— index 在前几步造好、
 * 多个 wire-* 共用的东西。每个 wireX(deps, ctx) 的第二个参数;各 wire 只 Pick
 * 自己要的键。`configuredAgent` 在 index 里是第 5 步才有的,前面的 wire 拿不到它。
 */
export interface BootstrapCtx {
  log: BootstrapDeps['log']
  stateDir: string
  db: Db
  configuredAgent: AgentConfig
}
