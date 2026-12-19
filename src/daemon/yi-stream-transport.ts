/**
 * 乙 v3 transport-agnostic framing — run the hand ⇄ brain JSON-RPC over ANY
 * bidirectional text-frame stream, not only the brain's ws rendezvous.
 *
 * The motivating stream is an end-to-end encrypted `@wechat-cc/protocol` v2
 * relay session: the relay forwards ciphertext it cannot read, so a hand behind
 * NAT can reach the brain with no exposed port, no BX box and no Tailscale.
 * That stream is already authenticated by the pairing keys, so the brain side
 * (`attachYiHandStream`) binds it to a known handId and does not re-check an
 * authToken; it still enforces that the hand's `initialize` names that handId.
 *
 *  - `attachYiHandStream(hub, handId, stream)` — BRAIN side: waits for
 *    `initialize`, attaches the hand, runs v3 reconciliation (completedOutbox ⇒
 *    settle + ack, inFlightTaskIds ⇒ keep alive), then feeds every frame to the
 *    hub (responses, task/progress). Stream close ⇒ hub.detach (grace applies).
 *  - `connectYiHandTransport({ hand, openDirect?, openRelay })` — HAND side:
 *    try the direct LAN / tailnet stream first (bounded by `directTimeoutMs`),
 *    fall back to the relay stream, then speak the hand protocol over it.
 */
import type { YiHub } from '../app/yi-hub'
import type { YiHand } from '../app/yi-hand'
import { buildError, buildResponse, parseMessage, parseReconcileInfo } from '../domain/yi-protocol'

export interface YiFrameStream {
  send(raw: string): void
  close(): void
  onMessage(cb: (raw: string) => void): void
  onClose(cb: () => void): void
}

const MAX_TIMER_MS = 0x7fffffff

/** BRAIN side. Returns a disposer (detaches the hand and closes the stream). */
export function attachYiHandStream(hub: YiHub, handId: string, stream: YiFrameStream): () => void {
  let attached = false
  let closed = false
  const send = (raw: string) => { if (!closed) { try { stream.send(raw) } catch { /* closed */ } } }

  const shutdown = () => {
    if (closed) return
    closed = true
    if (attached) hub.detach(handId, send)
    try { stream.close() } catch { /* already closed */ }
  }

  stream.onMessage((raw) => {
    if (closed) return
    if (!attached) {
      const msg = parseMessage(raw)
      if (msg.kind !== 'request' || msg.method !== 'initialize') {
        send(buildError(null, -32600, 'expected initialize'))
        shutdown()
        return
      }
      const p = (msg.params ?? {}) as { handId?: unknown }
      if (p.handId !== undefined && p.handId !== handId) {
        // The stream is bound to `handId` by its pairing; a hand claiming to be
        // someone else on it is refused, never attached under either name.
        send(buildError(msg.id, -32600, 'unauthorized'))
        shutdown()
        return
      }
      attached = true
      hub.attach(handId, send, shutdown)
      send(buildResponse(msg.id, { sessionId: `s_${handId}`, cli: true, desk: true }))
      hub.reconcileHand(handId, parseReconcileInfo(msg.params))
      return
    }
    hub.onMessage(handId, raw, send)
  })
  stream.onClose(() => {
    if (closed) return
    closed = true
    if (attached) hub.detach(handId, send)
  })
  return shutdown
}

export type YiTransportKind = 'direct' | 'relay'

export interface YiHandConnection {
  via: YiTransportKind
  close(): void
  /** Fires once when the underlying stream closes (either side). */
  closed: Promise<void>
}

export interface ConnectYiHandTransportOpts {
  hand: YiHand
  openDirect?: () => Promise<YiFrameStream>
  openRelay: () => Promise<YiFrameStream>
  /** Give up on the direct path after this long. Default 3000ms. */
  directTimeoutMs?: number
  log?: (msg: string) => void
}

async function openWithTimeout(open: () => Promise<YiFrameStream>, ms: number): Promise<YiFrameStream> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const attempt = open()
  try {
    return await Promise.race([
      attempt,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { timedOut = true; reject(new Error(`direct transport timed out after ${ms}ms`)) }, Math.min(Math.max(0, ms), MAX_TIMER_MS))
      }),
    ])
  } catch (err) {
    // A direct stream that opens after we gave up must not linger half-used.
    if (timedOut) attempt.then((s) => { try { s.close() } catch { /* noop */ } }, () => {})
    throw err
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** The hand's live connection. A task result that finishes after a reconnect
 *  goes out on the NEW stream (the hub kept it pending via inFlightTaskIds);
 *  while no stream is up it stays in the hand's outbox for the next hello. */
const liveSend = new WeakMap<YiHand, (raw: string) => void>()

/** Speak the hand protocol over an open stream. */
function runHandOverStream(hand: YiHand, stream: YiFrameStream, via: YiTransportKind): YiHandConnection {
  let isClosed = false
  let resolveClosed!: () => void
  const closed = new Promise<void>((r) => { resolveClosed = r })
  const send = (raw: string) => { if (!isClosed) { try { stream.send(raw) } catch { /* closed */ } } }
  const markClosed = () => {
    if (isClosed) return
    isClosed = true
    if (liveSend.get(hand) === send) { liveSend.delete(hand); hand.setOutbound(null) }
    resolveClosed()
  }
  stream.onMessage((raw) => {
    // 旧连接的握手和权限答复不能给新连接用。断线前已发出的交办和确认仍照常收。
    if (liveSend.get(hand) !== send) {
      const { kind } = parseMessage(raw)
      if (kind === 'response' || kind === 'error') return
    }
    void hand.onMessage(raw).then((frames) => {
      const out = liveSend.get(hand)
      if (out) for (const f of frames) out(f)
    })
  })
  stream.onClose(markClosed)
  liveSend.set(hand, send)
  // 让手知道写入失败，权限请求就能立刻退回终端。交办进度在手里照旧尽力发送。
  hand.setOutbound(raw => stream.send(raw), via)
  send(hand.helloFrame())
  return {
    via,
    closed,
    close() {
      if (isClosed) return
      markClosed()
      try { stream.close() } catch { /* already closed */ }
    },
  }
}

/** HAND side: direct first (if configured), E2E relay as the fallback. */
export async function connectYiHandTransport(opts: ConnectYiHandTransportOpts): Promise<YiHandConnection> {
  if (opts.openDirect) {
    try {
      const stream = await openWithTimeout(opts.openDirect, opts.directTimeoutMs ?? 3000)
      opts.log?.('yi: connected to brain via direct transport')
      return runHandOverStream(opts.hand, stream, 'direct')
    } catch (err) {
      opts.log?.(`yi: direct transport failed (${err instanceof Error ? err.message : String(err)}), falling back to relay`)
    }
  }
  const stream = await opts.openRelay()
  opts.log?.('yi: connected to brain via relay transport')
  return runHandOverStream(opts.hand, stream, 'relay')
}
