import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RELAY_SUBPROTOCOL, SealedV2Frame, b64uDecode, b64uEncode, deriveV2Keys, makeV2Channel, relayIdFromPub, relayIdProtocol, relayKeyPair,
  x25519KeyPair, x25519Shared,
} from '@wechat-cc/protocol'
import type { TunnelWS } from '../features/phone'
import { createYiHub } from '../app/yi-hub'
import type { ExecResult } from '../ports/a2a'
import { buildNotification, buildResponse, parseMessage } from '../domain/yi-protocol'
import { attachYiHandStream, type YiFrameStream } from './yi-stream-transport'
import { createYiResilientHandClient, openYiDirectStream, openYiRelayStream, yiRelayPhoneUrl } from './yi-relay-client'

const HUB_ID = relayIdFromPub(relayKeyPair().pub)
const TOKEN = 'yh_token_for_tests_0001'
const until = (cond: () => boolean, timeout = 3000) => vi.waitFor(() => { if (!cond()) throw new Error('not yet') }, { timeout, interval: 2 })
const later = (fn: () => void) => { setTimeout(fn, 0) }

type Handler = (ev: { data?: unknown }) => void
/** 一条假 WS:手那头拿到它;测试这头扮中继 + Hub(收发原始 JSON)。 */
function fakeWs() {
  const hs: Record<string, Handler[]> = {}
  const sent: string[] = []
  let closed = false
  const emit = (t: string, ev: { data?: unknown } = {}) => { for (const h of hs[t] ?? []) h(ev) }
  const ws: TunnelWS = {
    readyState: 1,
    send(s) { if (closed) throw new Error('closed'); sent.push(s) },
    close() { if (closed) return; closed = true; later(() => emit('close')) },
    addEventListener(t, h) { (hs[t] ??= []).push(h) },
  }
  return {
    ws, sent,
    open: () => emit('open'),
    deliver: (o: unknown) => emit('message', { data: typeof o === 'string' ? o : JSON.stringify(o) }),
    dropFromServer: () => { if (closed) return; closed = true; emit('close') },
    isClosed: () => closed,
  }
}

/** 扮 Hub 回握手;返回 Hub 侧(server)通道。 */
function serverHello(f: ReturnType<typeof fakeWs>, token = TOKEN) {
  const hs = JSON.parse(f.sent[0]!) as { hs: string }
  const kp = x25519KeyPair()
  f.deliver({ hs: b64uEncode(kp.pub), v: 2, routes: 'v1', topics: 'v1' })
  return makeV2Channel(deriveV2Keys(x25519Shared(kp.priv, b64uDecode(hs.hs)), token), 'server')
}

describe('yiRelayPhoneUrl', () => {
  it('normalizes relay roots and pre-built endpoints to <base>/v2/phone?id=<hub>', () => {
    for (const u of ['wss://relay.example', 'wss://relay.example/', 'wss://relay.example//', 'https://relay.example', 'wss://relay.example/v2/phone', 'wss://relay.example/v2/daemon', 'wss://relay.example/v2/phone?id=rsomeoneelse#x']) {
      expect(yiRelayPhoneUrl(u, HUB_ID)).toBe(`wss://relay.example/v2/phone?id=${HUB_ID}`)
    }
    expect(yiRelayPhoneUrl('http://127.0.0.1:8787/base/', HUB_ID)).toBe(`ws://127.0.0.1:8787/base/v2/phone?id=${HUB_ID}`)
    expect(() => yiRelayPhoneUrl('ftp://relay.example', HUB_ID)).toThrow('yi_relay_bad_url')
  })
})

