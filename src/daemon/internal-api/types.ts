/**
 * internal-api types — extracted from the monolithic internal-api.ts split
 * into index/routes/types so the route table is no longer interleaved with
 * server lifecycle and middleware.
 *
 * See ./index.ts for createInternalApi (lifecycle, auth, dispatch loop) and
 * ./routes.ts for the route handler implementations.
 */
import type { Db } from '../../lib/db'
import type { WechatProjectsDep } from '../wechat-tool-deps'
import type { Journal } from '../../adapters/store/journal-store'
import type { ReplySinks } from '../reply-sinks'
import type { ConversationStore } from '../../ports/conversation-store'
import type { ProviderId } from '../../domain/conversation'
import type { PermissionMode } from '../../domain/capability-matrix'
import type { UserTier } from '../../domain/user-tier'

/**
 * RFC 03 P3: when conversation mode is parallel (or chatroom), the
 * `reply` route prefixes outgoing text with `[Display]` so the user
 * can tell which agent said what. The wechat-mcp child sends its own
 * provider id as `participant_tag` in the request body; the route looks
 * up the chat's persisted mode + the registered provider's display
 * name and decides whether to prefix.
 */
export interface InternalApiPrefixDeps {
  conversationStore: Pick<ConversationStore, 'get'>
  /** Resolves a provider id (the participant_tag) to the human-readable name. */
  providerDisplayName: (id: ProviderId) => string
  /**
   * Permission mode — 'strict' or 'dangerously'. Passed to capability-matrix
   * lookup() so that replyPrefix decision is matrix-driven rather than
   * a hardcoded mode.kind switch.
   */
  permissionMode: PermissionMode
}

/**
 * RFC 03 P4 — primary+tool mode. The `delegate-mcp` child posts here
 * when its `delegate_<peer>` tool fires. The handler runs the prompt
 * against a BARE-BONES peer SDK (no mcpServers) so the peer can't
 * recurse — recursion prevention is structural, not counter-based.
 *
 * The dispatch function may be set late via `setDelegate()` because
 * provider construction belongs to bootstrap which runs after
 * createInternalApi. Until set, the route returns 503.
 */
export interface InternalApiDelegateDep {
  recordOwnerWork?(callerChatId:string|undefined,peer:string,prompt:string,topicIds?:readonly string[]):((result:{ok:true;response:string}|{ok:false;reason:string})=>void)|null
  /**
   * Run a one-shot consultation against `peer` and return the assistant
   * text. The implementation owns provider construction + thread
   * spawn + close. ok=false should surface a user-readable reason.
   *
   * `cwd` (RFC 03 review #10): when present, peer is spawned with this
   * working directory so it can Read/Bash project files. Otherwise the
   * peer runs in a daemon-default scratch dir with no project access.
   */
  dispatchOneShot(peer: ProviderId, prompt: string, cwd?: string): Promise<
    | { ok: true; response: string; num_turns?: number; duration_ms?: number }
    | { ok: false; reason: string }
  >
  /** List of accepted peer ids — for 400 validation. */
  knownPeers(): ProviderId[]
  /**
   * 话题 T3(2026-11-05):主人自己的会话发起的咨询,从话题拣一份简报接在 prompt 后面;回答成功后写回碰到的话题。
   * 判「是不是主人」在它自己里面(按令牌里的 chat);缺席 ⇒ 不加、不写。
   */
  topics?: {
    brief(callerChatId: string | undefined, prompt: string): Promise<{ text: string; topicIds: string[] } | null>
    writeBack(topicIds: readonly string[], peer: string, prompt: string, response: string): Promise<void>
  }
}

/**
 * Ilink-bound message-sending deps (RFC 03 P1.B B1). These call out to
 * the WeChat client over ilink — the riskiest slice with real side
 * effects. main.ts wires them as closures over `ilink.sendMessage` etc.
 */
export interface InternalApiIlinkDep {
  /** Reply text to a chat. Returns ilink's raw shape (msgId or error) — the route handler reshapes for the agent. */
  sendReply(chatId: string, text: string): Promise<{ msgId: string; error?: string }>
  /** Push a local file (absolute path) to a chat. */
  sendFile(chatId: string, path: string): Promise<void>
  /**
   * 报一样已经送出去的东西给媒体镜像(2026-10-18,companion/media-mirror.ts):联网表情发的是临时下载,
   * 存进表情库之后按库里的文件名报,App 对话页才取得到图。没接 ⇒ 不报。
   */
  noteSentMedia?(chatId: string, m: { kind: 'sticker'; file: string; label: string }): void
  /** Edit a previously-sent message. */
  editMessage(chatId: string, msgId: string, text: string): Promise<void>
  /** Broadcast text to all online users; returns success/failure counts. */
  broadcast(text: string, accountId?: string): Promise<{ ok: number; failed: number }>
}

/**
 * 桌宠 turn 的组装闭包(CC 桌宠 Phase B)。返回 core/pet-turn.ts 的纯推导结果;
 * 输入的采集在 wiring/pipeline-deps.ts(那里才有 ownerChatId / sessionManager /
 * petSignals / 消息库)。命名成型是为了 routes-pet.test.ts 能不 cast 就构造 deps。
 */
export type PetTurnDep = () => Promise<import('../../domain/pet-turn').PetTurnPayload>

