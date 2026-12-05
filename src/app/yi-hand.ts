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
 */
import {
  buildRequest, buildResponse, buildNotification, isYiErrorKind, parseAckTaskIds, parseMessage,
  type YiErrorKind, type YiOutboxItem, type YiPlatform, type YiProgressEvent, type YiSeatDescriptor,
} from '../domain/yi-protocol'
import type { ExecResult } from '../ports/a2a'
import type { YiOutboxStore } from '../ports/yi-outbox'
import type { YiDispatch } from './yi-hub'

export type YiProgressReport = Omit<YiProgressEvent, 'taskId' | 'seq'>
export interface YiExecContext {
  taskId: string
  emitProgress: (ev: YiProgressReport) => void
}

export interface YiHandDeps {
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
}

export interface YiHand {
  helloFrame(): string
  onMessage(raw: string): Promise<string[]>
  /** The live connection's send (or null when down) — used for task/progress. */
  setOutbound(send: ((raw: string) => void) | null): void
}

type HandResult = ExecResult & { errorKind?: YiErrorKind }

function classify(r: ExecResult): HandResult {
  return !r.ok && isYiErrorKind(r.reason) ? { ...r, errorKind: r.reason } : r
}

function itemToResult(item: YiOutboxItem): HandResult {
  if (item.ok) return { ok: true, response: item.response ?? '' }
  return { ok: false, reason: item.reason ?? item.errorKind ?? 'unknown', ...(item.errorKind ? { errorKind: item.errorKind } : {}) }
}

export function createYiHand(deps: YiHandDeps): YiHand {
  const now = deps.now ?? (() => Date.now())
  const maxOutbox = Math.max(1, deps.maxOutbox ?? 500)
  const outbox = new Map<string, YiOutboxItem>()
  const inFlight = new Map<string, Promise<HandResult>>()
  const seqs = new Map<string, number>()
  let outbound: ((raw: string) => void) | null = null

  try {
    for (const item of deps.outboxStore?.load().completed ?? []) outbox.set(item.taskId, item)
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
      return classify(r)
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  function respond(id: number, taskId: unknown, r: HandResult): string {
    return buildResponse(id, { taskId, ...r })
  }

  return {
    helloFrame() {
      return buildRequest(1, 'initialize', {
        handId: deps.handId, clientName: 'wechat-cc', capabilities: deps.capabilities, authToken: deps.authToken,
        ...(deps.seats ? { seats: deps.seats } : {}),
        ...(deps.platform ? { platform: deps.platform } : {}),
        inFlightTaskIds: [...inFlight.keys()],
        completedOutbox: [...outbox.values()],
      })
    },
    setOutbound(send) { outbound = send },
    async onMessage(raw) {
      const msg = parseMessage(raw)
      if (msg.kind === 'notification' && msg.method === 'task/ack') {
        let changed = false
        for (const id of parseAckTaskIds(msg.params)) changed = outbox.delete(id) || changed
        if (changed) persist()
        return []
      }
      if (msg.kind !== 'request' || msg.method !== 'task/dispatch') return []
      const p = (msg.params ?? {}) as { taskId?: unknown; peer?: 'claude' | 'codex'; prompt: string; cwd?: string; seatId?: unknown; provider?: unknown }
      const taskId = typeof p.taskId === 'string' && p.taskId ? p.taskId : undefined

      if (taskId !== undefined) {
        const done = outbox.get(taskId)
        if (done) return [respond(msg.id, taskId, itemToResult(done))]
        const running = inFlight.get(taskId)
        if (running) return [respond(msg.id, taskId, await running)]
      }

      const task: YiDispatch = {
        peer: p.peer, prompt: p.prompt,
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
