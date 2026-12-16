import { describe, expect, it, vi } from 'vitest'
import { createYiHub } from '../app/yi-hub'
import { createYiHand } from '../app/yi-hand'
import type { ExecResult } from '../ports/a2a'
import { buildRequest, buildResponse, parseMessage } from '../domain/yi-protocol'
import { attachYiHandStream, connectYiHandTransport, type YiFrameStream } from './yi-stream-transport'
import { streamPair } from '../test-support/yi-stream'

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

const until = (cond: () => boolean) => vi.waitFor(() => { if (!cond()) throw new Error('not yet') }, { timeout: 2000, interval: 2 })

describe('attachYiHandStream + connectYiHandTransport', () => {
  it('关流前已发出的交办即使迟到也要执行，结果照常进发件箱', async () => {
    const [b, h] = streamPair()
    const hand = createYiHand({ handId: 'home', authToken: '', capabilities: [], onExec: async () => ({ ok: true, response: '完成' }) })
    const conn = await connectYiHandTransport({ hand, openRelay: async () => h })
    b.send(buildRequest(7, 'task/dispatch', { taskId: 'late', prompt: '继续' }))
    conn.close()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(JSON.parse(hand.helloFrame()).params.completedOutbox).toMatchObject([{ taskId: 'late', response: '完成' }])
  })

  it('中继上能接终端请求，主脑没接好权限入口时回没有这个方法', async () => {
    const hub = createYiHub()
    const [brainEnd, handEnd] = streamPair()
    const replies: string[] = []
    handEnd.onMessage(raw => replies.push(raw))
    attachYiHandStream(hub, 'home', brainEnd)
    const hand = createYiHand({ handId: 'home', authToken: '', capabilities: [], onExec: vi.fn() })
    const conn = await connectYiHandTransport({ hand, openRelay: async () => handEnd })
    try {
      await until(() => replies.length > 0)
      expect(hand.cli.ready()).toBe(true)
      expect(await hand.cli.permission({ hash: 'h1234', wait_ms: 0 }, 500)).toBeNull()
      expect(parseMessage(replies[1]!)).toMatchObject({ kind: 'error', error: { code: -32601 } })
      expect(hand.cli.ready()).toBe(false)
    } finally { conn.close() }
  })

  it('直连即使声称支持终端转发也不能收到命令，切回加密流才可以', async () => {
    const hand = createYiHand({ handId: 'home', authToken: '', capabilities: [], onExec: vi.fn() })
    const frames: string[] = []
    const connect = async (direct: boolean) => {
      const [b, h] = streamPair()
      b.onMessage(raw => {
        if (JSON.parse(raw).method === 'initialize') b.send(buildResponse(1, { sessionId: 's_home', cli: true }))
        else frames.push(raw)
      })
      const conn = await connectYiHandTransport({ hand, openDirect: direct ? async () => h : undefined, openRelay: async () => h })
      await Promise.resolve()
      await Promise.resolve()
      return conn
    }
    const first = await connect(true)
    const req = { source: 'codex' as const, session_id: 's', cwd: '/work', tool_name: 'Bash', command: 'pwd' }
    expect(await hand.cli.permission(req, 50)).toBeNull()
    first.close()
    expect(frames).toHaveLength(0)
    const second = await connect(false)
    expect(hand.cli.ready()).toBe(true)
    const pending = hand.cli.permission(req, 5000)
    second.close()
    expect(await pending).toBeNull()
    expect(frames).toHaveLength(1)
  })

  it('流写不进去时立即还给终端，不等整轮轮询', async () => {
    const [b, h] = streamPair()
    const hand = createYiHand({ handId: 'home', authToken: '', capabilities: [], onExec: vi.fn() })
    attachYiHandStream(createYiHub(), 'home', b)
    const conn = await connectYiHandTransport({ hand, openRelay: async () => h })
    try {
      await until(() => hand.cli.ready())
      h.send = () => { throw Error('写不进去了') }
      const wait = hand.cli.permission({ hash: 'ab123', wait_ms: 20_000 }, 21_000)
      expect(await wait).toBeNull()
    } finally { conn.close() }
  })

  it('a hand over a relay stream serves a dispatched task, with progress forwarded', async () => {
    const hub = createYiHub()
    const [brainEnd, handEnd] = streamPair()
    attachYiHandStream(hub, 'home', brainEnd)
    const hand = createYiHand({
      handId: 'home', authToken: '', capabilities: ['exec'], seats: [{ seatId: 'home-claude', provider: 'claude' }], platform: 'linux',
      onExec: async (t, ctx) => { ctx!.emitProgress({ kind: 'step', summary: 'working' }); return { ok: true, response: `ran:${t.prompt}` } },
    })
    const progress: unknown[] = []
    hub.onProgress((h, ev) => progress.push([h, ev.summary]))
    const conn = await connectYiHandTransport({ hand, openRelay: async () => handEnd })
    expect(conn.via).toBe('relay')
    await until(() => hub.isConnected('home'))
    await until(() => hub.listHands()[0]?.seats !== undefined)
    expect(hub.listHands()).toEqual([{ handId: 'home', capabilities: ['exec'], seats: [{ seatId: 'home-claude', provider: 'claude' }], platform: 'linux', connected: true }])

    await expect(hub.dispatchByCapability({ prompt: 'hi', requiredCapabilities: ['exec'] }, 2000))
      .resolves.toEqual({ ok: true, response: 'ran:hi', handId: 'home', seatId: 'home-claude' })
    expect(progress).toEqual([['home', 'working']])
    conn.close()
    await until(() => !hub.isConnected('home'))
  })

  it('rejects a first frame that is not initialize', async () => {
    const hub = createYiHub()
    const [brainEnd, handEnd] = streamPair()
    const got: string[] = []
    handEnd.onMessage((r) => got.push(r))
    attachYiHandStream(hub, 'home', brainEnd)
    handEnd.send(buildRequest(7, 'task/dispatch', {}))
    await until(() => brainEnd.closedFlag())
    expect(parseMessage(got[0]!)).toMatchObject({ kind: 'error', error: { message: 'expected initialize' } })
    expect(hub.isConnected('home')).toBe(false)
  })

  it('rejects an initialize naming a different handId than the stream is bound to', async () => {
    const hub = createYiHub()
    const [brainEnd, handEnd] = streamPair()
    attachYiHandStream(hub, 'home', brainEnd)
    handEnd.send(buildRequest(1, 'initialize', { handId: 'office', capabilities: [] }))
    await until(() => brainEnd.closedFlag())
    expect(hub.isConnected('home')).toBe(false)
    expect(hub.isConnected('office')).toBe(false)
  })

  it('a result finished while disconnected is replayed from the outbox on reconnect, then acked', async () => {
    const hub = createYiHub({ reconnectGraceMs: 5_000 })
    const d = deferred<ExecResult>()
    const onExec = vi.fn(() => d.promise)
    const hand = createYiHand({ handId: 'home', authToken: '', capabilities: ['exec'], onExec })

    const [b1, h1] = streamPair()
    attachYiHandStream(hub, 'home', b1)
    const c1 = await connectYiHandTransport({ hand, openRelay: async () => h1 })
    await until(() => hub.isConnected('home'))
    const p = hub.dispatchTask('home', { prompt: 'long job' }, 10_000)
    await until(() => onExec.mock.calls.length === 1)

    c1.close()                                  // link drops mid-task
    await until(() => !hub.isConnected('home'))
    d.resolve({ ok: true, response: 'finished offline' })
    await new Promise((r) => setTimeout(r, 10))  // result lands in the outbox, not on a socket

    const [b2, h2] = streamPair()
    attachYiHandStream(hub, 'home', b2)
    await connectYiHandTransport({ hand, openRelay: async () => h2 })
    await expect(p).resolves.toEqual({ ok: true, response: 'finished offline' })
    expect(onExec).toHaveBeenCalledTimes(1)
    // The hub acked it: the next hello carries an empty outbox.
    await until(() => (parseMessage(hand.helloFrame()) as { params: { completedOutbox: unknown[] } }).params.completedOutbox.length === 0)
    hub.dispose()
  })

  it('a task still running at reconnect is kept alive and its result goes out on the new stream', async () => {
    const hub = createYiHub({ reconnectGraceMs: 5_000 })
    const d = deferred<ExecResult>()
    const hand = createYiHand({ handId: 'home', authToken: '', capabilities: ['exec'], onExec: () => d.promise })

    const [b1, h1] = streamPair()
    attachYiHandStream(hub, 'home', b1)
    const c1 = await connectYiHandTransport({ hand, openRelay: async () => h1 })
    await until(() => hub.isConnected('home'))
    const p = hub.dispatchTask('home', { prompt: 'long job' }, 10_000)
    await until(() => (parseMessage(hand.helloFrame()) as { params: { inFlightTaskIds: string[] } }).params.inFlightTaskIds.length === 1)

    c1.close()
    await until(() => !hub.isConnected('home'))
    const [b2, h2] = streamPair()
    attachYiHandStream(hub, 'home', b2)
    await connectYiHandTransport({ hand, openRelay: async () => h2 })
    await until(() => hub.isConnected('home'))
    d.resolve({ ok: true, response: 'finished after reconnect' })
    await expect(p).resolves.toEqual({ ok: true, response: 'finished after reconnect' })
    hub.dispose()
  })

  it('stream close detaches the hand (v2 default: in-flight settles hand_offline)', async () => {
    const hub = createYiHub()
    const [brainEnd, handEnd] = streamPair()
    attachYiHandStream(hub, 'home', brainEnd)
    const hand = createYiHand({ handId: 'home', authToken: '', capabilities: [], onExec: () => new Promise<ExecResult>(() => {}) })
    await connectYiHandTransport({ hand, openRelay: async () => handEnd })
    await until(() => hub.isConnected('home'))
    const p = hub.dispatchTask('home', { prompt: 'x' }, 10_000)
    handEnd.close()
    await expect(p).resolves.toEqual({ ok: false, reason: 'hand_offline' })
  })

  it('the disposer detaches and closes the stream', async () => {
    const hub = createYiHub()
    const [brainEnd, handEnd] = streamPair()
    const dispose = attachYiHandStream(hub, 'home', brainEnd)
    handEnd.send(buildRequest(1, 'initialize', { handId: 'home', capabilities: [] }))
    await until(() => hub.isConnected('home'))
    dispose()
    expect(hub.isConnected('home')).toBe(false)
    expect(handEnd.closedFlag()).toBe(true)
  })
})

