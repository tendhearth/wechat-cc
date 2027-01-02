/**
 * 乙 HAND handler — connects out to the brain, sends `initialize`, then runs
 * the local agent (onExec) on each `task/dispatch` and replies with its result.
 * Transport-agnostic: helloFrame() is what the I/O layer sends on open;
 * onMessage(raw) returns the frames to send back; setOutbound(send) gives the
 * hand a channel for unsolicited frames (task/progress) while connected.
 *
 * v3 (durable hand), backwards compatible with a v2 brain:
 *  - every finished task goes into an outbox (persisted via `outboxStore` when
 *    given) until the brain acks it (`task/ack`). `initialize` carries
 *    `inFlightTaskIds` + `completedOutbox` so a result produced while the
 *    socket was down is delivered on reconnect instead of lost;
 *  - `task/dispatch` is idempotent by taskId: already finished ⇒ replay the
 *    cached result without re-running; still running ⇒ await the same run
 *    (never a duplicate worker);
 *  - `initialize` also advertises `seats` and `platform` for brain-side routing;
 *  - onExec may take a second `ctx` arg ({ taskId, emitProgress }) — passed only
 *    when onExec declares it (keeps one-arg v2 callers / mocks untouched).
 *  - failures are tagged `errorKind` via classifyYiErrorReason, so real-shaped
 *    reasons (`"rate_limited: HTTP 429"`, `"unknown_peer: codex …"`) drive seat failover.
 *
 * Relay frame safety (the E2E relay rejects frames over 512 KiB; sealed frames
 * are base64url, ≈4/3 the plaintext): every frame this hand builds stays small.
 *  - `response` / `reason` are cut to `maxResponseChars` chars AND to a UTF-8 /
 *    JSON-escaped byte budget derived from `maxOutboxBatchBytes` (200k CJK chars
 *    would otherwise be ~600 KB), with a visible truncation marker;
 *  - `initialize` carries only as many leading outbox items as fit in
 *    `maxOutboxBatchBytes` (always ≥ 1), listing the rest as `pendingOutboxTaskIds`;
 *    after each `task/ack` the hand sends the next batch as `outbox/flush` until
 *    the outbox is empty.
 */
import {
  buildRequest, buildResponse, buildNotification, buildCliEvent, buildCliPermission, buildCliProjectMemory, buildCliSync, buildDeskHttp, classifyYiErrorReason, DESK_HTTP_MAX_BYTES, parseAckTaskIds, parseMessage,
  type DeskHttpHandResult, type DeskHttpRequest, type DeskHttpResponse, type YiCliPermission,
  type YiErrorKind, type YiOutboxItem, type YiPlatform, type YiProgressEvent, type YiSeatDescriptor,
} from '../domain/yi-protocol'
import type { ExecResult } from '../ports/a2a'
import type { YiOutboxStore } from '../ports/yi-outbox'
import type { YiDispatch } from './yi-hub'
import type { CliEventRequestT, CliProjectContextRequestT, CliSyncRequestT } from '@wechat-cc/protocol/desktop-api'

/** Default cap on one result's `response` / `reason`, in UTF-16 chars. */
export const MAX_YI_RESPONSE_CHARS = 200_000
/** Default cap on one frame carrying outbox items (`initialize` / `outbox/flush`), in UTF-8 bytes. */
export const MAX_YI_OUTBOX_BATCH_BYTES = 240_000
export const YI_TRUNCATION_MARKER = '\n…[truncated to fit relay frame limit]'

/** UTF-8 encoded length of `s` (pure JS, no Buffer / TextEncoder). Lone surrogates count as U+FFFD (3 bytes). */
export function utf8ByteLength(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++ }
    else n += 3
  }
  return n
}

/** Bytes `s` occupies inside a JSON frame (quotes + escapes included). */
function jsonBytes(s: string): number {
  return utf8ByteLength(JSON.stringify(s))
}

/**
 * `s` unchanged when it fits both caps; otherwise its head + YI_TRUNCATION_MARKER, at most `maxChars` chars
 * (when maxChars ≥ the marker) and at most `maxJsonBytes` JSON bytes. Never splits a surrogate pair.
 */
