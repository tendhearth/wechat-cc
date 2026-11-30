import type { ProviderId } from '../domain/conversation'
import type { SessionStore } from '../ports/session-store'
import type { AgentDispatchContext, AgentEvent, AgentSession } from '../ports/agent-provider'
import { assertCallAllowed, classifyWith, sessionCallTarget, type CallTarget, type NetworkGate } from '../lib/network-gate'
import { providerCallTarget, type ProviderRegistry } from './provider-registry'
import { tierNameFromProfile, sessionAuthEnv, type TierProfile, type UserTier } from '../domain/user-tier'
import type { PermissionMode } from '../domain/capability-matrix'
import { pathsConflict, canonicalClaimPath } from '../lib/claim-paths'
import { log } from '../lib/log'
import { contextBytes } from '../domain/context-continuation'
import { isContextOverflow } from '../lib/provider-error-code'
import { ONEOFF_INSTRUCTIONS } from '../domain/answer-target'
import type { ContextRotation } from './context-rotation'

export interface SessionManagerOptions {
  contextRotation?: ContextRotation
  maxConcurrent: number
  idleEvictMs: number
  /**
   * 别处(工作台)正占着这个目录 / 这个原生会话 ⇒ true,acquire 与派发都拒(`native_session_busy`)。
   * 构造时给一个读口,调用时现取:工作台比会话管理晚建,还没有就当不冲突。
   */
  executionGuard?: (path: string, providerId: string, nativeId: string | null) => boolean
  /**
   * Provider catalogue (RFC 03 §3.3 / P2). The manager dispatches each
   * acquire() to the right provider instance based on the providerId
   * argument. Two providers can hold concurrent sessions on the same
   * alias — solo-mode chats on different providers do not interfere.
   */
  registry: ProviderRegistry
  /**
   * When present, the manager persists the SDK-reported session_id per
   * (alias, provider, chatId) and passes it back as `resume` on the next
   * spawn — slashing daemon-restart cold-start from ~10 s to <3 s.
   */
  sessionStore?: SessionStore
  /** Stored session_id older than this is treated as stale. Default 7 d. */
  resumeTTLMs?: number
  /**
   * Called whenever a session is released — by the coordinator (timeout /
   * auth-fail self-heal) OR internally (LRU `enforceCapacity`, idle
   * `sweepIdle`, `shutdown`). Wired to the internal-api token registry so the
   * session's per-session auth token is revoked, NOT just the coordinator's
   * explicit releases. `sessionKey` is `provider/alias/chatId` (matches the
   * coordinator's mint key). Centralising here is the single chokepoint that
   * covers every eviction path. Optional — omitted when no registry is wired.
   */
  invalidateSessionToken?: (sessionKey: string) => void
  /**
   * Mint a per-session internal-api token for (tier, sessionKey), wired to the
   * token registry. Called once per real spawn; the tier is recovered from the
   * acquire's tierProfile. Paired with `invalidateSessionToken` at release.
   */
  mintSessionToken?: (tier: UserTier, sessionKey: string, limits?: { routeAllow: ReadonlySet<string> }) => string
  /** Determines tool visibility. The notebook routes separately authorize the session bearer. */
  isNotebookOwnerChat?: (chatId: string) => boolean
  /**
   * Assemble the per-session system prompt for (providerId, tierProfile,
   * chatId), called ONCE per real spawn (cache miss) — the daemon owns
   * prompt content (provider/peer/companion/delegate config + tier-gated
   * sections), the provider just injects the returned string via its
   * transport. Mirrors the `mcpEnv` seam. The `chatId` param enables
   * per-chat prompt sections — currently the care section (gated on this
   * chat's care level), with per-chat persona a likely future addition.
   * Omitted in tests/embeddings → `appendInstructions` is left off the
   * SpawnContext entirely.
   */
  buildInstructions?: (providerId: ProviderId, tierProfile: TierProfile, chatId: string, model?: string, actualMcp?: { wechat: boolean; delegate: boolean }) => string
  /**
   * The pinned model id for a (provider) spawn, read per-spawn so a `/model`
   * switch applies without a daemon restart. Returns undefined when no pin
   * applies to this provider (provider falls back to its construction default).
   * Same place + posture as `buildInstructions`.
   */
  currentModelFor?: (providerId: ProviderId) => string | undefined
  /**
   * 网络闸门(守护 v2)。spawn 与每次 dispatch 之前按**这条会话实际连到的目标**分类(评审 #193:
   * spawn 那一刻定下的端点 + 模型,不是此刻的配置;会话报不出来 ⇒ 按需要保护):
   * 需要保护且不安全才抛 NetworkUnprotectedError,不起子进程、不发请求;不需要保护的
   * 照常。这是所有对话类调用的兜底(协调器在更前面已经拦过并给了用户一句话)。
   * 缺省 = 不拦(测试 / 嵌入)。
   */
  networkGate?: NetworkGate
}