describe('openYiRelayStream', () => {
  afterEach(() => { vi.useRealTimers() })

  it('dials with the relay subprotocols, handshakes as yi-hand, and speaks sealed UTF-8 both ways', async () => {
    const f = fakeWs()
    const dial = vi.fn((_u: string, _p?: string[]) => f.ws)
    const p = openYiRelayStream({ relayUrl: 'wss://relay.example/', hubDaemonId: HUB_ID, authToken: TOKEN, connect: dial, keepaliveMs: 0 })
    expect(dial).toHaveBeenCalledWith(`wss://relay.example/v2/phone?id=${HUB_ID}`, [RELAY_SUBPROTOCOL, relayIdProtocol(HUB_ID)])
    f.open()
    const hs = JSON.parse(f.sent[0]!)
    expect(hs).toEqual({ hs: expect.any(String), v: [2], client: 'yi-hand' })
    const server = serverHello(f)
    const stream = await p

    const got: string[] = []
    stream.onMessage(r => got.push(r))
    stream.send('héllo 乙 → brain')
    const sealed = SealedV2Frame.parse(JSON.parse(f.sent[1]!))
    expect(f.sent[1]).not.toContain('brain')
    expect(new TextDecoder().decode(server.open(sealed))).toBe('héllo 乙 → brain')

    const down = server.seal(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"result":{}}'))
    f.deliver(down)
    expect(got).toEqual(['{"jsonrpc":"2.0","id":1,"result":{}}'])
    f.deliver(down)                                            // 重放 ⇒ 丢
    f.deliver({ c: '99', ct: down.ct.replace(/^./, c => (c === 'A' ? 'B' : 'A')) })   // 篡改 ⇒ 丢
    f.deliver({ pong: 1 })
    f.deliver('not json')
    expect(got).toHaveLength(1)
    f.deliver(server.seal(new TextEncoder().encode('second')))
    expect(got).toEqual(['{"jsonrpc":"2.0","id":1,"result":{}}', 'second'])
  })

  it('a plaintext {error} after the handshake closes the stream cleanly (onClose once)', async () => {
    const f = fakeWs()
    const p = openYiRelayStream({ relayUrl: 'wss://r.example', hubDaemonId: HUB_ID, authToken: TOKEN, connect: () => f.ws, keepaliveMs: 0 })
    f.open(); serverHello(f)
    const stream = await p
    const onClose = vi.fn()
    stream.onClose(onClose)
    f.deliver({ error: 'auth_failed' })
    await until(() => f.isClosed())
    await new Promise(r => setTimeout(r, 5))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(() => stream.send('x')).toThrow('yi_relay_stream_closed')
    stream.close()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('rejects on a relay error before the handshake, on early close, on a bad hub id, and on timeout', async () => {
    const f1 = fakeWs()
    const p1 = openYiRelayStream({ relayUrl: 'wss://r.example', hubDaemonId: HUB_ID, authToken: TOKEN, connect: () => f1.ws })
    f1.open(); f1.deliver({ error: 'daemon_offline' })
    await expect(p1).rejects.toThrow('yi_relay_daemon_offline')
    expect(f1.isClosed()).toBe(true)

    const f2 = fakeWs()
    const p2 = openYiRelayStream({ relayUrl: 'wss://r.example', hubDaemonId: HUB_ID, authToken: TOKEN, connect: () => f2.ws })
    f2.dropFromServer()
    await expect(p2).rejects.toThrow('yi_relay_closed_before_handshake')

    await expect(openYiRelayStream({ relayUrl: 'wss://r.example', hubDaemonId: 'not-an-id', authToken: TOKEN, connect: () => fakeWs().ws })).rejects.toThrow('yi_relay_bad_hub_id')
    await expect(openYiRelayStream({ relayUrl: 'wss://r.example', hubDaemonId: HUB_ID, authToken: '', connect: () => fakeWs().ws })).rejects.toThrow('yi_relay_no_auth_token')

    vi.useFakeTimers()
    const f3 = fakeWs()
    const p3 = openYiRelayStream({ relayUrl: 'wss://r.example', hubDaemonId: HUB_ID, authToken: TOKEN, connect: () => f3.ws, handshakeTimeoutMs: 1_000 })
    const settled = vi.fn()
    p3.catch(settled)
    f3.open()
    await vi.advanceTimersByTimeAsync(999)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expect(p3).rejects.toThrow('yi_relay_handshake_timeout')
    expect(f3.isClosed()).toBe(true)

    // 超大超时被夹到 setTimeout 上限,不会立刻(溢出)触发
    const f4 = fakeWs()
    const p4 = openYiRelayStream({ relayUrl: 'wss://r.example', hubDaemonId: HUB_ID, authToken: TOKEN, connect: () => f4.ws, handshakeTimeoutMs: Number.MAX_SAFE_INTEGER, keepaliveMs: 0 })
    const early = vi.fn()
    p4.catch(early)
    f4.open()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(early).not.toHaveBeenCalled()
    serverHello(f4)
    ;(await p4).close()
  })

  it('keepalive pings idle links and closes one whose pong never comes', async () => {
    vi.useFakeTimers()
    const f = fakeWs()
    const p = openYiRelayStream({ relayUrl: 'wss://r.example', hubDaemonId: HUB_ID, authToken: TOKEN, connect: () => f.ws, keepaliveMs: 1_000 })
    f.open(); serverHello(f)
    const stream = await p
    const onClose = vi.fn()
    stream.onClose(onClose)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.sent.at(-1)).toBe('{"ping":1}')
    f.deliver({ pong: 1 })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onClose).not.toHaveBeenCalled()       // 回了 pong ⇒ 健康,再 ping 一轮
    await vi.advanceTimersByTimeAsync(1_000)     // 这一轮没回
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(f.isClosed()).toBe(true)
  })
})