export interface InternalApiDeps {
  /** 文件夹权限探针(测试注入;缺省 createFsAccessMonitor())。 */
  fsAccess?: import('../../lib/fs-access').FsAccessMonitor
  /** 设置时的系统权限(屏幕录制 / 文件夹;测试注入;缺省按 fsAccess 现造一个,见 setup-permissions/service.ts)。 */
  setupPermissions?: import('../setup-permissions/service').SetupPermissions
  /** State directory; the token file is written under here. */
  stateDir: string
  /** Optional instance supplied by an isolated harness; defaults to the real registry. */
  tokenRegistry?: import('./token-registry').TokenRegistry
  /** Daemon process pid — exposed by /v1/health for smoke tests. */
  daemonPid: number
  /**
   * 网络守护冻住的那几件任务(routes-matters 给 GET /v1/matters 打「已暂停」标记用;matter 与工作台任务同 id)。
   * 架构终态 A5:工作台整个搬进 src/features/workbench、桌面路由自己挂,这里只剩这一个窄口,由 workbench 模块 `provide`。
   */
  workbenchSuspended?: () => readonly { taskId: string }[]
  /** 桌面读了一件事的详情(S3b):记「在电脑上看过」,一件事的提议到点就不再推手机。由 workbench 模块 `provide`。 */
  desktopSeen?: (matterId: string) => void
  /** 「一件事」读写面(routes-matters);与工作台一样晚绑定。 */
  roster?: import('../../ports/roster').RosterReader
  places?: import('../../ports/places').PlacesReader
  matters?: import('../../app/matters/service').MattersService
  /** 主人那条对话用哪个服务 / 模型(routes-owner-chat-model);手机和桌面共用。没接 ⇒ 503。 */
  ownerChatModel?: import('../../ports/owner-chat-model').OwnerChatModelPort
  /** 「谁来做」(routes-assignments);手机和桌面共用。没接 ⇒ 503。 */
  assignments?: import('../../ports/assignments').AssignmentsPort
  /** 「CC 的连接」(spec 2026-10-01);main.ts 在 pipeline 接好后 setConnections。 */
  connections?: () => import('../connections').ConnectionsSnapshot
  /** 订阅额度(daemon/subscription-quota):界面读合并好的那份,主人另一台电脑往里报。只读本机文件,不向供应商查。 */
  subscriptionQuota?: Pick<import('../subscription-quota/service').SubscriptionQuota, 'connection' | 'receive'>
  /** 切换某台配对过的中继手是否为「这是我用的电脑」(POST /v1/hands/own)。 */
  setOwnComputer?: (id: string, active: boolean) => { ok: true; id: string; active: boolean; online: boolean } | { ok: false; error: string }
  /** 手侧桌面主入口代理（Step 3）：仅在 hand daemon 上注入。 */
  handProxy?: HandProxyPort
  // 桌面「连接手机」(phoneConnect)归手机功能(src/features/phone),`/v1/phone/*` 由 phone 模块自己挂。
  // 记忆(memory / memoryProjectsRoot / memoryLlm / memoryNightly)归记忆功能(src/features/memory),路由由 memory 模块自己挂。
  /**
   * SQLite handle — 配置改动 / 社交路由的审计(记忆删除的审计随记忆功能走了,它自己拿 db)。
   * Optional so tests / partial wirings that don't need the audit path
   * still construct the api.
   */
  db?: Db
  /** Project registry (RFC 03 P1.B B3). */
  projects?: WechatProjectsDep
  /** Persist a wechat user's display name (RFC 03 P1.B B3). */
  setUserName?: (chatId: string, name: string) => Promise<void>
  /**
   * Publish a Markdown page to a one-time URL (RFC 03 P1.B B5).
   */
  sharePage?: (
    title: string,
    content: string,
    opts?: { needs_approval?: boolean; chat_id?: string; account_id?: string },
  ) => Promise<{ url: string; slug: string }>
  /**
   * Re-issue a URL for an existing page (RFC 03 P1.B B5).
   */
  resurfacePage?: (
    q: { slug?: string; title_fragment?: string },
  ) => Promise<{ url: string; slug: string } | null>
  /**
   * Ilink message-sending family (RFC 03 P1.B B1). When wired, the
   * /v1/wechat/{reply,send_file,edit_message,broadcast} routes are
   * served. `reply_voice` 归语音功能(src/features/voice,自己挂路由)。
   */
  ilink?: InternalApiIlinkDep
  /**
   * Optional reply-sink registry (app-conversation-channel, Stage 0). When
   * a sink is open for a chat, `POST /v1/wechat/reply` captures the reply
   * into it instead of ilink-sending — the app channel reads the turn's
   * output back from the sink. Absent ⇒ WeChat reply path unchanged.
   */
  replySinks?: ReplySinks
  /**
   * Optional outbound tap (打猎战利品, 2026-09-03). Unlike replySinks this
   * does NOT divert — it observes a copy of what goes out so the hunt tick
   * can record what it shared. Absent ⇒ nothing observed, send unchanged.
   */
  outboundTaps?: { observe(chatId: string, text: string): void }
  /**
   * 回复交付(spec 2026-10-03-reply-delivery):attach / message 路由登记到它上面;dispatcher 用它给
   * 共享令牌(agy-static)认本轮的聊天。缺失 ⇒ attach 503。
   */
  replyDelivery?: import('../reply-delivery').ReplyDeliveryRuntime
  /**
   * 伙伴日志的包袱水位(桌宠「带了什么回来」那一轴,routes-presence 用)。只读这一口:读写路由 `/v1/journal*`
   * 归日志模块自己挂(src/features/journal)。缺失 ⇒ presence 503,不是空包袱。
   */
  journal?: Pick<Journal, 'summary'>
  /**
   * Optional mode-aware reply prefixing (RFC 03 P3). When wired, the
   * `reply` route consults `conversationStore` for the chat's mode and
   * prefixes `[Display]` in parallel + chatroom modes. Without this,
   * tags supplied by clients are silently ignored (legacy solo behaviour).
   */
  prefix?: InternalApiPrefixDeps
  /**
   * Optional delegate dispatch (RFC 03 P4). Late-binding via
   * `InternalApi.setDelegate()` because the bare delegate providers
   * are constructed inside bootstrap, which runs after createInternalApi.
   */
  delegate?: InternalApiDelegateDep
  /**
   * Optional conversation controller — exposes setMode so the
   * POST /v1/conversation/set-mode route can flip a chat's mode
   * programmatically (same coordinator path that /cc /codex use).
   * Decoupled from the full ConversationCoordinator surface so the
   * route table doesn't import coordinator internals.
   */
  conversation?: {
    setMode(chatId: string, mode: import('../../domain/conversation').Mode): void
  }
  /**
   * Optional app-conversation-channel converse dep (voice arc, Stage 0,
   * Task 2). Encapsulates the whole owner-session turn — synthesizes an
   * inbound message for the owner chat, dispatches it through the real
   * coordinator, and captures the reply via a reply-sink (see
   * ../reply-sinks.ts) instead of ilink-sending it — so the route table
   * never has to import coordinator internals.
   *
   * Late-bound: main.ts wires this in after bootstrap constructs the
   * coordinator (mirrors `conversation` above). POST /v1/companion/converse
   * returns 503 until this is set.
   *
   * Throws `Error('reply_sink_busy')` when a turn is already in flight for
   * the owner chat (route maps to 409), or a distinct error when the owner
   * chat isn't configured yet (route maps to 503); any other rejection maps
   * to 500.
   */
  companionConverse?: (text: string, origin?: 'desktop' | 'phone', images?: import('../app-reply').ConverseImage[]) => Promise<import('../app-reply').ConverseResult>
  /**
   * CC 桌宠的「在做什么」(spec 2026-09-05-cc-desktop-pet §5.1)。整段推导 +
   * 输入采集在 wiring/pipeline-deps.ts 的闭包里(主人 chatId、会话在飞、
   * pet-signals 的三个时间戳、待决权限),这里只留一个函数位。
   *
   * Late-bound:和 companionConverse 一样,要等 bootstrap 造出 coordinator /
   * sessionManager 之后 main.ts 才 setPetTurn。没设之前 GET /v1/companion/pet
   * 返回 503 pet_not_wired。
   */
  petTurn?: PetTurnDep
  /**
   * 在场变了的信号(S5):pet-signals、待决权限、一件事的 feed、write-hints(新消息、matters 行、觅食台、看到哪了)这几个写口一动就回调。
   * `presence` 主题(GET /v1/subscribe/presence)据此重算;不给 ⇒ 主题只靠到点和兜底重算。返回退订。
   */
  presenceChanged?: (cb: () => void) => () => void
  /**
   * 待决权限的两个面(spec §6)。list/resolve 都直接落到 ilink-glue 的
   * PendingPermissions —— 和微信「y/n <hash>」是同一个 consume(),所以桌面
   * 拍板之后微信那条提示也随之失效。main.ts 直接接线(不需要 late-bind:
   * PendingPermissions 在 ilink adapter 里,早于 bootstrap)。
   */
  phoneJoinApprovals?: () => import('../../lib/phone-join-approval').PhoneJoinApprovals | undefined
  permissions?: {
    list(): import('../pending-permissions').PendingPermissionView[]
    resolve(hash: string, decision: import('../../ports/workbench').PermissionDecision, reason?: string): boolean | string
  }
  /**
   * 自改流水线跟主人打交道的三件事(spec 2026-09-18-self-change-pipeline)。
   * 流水线本身是 daemon 外面的一个 CLI 进程,没有 ilink 连接也不知道主人是谁,
   * 所以「报进展 / 问 y-n / 查拍板」都得回到 daemon 来。main.ts 直接接线
   * (和 permissions 一样不需要 late-bind:两者都只依赖 ilink adapter)。
   * 没接线时三条路由 503 self_change_not_wired。
   */
  selfChange?: import('../self-change-glue').SelfChangeDep
  /**
   * Optional A2A deps — undefined when a2a_listen is not configured.
   * When absent, POST /v1/a2a/send returns 503.
   */
  a2a?: {
    registry: import('../../ports/a2a').A2ARegistry
    client: import('../../ports/a2a').A2AClient
    /** Read/write events store — used by dashboard activity + counts routes. */
    eventsStore: import('../../adapters/store/a2a-events-store').A2AEventsStore
    recordEvent: (event: {
      direction: 'in' | 'out'
      agent_id: string
      text: string
      urgency?: 'normal' | 'critical'
      // 与 A2AEventsStore 的 EventStatus 保持一致 —— 'unknown_agent' 刻意不在
      // 其中,原因见 a2a-events-store.ts。
      status: 'ok' | 'auth_failed' | 'http_error' | 'timeout' | 'agent_paused' | 'dropped_no_operator_chat'
      http_status?: number
    }) => void
    /** True when the a2a HTTP listener is configured and running. */
    serverEnabled: boolean
    /** Base URL of the a2a listener, e.g. "http://0.0.0.0:9000". Null when disabled. */
    baseUrl: string | null
  }
  /**
   * 社交模块(src/features/social)交出来的窄口 —— 只给桌宠的「在串门」(presence)读;串门的路由归模块自己挂。
   * 社交没起(没开 / 降级)⇒ 缺席,桌宠不显示串门。
   * 只写结构:internal-api 不能 import 功能目录(功能的模块清单要引这里的类型,会成环)。
   */
  socialView?: {
    activeVisit(): import('../../domain/companion-presence').ActiveVisit | null
  }
  /**
   * Knowledge Kernel (Phase 01, T3) — the daemon-owned KnowledgeStore +
   * semanticSearch backing /v1/knowledge/*. Undefined until main.ts wires
   * it (openKnowledge(root) + the imported semanticSearch function), in
   * which case every /v1/knowledge/* route returns 503 knowledge_not_wired.
   * `search` is passed as a plain function reference (not wrapped) so
   * routes-knowledge.ts never has to import search.ts's internals — it just
   * calls `deps.knowledge.search(deps.knowledge.store, opts)`.
   *
   * Agent-facing Search (Task 2) — `embedder` is the ONE shared,
   * long-lived embed-subprocess service used by both the indexer and the
   * query path, so both embed in the same model space (see
   * ../../adapters/knowledge/embedder-service.ts). `embedQuery` is a thin
   * convenience wrapper (`embedder.embed([t]).then(v => v[0])`) for routes
   * that just need one query vector. Both are undefined when the indexer
   * isn't configured (no resolvable embed script) even though `store`/
   * `search` are present — `knowledge_enabled` alone doesn't guarantee an
   * embed script resolved.
   */
  /** chat_history 工具后端(provider-handoff 的 Amp 式逃生口)— 消息库
   *  的窄读面。main.ts 注入 makeMessagesStore(db) 的两个方法。 */
  messages?: {
    listRange(chatId: string, opts: { limit: number; beforeTs?: string }): Promise<Array<{ ts: string; direction: string; kind: string; text: string }>>
    search(chatId: string, query: string, limit: number): Promise<Array<{ ts: string; direction: string; kind: string; text: string }>>
  }
  /**
   * 某个 chat 最近一条**入站**消息的时间(ISO),没有则 null —— 桌宠状态
   * (`GET /v1/companion/presence`)判断「主人/客人真的在跟我说话」的唯一依据。
   * 不能拿 `listSessions()` 的 `lastUsedAt`:打猎、关心推送、提醒这些伙伴自己的
   * 外发也会 bump 它,于是打猎那一拍熊就说「在跟你聊」,而主人一个字都没说。
   * main.ts 注入的是与 `messages` 同一个 `makeMessagesStore(db)` 实例的方法;
   * 未接线 ⇒ 每个会话都当 null(没有入站证据就不算在聊)。
   */
  latestInboundTs?: (chatId: string) => Promise<string | null>
  knowledge?: {
    store: import('../../ports/knowledge').KnowledgeStore
    search: typeof import('../../domain/knowledge/search').semanticSearch
    embedder?: import('../../adapters/knowledge/embedder-service').EmbedderService
    embedQuery?: (t: string) => Promise<number[]>
    /**
     * Graph Query (Knowledge Graph inproc, Task 5) — the store-backed
     * accessor over graph.db (contacts/edges, Task 4's `rebuildGraph`),
     * built by `core/knowledge/graph-query.ts`'s `makeGraphQueryApi`. Unlike
     * `embedder`/`embedQuery`, this needs no embed script — it's present
     * whenever `knowledge_enabled` is configured (graph rebuild runs
     * independently of the semantic indexer). Undefined ⇒ every
     * `/v1/knowledge/graph/*` route 503s knowledge_not_wired, same posture
     * as `knowledge` itself being undefined.
     */
    graph?: import('../../domain/knowledge/graph-query').GraphQueryApi
    /**
     * Facts + Person (Knowledge Facts/Person inproc, Task 4) — the
     * candidate-feed/record/query API over facts.db (Task 1) built by
     * `core/knowledge/facts.ts`'s `makeFactsApi`, and the unified
     * per-contact brief composite built by `core/knowledge/person.ts`'s
     * `makePersonApi`. Same posture as `graph` above: present whenever
     * `knowledge_enabled` is configured; undefined ⇒ the corresponding
     * `/v1/knowledge/facts/*` or `/v1/knowledge/person/*` route 503s
     * knowledge_not_wired.
     */
    facts?: import('../../domain/knowledge/facts').FactsApi
    person?: import('../../domain/knowledge/person').PersonApi
  }
  /** 配对码 (spec §7) — late-bound by main.ts from bootstrap.pairing. Undefined
   *  (⇒ /v1/pair/* 503) until mailbox_relays is configured AND late-bind runs. */
  pairing?: {
    start(): Promise<import('../../app/pairing').PairStartResult>
    accept(code: string): Promise<import('../../app/pairing').PairResult>
  }
  /**
   * Optional per-turn outcome store — backs GET /v1/turns. Undefined in
   * minimal embeddings / tests, in which case the route returns 503.
   */
  turns?: import('../../ports/turn-records').TurnRecordStore
  /**
   * Optional live-session lister — backs GET /v1/sessions and the
   * sessions_live count in GET /v1/health. A thunk (not the SessionManager
   * itself) because the manager is constructed AFTER internal-api registers;
   * main.ts closes over the bootstrap ref. Returns null until bootstrap wired
   * it (route then 503s).
   */
  ownerContext?: () => readonly import('@wechat-cc/protocol/desktop-api').OwnerContextStatusT[]
  listSessions?: () => readonly {
    alias: string; path: string; providerId: string; chatId: string; lastUsedAt: number
  }[] | null
  /** Optional daemon-health probe — backs heartbeat_fresh in GET /v1/health.
   *  main.ts wires it to isHeartbeatFresh(server.heartbeat). */
  heartbeatFresh?: () => boolean
  /** 开机时拉消息循环起了几个 / 该起几个(`self deploy` 健康门);null = 拉消息还没接上。 */
  polling?: () => { eligible: number; started: number } | null
  /**
   * 本进程在跑的到底是哪一版 —— backs `version` in GET /v1/health。桌面更新器换入
   * 新 .app 后旧 daemon 不会被杀(2026-09-16 实测),app 若看不到后台版本就无从发现
   * "后台还是旧的"。cli = package.json 版本;head = 启动时加载的 git commit(打包版为
   * null);boot_at = 本进程启动时刻。
   */
  version?: () => { cli: string; head: string | null; boot_at: string }
  currentModelFor?: (providerId: import('../../lib/provider-ids').KnownProviderId) => string | undefined
  /**
   * Optional session releaser — backs POST /v1/sessions/release (admin
   * remediation: force-release a wedged session so the next message spawns a
   * fresh subprocess). A late read of the bootstrap module (internal-api/module.ts). 503 when unwired.
   */
  releaseSession?: (k: { alias: string; providerId: string; chatId: string }) => Promise<void>
  modelCatalog?: (providerId: string) => Promise<import('../../ports/agent-provider').AgentModelCatalog | undefined>
  /** true = 没有目录,只能手写;'fallback' = 有目录,读不到时才手写(自定义网关)。 */
  manualModelSetting?: (providerId: string) => boolean | 'fallback'
  ownerModelSettings?: () => { chatId: string; provider: string; mode: import('../../domain/conversation').Mode } | null
  setOwnerModel?: (chatId: string, mode: Extract<import('../../domain/conversation').Mode, {kind: 'solo'}>) => void
  changeModel?: (scope: import('../../app/session-manager').ModelChangeScope, write: import('../../app/session-manager').ModelChangeWrite) => Promise<import('../../app/session-manager').ModelChangeResult>
  /**
   * Optional restart trigger — backs POST /v1/daemon/restart. main.ts schedules
   * a graceful shutdown + process.exit shortly after (so the HTTP response
   * flushes first); launchd/systemd KeepAlive respawns. 503 when unwired.
   */
  requestRestart?: () => void
  deployReadiness?: () => { compiled: boolean; execPath: string; stateDir: string; parentPid: number; bootAt: string; idle: boolean }
  /** Optional log hook so api activity surfaces in channel.log. */
  /**
   * Optional `fields` arg lands in channel.log.jsonl when wired (the
   * daemon's real `log` impl supports it; test stubs may ignore).
   */
  log?: (tag: string, line: string, fields?: Record<string, unknown>) => void
  /**
   * self-restart idle signal (spec 2026-08-03). Called on every
   * AUTHENTICATED NON-GET request — those are the owner acting in the app,
   * and most of them (customer-review, plugin install, memory write, …)
   * touch neither mw-messages nor SessionManager, so without this the idle
   * check would happily restart the daemon out from under a running one.
   * ABSENT ⇒ no-op, exactly as before this feature existed.
   */
  markInboundActivity?: () => void
  /**
   * Per-chat prefs read for reply splitting (活人感, spec 2026-07-09).
   * ABSENT ⇒ splitting disabled (tests/embedded keep single-send
   * behavior). Wired ⇒ split defaults ON unless the chat set split:false.
   */
  getChatPrefs?: (chatId: string) => { split?: boolean }
  /** Injectable sleep for chunk pacing; absent ⇒ real setTimeout. */
  sleepMs?: (ms: number) => Promise<void>
  /**
   * Shared chat-prefs writer for the set_chat_pref tool (POST /v1/chat-prefs).
   * Absent ⇒ the route 503s chat_prefs_not_wired.
   */
  setChatPref?: (chatId: string, patch: { care?: 'off' | 'low' | 'high'; split?: boolean }) => { care?: 'off' | 'low' | 'high'; split?: boolean }
  /** LLM 通道体检 (llm-health.ts) — late-bound (needs the
   *  provider registry). GET /v1/llm/health 503s until set. */
  cliSetup?: import('../cli-setup').CliSetup
  llmRefreshProvider?: (id: string) => Promise<boolean>
  llmHealth?: import('../llm-health').LlmHealth
  /** Registered provider ids (registry.list) — set alongside llmHealth. */
  llmRegistered?: () => string[]
  /** 执行者叫什么(收敛清单 ⑥,registry.namesOf)— set alongside llmHealth。桌面「AI 服务」各处读 GET /v1/llm/health 的 names。 */
  llmNames?: (id: string) => import('../../domain/provider-display-names').ExecutorNames
  /** provider id → 自配 base_url(如 openai-compatible 的国内/本地端点),
   *  给网络体检探真实端点用。set alongside llmHealth. */
  llmEndpoints?: () => Record<string, string>
  /** Graphical-settings-panel link minter (settings-panel.ts, late-bound). */
  settingsLink?: () => Promise<string | null>
  /** 外部 agent CLI 自动升级引擎(main.ts 通过 setCliUpgrade 接进来;没接 ⇒ /v1/cli/* 回 503)。 */
  cliUpgrade?: import('../cli-upgrade/engine').CliUpgrader
  /**
   * Resolves the default admin chat_id (access.json's single admin) — the
   * owner for /v1/turn and the workbench entry context. Wired eagerly in main.ts
   * (not late-bound — it only needs loadAccess + loadCompanionConfig, both
   * available before bootstrap runs).
   */
  resolveAdminChatId?: () => string | null
  /**
   * 故障记录存取(Task 8, spec 2026-08-03-connection-health §8)— backs
   * GET /v1/health/incidents. Late-bound by main.ts's `setIncidents()` after
   * bootstrap constructs the health runtime (`wireHealth`'s makeHealthRuntime
   * owns the one IncidentStore instance backed by health-incidents.json;
   * internal-api must share that SAME instance, not a second one pointed at
   * the same file — state-store loads its data once at construction and
   * doesn't re-read on every `get()`, so a second instance would go stale).
   * undefined ⇒ the route returns an empty list, not 503 — "no incidents
   * recorded yet" is a normal state.
   */
  incidents?: import('../health/incident-store').IncidentStore
  /**
   * Subsystem degraded-boot (spec 2026-08-17) — supervisor 状态表快照,
   * GET /v1/health 的 `subsystems` 字段。undefined ⇒ 字段输出空数组
   * (minimal-deps 测试路径)。
   */
  subsystems?: () => import('../subsystems').SubsystemStatus[]
  /**
   * GET /v1/health 的 `guard` 字段(2026-10-02):网络守护此刻的判断。
   * undefined ⇒ 字段不输出(老 daemon / minimal-deps 测试路径)。
   */
  guard?: () => GuardHealth
  /**
   * GET /v1/health 的 `plugins` 字段:启动时实际加载的插件快照
   * (src/daemon/plugins/health.ts)。null ⇒ bootstrap 还没接线完;
   * undefined ⇒ 字段不输出(老 daemon / minimal-deps 测试路径)。
   */
  /** 开机探测失败、正在退避重探的外部 CLI provider(2026-10-04)。GET /v1/health.provider_probes。 */
  providerProbes?: () => import('../bootstrap/provider-probe').ProbeRetryStatus[]
  /** 真回合里被拒着的执行者(地区不可用;provider-refusals.ts)。GET /v1/health.provider_refusals。 */
  providerRefusals?: () => Record<string, import('../provider-refusals').ProviderRefusal>
  plugins?: () => import('../plugins/health').PluginsHealth | null
  /** Passive outbound link health from ilink-glue (spec 2026-08-22-outbound-health). */
  outbound?: () => import('../ilink/outbound-health').OutboundHealth
  /**
   * busy-registry hold (spec 2026-08-11 §2, Task 4 step 1) — index.ts's
   * dispatcher holds a token for the duration of every AUTHENTICATED
   * NON-GET request's handler await (label `api:${method} ${path}`),
   * released in a finally right after the handler settles. This is the
   * "still working" complement to `markInboundActivity` above: the mark
   * only proves someone showed up a moment ago, this proves the request
   * is still in flight RIGHT NOW, so the idle self-restart check (which
   * reads busy()) doesn't kill a slow customer-review / plugin-install /
   * memory-write mid-flight. ABSENT ⇒ no-op, exactly as before this
   * feature existed. GET is deliberately excluded — same rationale as
   * markInboundActivity (the dashboard polls GET every 5s forever).
   */
  holdBusy?: (label: string) => () => void
  /**
   * busy-registry 的 label 快照(spec 2026-09-03-companion-presence §2.2)——
   * 桌宠状态推导用。bootstrap 模块的晚读(ctx.late),同 holdBusy;bootstrap 之前返回 []。
   */
  busyLabels?: () => string[]
  /**
   * Mint an env-only per-session token — mirrors `InternalApi.mintSessionToken`
   * below (see there for the full contract). Set INTERNALLY by
   * createInternalApi (index.ts) right after it constructs its token
   * registry, BEFORE the HTTP listener starts accepting requests — so every
   * route handler that runs sees this populated even though wiring callers
   * (main.ts's `registerInternalApi({...})` literal) never pass it in.
   * Optional purely because of that construction order, not because a route
   * should treat it as routinely absent; routes-federation.ts still guards
   * with `if (!deps.mintSessionToken)` and 503s (defense in depth — a route
   * handler must never assume infra plumbing outside its own file stayed
   * correct, same posture as the other `_not_wired` guards in this file).
   */
  mintSessionToken?: (
    tier: UserTier,
    sessionKey: string,
    opts?: import('./token-registry').MintTokenOpts,
  ) => string
  /**
   * Optional test-conversation runner — backs POST /v1/selftest/converse
   * (spec 2026-09-18-self-maintenance §1). A late read of the bootstrap module wired in
   * internal-api/module.ts: it closes over
   * the bootstrap registry plus this same internalApi's mintSessionToken /
   * invalidateSession, so it can't exist before bootstrap constructs the
   * provider registry.
   *
   * This field itself is wired UNCONDITIONALLY in internal-api/module.ts (the HTTP port
   * opens before the bootstrap module is up, same as every other
   * late-read field) — so "the field is present but bootstrap isn't
   * ready yet" is a real, reachable window, not just a test-only shape.
   * Returns `null` in exactly that window; the route treats BOTH "field
   * absent" and "field present but returned null" as 503
   * `selftest_not_wired`, matching the spec's "未接线 503". Never called by
   * the desktop app — only the `wechat-cc selftest chat` CLI (separate
   * task), driven with the operator token.
   */
  selftestConverse?: (input: {
    providerId: string
    text: string
    resumeSessionId?: string
  }) => Promise<import('../selftest').SelftestConverseResult | null>
}