/**
 * Options-object argument to `SessionManager.acquire`. The triple
 * (providerId, alias, chatId) is the cache + in-flight key — two chats
 * on the same alias+provider get independent sessions (separate
 * session_ids, separate jsonl files). `tierProfile` is forwarded to
 * `provider.spawn` so the SDK boots with the right permission knobs for
 * this particular chat's caller.
 */
export interface AcquireRequest {
  /** 单次代答：禁用 CC 指令和个人上下文轮换；调用方必须使用独立 alias 并及时 release。 */
  oneoff?: boolean
  ephemeral?: boolean
  alias: string
  path: string
  providerId: ProviderId
  chatId: string
  tierProfile: TierProfile
  /**
   * Per-chat model pin (Mode.solo.model). When set it wins over the daemon's
   * `currentModelFor(providerId)` global rule for this spawn only.
   */
  model?: string
  /**
   * Daemon-wide permission mode. Forwarded into `provider.spawn`'s
   * SpawnContext so providers can honor `--dangerously` independently of
   * tier (see RFC 05 §2.1). When dangerously, every provider's
   * translation short-circuits to its SDK-level bypass equivalent
   * (claude → bypassPermissions, codex → danger-full-access + never).
   */
  permissionMode: PermissionMode
}

/**
 * Options-object argument for the read/write methods that consult the
 * cache but don't need a path/tier (release, isInFlight). Same triple
 * as `AcquireRequest` minus the spawn-time-only fields.
 */
export interface InFlightKey {
  alias: string
  providerId: ProviderId
  chatId: string
}

export interface SessionHandle {
  readonly supportsDelegation?: boolean
  readonly alias: string
  readonly path: string
  readonly providerId: ProviderId
  /** spawn 时钉的模型;undefined = provider 默认。 */
  readonly model?: string
  /**
   * 这条会话每一轮真正连到哪里(评审 #193 P1-1):会话自己报的,或 spawn 那一刻 provider 报的。
   * 守护按它判,不按此刻的配置判。可选只是为了让测试里的假 handle 少写一行。
   */
  callTarget?(): CallTarget
  /** 会话报的「续上了上一次的历史」(AgentSession.resumedHistory);没报 ⇒ undefined。 */
  readonly resumedHistory?: boolean
  lastUsedAt: number
  dispatch(text: string, context?: AgentDispatchContext): AsyncIterable<AgentEvent>
  /**
   * Interrupt the in-flight dispatch (if any) on this session. Forwards
   * to the underlying `AgentSession.cancel?.()` — see that interface for
   * provider-specific semantics. Always present on a real handle (the
   * wrapper here no-ops when the session itself doesn't implement
   * cancel). Marked optional so ad-hoc test mocks of SessionHandle can
   * omit it; production code should treat it as always-present.
   */
  cancel?(): Promise<void>
  close(): Promise<void>
}

interface Internal {
  handle: SessionHandle
  session: AgentSession
  reportedModel: () => string | null
  chatId: string
}

/** Composite key for the (provider, alias, chatId) session map. */
function sessionKey(k: { alias: string; providerId: ProviderId; chatId: string }): string {
  return `${k.providerId}|${k.alias}|${k.chatId}`
}

export interface ModelChangeScope {
  providerId: ProviderId
  chatId?: string
}

export interface ModelChangeWrite {
  save(): void
  rollback(): void
  onFinish(error?: 'model_resume_clear_failed'): void
}

export type ModelChangeResult =
  | { pending: true }
  | { released: number; forgotten: number }

