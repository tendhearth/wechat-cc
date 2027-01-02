/**
 * 乙 BRAIN hub — tracks connected hands and dispatches tasks to them over
 * the persistent channel, correlating each task/dispatch request with its
 * JSON-RPC response by id. Transport-agnostic: a hand is "attached" with a
 * send(raw) callback; the I/O layer feeds inbound frames via onMessage().
 *
 * v3 (durable hand), all opt-in so v2 behaviour is unchanged by default:
 *  - `reconnectGraceMs > 0`: a detached hand's in-flight tasks are NOT failed at
 *    once; they survive a per-hand grace window. When the hand re-attaches and
 *    reports `reconcileHand(...)`, results it finished while offline
 *    (`completedOutbox`) settle immediately (and are acked with `task/ack`),
 *    tasks it still runs (`inFlightTaskIds`) stay pending without re-dispatch,
 *    and tasks it has never heard of settle as `hand_offline`. Grace expires ⇒
 *    `hand_offline` as in v2. Default 0 = v2 semantics.
 *  - `task/progress` notifications from the owning hand ⇒ `onProgress` listeners.
 *  - capability / seat routing (`dispatchByCapability`, domain/yi-routing) with one
 *    automatic retry on a backup seat after a seat-level failure (the failed seat
 *    is cooled down first; a pinned seat is never migrated). Seat-level is judged
 *    from `errorKind` or the reason text itself (`"rate_limited: HTTP 429"`,
 *    `"unknown_peer: codex …"`), so a v2 hand's plain reasons fail over too.
 *  - `outbox/flush` notifications (a large hand outbox drained in relay-frame-sized
 *    batches after each `task/ack`) settle the owning hand's pending tasks and are
 *    acked, exactly like `completedOutbox` in `initialize`.
 *  - Wave 5B: every accepted `task/progress` (owning hand, well-formed) also lands in a bounded ring buffer
 *    (last YI_HUB_PROGRESS_BUFFER_SIZE = 50 entries across all hands) read via `recentProgress` — newest first.
 */
import {
  buildCliImage, buildCliFile, buildCliSay, buildNotification, buildRequest, buildResponse, buildError, isYiErrorKind, parseDeskHttpRequest, parseMessage, parseProgressEvent, parseReconcileInfo,
  type DeskHttpRequest, type DeskHttpResponse, type YiCliImage, type YiCliFile, type YiCliSay, type YiErrorKind, type YiHandDescriptor, type YiOutboxItem, type YiProgressEvent, type YiReconcileInfo,
} from '../domain/yi-protocol'
import {
  isSeatFailoverReason, selectHandAndSeat, type YiHandCandidate, type YiRouteRequest,
} from '../domain/yi-routing'
import { isKnownProviderId } from '../lib/provider-ids'
import { randomUUID } from '../lib/random'
import type { ProviderId } from '../domain/conversation'
import type { ExecResult } from '../ports/a2a'

/** `peer` 省略 ⇒ 由**手那一侧**决定用哪个 agent —— 只有那台机器知道自己装了
 *  什么。大脑仍可显式指定(「让 win 用 codex 跑」)。见 delegate.ts。
 *  v3:`seatId` / `provider` 由路由(dispatchByCapability)填,指定手上哪个席位跑。 */
export interface YiDispatch { peer?: ProviderId; prompt: string; cwd?: string; seatId?: string; provider?: string }

export interface YiHubOpts {
  /** Keep a detached hand's in-flight tasks alive this long awaiting reconnect. Default 0 (v2: fail at once). */
  reconnectGraceMs?: number
  /** Default cooldown for `markSeatCooldown` without an explicit ms. Default 60s. */
  seatCooldownMs?: number
  now?: () => number
}

export type YiDispatchByCapability = YiRouteRequest & { prompt: string; cwd?: string }
export type YiRoutedResult = ExecResult & { handId?: string; seatId?: string }

/** Ring-buffer capacity of `recentProgress` (entries across all hands; oldest evicted first). */
export const YI_HUB_PROGRESS_BUFFER_SIZE = 50
/** A buffered summary is cut to this many chars — 50 relay-sized summaries must not pin megabytes. Listeners get the full event. */
export const YI_HUB_PROGRESS_SUMMARY_MAX_CHARS = 1_000