export type HomeEntryState = NonNullable<import('@wechat-cc/protocol').ConnectionsT['homeEntry']>

export interface HandProxyResult {
  status: number
  body: unknown
  headers?: Record<string, string>
  onSent?: Array<() => void>
  cause?: string
}

export interface HandProxyContext {
  method: string
  url: URL
  body: unknown
  headers?: Headers
  signal?: AbortSignal
  callLocal(overrideHeaders?: Headers): Promise<HandProxyResult>
}

export interface HandProxyPort {
  getHomeEntry(): HomeEntryState
  isHomeOnly(routeKey: string): boolean
  handle(ctx: HandProxyContext): Promise<HandProxyResult | null>
  dispose(): void
}

/** 可以晚绑定的那些依赖 —— 只有这里列的键能经 `provide` 交进来。 */
export const LATE_KEYS = [
  'delegate', 'conversation', 'a2a', 'socialView', 'knowledge', 'pairing', 'incidents',
  'cliSetup', 'llmRefreshProvider', 'llmHealth', 'llmRegistered', 'llmNames', 'llmEndpoints',
  'workbenchSuspended', 'desktopSeen', 'matters', 'ownerChatModel', 'assignments', 'roster', 'places', 'companionConverse', 'petTurn', 'settingsLink', 'connections', 'subscriptionQuota', 'setOwnComputer', 'handProxy',
  'cliUpgrade',
] as const satisfies readonly (keyof InternalApiDeps)[]
export type LateKey = typeof LATE_KEYS[number]
export type LateDeps = { [K in LateKey]?: NonNullable<InternalApiDeps[K]> }

