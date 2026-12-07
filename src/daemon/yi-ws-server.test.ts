import { afterEach, describe, expect, it } from 'vitest'
import { createYiHub } from '../app/yi-hub'
import { createYiWsServer } from './yi-ws-server'
import { buildResponse, parseMessage } from '../domain/yi-protocol'

let stop: (() => void) | null = null
afterEach(() => { stop?.(); stop = null })

describe('yi-ws-server', () => {
  it('authenticates initialize, attaches to hub, dispatches over the live socket', async () => {
    const hub = createYiHub()
    const server = createYiWsServer({ host: '127.0.0.1', port: 0, hub, verify: (id, tok) => id === 'home' && tok === 'k'.repeat(16) })
    await server.start(); stop = () => void server.stop()

    const ws = new WebSocket(`ws://127.0.0.1:${server.port()}`)
    await new Promise<void>((r) => { ws.onopen = () => r() })
    ws.onmessage = (ev) => {
      const m = parseMessage(String(ev.data))
      if (m.kind === 'request' && m.method === 'task/dispatch') {
        const taskId = (m.params as { taskId: string }).taskId
        ws.send(buildResponse(m.id, { taskId, ok: true, response: 'pong' }))
      }
    }
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { handId: 'home', clientName: 'x', capabilities: ['exec'], authToken: 'k'.repeat(16) } }))

    await new Promise<void>((r) => { const t = setInterval(() => { if (hub.isConnected('home')) { clearInterval(t); r() } }, 5) })
    await expect(hub.dispatchTask('home', { peer: 'claude', prompt: 'ping' }, 3000)).resolves.toEqual({ ok: true, response: 'pong' })
    ws.close()
  })

  it('closes a socket that never completes the handshake (pre-auth deadline)', async () => {
    const hub = createYiHub()
    const server = createYiWsServer({ host: '127.0.0.1', port: 0, hub, verify: () => true, handshakeTimeoutMs: 60 })
    await server.start(); stop = () => void server.stop()
    const ws = new WebSocket(`ws://127.0.0.1:${server.port()}`)
    await new Promise<void>((r) => { ws.onopen = () => r() })
    // Send nothing — the server must close us after the handshake deadline.
    const closed = await new Promise<boolean>((r) => {
      ws.onclose = () => r(true)
      setTimeout(() => r(false), 500)
    })
    expect(closed).toBe(true)
    expect(hub.isConnected('home')).toBe(false)
  })

  it('revoked while connected ⇒ the next dispatch never reaches the hand, the socket is closed (adversarial review 2026-12-06)', async () => {
    let paired = true
    const hub = createYiHub()
    const server = createYiWsServer({ host: '127.0.0.1', port: 0, hub, verify: (id, tok) => paired && id === 'home' && tok === 'k'.repeat(16) })
    await server.start(); stop = () => void server.stop()
    const ws = new WebSocket(`ws://127.0.0.1:${server.port()}`)
    await new Promise<void>((r) => { ws.onopen = () => r() })
    const prompts: string[] = []
    ws.onmessage = (ev) => {
      const m = parseMessage(String(ev.data))
      if (m.kind === 'request' && m.method === 'task/dispatch') {
        const p = m.params as { taskId: string; prompt: string }
        prompts.push(p.prompt)
        ws.send(buildResponse(m.id, { taskId: p.taskId, ok: true, response: 'done' }))
      }
    }
    const closed = new Promise<void>((r) => { ws.onclose = () => r() })
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { handId: 'home', clientName: 'x', capabilities: ['exec'], authToken: 'k'.repeat(16) } }))
    await new Promise<void>((r) => { const t = setInterval(() => { if (hub.isConnected('home')) { clearInterval(t); r() } }, 5) })
    await expect(hub.dispatchTask('home', { prompt: 'before' }, 3000)).resolves.toEqual({ ok: true, response: 'done' })

    paired = false   // owner revokes the hand (or re-invites it with a new token)
    // Settles at once (hand_offline / yi_hand_revoked, depending on whether the close lands first) — not after the timeout.
    const after = await hub.dispatchTask('home', { prompt: 'SECRET-after-revoke' }, 3000)
    expect(after.ok).toBe(false)
    expect(['hand_offline', 'yi_hand_revoked']).toContain((after as { reason: string }).reason)
    await closed
    await new Promise((r) => setTimeout(r, 20))
    expect(prompts).toEqual(['before'])
    expect(hub.isConnected('home')).toBe(false)
  })

  it('a frame from a hand revoked while connected is dropped and the socket closed', async () => {
    let paired = true
    const hub = createYiHub()
    const seen: string[] = []
    hub.onProgress((handId) => seen.push(handId))
    const server = createYiWsServer({ host: '127.0.0.1', port: 0, hub, verify: () => paired })
    await server.start(); stop = () => void server.stop()
    const ws = new WebSocket(`ws://127.0.0.1:${server.port()}`)
    await new Promise<void>((r) => { ws.onopen = () => r() })
    const closed = new Promise<void>((r) => { ws.onclose = () => r() })
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { handId: 'home', clientName: 'x', capabilities: ['exec'], authToken: 'k'.repeat(16) } }))
    await new Promise<void>((r) => { const t = setInterval(() => { if (hub.isConnected('home')) { clearInterval(t); r() } }, 5) })
    paired = false
    ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'outbox/flush', params: { completedOutbox: [] } }))
    await closed
    expect(hub.isConnected('home')).toBe(false)
  })

  it('rejects a bad authToken (does not attach)', async () => {
    const hub = createYiHub()
    const server = createYiWsServer({ host: '127.0.0.1', port: 0, hub, verify: () => false })
    await server.start(); stop = () => void server.stop()
    const ws = new WebSocket(`ws://127.0.0.1:${server.port()}`)
    await new Promise<void>((r) => { ws.onopen = () => r() })
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { handId: 'home', clientName: 'x', capabilities: [], authToken: 'wrong' } }))
    await new Promise((r) => setTimeout(r, 50))
    expect(hub.isConnected('home')).toBe(false)
    ws.close()
  })
})
