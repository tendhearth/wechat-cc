/**
 * 乙 v2 HAND ws I/O — connects OUTBOUND to the brain's rendezvous, sends the
 * initialize frame on open, runs each task via yi-hand, and reconnects with
 * capped backoff. Outbound-only: works behind NAT, no inbound port.
 */
import { createYiHand, type YiHandDeps } from '../app/yi-hand'

export interface YiWsClientOpts extends YiHandDeps {
  brainUrl: string
  log?: (msg: string) => void
}

export interface YiWsClient {
  start(): void
  stop(): void
}

export function createYiWsClient(opts: YiWsClientOpts): YiWsClient {
  const hand = createYiHand(opts)
  let ws: WebSocket | null = null
  let stopped = false
  let backoff = 1000
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  function connect(): void {
    if (stopped) return
    const sock = new WebSocket(opts.brainUrl)
    ws = sock
    ws.onopen = () => {
      backoff = 1000
      // Unsolicited frames (task/progress) go out on this live socket.
      hand.setOutbound((frame) => { try { sock.send(frame) } catch { /* closed */ } })
      sock.send(hand.helloFrame())
    }
    ws.onmessage = async (ev) => {
      const out = await hand.onMessage(String(ev.data))
      // `ws` (not the socket that delivered the request): a result that finishes
      // after a reconnect goes out on the new socket; while down it stays in the
      // hand's outbox and is replayed in the next initialize.
      for (const frame of out) { try { ws?.send(frame) } catch { /* closed */ } }
    }
    ws.onclose = () => {
      hand.setOutbound(null)
      ws = null
      if (stopped) return
      opts.log?.(`yi: disconnected from ${opts.brainUrl}, retry in ${backoff}ms`)
      retryTimer = setTimeout(connect, backoff)
      backoff = Math.min(backoff * 2, 30_000)
    }
    ws.onerror = () => { try { ws?.close() } catch { /* noop */ } }
  }

  return {
    start() { stopped = false; connect() },
    stop() {
      stopped = true
      // Cancel any pending reconnect — otherwise the queued timer fires later
      // (no-op while stopped, but it leaks, and a later start() could let it
      // open a duplicate socket alongside the fresh one).
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
      try { ws?.close() } catch { /* noop */ }
      ws = null
    },
  }
}
