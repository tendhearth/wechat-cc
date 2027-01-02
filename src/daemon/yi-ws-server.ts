/**
 * 乙 v2 BRAIN ws I/O — accepts outbound hand connections, runs the initialize
 * handshake (authenticated by verify(handId, token)), attaches each hand to the
 * hub, and bridges inbound frames → hub.onMessage. verify() is re-run for every
 * later inbound frame and before every outbound frame, so revoking a hand (or
 * re-inviting it with a fresh token) cuts its live socket instead of letting it
 * keep receiving dispatched prompts until it reconnects. Bind 127.0.0.1 / tailnet
 * only — this is the brain's rendezvous (later: behind a cloudflared tunnel).
 */
import type { YiHub } from '../app/yi-hub'
import { buildError, buildResponse, parseMessage, parseReconcileInfo } from '../domain/yi-protocol'

export interface YiWsServerOpts {
  host: string
  port: number
  hub: YiHub
  verify: (handId: string, authToken: string) => boolean
  /** Close a socket that hasn't completed the initialize handshake within this
   *  window. Bounds resource held by a peer that connects but never authenticates
   *  (idle / pre-auth slowloris). Default 10s. */
  handshakeTimeoutMs?: number
}

interface SockData { handId: string | null; token?: string; send?: (raw: string) => void; handshakeTimer?: ReturnType<typeof setTimeout> }

export interface YiWsServer {
  start(): Promise<void>
  stop(): Promise<void>
  port(): number
}

export function createYiWsServer(opts: YiWsServerOpts): YiWsServer {
  let server: ReturnType<typeof Bun.serve> | null = null
  /** verify() again for a live connection; a throwing verifier counts as revoked (fail closed). */
  const stillAuthorized = (handId: string, token: string): boolean => {
    try { return opts.verify(handId, token) } catch { return false }
  }

  return {
    async start() {
      if (server) return
      server = Bun.serve<SockData>({
        hostname: opts.host,
        port: opts.port,
        fetch(req, srv) {
          if (srv.upgrade(req, { data: { handId: null } })) return undefined
          return new Response('expected websocket', { status: 426 })
        },
        websocket: {
          open(ws) {
            // Arm a handshake deadline — a peer that never sends `initialize`
            // (idle / pre-auth slowloris) is force-closed instead of held open.
            const ms = opts.handshakeTimeoutMs ?? 10_000
            ws.data.handshakeTimer = setTimeout(() => {
              if (ws.data.handId === null) { try { ws.close() } catch { /* already closed */ } }
            }, ms)
          },
          message(ws, raw) {
            const msg = parseMessage(typeof raw === 'string' ? raw : Buffer.from(raw))
            if (ws.data.handId === null) {
              if (msg.kind === 'request' && msg.method === 'initialize') {
                const p = msg.params as { handId?: unknown; authToken?: unknown }
                if (typeof p.handId === 'string' && typeof p.authToken === 'string' && stillAuthorized(p.handId, p.authToken)) {
                  const handId = p.handId
                  const token = p.authToken
                  ws.data.handId = handId
                  ws.data.token = token
                  // Authenticated — cancel the handshake deadline so this live
                  // connection isn't force-closed later.
                  if (ws.data.handshakeTimer) { clearTimeout(ws.data.handshakeTimer); ws.data.handshakeTimer = undefined }
                  // Re-checked before every outbound frame: a hand revoked (or re-invited with a new token) while
                  // connected must not receive another dispatched prompt on its old socket.
                  const send = (out: string) => {
                    if (!stillAuthorized(handId, token)) { try { ws.close() } catch { /* closed */ } throw new Error('yi_hand_revoked') }
                    try { ws.send(out) } catch { /* closed */ }
                  }
                  ws.data.send = send
                  opts.hub.attach(p.handId, send, () => { try { ws.close() } catch { /* closed */ } })
                  ws.send(buildResponse(msg.id, { sessionId: `s_${p.handId}`, desk: true }))
                  // v3: capabilities / seats / platform + replay of results the
                  // hand finished while disconnected (absent fields from a v2 hand
                  // are simply absent).
                  // 会话里的话和图只走加密流:这条直连说自己接得住也不算
                  opts.hub.reconcileHand(p.handId, { ...parseReconcileInfo(msg.params), cliSay: false, cliImage: false, cliFile: false })
                } else {
                  ws.send(buildError(msg.kind === 'request' ? msg.id : null, -32600, 'unauthorized'))
                  ws.close()
                }
              } else {
                ws.send(buildError(null, -32600, 'expected initialize'))
                ws.close()
              }
              return
            }
            if (!stillAuthorized(ws.data.handId, ws.data.token ?? '')) { try { ws.close() } catch { /* closed */ } return }
            opts.hub.onMessage(ws.data.handId, typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'), ws.data.send)
          },
          close(ws) {
            if (ws.data.handshakeTimer) { clearTimeout(ws.data.handshakeTimer); ws.data.handshakeTimer = undefined }
            if (ws.data.handId) opts.hub.detach(ws.data.handId, ws.data.send)
          },
        },
      })
    },
    async stop() { server?.stop(); server = null },
    port() { if (!server) throw new Error('yi-ws-server not started'); return server.port! },
  }
}