describe('openYiDirectStream', () => {
  it('resolves on open, passes text frames through, rejects if it closes before opening', async () => {
    const f = fakeWs()
    const p = openYiDirectStream('ws://brain.lan:7000', () => f.ws)
    f.open()
    const s = await p
    const got: string[] = []
    s.onMessage(r => got.push(r))
    s.send('plain')
    expect(f.sent).toEqual(['plain'])
    f.deliver('{"a":1}')
    expect(got).toEqual(['{"a":1}'])

    const g = fakeWs()
    const q = openYiDirectStream('ws://brain.lan:7000', () => g.ws)
    g.dropFromServer()
    await expect(q).rejects.toThrow('yi_direct_closed_before_open')
  })
})

/** 内存双工(同 yi-stream-transport.test.ts):一端发、另一端异步收。 */
function streamPair(): [YiFrameStream & { closedFlag: () => boolean }, YiFrameStream & { closedFlag: () => boolean }] {
  type End = { msg: Array<(raw: string) => void>; close: Array<() => void>; closed: boolean }
  const a: End = { msg: [], close: [], closed: false }
  const b: End = { msg: [], close: [], closed: false }
  const closeBoth = () => { for (const e of [a, b]) { if (!e.closed) { e.closed = true; queueMicrotask(() => e.close.forEach(cb => cb())) } } }
  const mk = (self: End, peer: End) => ({
    send(raw: string) { if (self.closed) throw new Error('closed'); queueMicrotask(() => peer.msg.forEach(cb => cb(raw))) },
    close: closeBoth,
    onMessage(cb: (raw: string) => void) { self.msg.push(cb) },
    onClose(cb: () => void) { self.close.push(cb) },
    closedFlag: () => self.closed,
  })
  return [mk(a, b), mk(b, a)]
}

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