export class SessionManager {
  private readonly opts: SessionManagerOptions
  private readonly sessions = new Map<string, Internal>()
  // In-flight spawn promises keyed by (provider, alias, chatId). acquire()
  // inserts the spawn promise here BEFORE awaiting provider.spawn(), so a
  // second concurrent acquire on the same triple returns the in-flight
  // promise instead of forking a duplicate subprocess. Without this, the
  // companion tick + an inbound message racing on the same chat would both
  // miss the cache and both spawn — first one ends up orphaned.
  private readonly activeTurns=new Map<string,{scope:string;path:string;sessionKey:string;chatId:string;provider:string}>()
  /** Authenticated session key wins; provider/chat lookup must identify exactly one live dispatch. */
  activeConversation(caller:{sessionKey?:string;chatId?:string;provider?:string}):{scope:string;path:string}|null {
    const found=[...this.activeTurns.values()].filter(t=>caller.sessionKey?t.sessionKey===caller.sessionKey&&(!caller.chatId||t.chatId===caller.chatId):!!caller.chatId&&!!caller.provider&&t.chatId===caller.chatId&&t.provider===caller.provider)
    return found.length===1?{scope:found[0]!.scope,path:found[0]!.path}:null
  }
  private readonly pendingPaths=new Map<string,string>()
  private readonly closingPaths=new Map<string,string>()
  hasProjectConflict(path:string):boolean {
    const target=canonicalClaimPath(path)
    return [...this.pendingPaths.values(),...this.closingPaths.values(),...[...this.sessions.values()].map(s=>s.handle.path)].some(p=>pathsConflict(canonicalClaimPath(p),target))
  }
  private checkExecution(req:AcquireRequest){
    const nativeId=this.opts.sessionStore?.get({alias:req.alias,provider:req.providerId,chatId:req.chatId})?.session_id??null
    if(this.opts.executionGuard?.(req.path,req.providerId,nativeId))throw new Error('native_session_busy')
  }
  private readonly pending = new Map<string, Promise<SessionHandle>>()
  private readonly preparations = new Map<string, { controller: AbortController; req: AcquireRequest }>()
  private shutdownPromise?: Promise<void>
  // In-flight dispatch counter keyed by (provider, alias, chatId). Each
  // dispatch() iterator increments on first .next() entry and decrements
  // in its finally block. sweepIdle skips any session with count > 0 — a
  // 30 min+ turn must not be killed mid-stream just because lastUsedAt
  // looks stale. release() / shutdown / enforceCapacity ignore the counter
  // (those are operator-triggered or capacity-enforced and must be
  // unconditional).
  private readonly inFlight = new Map<string, number>()

  constructor(opts: SessionManagerOptions) {
    this.opts = opts
  }

  private readonly modelTurns = new Set<{ providerIds: readonly ProviderId[]; chatId: string; done: Promise<void> }>()
  private readonly modelChanges = new Map<ProviderId, { chatId?: string; done: Promise<unknown> }>()
  // If storage refused both the archive clear and the rollback, a retry must
  // succeed before a new turn can load that archive under the changed pin.
  private readonly blockedModelTurns = new Map<ProviderId, ModelChangeScope>()

  private holdModelTurn(providerIds: readonly ProviderId[], chatId: string): () => void {
    let finish!: () => void
    const done = new Promise<void>(resolve => { finish = resolve })
    const turn = { providerIds, chatId, done }
    this.modelTurns.add(turn)
    return () => { this.modelTurns.delete(turn); finish() }
  }

  /** Register before acquire and keep the lease through approvals and reply delivery. */
  async runModelTurn<T>(providerIds: readonly ProviderId[], chatId: string, run: () => Promise<T>): Promise<T> {
    while (true) {
      const changes = providerIds.flatMap(id => {
        const change = this.modelChanges.get(id)
        return change && (change.chatId === undefined || change.chatId === chatId) ? [change.done] : []
      })
      if (!changes.length) break
      await Promise.allSettled(changes)
    }
    if (providerIds.some(id => {
      const scope = this.blockedModelTurns.get(id)
      return scope && (scope.chatId === undefined || scope.chatId === chatId)
    })) throw new Error('model_resume_clear_failed')
    const finish = this.holdModelTurn(providerIds, chatId)
    try { return await run() }
    finally { finish() }
  }