/** One `task/progress` accepted from the hand that owns the task. `at` = hub clock (`opts.now`) on receipt. */
export interface YiHubProgressEntry {
  handId: string
  taskId: string
  seq: number
  kind: YiProgressEvent['kind']
  summary: string
  at: number
}

export interface YiCliHandlers {
  onEvent(handId: string, params: unknown): Promise<unknown>
  onPermission(handId: string, params: unknown): Promise<unknown>
  /** 主人自己另一台电脑上的会话。收不收由处理的那一头按家里的登记定。 */
  onSync?(handId: string, params: unknown): Promise<unknown>
  /** 主人自己另一台电脑向家里要项目近况。只给「我的电脑」,帮手一律拒绝。 */
  onProjectMemory?(handId: string, params: unknown): Promise<unknown>
}

export type DeskHttpHandler = (handId: string, req: DeskHttpRequest) => Promise<DeskHttpResponse>

/** sent=false ⇒ 一个字都没送出去;sent 而 result=null ⇒ 送出去了,没等到回音。 */
export type YiCliSayResult = { sent: false; why: 'offline' | 'unsupported' } | { sent: true; result: unknown }

export interface YiHub {
  attach(handId: string, send: (raw: string) => void, close?: () => void): void
  detach(handId: string, send?: (raw: string) => void): void
  disconnect(handId: string): boolean
  isConnected(handId: string): boolean
  onMessage(handId: string, raw: string, relaySend?: (raw: string) => void): void
  setCliHandlers(handlers: YiCliHandlers): void
  setDeskHttpHandler(handler: DeskHttpHandler | null): void
  dispatchTask(handId: string, task: YiDispatch, timeoutMs: number): Promise<ExecResult>
  /** 对那台电脑上的会话说一句。只在这次连接上等,断线不重发。 */
  cliSay(handId: string, params: YiCliSay, timeoutMs: number): Promise<YiCliSayResult>
  /** 取那台电脑上的会话里贴的图,一次一块。 */
  cliImage(handId: string, params: YiCliImage, timeoutMs: number): Promise<YiCliSayResult>
  /** 往那台送一张图,一次一块。 */
  cliFile(handId: string, params: YiCliFile, timeoutMs: number): Promise<YiCliSayResult>
  /** 那台连着,而且收得了图。 */
  takesFiles(handId: string): boolean
  /** After (re)attach: record what the hand reports in `initialize` and reconcile in-flight tasks. */
  reconcileHand(handId: string, info: YiReconcileInfo): void
  onProgress(cb: (handId: string, ev: YiProgressEvent) => void): () => void
  /**
   * Recent accepted `task/progress`, **newest first** (most recent at index 0). `handId` ⇒ only that hand's.
   * `limit` ⇒ at most that many (floored; ≤ 0 ⇒ none); omitted ⇒ everything buffered (≤ YI_HUB_PROGRESS_BUFFER_SIZE).
   * Returns fresh copies — mutating them never touches the buffer.
   */
  recentProgress(handId?: string, limit?: number): ReadonlyArray<YiHubProgressEntry>
  listHands(): YiHandCandidate[]
  markSeatCooldown(seatId: string, ms?: number): void
  dispatchByCapability(req: YiDispatchByCapability, timeoutMs: number): Promise<YiRoutedResult>
  /** Shutdown: cancel grace timers (their tasks settle `hand_offline`); later detaches fail at once. */
  dispose(): void
}

const MAX_TIMER_MS = 0x7fffffff
function clampDelay(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0
  return Math.min(ms, MAX_TIMER_MS)
}

type HubResult = ExecResult & { errorKind?: YiErrorKind }

interface Pending {
  handId: string
  taskId: string
  /** Connection generation the dispatch went out on. */
  gen: number
  resolve: (r: HubResult) => void
  timer: ReturnType<typeof setTimeout>
}

interface HandState {
  send?: (raw: string) => void
  close?: () => void
  descriptor: YiHandDescriptor
  gen: number
  /** 这次连接的握手里说了接得住 `cli/say`。 */
  cliSay?: boolean
  cliImage?: boolean
  cliFile?: boolean
  reconnecting: boolean
  graceTimer?: ReturnType<typeof setTimeout>
}

function toExec(r: HubResult): ExecResult {
  return r.ok ? { ok: true, response: r.response } : { ok: false, reason: r.reason }
}

function outboxToResult(item: YiOutboxItem): HubResult {
  if (item.ok) return { ok: true, response: item.response ?? '' }
  return { ok: false, reason: item.reason ?? item.errorKind ?? 'unknown', ...(item.errorKind ? { errorKind: item.errorKind } : {}) }
}