export interface InternalApi {
  /** Start listening on 127.0.0.1:0; resolves once bound. */
  start(): Promise<{ port: number; tokenFilePath: string; operatorTokenFilePath: string }>
  /** Stop the HTTP server and (optionally) clean up the token file. */
  stop(opts?: { unlinkToken?: boolean }): Promise<void>
  /** Bound port. Throws if accessed before start() resolves. */
  port(): number
  /** Filesystem path of the token file. */
  tokenFilePath(): string
  /**
   * 晚绑定(重构第二批步 6b):bootstrap / wireMain 之后才造得出来的服务,一次交进来一批。
   * 以前是 24 个 setX 方法,加一样服务要改四处(这里、index.ts、lifecycle.ts、main.ts);现在只在 `LATE_KEYS` 加一个名字。
   * 没交进来之前,对应的路由照旧 503(xxx_not_wired)或空,行为不变。传 undefined 的键忽略,不会清掉已有的。
   */
  /** 功能模块挂上自己的路由(表里标了 module 的那几条,架构终态 A3)。key 没标这个模块 / 重复 ⇒ 抛。 */
  mount(module: import('@wechat-cc/protocol/routes').ModuleName, routes: RouteTable): void
  provide(patch: LateDeps): void
  /** 三轴 presence 的共用入口(随身 CC 手机页经此读,不自己拼输入)。null = journal 没接。 */
  getPresence(): Promise<import('../../domain/companion-presence').Presence | null>
  /**
   * Mint an env-only per-session token granting `tier`, keyed by `sessionKey`
   * (`provider/alias/chatId`). The daemon injects it into that session's MCP
   * children; the route layer resolves the tier from it.
   *
   * `opts` (security review fix round 1, federation mint) narrows the
   * minted token below its raw `tier` — a `routeAllow` set restricts it to
   * specific routes (same mechanism `registerOperatorToken` uses) and/or a
   * `ttlMs` gives it a bounded lifetime instead of living until daemon
   * restart. Omitting `opts` reproduces the pre-existing unrestricted,
   * unlimited-lifetime session token exactly — every caller before this fix
   * keeps its current behavior unchanged.
   */
  mintSessionToken(
    tier: import('../../domain/user-tier').UserTier,
    sessionKey: string,
    opts?: import('./token-registry').MintTokenOpts,
  ): string
  /** Revoke every token minted for a session (called on release/evict/close). */
  invalidateSession(sessionKey: string): void
  /** 手机设置面板的窄接口:同一个注册表,只能登记 / 查 / 撤 / 列 device 与 link 令牌(梳理第 6 步)。 */
  panelTokens: import('./token-registry').PanelTokens
  /**
   * 面板收到的 `/v1/*` 交给内部 API 同一个分发(P3b)。`caller` 是面板认过的 device / link 令牌;
   * 别的 origin、令牌 routeAllow 里没有、或路由表那一行没有 `phone` 块 ⇒ 401 / 403,处理器不跑。
   */
  panelDispatch: PanelDispatch
}