  async changeModel({ providerId, chatId }: ModelChangeScope, write: ModelChangeWrite): Promise<ModelChangeResult> {
    if (this.modelChanges.has(providerId)) throw new Error('model_change_pending')
    const blocked = this.blockedModelTurns.get(providerId)
    if (blocked && chatId !== undefined && blocked.chatId !== chatId) throw new Error('model_resume_clear_failed')
    const matchesChat = (id: string) => chatId === undefined || id === chatId
    const busy = [...this.modelTurns].filter(turn => turn.providerIds.includes(providerId) && matchesChat(turn.chatId))
    write.save()
    const apply = async () => {
      let forgotten: number
      try {
        const store = this.opts.sessionStore
        forgotten = (chatId === undefined ? store?.deleteProvider(providerId) : store?.deleteProviderChat(providerId, chatId)) ?? 0
      } catch {
        try { write.rollback() }
        catch { this.blockedModelTurns.set(providerId, { providerId, chatId }) }
        write.onFinish('model_resume_clear_failed')
        throw new Error('model_resume_clear_failed')
      }
      for (const { req, controller } of this.preparations.values()) {
        if (req.providerId === providerId && matchesChat(req.chatId)) controller.abort()
      }
      const sessions = this.list().filter(s => s.providerId === providerId && matchesChat(s.chatId))
      await Promise.all(sessions.map(s => this.release(s)))
      this.blockedModelTurns.delete(providerId)
      write.onFinish()
      return { released: sessions.length, forgotten }
    }
    const done = (busy.length ? Promise.all(busy.map(turn => turn.done)).then(apply) : apply())
      .finally(() => this.modelChanges.delete(providerId))
    this.modelChanges.set(providerId, { chatId, done })
    if (!busy.length) return done
    // An MCP tool may request this change from inside the turn being drained.
    void done.catch(() => {})
    return { pending: true }
  }

  /**
   * Get or spawn an agent session for (providerId, alias, chatId). The
   * same call with different providerIds returns independent sessions
   * — supports RFC 03 P2 solo-mode where chat A is on claude and chat B
   * is on codex but both reference the same project. Different chatIds
   * on the same (alias, provider) also return independent sessions —
   * required for per-chat tier policy + per-chat conversation isolation.
   */
  async acquire(req: AcquireRequest): Promise<SessionHandle> {
    if (this.shutdownPromise) await this.shutdownPromise
    this.checkExecution(req)
    const k = sessionKey({ alias: req.alias, providerId: req.providerId, chatId: req.chatId })
    const existing = this.sessions.get(k)
    if (existing && existing.session.isAlive?.() !== false) {
      existing.handle.lastUsedAt = Date.now()
      return existing.handle
    }
    const inFlight = this.pending.get(k)
    if (inFlight) {
      if (!this.preparations.get(k)?.controller.signal.aborted) return inFlight
      await inFlight.catch(() => {})
      return this.acquire(req)
    }
    this.pendingPaths.set(k,req.path)
    const controller = new AbortController()
    this.preparations.set(k, { controller, req })
    const promise = (async () => {
      if (existing) await this.release(req)
      return this.spawn(req, controller.signal)
    })().finally(() => {
      this.pending.delete(k);this.pendingPaths.delete(k);this.preparations.delete(k)
    })
    this.pending.set(k, promise)
    return promise
  }