export function truncateForRelay(s: string, maxChars: number, maxJsonBytes: number): string {
  if (s.length <= maxChars && jsonBytes(s) <= maxJsonBytes) return s
  let cut = Math.max(0, Math.min(s.length, maxChars - YI_TRUNCATION_MARKER.length))
  for (;;) {
    if (cut > 0 && (s.charCodeAt(cut - 1) & 0xfc00) === 0xd800) cut--
    const out = s.slice(0, cut) + YI_TRUNCATION_MARKER
    const bytes = jsonBytes(out)
    if (bytes <= maxJsonBytes || cut === 0) return out
    // Shrink proportionally to the overshoot (≥ 1 char per round ⇒ terminates).
    cut = Math.max(0, Math.min(cut - 1, Math.floor((cut * maxJsonBytes) / bytes)))
  }
}

export type YiProgressReport = Omit<YiProgressEvent, 'taskId' | 'seq'>
export interface YiExecContext {
  taskId: string
  emitProgress: (ev: YiProgressReport) => void
}

export interface YiHandDeps {
  log?: (line: string) => void
  handId: string
  authToken: string
  capabilities: string[]
  onExec: (task: YiDispatch, ctx?: YiExecContext) => Promise<ExecResult>
  seats?: YiSeatDescriptor[]
  platform?: YiPlatform
  /** Persist un-acked results across hand restarts. Without it the outbox is in-memory only. */
  outboxStore?: YiOutboxStore
  now?: () => number
  /** Upper bound on un-acked results kept (oldest dropped first). Default 500. */
  maxOutbox?: number
  /** Cap on one result's response / reason in chars. Default MAX_YI_RESPONSE_CHARS. */
  maxResponseChars?: number
  /** Cap on one outbox-carrying frame in UTF-8 bytes. Default MAX_YI_OUTBOX_BATCH_BYTES. */
  maxOutboxBatchBytes?: number
}

export interface YiCliClient {
  ready(): boolean
  event(ev: CliEventRequestT): void
  permission(params: YiCliPermission, timeoutMs: number): Promise<unknown>
  /** 把这台电脑上的会话送回家。老主脑不认这个请求,不回话 ⇒ 到时回 null,别的终端消息照转。 */
  sync(params: CliSyncRequestT, timeoutMs: number): Promise<unknown>
  /** 向家里要这个项目的近况。老主脑不认这个请求,不回话 ⇒ 到时回 null,别的终端消息照转。 */
  projectMemory?(params: CliProjectContextRequestT, timeoutMs: number): Promise<unknown>
  /** 家里送来的「对这台上的会话说一句」交给谁。没接 ⇒ 回 unavailable。 */
  onSay?(handler: (params: unknown) => Promise<unknown>): void
  /** 家里来取这台上的会话里贴的图。没接 ⇒ 回 unavailable。 */
  onImage?(handler: (params: unknown) => Promise<unknown>): void
  /** 家里送来一块图。没接 ⇒ 回 unavailable。 */
  onFile?(handler: (params: unknown) => Promise<unknown>): void
}

export type DeskEntryState = 'off' | 'handshake' | 'ready' | 'unsupported'

export interface YiHand {
  cli: YiCliClient
  connected(): boolean
  deskReady(): boolean
  http(req: DeskHttpRequest, opts?: { timeoutMs?: number }): Promise<DeskHttpHandResult>
  onDeskStateChange(cb: (state: DeskEntryState) => void): () => void
  helloFrame(): string
  onMessage(raw: string): Promise<string[]>
  /** The live connection's send (or null when down) — used for task/progress. */
  setOutbound(send: ((raw: string) => void) | null, via?: 'relay' | 'direct'): void
}

type HandResult = ExecResult & { errorKind?: YiErrorKind }

function classify(r: ExecResult): HandResult {
  if (r.ok) return r
  const errorKind = classifyYiErrorReason(r.reason)
  return errorKind ? { ...r, errorKind } : r
}

function itemToResult(item: YiOutboxItem): HandResult {
  if (item.ok) return { ok: true, response: item.response ?? '' }
  return { ok: false, reason: item.reason ?? item.errorKind ?? 'unknown', ...(item.errorKind ? { errorKind: item.errorKind } : {}) }
}