/**
 * 面板 → 内部 API 分发(P3b):帧预算与出生地由面板交进来(它知道传输)。
 * `cause`(P3c-1):只有面板进程里的旧路由别名(legacy-routes.ts)这样调 —— 处理器报了原始错误码(`RouteResult.cause`)
 * 就放进回包头 `x-cc-cause`,别名据此换成手机那一列的码。从网上来的请求设不了它(opts 由面板代码给),所以 `/v1` 的契约不变。
 */
export type PanelDispatch = (
  req: Request,
  caller: import('./token-registry').TokenInfo,
  opts: { frameBudget: number; client: 'app' | 'web'; cause?: true },
) => Promise<Response>

/** 别名要的原始错误码放在这个回包头里(只在 `opts.cause` 时有;别名读完就丢,不出面板)。 */
export const PANEL_CAUSE_HEADER = 'x-cc-cause'

/**
 * 处理器的回包。`cause`(可选,P3c-1):错误回包背后的原始码(抛出来的那个),不进正文、不上 127.0.0.1 的线 ——
 * 只给面板里的旧路由别名换手机那一列的码用(`/v1` 回的是桌面那一列,有的码桌面列改了名,别名就认不回来)。
 */
export type RouteResult = { status: number; body: unknown; cause?: string; headers?: Record<string,string> }