export function createYiHub(opts: YiHubOpts = {}): YiHub {
  const graceMs = clampDelay(opts.reconnectGraceMs ?? 0)
  const configuredCooldownMs = Math.max(0, opts.seatCooldownMs ?? 60_000)
  const now = opts.now ?? (() => Date.now())
  const hands = new Map<string, HandState>()
  const pending = new Map<number, Pending>()
  /** 等着手回话的 `cli/say` / `cli/image`;和交办共用编号,不共用规矩(断线就算没回音,不等它回来)。 */
  const says = new Map<number, { handId: string; finish: (result: unknown) => void }>()
  const cooldowns = new Map<string, number>()
  const progressListeners = new Set<(handId: string, ev: YiProgressEvent) => void>()
  /** Chronological (oldest first); capped at YI_HUB_PROGRESS_BUFFER_SIZE. */
  const progressLog: YiHubProgressEntry[] = []
  // taskIds must not repeat across brain restarts: a durable hand replays its
  // outbox by taskId, so a reused `t1` would be answered with a stale result.
  const epoch = randomUUID().slice(0, 8)
  let nextId = 1
  let nextTask = 1
  let disposed = false
  let cli: YiCliHandlers | undefined
  let deskHttp: DeskHttpHandler | null = null

  function settle(id: number, r: HubResult): void {
    const p = pending.get(id)
    if (!p) return
    clearTimeout(p.timer)
    pending.delete(id)
    p.resolve(r)
  }

  function settleHand(handId: string, reason: string, filter: (p: Pending) => boolean = () => true): void {
    for (const [id, p] of pending) {
      if (p.handId === handId && filter(p)) settle(id, { ok: false, reason })
    }
  }

  function clearGrace(state: HandState): void {
    if (state.graceTimer !== undefined) { clearTimeout(state.graceTimer); state.graceTimer = undefined }
  }

  function sendTo(handId: string, raw: string): void {
    const send = hands.get(handId)?.send
    if (!send) return
    try { send(raw) } catch { /* closed — the hand re-reports on reconnect */ }
  }

  function ack(handId: string, taskIds: string[]): void {
    if (taskIds.length > 0) sendTo(handId, buildNotification('task/ack', { taskIds }))
  }

  /** Settle `handId`'s pending tasks from finished results it reported; returns every reported taskId (to ack). */
  function settleFromOutbox(handId: string, items: readonly YiOutboxItem[]): Set<string> {
    const done = new Set<string>()
    for (const item of items) {
      done.add(item.taskId)
      for (const [id, p] of pending) {
        if (p.handId === handId && p.taskId === item.taskId) settle(id, outboxToResult(item))
      }
    }
    return done
  }

  function listHands(): YiHandCandidate[] {
    return [...hands.values()].map((s) => ({
      ...s.descriptor,
      capabilities: [...s.descriptor.capabilities],
      ...(s.descriptor.seats ? { seats: s.descriptor.seats.map((x) => ({ ...x })) } : {}),
      connected: s.send !== undefined,
      ...(s.reconnecting ? { reconnecting: true } : {}),
    }))
  }

  function dispatchInternal(handId: string, task: YiDispatch, timeoutMs: number): Promise<HubResult> {
    const state = hands.get(handId)
    const send = state?.send
    if (!state || !send) return Promise.resolve<HubResult>({ ok: false, reason: 'hand_offline' })
    const id = nextId++
    const taskId = `t${epoch}-${nextTask++}`
    return new Promise<HubResult>((resolve) => {
      const timer = setTimeout(() => settle(id, { ok: false, reason: 'timeout' }), clampDelay(timeoutMs))
      pending.set(id, { handId, taskId, gen: state.gen, resolve, timer })
      try {
        send(buildRequest(id, 'task/dispatch', {
          taskId, peer: task.peer, prompt: task.prompt,
          ...(task.cwd ? { cwd: task.cwd } : {}),
          ...(task.seatId ? { seatId: task.seatId } : {}),
          ...(task.provider ? { provider: task.provider } : {}),
        }))
      } catch (err) {
        settle(id, { ok: false, reason: err instanceof Error ? err.message : String(err) })
      }
    })
  }

  function recordProgress(handId: string, ev: YiProgressEvent): void {
    const summary = ev.summary.length > YI_HUB_PROGRESS_SUMMARY_MAX_CHARS
      ? `${ev.summary.slice(0, YI_HUB_PROGRESS_SUMMARY_MAX_CHARS - 1)}…`
      : ev.summary
    progressLog.push({ handId, taskId: ev.taskId, seq: ev.seq, kind: ev.kind, summary, at: now() })
    if (progressLog.length > YI_HUB_PROGRESS_BUFFER_SIZE) progressLog.splice(0, progressLog.length - YI_HUB_PROGRESS_BUFFER_SIZE)
  }

  function recentProgress(handId?: string, limit?: number): YiHubProgressEntry[] {
    const max = limit === undefined ? Number.POSITIVE_INFINITY : Math.floor(limit)
    const out: YiHubProgressEntry[] = []
    if (!(max > 0)) return out
    for (let i = progressLog.length - 1; i >= 0 && out.length < max; i--) {
      const e = progressLog[i]!
      if (handId === undefined || e.handId === handId) out.push({ ...e })
    }
    return out
  }

  function markSeatCooldown(seatId: string, ms?: number): void {
    cooldowns.set(seatId, now() + Math.max(0, ms ?? configuredCooldownMs))
  }

  async function askHand(handId: string, can: 'cliSay' | 'cliImage' | 'cliFile', build: (id: number) => string, timeoutMs: number): Promise<YiCliSayResult> {
    const state = hands.get(handId), send = state?.send
    if (!state || !send) return { sent: false, why: 'offline' }
    if (!state[can]) return { sent: false, why: 'unsupported' }
    const id = nextId++
    return new Promise<YiCliSayResult>(resolve => {
      const finish = (result: unknown) => { clearTimeout(timer); says.delete(id); resolve({ sent: true, result: result ?? null }) }
      const timer = setTimeout(() => finish(null), clampDelay(timeoutMs))
      says.set(id, { handId, finish })
      // 写到一半失败也说不准那头收没收到
      try { send(build(id)) } catch { finish(null) }
    })
  }

  function dropSays(handId: string): void {
    for (const w of [...says.values()]) if (w.handId === handId) w.finish(null)
  }

  function detachInternal(handId: string, send?: (raw: string) => void): boolean {
    const state = hands.get(handId)
    // If a specific send fn is provided, only evict the slot if the caller
    // still owns it (guard against stale-socket close evicting a newer attach).
    if (!state || state.send === undefined) return false
    if (send !== undefined && state.send !== send) return false
    state.send = undefined
    state.close = undefined
    state.cliSay = state.cliImage = state.cliFile = false
    dropSays(handId)
    if (graceMs <= 0 || disposed) {
      // v2: settle all in-flight tasks for this hand immediately as hand_offline.
      state.reconnecting = false
      settleHand(handId, 'hand_offline')
      return true
    }
    // v3: give the hand a grace window to come back and reconcile.
    state.reconnecting = true
    clearGrace(state)
    state.graceTimer = setTimeout(() => {
      state.graceTimer = undefined
      state.reconnecting = false
      if (state.send === undefined) settleHand(handId, 'hand_offline')
    }, graceMs)
    return true
  }

  return {
    attach(handId, send, close) {
      let state = hands.get(handId)
      if (!state) { state = { descriptor: { handId, capabilities: [] }, gen: 0, reconnecting: false }; hands.set(handId, state) }
      clearGrace(state)
      dropSays(handId)
      state.cliSay = state.cliImage = state.cliFile = false
      state.send = send
      state.close = close
      state.gen++
      state.reconnecting = false
    },
    detach(handId, send?) {
      detachInternal(handId, send)
    },
    disconnect(handId) {
      const state = hands.get(handId)
      if (!state || state.send === undefined) return false
      const send = state.send
      const close = state.close
      detachInternal(handId, send)
      try { close?.() } catch { /* already closed */ }
      return true
    },
    isConnected(handId) { return hands.get(handId)?.send !== undefined },
    reconcileHand(handId, info) {
      const state = hands.get(handId)
      if (!state) return
      clearGrace(state)
      state.reconnecting = false
      state.cliSay = info.cliSay === true
      state.cliImage = info.cliImage === true
      state.cliFile = info.cliFile === true
      state.descriptor = {
        handId,
        capabilities: info.capabilities ? [...info.capabilities] : state.descriptor.capabilities,
        ...(info.seats ? { seats: info.seats.map((s) => ({ ...s })) } : state.descriptor.seats ? { seats: state.descriptor.seats } : {}),
        ...(info.platform ? { platform: info.platform } : state.descriptor.platform ? { platform: state.descriptor.platform } : {}),
      }
      const done = settleFromOutbox(handId, info.completedOutbox ?? [])
      // Ack everything the hand reported — known or not — so it can drop it.
      ack(handId, [...done])
      if (info.inFlightTaskIds) {
        // A v3 hand told us exactly what it still runs: tasks sent on an older
        // connection that it neither runs nor finished never reached it (or died
        // with a hand restart). Fail them now instead of waiting for the timeout.
        // Results it finished but could not fit in this frame (`pendingOutboxTaskIds`)
        // arrive next via `outbox/flush` — those stay pending too.
        const alive = new Set([...info.inFlightTaskIds, ...(info.pendingOutboxTaskIds ?? [])])
        settleHand(handId, 'hand_offline', (p) => p.gen < state.gen && !alive.has(p.taskId) && !done.has(p.taskId))
      }
    },
    setCliHandlers(handlers) { cli = handlers },
    setDeskHttpHandler(handler) { deskHttp = handler },
    onMessage(handId, raw, relaySend) {
      const msg = parseMessage(raw)
      if (msg.kind === 'request' && msg.method === 'desk/http') {
        const out = relaySend ?? hands.get(handId)?.send
        if (!out || hands.get(handId)?.send !== out) return
        const reply = (result: DeskHttpResponse) => { if (hands.get(handId)?.send === out) out(buildResponse(msg.id, result)) }
        if (!deskHttp) { reply({ ok: false, error: 'unsupported' }); return }
        const req = parseDeskHttpRequest(msg.params)
        if (!req) { reply({ ok: false, error: 'bad_request' }); return }
        void deskHttp(handId, req).then(reply, () => reply({ ok: false, error: 'internal' }))
        return
      }
      if ((msg.kind === 'notification' && msg.method === 'cli/event') ||
          (msg.kind === 'request' && (msg.method === 'cli/permission' || msg.method === 'cli/sync' || msg.method === 'cli/project-memory'))) {
        // 只有加密流才传来自己的发送口。身份取自这条流，旧连接的答复也不能串到新连接。
        if (!relaySend || hands.get(handId)?.send !== relaySend) return
        if (msg.kind === 'notification') {
          void cli?.onEvent(handId, msg.params).catch(() => { /* 通知失败就丢掉 */ })
        } else if (msg.method === 'cli/sync' || msg.method === 'cli/project-memory') {
          // 回的是结果不是错误:-32601 会让手把整条连接的终端转发都关掉。
          const reply = (result: unknown) => { if (hands.get(handId)?.send === relaySend) relaySend(buildResponse(msg.id, result)) }
          const handler = msg.method === 'cli/sync' ? cli?.onSync : cli?.onProjectMemory
          void (handler?.(handId, msg.params) ?? Promise.resolve({ ok: false, error: 'unavailable' }))
            .then(reply, () => reply({ ok: false, error: 'failed' }))
        } else if (!cli) {
          relaySend(buildError(msg.id, -32601, '没有这个方法'))
        } else {
          const reply = (frame: string) => { if (hands.get(handId)?.send === relaySend) relaySend(frame) }
          void cli.onPermission(handId, msg.params).then(
            result => reply(buildResponse(msg.id, result)),
            () => reply(buildError(msg.id, -32603, '没能处理终端权限请求')),
          )
        }
        return
      }
      // Only the hand that OWNS a pending request may settle it. nextId is a
      // small global monotonic counter, so without this check a buggy/malicious
      // hand could settle (hijack) another hand's in-flight task by replaying
      // its id. ownsPending gates both the response and error paths.
      if (msg.kind === 'response' || msg.kind === 'error') {
        const w = typeof msg.id === 'number' ? says.get(msg.id) : undefined
        if (w) {
          if (w.handId === handId && (!relaySend || hands.get(handId)?.send === relaySend)) w.finish(msg.kind === 'response' ? msg.result : null)
          return
        }
      }
      const ownsPending = (id: unknown): id is number =>
        typeof id === 'number' && pending.get(id)?.handId === handId
      if (msg.kind === 'response') {
        const res = msg.result as { taskId?: unknown; ok?: boolean; response?: unknown; reason?: unknown; errorKind?: unknown } | null
        if (ownsPending(msg.id)) {
          const errorKind = isYiErrorKind(res?.errorKind) ? res.errorKind : undefined
          settle(msg.id, res && res.ok
            ? { ok: true, response: String(res.response ?? '') }
            : { ok: false, reason: String(res?.reason ?? errorKind ?? 'unknown'), ...(errorKind ? { errorKind } : {}) })
        }
        // The hand keeps un-acked results in its outbox; tell it this one landed.
        if (res && typeof res.taskId === 'string' && res.taskId) ack(handId, [res.taskId])
      } else if (msg.kind === 'error') {
        if (!ownsPending(msg.id)) return
        settle(msg.id, { ok: false, reason: msg.error.message })
      } else if (msg.kind === 'notification' && msg.method === 'task/progress') {
        const ev = parseProgressEvent(msg.params)
        if (!ev) return
        // Same ownership rule: progress only for a task this hand is running.
        let owned = false
        for (const p of pending.values()) if (p.handId === handId && p.taskId === ev.taskId) { owned = true; break }
        if (!owned) return
        recordProgress(handId, ev)
        for (const cb of progressListeners) { try { cb(handId, ev) } catch { /* listener bug must not break the hub */ } }
      } else if (msg.kind === 'notification' && msg.method === 'outbox/flush') {
        // Next batch of a draining outbox. Ownership: only this hand's pending tasks
        // settle; everything reported is acked (that ack pulls the following batch).
        const done = settleFromOutbox(handId, parseReconcileInfo(msg.params).completedOutbox ?? [])
        ack(handId, [...done])
      }
    },
    cliSay: (handId, params, timeoutMs) => askHand(handId, 'files' in params && params.files ? 'cliFile' : 'cliSay', id => buildCliSay(id, params), timeoutMs),
    cliImage: (handId, params, timeoutMs) => askHand(handId, 'cliImage', id => buildCliImage(id, params), timeoutMs),
    cliFile: (handId, params, timeoutMs) => askHand(handId, 'cliFile', id => buildCliFile(id, params), timeoutMs),
    takesFiles: handId => { const s = hands.get(handId); return !!s?.send && s.cliFile === true },
    async dispatchTask(handId, task, timeoutMs) {
      return toExec(await dispatchInternal(handId, task, timeoutMs))
    },
    onProgress(cb) {
      progressListeners.add(cb)
      return () => { progressListeners.delete(cb) }
    },
    recentProgress,
    listHands,
    markSeatCooldown,
    async dispatchByCapability(req, timeoutMs) {
      const { prompt, cwd, ...route } = req
      const attempt = async (r: YiRouteRequest) => {
        const choice = selectHandAndSeat(listHands(), r, { nowMs: now(), cooldowns })
        if (!choice) return null
        // Any known provider (claude / codex / openai / gemini / grok / cursor / agy) is passed as the hand's peer.
        const peer = choice.provider && isKnownProviderId(choice.provider) ? choice.provider : undefined
        const res = await dispatchInternal(choice.handId, {
          prompt, ...(cwd ? { cwd } : {}), ...(peer ? { peer } : {}),
          ...(choice.seatId ? { seatId: choice.seatId } : {}),
          ...(choice.provider ? { provider: choice.provider } : {}),
        }, timeoutMs)
        return { res, choice }
      }
      const shape = (a: { res: HubResult; choice: { handId: string; seatId?: string } }): YiRoutedResult => ({
        ...toExec(a.res), handId: a.choice.handId, ...(a.choice.seatId ? { seatId: a.choice.seatId } : {}),
      })
      const first = await attempt(route)
      if (!first) return { ok: false, reason: 'no_hand_available' }
      const failedSeat = first.choice.seatId
      if (!first.res.ok && failedSeat && (isSeatFailoverReason(first.res.reason) || isSeatFailoverReason(first.res.errorKind))) {
        markSeatCooldown(failedSeat)
        // A pinned seat is never migrated: report the failure as-is.
        if (route.pinnedSeatId === undefined) {
          const second = await attempt({ ...route, excludeSeatIds: [...(route.excludeSeatIds ?? []), failedSeat] })
          if (second) return shape(second)
        }
      }
      return shape(first)
    },
    dispose() {
      disposed = true
      for (const [handId, state] of hands) {
        if (state.graceTimer === undefined) continue
        clearGrace(state)
        state.reconnecting = false
        settleHand(handId, 'hand_offline')
      }
    },
  }
}