describe('createYiResilientHandClient', () => {
  it('中继只认本次 initialize 成功响应，空闲时只有 pong 也保持连着，断流后要重新握手', async () => {
    vi.useFakeTimers()
    const first = fakeWs(), second = fakeWs()
    const client = createYiResilientHandClient({
      handId: 'h', authToken: TOKEN, capabilities: [], onExec: async () => ({ ok: true, response: '' }),
      relay: { relayUrl: 'ws://127.0.0.1', hubDaemonId: HUB_ID },
      connect: vi.fn().mockReturnValueOnce(first.ws).mockReturnValueOnce(second.ws),
    })
    try {
      client.start()
      expect(client.homeConnection()).toBe('unknown')
      first.open()
      const server = serverHello(first)
      await vi.advanceTimersByTimeAsync(0)
      expect(first.sent).toHaveLength(2)
      const deliver = (frame: string) => first.deliver(server.seal(new TextEncoder().encode(frame)))
      const hello = buildResponse(1, { sessionId: 's_h' })
      const ack = buildNotification('task/ack', { taskIds: [] })
      first.deliver({ pong: 1 })
      deliver('invalid')
      deliver(buildResponse(2, { sessionId: 's_h' }))
      deliver(buildResponse(1, { sessionId: 's_other' }))
      deliver(ack)
      expect(client.homeConnection()).toBe('unknown')
      deliver(hello)
      expect(client.homeConnection()).toBe('connected')
      expect(client.hand.cli.ready()).toBe(false) // 旧脑没有终端能力
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(25_000)
        expect(client.homeConnection()).toBe('connected')
        first.deliver({ pong: 1 })
      }
      expect(first.sent.slice(2)).toEqual(Array(4).fill('{"ping":1}'))
      first.dropFromServer()
      expect(client.homeConnection()).toBe('disconnected')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(client.homeConnection()).toBe('disconnected')
      second.open()
      const next = serverHello(second)
      await vi.advanceTimersByTimeAsync(0)
      deliver(hello)
      expect(client.homeConnection()).toBe('disconnected')
      second.deliver(next.seal(new TextEncoder().encode(hello)))
      expect(client.homeConnection()).toBe('connected')
      client.stop()
      expect(client.homeConnection()).toBe('unknown')
    } finally { client.stop(); vi.useRealTimers() }
  })

  it.each(['断流重连', '停止后再启动'])('直连空闲一小时仍连着，%s后旧流迟到的关闭不影响新流', async mode => {
    vi.useFakeTimers()
    const [first, hand] = streamPair(), [second, nextHand] = streamPair()
    let oldClose!: () => void
    const client = createYiResilientHandClient({
      handId: 'h', authToken: TOKEN, capabilities: [], onExec: async () => ({ ok: true, response: '' }),
      openDirect: vi.fn()
        .mockResolvedValueOnce({ ...hand, onClose(cb: () => void) { oldClose = cb } })
        .mockResolvedValueOnce(nextHand),
    })
    try {
      const hello = buildResponse(1, { sessionId: 's_h' })
      client.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(client.homeConnection()).toBe('unknown')
      first.send(hello)
      await vi.advanceTimersByTimeAsync(0)
      expect(client.homeConnection()).toBe('connected')
      await vi.advanceTimersByTimeAsync(3_600_000)
      expect(client.homeConnection()).toBe('connected')
      if (mode === '断流重连') {
        oldClose()
        expect(client.homeConnection()).toBe('disconnected')
        await vi.advanceTimersByTimeAsync(1_000)
      } else {
        client.stop()
        client.start()
        await vi.advanceTimersByTimeAsync(0)
      }
      second.send(hello)
      await vi.advanceTimersByTimeAsync(0)
      expect(client.homeConnection()).toBe('connected')
      oldClose()
      await vi.advanceTimersByTimeAsync(0)
      expect(client.homeConnection()).toBe('connected')
    } finally { client.stop(); vi.useRealTimers() }
  })

  it('falls back to the relay when direct fails, and serves tasks over it', async () => {
    const hub = createYiHub()
    const logs: string[] = []
    const openDirect = vi.fn(async (): Promise<YiFrameStream> => { throw new Error('ECONNREFUSED') })
    const openRelay = vi.fn(async () => { const [brainEnd, handEnd] = streamPair(); attachYiHandStream(hub, 'home', brainEnd); return handEnd })
    const client = createYiResilientHandClient({
      handId: 'home', authToken: TOKEN, capabilities: ['exec'],
      onExec: async t => ({ ok: true, response: `ran:${t.prompt}` }),
      openDirect, openRelay, log: m => logs.push(m),
    })
    client.start()
    await until(() => hub.isConnected('home'))
    expect(client.homeConnection()).toBe('connected')
    expect(openDirect).toHaveBeenCalledTimes(1)
    expect(openRelay).toHaveBeenCalledTimes(1)
    expect(logs.some(l => l.includes('ECONNREFUSED') && l.includes('falling back to relay'))).toBe(true)
    await expect(hub.dispatchTask('home', { prompt: 'via-relay' }, 2000)).resolves.toEqual({ ok: true, response: 'ran:via-relay' })
    client.stop()
    await until(() => !hub.isConnected('home'))
    hub.dispose()
  })

  it('prefers direct when it opens', async () => {
    const hub = createYiHub()
    const openRelay = vi.fn()
    const client = createYiResilientHandClient({
      handId: 'home', authToken: TOKEN, capabilities: [], onExec: async () => ({ ok: true, response: '' }),
      openDirect: async () => { const [b, h] = streamPair(); attachYiHandStream(hub, 'home', b); return h },
      openRelay,
    })
    client.start()
    await until(() => hub.isConnected('home'))
    expect(openRelay).not.toHaveBeenCalled()
    client.stop()
    hub.dispose()
  })

  it('reconnects after the link drops and delivers the result buffered in the outbox', async () => {
    const hub = createYiHub({ reconnectGraceMs: 5_000 })
    const d = deferred<ExecResult>()
    const onExec = vi.fn(() => d.promise)
    const brainEnds: Array<ReturnType<typeof streamPair>[0]> = []
    const openRelay = vi.fn(async () => { const [b, h] = streamPair(); brainEnds.push(b); attachYiHandStream(hub, 'home', b); return h })
    const client = createYiResilientHandClient({ handId: 'home', authToken: TOKEN, capabilities: ['exec'], onExec, openRelay, minReconnectMs: 20, maxReconnectMs: 50 })
    client.start()
    await until(() => hub.isConnected('home'))
    const p = hub.dispatchTask('home', { prompt: 'long job' }, 10_000)
    await until(() => onExec.mock.calls.length === 1)

    brainEnds[0]!.close()                         // 链路断了(中继 / 网络)
    await until(() => !hub.isConnected('home'))
    d.resolve({ ok: true, response: 'finished offline' })   // 断线期间完成 ⇒ 进 outbox
    await until(() => openRelay.mock.calls.length === 2)    // 退避后自己重连
    await expect(p).resolves.toEqual({ ok: true, response: 'finished offline' })
    expect(onExec).toHaveBeenCalledTimes(1)
    await until(() => (parseMessage(client.hand.helloFrame()) as { params: { completedOutbox: unknown[] } }).params.completedOutbox.length === 0)
    client.stop()
    hub.dispose()
  })

  it('backs off exponentially (capped) while the brain is unreachable, and stop() cancels the pending retry', async () => {
    vi.useFakeTimers()
    try {
      const openRelay = vi.fn(async (): Promise<YiFrameStream> => { throw new Error('relay down') })
      const client = createYiResilientHandClient({ handId: 'h', authToken: TOKEN, capabilities: [], onExec: async () => ({ ok: true, response: '' }), openRelay, minReconnectMs: 100, maxReconnectMs: 400 })
      client.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(openRelay).toHaveBeenCalledTimes(1)
      expect(client.homeConnection()).toBe('disconnected')
      await vi.advanceTimersByTimeAsync(99); expect(openRelay).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1); expect(openRelay).toHaveBeenCalledTimes(2)    // 100
      await vi.advanceTimersByTimeAsync(200); expect(openRelay).toHaveBeenCalledTimes(3)  // 200
      await vi.advanceTimersByTimeAsync(400); expect(openRelay).toHaveBeenCalledTimes(4)  // 400
      await vi.advanceTimersByTimeAsync(400); expect(openRelay).toHaveBeenCalledTimes(5)  // 封顶 400
      client.stop()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(openRelay).toHaveBeenCalledTimes(5)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('a link that is accepted then immediately refused (wrong token) does not reset the backoff', async () => {
    vi.useFakeTimers()
    try {
      // 握手过了,但 Hub 一个字没回就关(隧道 auth_failed)⇒ 不算连上,退避继续翻倍
      const openRelay = vi.fn(async () => { const [b, h] = streamPair(); b.onMessage(() => b.close()); return h })
      const client = createYiResilientHandClient({ handId: 'h', authToken: TOKEN, capabilities: [], onExec: async () => ({ ok: true, response: '' }), openRelay, minReconnectMs: 100, maxReconnectMs: 10_000 })
      client.start()
      await vi.advanceTimersByTimeAsync(0); expect(openRelay).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(100); expect(openRelay).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(199); expect(openRelay).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1); expect(openRelay).toHaveBeenCalledTimes(3)
      client.stop()
    } finally { vi.useRealTimers() }
  })

  it('builds the relay opener from `relay` + authToken (no openRelay injected)', async () => {
    const f = fakeWs()
    const dial = vi.fn((_u: string, _p?: string[]) => f.ws)
    const client = createYiResilientHandClient({
      handId: 'home', authToken: TOKEN, capabilities: [], onExec: async () => ({ ok: true, response: '' }),
      relay: { relayUrl: 'wss://relay.example', hubDaemonId: HUB_ID }, connect: dial,
    })
    client.start()
    await until(() => dial.mock.calls.length === 1)
    expect(dial.mock.calls[0]![0]).toBe(`wss://relay.example/v2/phone?id=${HUB_ID}`)
    f.open()
    const server = serverHello(f)
    await until(() => f.sent.length === 2)
    const hello = parseMessage(new TextDecoder().decode(server.open(SealedV2Frame.parse(JSON.parse(f.sent[1]!)))))
    expect(hello).toMatchObject({ kind: 'request', method: 'initialize' })
    expect(f.sent.join('\n')).not.toContain(TOKEN)          // initialize 里的令牌也只在密文里
    client.stop()
    await until(() => f.isClosed())
  })

  it('stop() during a connect in flight closes the late stream instead of using it', async () => {
    const late = deferred<YiFrameStream>()
    const client = createYiResilientHandClient({ handId: 'h', authToken: TOKEN, capabilities: [], onExec: async () => ({ ok: true, response: '' }), openRelay: () => late.promise })
    client.start()
    client.stop()
    const [peer, h] = streamPair()
    late.resolve(h)
    await until(() => peer.closedFlag())
  })
})

describe('late onClose registration', () => {
  it('a listener registered after the relay stream already closed still fires (once)', async () => {
    const f = fakeWs()
    const p = openYiRelayStream({ relayUrl: 'wss://r.example', hubDaemonId: HUB_ID, authToken: TOKEN, connect: () => f.ws, keepaliveMs: 0 })
    f.open(); serverHello(f)
    const stream = await p
    stream.close()
    const late = vi.fn()
    stream.onClose(late)
    await until(() => late.mock.calls.length === 1)
    await new Promise(r => setTimeout(r, 5))
    expect(late).toHaveBeenCalledTimes(1)
  })
})