  private async spawn(req: AcquireRequest, preparationSignal: AbortSignal): Promise<SessionHandle> {
    const model = req.model ?? this.opts.currentModelFor?.(req.providerId)
    const entry = this.opts.registry.get(req.providerId)
    if (!entry) throw new Error(`unknown provider: ${req.providerId} (registered: ${this.opts.registry.list().join(', ')})`)
    const { provider, opts: regOpts } = entry
    // 评审 #193:问 provider 这次 spawn 实际会连到哪里(构造时的端点 + 这次的模型),不按配置猜。
    await assertCallAllowed(this.opts.networkGate, providerCallTarget(provider, req.providerId, 'spawn', model !== undefined ? { model } : {}))

    if (preparationSignal.aborted) throw new Error('session_preparation_cancelled')

    // Check for a recent session_id to resume — cut cold-start latency.
    const ttl = this.opts.resumeTTLMs ?? 7 * 24 * 60 * 60_000
    const record = req.ephemeral?null:this.opts.sessionStore?.get({ alias: req.alias, provider: req.providerId, chatId: req.chatId }) ?? null
    let resumeSessionId: string | undefined
    if (record) {
      const age = Date.now() - Date.parse(record.last_used_at)
      const jsonlStillThere = regOpts.canResume(req.path, record.session_id)
      if (age < ttl && jsonlStillThere) {
        resumeSessionId = record.session_id
        log('SESSION_RESUME', `alias=${req.alias} chat=${req.chatId} sid=${record.session_id} provider=${req.providerId} age=${Math.round(age / 1000)}s`)
      } else {
        // stale — forget THIS (provider, chatId) row only. delete() would
        // also wipe sibling rows for the same chat under other providers.
        this.opts.sessionStore?.deleteOne({ alias: req.alias, provider: req.providerId, chatId: req.chatId })
      }
    }

    const project = { alias: req.alias, path: req.path }
    // Mint the per-session auth token HERE — once per real spawn (cache miss),
    // not per dispatch. The token's tier is recovered from the resolved
    // tierProfile; its key matches release-time invalidation (provider/alias/
    // chatId). Minting in the coordinator instead would re-mint on every cache
    // hit (acquire ignores it), leaking one registered-but-unused token per
    // dispatch into the registry.
    const tokenKey = `${req.providerId}/${req.alias}/${req.chatId}`
    const tier = tierNameFromProfile(req.tierProfile)
    const notebookOwner = tier === 'admin' && !req.oneoff && this.opts.isNotebookOwnerChat?.(req.chatId)
    // 代答只直接输出，不授予 CC 的记忆、模式切换、社交等 API 能力。
    const sessionToken = req.oneoff
      ? this.opts.mintSessionToken?.(tier, tokenKey, { routeAllow: new Set() })
      : this.opts.mintSessionToken?.(tier, tokenKey)
    // Compute the per-spawn MCP env overlay ONCE here (the daemon owns the
    // tier→env policy); providers merge it blindly into their MCP children.
    const mcpEnv = sessionAuthEnv(tier, sessionToken)
    if (notebookOwner && sessionToken) {
      mcpEnv.WECHAT_NOTEBOOK_OWNER = '1'
    }
    // Assemble the per-session system prompt the same place + same way as
    // mcpEnv: daemon-owned, computed once per spawn, forwarded for the provider
    // to inject. Conditionally spread so non-wired callers (tests/embeddings)
    // leave the field off entirely.
    // Model first, then the prompt: the prompt states the model so the agent
    // can answer「你是哪个模型」truthfully instead of guessing (or calling an
    // admin-only tool a trusted user can't reach).
    let appendInstructions = req.oneoff ? ONEOFF_INSTRUCTIONS : this.opts.buildInstructions?.(req.providerId, req.tierProfile, req.chatId, model)
    // spawn 这一刻 provider 报的会话目标:会话自己不报时,之后每一轮都按它判(配置后来再改也不跟)。
    const spawnTarget = providerCallTarget(provider, req.providerId, 'session', model !== undefined ? { model } : {})
    let session: AgentSession
    let reportedModel: string | null = null
    const revokePreparation = () => this.opts.invalidateSessionToken?.(tokenKey)
    preparationSignal.addEventListener('abort', revokePreparation, { once: true })
    try {
      if (preparationSignal.aborted) throw new Error('session_preparation_cancelled')
      session = await provider.spawn(project, {
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(req.ephemeral?{ephemeral:true}:{}),
        ...(req.oneoff?{oneoff:true}:{}),
        tierProfile: req.tierProfile,
        permissionMode: req.permissionMode,
        // Forward chatId so the Claude provider can bake it into a
        // per-session canUseTool closure (see bootstrap/index.ts).
        chatId: req.chatId,
        preparationSignal,
        reportExecution: report => { if (report.model) reportedModel = report.model },
        mcpEnv,
        ...(appendInstructions !== undefined ? { appendInstructions } : {}),
        ...(!req.oneoff && this.opts.buildInstructions ? { instructionsForMcp: (available: { wechat: boolean; delegate: boolean }) => { appendInstructions = this.opts.buildInstructions!(req.providerId, req.tierProfile, req.chatId, model, available); return appendInstructions } } : {}),
        ...(model !== undefined ? { model } : {}),
      })
      if (preparationSignal.aborted) { await session.close(); throw new Error('session_preparation_cancelled') }
    } catch (err) {
      // spawn failed → the session is never cached, so release() never runs
      // and the just-minted token would leak in the registry forever. Revoke
      // it on the error path before propagating.
      this.opts.invalidateSessionToken?.(tokenKey)
      throw err
    } finally { preparationSignal.removeEventListener('abort', revokePreparation) }

    const sessionStore = this.opts.sessionStore
    const k = sessionKey({ alias: req.alias, providerId: req.providerId, chatId: req.chatId })
    const activeTurns=this.activeTurns
    const inFlight = this.inFlight,checkExecution=()=>this.checkExecution(req),networkGate=this.opts.networkGate
    const rotation = req.oneoff ? undefined : this.opts.contextRotation
    const contextKey = { alias: req.alias, providerId: req.providerId, chatId: req.chatId }
    let historyBytes = contextBytes(appendInstructions ?? '')
    rotation?.opened(contextKey, spawnTarget.model ?? model ?? 'default', historyBytes, session.resumedHistory ?? !!resumeSessionId)
    if(rotation?.tracked(contextKey) && (session.resumedHistory ?? !!resumeSessionId)) {
      const observed=rotation.observation(contextKey);historyBytes=observed.bytes
    }
    const effectiveTarget = (): CallTarget => typeof session.callTarget === 'function' ? sessionCallTarget(session, req.providerId) : spawnTarget
    const isCurrent = () => this.sessions.get(k)?.handle === handle
    const holdModelTurn = () => this.holdModelTurn([req.providerId], req.chatId)
    const handle: SessionHandle = {
      alias: req.alias,
      path: req.path,
      providerId: req.providerId,
      ...(model !== undefined ? { model } : {}),
      callTarget: effectiveTarget,
      get supportsDelegation() { return session.supportsDelegation },
      ...(session.resumedHistory !== undefined && (!session.resumedHistoryOwnerOnly||rotation?.isOwnerChat(req.chatId)) ? {resumedHistory:session.resumedHistory} : rotation?.isOwnerChat(req.chatId) ? {resumedHistory:req.providerId==='claude' && !!resumeSessionId} : {}),
      lastUsedAt: Date.now(),
      dispatch(text: string, context?: AgentDispatchContext): AsyncIterable<AgentEvent> {
        checkExecution()
        handle.lastUsedAt = Date.now()
        // Track in-flight under (provider, alias, chatId) so sweepIdle
        // can skip busy sessions. Wrap unconditionally — even when
        // sessionStore is absent — otherwise an iterator started without
        // persistence won't bump the counter and a long turn gets evicted
        // mid-stream.
        return {
          async *[Symbol.asyncIterator]() {
            checkExecution()
            // 先过网络闸门再碰 provider:session.dispatch 本身可能就立刻发请求。按这条会话实际的目标判。
            await assertCallAllowed(networkGate, effectiveTarget())
            const finishModelTurn = holdModelTurn()
            inFlight.set(k, (inFlight.get(k) ?? 0) + 1)
            const scope=globalThis.crypto.randomUUID()
            activeTurns.set(scope,{scope,path:req.path,sessionKey:tokenKey,chatId:req.chatId,provider:req.providerId})
            try {
              historyBytes += contextBytes(text)
              rotation?.started(contextKey)
              const inner = context ? session.dispatch(text, undefined, context) : session.dispatch(text)
              for await (const ev of inner) {
                yield ev.kind==='error'&&isContextOverflow({code:ev.code,message:ev.message})?{...ev,code:'context_overflow'}:ev
                if (ev.kind === 'result' && ev.sessionId && sessionStore && !req.ephemeral && isCurrent()) {
                  sessionStore.set({ alias: req.alias, provider: req.providerId, chatId: req.chatId, sessionId: ev.sessionId })
                }
              }
            } finally {
              try {
                const observed = session.contextUsage?.()
                if (observed?.historyBytes!==undefined) historyBytes = observed.historyBytes
                const tokens = observed?.tokens
                rotation?.observe(contextKey, { bytes: historyBytes, ...(observed?.requestBytes!==undefined?{requestBytes:observed.requestBytes}:{}), ...(observed?.requestFailure!==undefined?{requestFailure:observed.requestFailure}:{}), ...(observed&&observed.tokens===undefined&&observed.historyBytes===undefined?{unknown:true}:{}), ...(tokens !== undefined ? { tokens } : {}), ...(observed?.firstInputTokens !== undefined ? {firstInputTokens:observed.firstInputTokens} : {}), ...(observed?.model ? {model:observed.model} : {}), turns: 1 })
              } catch { /* Observation must never break reply delivery. */ }
              activeTurns.delete(scope)
              const n = inFlight.get(k) ?? 1
              if (n <= 1) inFlight.delete(k)
              else inFlight.set(k, n - 1)
              finishModelTurn()
            }
          },
        }
      },
      async cancel() {
        await session.cancel?.()
      },
      async close() {
        await session.close()
      },
    }

    this.sessions.set(k, { handle, session, chatId: req.chatId, reportedModel: () => reportedModel })
    await this.enforceCapacity()
    return handle
  }