export function createYiHand(deps: YiHandDeps): YiHand {
  const now = deps.now ?? (() => Date.now())
  const maxOutbox = Math.max(1, deps.maxOutbox ?? 500)
  const maxResponseChars = Math.max(1, deps.maxResponseChars ?? MAX_YI_RESPONSE_CHARS)
  const maxBatchBytes = Math.max(1, deps.maxOutboxBatchBytes ?? MAX_YI_OUTBOX_BATCH_BYTES)
  // One item's text must leave room for the rest of its frame (taskId, envelope, hello fields)
  // so that a single-item batch still fits `maxBatchBytes`.
  const textByteBudget = Math.max(1, maxBatchBytes - Math.min(8_192, Math.floor(maxBatchBytes / 4)))
  const fit = (text: string) => truncateForRelay(text, maxResponseChars, textByteBudget)
  const clampResult = (r: HandResult): HandResult => r.ok ? { ...r, response: fit(r.response) } : { ...r, reason: fit(r.reason) }
  const clampItem = (item: YiOutboxItem): YiOutboxItem => ({
    ...item,
    ...(typeof item.response === 'string' ? { response: fit(item.response) } : {}),
    ...(typeof item.reason === 'string' ? { reason: fit(item.reason) } : {}),
  })
  const outbox = new Map<string, YiOutboxItem>()
  const inFlight = new Map<string, Promise<HandResult>>()
  const seqs = new Map<string, number>()
  let outbound: ((raw: string) => void) | null = null

  // 终端请求只活在本次加密连接里，断线就交还终端，不进交办任务的发件箱。
  let cliState: 'off' | 'handshake' | 'ready' = 'off'
  let warned = false
  let onSay: ((params: unknown) => Promise<unknown>) | null = null
  let onImage: ((params: unknown) => Promise<unknown>) | null = null
  let onFile: ((params: unknown) => Promise<unknown>) | null = null
  let deskState: DeskEntryState = 'off'
  const deskWaiting = new Map<number, (result: DeskHttpHandResult) => void>()
  const deskListeners = new Set<(state: DeskEntryState) => void>()
  let nextRequest = 2 // 1 留给握手
  let firstRequest = nextRequest
  const waiting = new Map<number, (result: unknown) => void>()
  function notifyDesk(next: DeskEntryState) {
    if (deskState === next) return
    deskState = next
    for (const cb of deskListeners) { try { cb(next) } catch { /* listener bug must not break hand */ } }
  }
  function stopCli() {
    cliState = 'off'
    for (const finish of waiting.values()) finish(null)
  }
  function stopDesk(next: DeskEntryState = 'off') {
    for (const finish of deskWaiting.values()) finish({ ok: false, error: 'disconnected' })
    notifyDesk(next)
  }
  function unsupported() {
    stopCli()
    if (warned) return
    warned = true
    deps.log?.('主脑还不支持转发终端消息，这次连接留在本机处理。')
  }
  const cli: YiCliClient = {
    ready: () => cliState === 'ready',
    event(ev) {
      if (!outbound || !cli.ready()) return
      try { outbound(buildCliEvent(deps.handId, ev)) } catch { /* 发不出去就丢掉 */ }
    },
    permission: (params, timeoutMs) => ask(id => buildCliPermission(id, deps.handId, params), timeoutMs),
    sync: (params, timeoutMs) => ask(id => buildCliSync(id, deps.handId, params), timeoutMs),
    projectMemory: (params, timeoutMs) => ask(id => buildCliProjectMemory(id, deps.handId, params), timeoutMs),
    onSay(handler) { onSay = handler },
    onImage(handler) { onImage = handler },
    onFile(handler) { onFile = handler },
  }
  async function ask(build: (id: number) => string, timeoutMs: number): Promise<unknown> {
    const send = outbound
    if (!send || !cli.ready()) return null
    const id = nextRequest++
    return new Promise(resolve => {
      const finish = (result: unknown) => {
        clearTimeout(timer)
        waiting.delete(id)
        resolve(result)
      }
      const timer = setTimeout(() => finish(null), timeoutMs)
      waiting.set(id, finish)
      try { send(build(id)) } catch { finish(null) }
    })
  }

  try {
    // Clamped on load too: an outbox persisted by an older build may hold oversized results.
    for (const item of deps.outboxStore?.load().completed ?? []) outbox.set(item.taskId, clampItem(item))
  } catch { /* unreadable outbox ⇒ start empty; worst case one task re-runs */ }

  function persist(): void {
    if (!deps.outboxStore) return
    try { deps.outboxStore.save({ completed: [...outbox.values()] }) } catch { /* best effort — the in-memory copy still replays */ }
  }

  function record(taskId: string, requestId: number, r: HandResult): void {
    outbox.delete(taskId)
    outbox.set(taskId, {
      taskId, requestId, ok: r.ok,
      ...(r.ok ? { response: r.response } : { reason: r.reason }),
      ...(r.errorKind ? { errorKind: r.errorKind } : {}),
      completedAt: now(),
    })
    while (outbox.size > maxOutbox) outbox.delete(outbox.keys().next().value as string)
    persist()
  }

  function emit(taskId: string, ev: YiProgressReport): void {
    const seq = (seqs.get(taskId) ?? 0) + 1
    seqs.set(taskId, seq)
    if (!outbound) return   // best effort: progress while disconnected is dropped
    try { outbound(buildNotification('task/progress', { ...ev, taskId, seq })) } catch { /* closed */ }
  }

  async function run(task: YiDispatch, taskId: string | undefined): Promise<HandResult> {
    try {
      const r = deps.onExec.length >= 2 && taskId !== undefined
        ? await deps.onExec(task, { taskId, emitProgress: (ev) => emit(taskId, ev) })
        : await deps.onExec(task)
      return clampResult(classify(r))
    } catch (err) {
      return clampResult(classify({ ok: false, reason: err instanceof Error ? err.message : String(err) }))
    }
  }

  /**
   * The leading outbox items whose frame — `emptyFrameBytes` (the frame with `completedOutbox: []`) plus each
   * item's JSON and separating commas — stays within maxBatchBytes. Always ≥ 1 item when the outbox is non-empty.
   */
  function takeBatch(emptyFrameBytes: number): YiOutboxItem[] {
    const batch: YiOutboxItem[] = []
    let size = emptyFrameBytes
    for (const item of outbox.values()) {
      const add = utf8ByteLength(JSON.stringify(item)) + (batch.length > 0 ? 1 : 0)
      if (batch.length > 0 && size + add > maxBatchBytes) break
      batch.push(item)
      size += add
    }
    return batch
  }

  function respond(id: number, taskId: unknown, r: HandResult): string {
    return buildResponse(id, { taskId, ...r })
  }

  return {
    cli,
    connected: () => outbound !== null,
    deskReady: () => outbound !== null && deskState === 'ready',
    onDeskStateChange(cb) {
      deskListeners.add(cb)
      return () => { deskListeners.delete(cb) }
    },
    async http(req, opts) {
      const send = outbound
      if (!send) return { ok: false, error: 'disconnected' }
      if (deskState === 'unsupported') return { ok: false, error: 'unsupported' }
      if (deskState !== 'ready') return { ok: false, error: 'disconnected' }
      const bodyBytes = req.body !== undefined ? utf8ByteLength(req.body)
        : req.bodyBase64 !== undefined ? utf8ByteLength(req.bodyBase64) : 0
      if (bodyBytes > DESK_HTTP_MAX_BYTES) return { ok: false, error: 'payload_too_large' }
      const id = nextRequest++
      const timeoutMs = Math.max(100, opts?.timeoutMs ?? 25_000)
      return new Promise<DeskHttpHandResult>(resolve => {
        const finish = (result: DeskHttpHandResult) => {
          clearTimeout(timer)
          deskWaiting.delete(id)
          resolve(result)
        }
        const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs)
        deskWaiting.set(id, finish)
        try { send(buildDeskHttp(id, req)) } catch { finish({ ok: false, error: 'disconnected' }) }
      })
    },
    helloFrame() {
      const frame = (completedOutbox: YiOutboxItem[], pendingOutboxTaskIds: string[]) => buildRequest(1, 'initialize', {
        handId: deps.handId, clientName: 'wechat-cc', capabilities: deps.capabilities, authToken: deps.authToken,
        ...(deps.seats ? { seats: deps.seats } : {}),
        ...(deps.platform ? { platform: deps.platform } : {}),
        // 和别的终端消息一样只走加密流:直连时不说接得住,家里就不会送
        ...(cliState !== 'off' ? { cliSay: true, cliImage: true, cliFile: true } : {}),
        inFlightTaskIds: [...inFlight.keys()],
        completedOutbox,
        ...(pendingOutboxTaskIds.length ? { pendingOutboxTaskIds } : {}),
      })
      // Size against the worst case (every outbox id listed as pending) so the real frame,
      // which lists only the ids left out, can only be smaller.
      const allIds = [...outbox.keys()]
      const batch = takeBatch(utf8ByteLength(frame([], allIds)))
      return frame(batch, allIds.slice(batch.length))
    },
    setOutbound(send, via) {
      stopCli()
      stopDesk(send ? 'handshake' : 'off')
      outbound = send
      firstRequest = nextRequest
      if (send && via === 'relay') cliState = 'handshake'
    },
    async onMessage(raw) {
      const msg = parseMessage(raw)
      if (msg.kind === 'response' && msg.id === 1 && (cliState === 'handshake' || deskState === 'handshake')) {
        const res = msg.result as { cli?: unknown; desk?: unknown } | null
        if (cliState === 'handshake') {
          // 老主脑会默默丢掉不认识的请求，握手时就得知道它能不能接。
          if (res?.cli === true) cliState = 'ready'
          else unsupported()
        }
        if (deskState === 'handshake') {
          if (res?.desk === true) notifyDesk('ready')
          else notifyDesk('unsupported')
        }
      } else if (msg.kind === 'response') {
        if (deskWaiting.has(msg.id)) {
          const r = msg.result as DeskHttpResponse | null
          deskWaiting.get(msg.id)!(r && typeof r === 'object' && 'ok' in r ? r : { ok: false, error: 'internal' })
        } else {
          waiting.get(msg.id)?.(msg.result)
        }
      } else if (msg.kind === 'error') {
        if (deskWaiting.has(msg.id!)) {
          const isUnsupported = msg.error.code === -32601
          if (isUnsupported) notifyDesk('unsupported')
          deskWaiting.get(msg.id!)!({ ok: false, error: isUnsupported ? 'unsupported' : 'internal' })
        } else if (cli.ready() && (msg.id === null || (msg.id >= firstRequest && msg.id < nextRequest))) {
          // 即使钩子已超时，也记住这条连接不认终端请求。
          if (msg.error.code === -32601) unsupported()
          else if (msg.id !== null) waiting.get(msg.id)?.(null)
        }
      }
      if (msg.kind === 'notification' && msg.method === 'task/ack') {
        let changed = false
        for (const id of parseAckTaskIds(msg.params)) changed = outbox.delete(id) || changed
        if (changed) persist()
        if (outbox.size === 0) return []
        // Still holding results (the hello carried only the first batch, or more finished meanwhile):
        // push the next frame-sized batch; the brain's ack for it pulls the one after.
        const emptyFlushBytes = utf8ByteLength(buildNotification('outbox/flush', { completedOutbox: [] }))
        return [buildNotification('outbox/flush', { completedOutbox: takeBatch(emptyFlushBytes) })]
      }
      if (msg.kind === 'request' && (msg.method === 'cli/say' || msg.method === 'cli/image' || msg.method === 'cli/file')) {
        const answer = msg.method === 'cli/say' ? onSay : msg.method === 'cli/image' ? onImage : onFile
        if (!answer || !cli.ready()) return [buildResponse(msg.id, { ok: false, error: 'unavailable' })]
        // 图只回给来要的那条连接:等的时候断线重连过(可能换成了直连),就不发了
        const asked = outbound
        try {
          const result = await answer(msg.params)
          return msg.method === 'cli/image' && outbound !== asked ? [] : [buildResponse(msg.id, result)]
        } catch { return [buildResponse(msg.id, { ok: false, error: 'failed' })] }
      }
      if (msg.kind !== 'request' || msg.method !== 'task/dispatch') return []
      const p = (msg.params ?? {}) as { taskId?: unknown; peer?: unknown; prompt: string; cwd?: string; seatId?: unknown; provider?: unknown }
      const taskId = typeof p.taskId === 'string' && p.taskId ? p.taskId : undefined

      if (taskId !== undefined) {
        const done = outbox.get(taskId)
        if (done) return [respond(msg.id, taskId, itemToResult(done))]
        const running = inFlight.get(taskId)
        if (running) return [respond(msg.id, taskId, await running)]
      }

      const task: YiDispatch = {
        peer: typeof p.peer === 'string' && p.peer ? p.peer : undefined, prompt: p.prompt,
        ...(p.cwd ? { cwd: p.cwd } : {}),
        ...(typeof p.seatId === 'string' && p.seatId ? { seatId: p.seatId } : {}),
        ...(typeof p.provider === 'string' && p.provider ? { provider: p.provider } : {}),
      }
      if (taskId === undefined) return [respond(msg.id, p.taskId, await run(task, undefined))]

      const promise = run(task, taskId)
      inFlight.set(taskId, promise)
      let result: HandResult
      try {
        result = await promise
        record(taskId, msg.id, result)
      } finally {
        inFlight.delete(taskId)
        seqs.delete(taskId)
      }
      return [respond(msg.id, taskId, result)]
    },
  }
}