/**
 * Each route handler receives the parsed query (always present) and the
 * parsed JSON body (POST only; null on GET). Returns { status, body } —
 * no streaming, no manual res manipulation.
 *
 * The optional third param carries the resolved caller identity (tier +
 * token origin + chatId when the token is a session token) — see index.ts's
 * dispatcher. Optional so existing handlers that ignore it keep compiling
 * unchanged; routes that need caller-scoped authorization (e.g. memory/*)
 * read it explicitly.
 */
export type RouteHandler = (
  query: URLSearchParams,
  body: unknown,
  caller?: {
    tier: UserTier
    origin: import('./token-registry').TokenOrigin
    chatId?: string
    recordMatterPlan?: import('./token-registry').RecordMatterPlan
    /** 经令牌注册表认证的会话键,仅供绑定当前主人轮次。 */
    sessionKey?: string
    /** 来自已认证设备令牌的 ID，供设备级权限检查。 */
    deviceId?: string
    /**
     * 共享令牌(`agy-static`)在 daemon 交付模式下绑定到的那一轮的聊天(回复交付第 2 步):令牌里读不出 chat,
     * daemon 按「这家 provider 此刻正在跑的那一轮」认。`sharedTurn` 说明绑定结果(bound / none / ambiguous)。
     * 只有附件路由与发送类的 chat 范围门用它;`chatId` 照旧是令牌里读出来的(agy-static 永远没有)。
     */
    turnChatId?: string
    sharedTurn?: 'bound' | 'none' | 'ambiguous'
    /**
     * 只在从手机设置面板那一口进来时有(P3b;局域网直连和隧道都是):回包要裁的处理器按这个字节预算裁
     * (`framedTooLarge` 那一套)。127.0.0.1 进来的不带 ⇒ 不裁。
     */
    frameBudget?: number
    /** 同上,只在面板那一口有:原生 App 还是浏览器 /m(出生地,phone-client.ts 的判法)。operator ⇒ 桌面,不带这个字段。 */
    client?: 'app' | 'web'
  },
  /**
   * signal:调用方断开时中止(长轮询的路由用;其余忽略)。
   * onSent:回包真写出去之后再调(没写出去 / 调用方已断 ⇒ 不调)。
   */
  ctx?: { headers?: Headers; signal: AbortSignal; onSent(cb: () => void): void },
) => Promise<RouteResult> | RouteResult