  /**
   * 释放并且忘掉:关会话、再删它的续接记录 —— 下一次同一个 key 是全新的对话(定时任务每次一轮,
   * 不该续上上一次的,2026-10-20)。普通 release 留着续接记录,给主人的对话下次接着聊。
   */
  /** Called only by the shared owner policy at a serialized turn boundary. */
  async rotate(k: InFlightKey): Promise<boolean> {
    const key = sessionKey(k)
    if (this.isInFlight(k) || this.pending.has(key) || this.closingPaths.has(key)) return false
    await this.forget(k)
    return true
  }

  async forget(k: InFlightKey): Promise<void> {
    await this.release(k)
    this.opts.sessionStore?.deleteOne({ alias: k.alias, provider: k.providerId, chatId: k.chatId })
  }

  async release(k: InFlightKey): Promise<void> {
    const key = sessionKey(k)
    const s = this.sessions.get(key)
    if (!s) return
    this.closingPaths.set(key,s.handle.path)
    this.sessions.delete(key)
    // Revoke the session's auth token on EVERY release path (coordinator +
    // internal LRU/idle/shutdown eviction). The token key matches what the
    // coordinator minted: provider/alias/chatId (NOT the cache `sessionKey`).
    this.opts.invalidateSessionToken?.(`${k.providerId}/${k.alias}/${k.chatId}`)
    // close() 会抛(ACP provider 等不到进程组退出就抛 acp_process_not_exited)。release 的调用方
    // 里有三个是没人接的内部清扫:sweepIdle / enforceCapacity / shutdown —— 一个杀不干净的子进程
    // 就能把整轮清扫掀掉(后面的会话不再释放、容量上限失守、关机卡住)。会话已经从表里摘掉了,
    // 记一行继续走:泄漏一个进程,好过泄漏其余所有会话。
    try { await s.handle.close() }
    catch (err) { log('SESSION_CLOSE_FAILED', `alias=${k.alias} provider=${k.providerId} chat=${k.chatId} — ${err instanceof Error ? err.message : String(err)}`) }
    this.closingPaths.delete(key)
  }