describe('connectYiHandTransport — direct first, relay fallback', () => {
  const hand = () => createYiHand({ handId: 'h', authToken: '', capabilities: [], onExec: async () => ({ ok: true, response: '' }) })

  it('uses the direct stream when it opens in time', async () => {
    const [, direct] = streamPair()
    const openRelay = vi.fn()
    const sent: string[] = []
    direct.send = (raw) => { sent.push(raw) }
    const conn = await connectYiHandTransport({ hand: hand(), openDirect: async () => direct, openRelay })
    expect(conn.via).toBe('direct')
    expect(openRelay).not.toHaveBeenCalled()
    expect(parseMessage(sent[0]!)).toMatchObject({ kind: 'request', method: 'initialize' })
  })

  it('falls back to relay when direct fails', async () => {
    const [, relay] = streamPair()
    const logs: string[] = []
    const conn = await connectYiHandTransport({ hand: hand(), openDirect: async () => { throw new Error('ECONNREFUSED') }, openRelay: async () => relay, log: (m) => logs.push(m) })
    expect(conn.via).toBe('relay')
    expect(logs.some((l) => l.includes('ECONNREFUSED'))).toBe(true)
  })

  it('falls back to relay when direct times out, and closes a late direct stream', async () => {
    const [, relay] = streamPair()
    const [, late] = streamPair()
    const lateDirect = deferred<YiFrameStream>()
    const conn = await connectYiHandTransport({ hand: hand(), openDirect: () => lateDirect.promise, openRelay: async () => relay, directTimeoutMs: 20 })
    expect(conn.via).toBe('relay')
    lateDirect.resolve(late)
    await until(() => late.closedFlag())
  })

  it('without openDirect goes straight to relay; a relay failure propagates', async () => {
    await expect(connectYiHandTransport({ hand: hand(), openRelay: async () => { throw new Error('relay down') } })).rejects.toThrow('relay down')
  })

  it('conn.closed resolves when the stream closes', async () => {
    const [peer, relay] = streamPair()
    const conn = await connectYiHandTransport({ hand: hand(), openRelay: async () => relay })
    peer.close()
    await expect(conn.closed).resolves.toBeUndefined()
  })
})