export type RouteTable = Record<string, RouteHandler | undefined>

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * /v1/health 的 guard 块(守护 v2)。source=off ⇒ 守护关着(不拦)。safe 只是**信号**:
 * safe=false 时只有需要保护的调用暂停 —— `paused` 才说「此刻有需要保护的接口在用、被停了」。
 */
export interface GuardHealth {
  enabled: boolean
  source: 'bx' | 'probe' | 'off'
  safe: boolean
  detail: string
  ip: string | null
  checked_at: string | null
  /** guard.json 的信号来源设置:auto(装了 bx 只认 bx)/ probe(强制用探测)。 */
  signal_source?: 'auto' | 'probe'
  /** 已配置 / 在用的 provider 里有没有需要保护的。 */
  protected_in_use?: boolean
  /** = enabled && !safe && protected_in_use:有需要保护的调用此刻被暂停。 */
  paused?: boolean
  /** 已配置 / 在用的 provider 各自的分类。 */
  providers?: Array<{ id: string; model: string | null; host: string | null; protected: boolean; kind: string; label: string; reason: string }>
  /** 此刻被网络守护冻住(暂停)的任务数(主人 2026-10-03:probe 来源连续两次不安全 ⇒ 暂停,不停)。 */
  suspended?: number
  /** 被冻住的任务。 */
  suspended_tasks?: Array<{ task_id: string; title: string; provider: string; since: string }>
}