  /**
   * True when (alias, providerId, chatId) has at least one dispatch
   * iterator currently running. Caller can use this to gate background
   * work (companion ticks, etc.) so it doesn't contend with a
   * user-initiated turn on the same session. Counter is incremented at
   * iterator entry and decremented in finally — accurate without
   * external locking.
   */
  isInFlight(k: InFlightKey): boolean {
    return (this.inFlight.get(sessionKey(k)) ?? 0) > 0
  }

  /**
   * 是否有任何在途轮次(不分 chat)。self-restart 用它判断"现在能不能安全
   * 退出" —— 逐 key 的 isInFlight 回答不了这个问题。
   */
  anyInFlight(): boolean {
    for (const n of this.inFlight.values()) if (n > 0) return true
    return false
  }

  /** Is there a cached (live) session for this key right now? Coordinator uses
   *  it to know a dispatch is about to cold-spawn (→ cold-start context block). */
  supportsEphemeral(providerId:ProviderId){return this.opts.registry.get(providerId)?.provider.supportsEphemeralSessions===true}

  has(k: InFlightKey): boolean {
    return this.sessions.has(sessionKey(k))
  }

  /**
   * Release every cached session for (providerId, chatId) across aliases,
   * AND forget the store's stored resume points for that pair. Used when a
   * chat's pinned model changes: the cache key has no model in it, so
   * releasing the live sessions alone isn't enough — the next spawn would
   * otherwise resume from a stored session id, and a resumed session keeps
   * the model it was opened with (ACP `session/load` carries no model,
   * Claude/Codex resume the same thread) — "改了但没生效" again. Per-chat
   * twin of the provider-wide `deleteProvider` fix. Returns the count of
   * LIVE sessions released (unchanged contract) — the store's own row count
   * isn't folded in since callers only ever used this number for the live
   * side. Also fires when there's no live session at all (idle-evicted then
   * re-pinned) — the store delete still has to happen since the stale
   * resume row can outlive the cache entry.
   *
   * 已知竞态(暂不修,controller ruling):微信 `/cursor <model>` 走 per-chat
   * 轮次互斥锁里的 setMode,上一轮的 result 事件落存档已经排完队;但桌面
   * 「模型与后端」面板的 `POST /v1/conversation/set-mode` 不经过那把锁,若
   * 调用这一刻恰好有一轮在途,它的 result 事件可能在这次 delete 之后才把
   * 旧 session_id 写回存档,下一次 spawn 又会续到旧模型上。
   */
  async releaseFor(providerId: ProviderId, chatId: string): Promise<number> {
    let n = 0
    for (const s of Array.from(this.sessions.values())) {
      if (s.handle.providerId !== providerId || s.chatId !== chatId) continue
      await this.release({ alias: s.handle.alias, providerId, chatId })
      n++
    }
    this.opts.sessionStore?.deleteProviderChat?.(providerId, chatId)
    return n
  }

  reportedModel(k: InFlightKey): string | null {
    return this.sessions.get(sessionKey(k))?.reportedModel() ?? null
  }

  list() {
    return Array.from(this.sessions.values()).map(s => ({
      alias: s.handle.alias,
      path: s.handle.path,
      providerId: s.handle.providerId,
      chatId: s.chatId,
      lastUsedAt: s.handle.lastUsedAt,
      ...(s.handle.model !== undefined ? { model: s.handle.model } : {}),
    }))
  }

  /**
   * 这一轮对话会连到哪里(评审 #193 P1-1,协调器的预判用):有在用的会话 ⇒ 它实际的目标;
   * 没有 ⇒ provider 按这次会用的模型报的目标(新会话就是按这份参数起的)。
   */
  effectiveTarget(k: InFlightKey, model?: string): CallTarget {
    const live = this.sessions.get(sessionKey(k))
    if (live?.handle.callTarget) return live.handle.callTarget()
    const m = model ?? this.opts.currentModelFor?.(k.providerId)
    return providerCallTarget(this.opts.registry.get(k.providerId)?.provider, k.providerId, 'session', m !== undefined ? { model: m } : {})
  }

  /**
   * 守护 v2:网络翻到不安全时只关**需要保护**的对话会话(按这条会话实际连到的目标分类),
   * 不需要保护的(国内 / 自建 / Cursor auto)照常留着。返回关了几个。
   */
  async shutdownProtected(): Promise<number> {
    const gate = this.opts.networkGate
    const preparing = [...this.preparations.entries()].filter(([, entry]) => classifyWith(gate, this.effectiveTarget({ alias: entry.req.alias, providerId: entry.req.providerId, chatId: entry.req.chatId }, entry.req.model)).protected)
    const entries = Array.from(this.sessions.values())
      .filter(s => classifyWith(gate, s.handle.callTarget ? s.handle.callTarget() : sessionCallTarget(null, s.handle.providerId)).protected)
    const closing = entries.map(s => this.release({ alias: s.handle.alias, providerId: s.handle.providerId, chatId: s.chatId }))
    for (const [, entry] of preparing) entry.controller.abort()
    await Promise.allSettled([...closing, ...preparing.flatMap(([key]) => this.pending.get(key) ? [this.pending.get(key)!] : [])])
    return entries.length + preparing.length
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    // Start every live close and preparation abort before the first await: all bearers
    // must be revoked together, even if another provider takes time to stop spawning.
    const entries = Array.from(this.sessions.values())
    const closing = entries.map(s => this.release({
      alias: s.handle.alias, providerId: s.handle.providerId, chatId: s.chatId,
    }))
    for (const entry of this.preparations.values()) entry.controller.abort()
    const pending = [...this.pending.values()]
    this.shutdownPromise = (async () => {
      await Promise.allSettled([...closing, ...pending])
      const late = Array.from(this.sessions.values())
      await Promise.all(late.map(s => this.release({
        alias: s.handle.alias, providerId: s.handle.providerId, chatId: s.chatId,
      })))
    })().finally(() => { this.shutdownPromise = undefined })
    return this.shutdownPromise
  }

  private async enforceCapacity(): Promise<void> {
    while (this.sessions.size > this.opts.maxConcurrent) {
      const lru = this.pickLru()
      if (!lru) break
      await this.release(lru)
    }
  }

  private pickLru(): InFlightKey | null {
    let worst: InFlightKey | null = null
    let worstAt = Infinity
    for (const s of this.sessions.values()) {
      if (s.handle.lastUsedAt < worstAt) {
        worstAt = s.handle.lastUsedAt
        worst = { alias: s.handle.alias, providerId: s.handle.providerId, chatId: s.chatId }
      }
    }
    return worst
  }

  async sweepIdle(): Promise<void> {
    const now = Date.now()
    for (const s of Array.from(this.sessions.values())) {
      // Never evict a session with an active dispatch — killing it mid-
      // stream would leave the coordinator's collectTurn loop hanging on
      // a queue that's about to be nulled out.
      const k = sessionKey({ alias: s.handle.alias, providerId: s.handle.providerId, chatId: s.chatId })
      if ((this.inFlight.get(k) ?? 0) > 0) continue
      if (now - s.handle.lastUsedAt >= this.opts.idleEvictMs) {
        await this.release({ alias: s.handle.alias, providerId: s.handle.providerId, chatId: s.chatId })
      }
    }
  }
}
