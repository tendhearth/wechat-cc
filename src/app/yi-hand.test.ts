import { describe, expect, it, vi } from 'vitest'
import { createYiHand, utf8ByteLength, truncateForRelay, MAX_YI_RESPONSE_CHARS, MAX_YI_OUTBOX_BATCH_BYTES, YI_TRUNCATION_MARKER } from './yi-hand'
import { parseMessage, buildResponse, buildRequest, buildNotification, buildError, type YiOutboxItem } from '../domain/yi-protocol'
import type { YiOutboxState, YiOutboxStore } from '../ports/yi-outbox'
import type { ExecResult } from '../ports/a2a'

const base = { handId: 'home', authToken: 'k'.repeat(16), capabilities: ['exec'] }

describe('手把终端的消息送给主脑', () => {
  const session = { source: 'claude' as const, session_id: 'abc123', cwd: '/work' }
  const request = { ...session, tool_name: 'Bash', command: 'pwd', idle_s: 900 }
  const event = { ...session, kind: 'permission' as const }
  function setup() {
    const logs: string[] = [], frames: string[] = []
    const hand = createYiHand({ ...base, onExec: async () => ({ ok: true, response: '好了' }), log: m => logs.push(m) })
    const send = (raw: string) => { frames.push(raw) }
    hand.setOutbound(send, 'relay')
    return { hand, frames, logs, send }
  }
  const hello = buildResponse(1, { sessionId: 's_home', cli: true })

  it('事件不带请求号，登记和轮询按各自的请求号收答复，只带 A2A 原有字段', async () => {
    const { hand, frames } = setup()
    await hand.onMessage(hello)
    expect(hand.cli?.ready()).toBe(true)
    hand.cli.event({ ...event, origin_agent: '伪造' } as typeof event)
    const open = hand.cli.permission(request, 4000)
    const poll = hand.cli.permission({ hash: 'abc12', wait_ms: 20_000 }, 21_000)
    const [notice, a, b] = frames.map(raw => JSON.parse(raw))
    expect(notice).toEqual({ jsonrpc: '2.0', method: 'cli/event', params: { ...event, agent_id: 'home' } })
    expect(a).toEqual({ jsonrpc: '2.0', method: 'cli/permission', id: expect.any(Number), params: { ...request, agent_id: 'home' } })
    expect(b).toEqual({ jsonrpc: '2.0', method: 'cli/permission', id: expect.any(Number), params: { hash: 'abc12', wait_ms: 20_000, agent_id: 'home' } })
    expect(a.id).not.toBe(b.id)
    await hand.onMessage(buildResponse(b.id, { hash: 'abc12', status: 'deny' }))
    await hand.onMessage(buildResponse(a.id, { hash: 'def34', status: 'pending' }))
    expect(await poll).toEqual({ hash: 'abc12', status: 'deny' })
    expect(await open).toEqual({ hash: 'def34', status: 'pending' })
  })

  it('主脑说没有这个方法时只记一次，同一条流不再发，交办照常', async () => {
    const { hand, frames, logs } = setup()
    await hand.onMessage(hello)
    expect(hand.cli?.ready()).toBe(true)
    const opening = hand.cli.permission(request, 4000)
    const error = buildError(JSON.parse(frames[0]!).id, -32601, '没有这个方法')
    await hand.onMessage(error)
    await hand.onMessage(error)
    expect(await opening).toBeNull()
    expect(hand.cli.ready()).toBe(false)
    hand.cli.event(event)
    expect(await hand.cli.permission(request, 4000)).toBeNull()
    expect(frames).toHaveLength(1)
    expect(logs).toHaveLength(1)
    const reply = await hand.onMessage(buildRequest(2, 'task/dispatch', { taskId: 't', prompt: '继续' }))
    expect(parseMessage(reply[0]!)).toMatchObject({ kind: 'response', result: { ok: true, response: '好了' } })
  })

  it('旧主脑握手时没说能接终端消息，也留在本机', async () => {
    const { hand, frames, logs } = setup()
    await hand.onMessage(buildResponse(1, { sessionId: 's_home' }))
    expect(hand.cli?.ready()).toBe(false)
    hand.cli.event(event)
    expect(await hand.cli.permission(request, 4000)).toBeNull()
    expect(frames).toHaveLength(0)
    expect(logs).toHaveLength(1)
  })

  it('没有这个方法的答复晚于登记超时，仍要停发，直到下一次握手', async () => {
    vi.useFakeTimers()
    try {
      const { hand, frames, send, logs } = setup()
      await hand.onMessage(hello)
      const opening = hand.cli.permission(request, 4000)
      await vi.advanceTimersByTimeAsync(4000)
      expect(await opening).toBeNull()
      await hand.onMessage(buildError(JSON.parse(frames[0]!).id, -32601, '没有这个方法'))
      hand.cli.event(event)
      expect(frames).toHaveLength(1)
      hand.setOutbound(send, 'relay')
      await hand.onMessage(hello)
      hand.cli.event(event)
      expect(frames).toHaveLength(2)
      await hand.onMessage(buildError(null, -32601, '没有这个方法'))
      expect(hand.cli.ready()).toBe(false)
      expect(logs).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })

  it('断线立即结束等待，断线期间的消息不进发件箱，重连不补发', async () => {
    const { hand, frames, send } = setup()
    await hand.onMessage(hello)
    expect(hand.cli?.ready()).toBe(true)
    const poll = hand.cli.permission({ hash: 'abc12', wait_ms: 20_000 }, 21_000)
    hand.setOutbound(null)
    expect(await poll).toBeNull()
    hand.cli.event(event)
    expect(await hand.cli.permission(request, 4000)).toBeNull()
    hand.setOutbound(send, 'relay')
    expect(hand.cli.ready()).toBe(false)
    expect(hand.helloFrame()).not.toContain('abc123')
    await hand.onMessage(hello)
    expect(frames).toHaveLength(1)
    hand.cli.event(event)
    expect(frames).toHaveLength(2)
  })
})

describe('yi-hand', () => {
  it('helloFrame is an initialize request carrying handId + authToken', () => {
    const hand = createYiHand({ ...base, onExec: async () => ({ ok: true, response: 'x' }) })
    const msg = parseMessage(hand.helloFrame())
    expect(msg.kind).toBe('request')
    if (msg.kind !== 'request') throw new Error('expected request')
    expect(msg.method).toBe('initialize')
    expect(msg.params).toMatchObject({ handId: 'home', authToken: 'k'.repeat(16), capabilities: ['exec'] })
  })

  it('on task/dispatch, runs onExec and replies with the result (same id)', async () => {
    const onExec = vi.fn().mockResolvedValue({ ok: true, response: 'README body' })
    const hand = createYiHand({ ...base, onExec })
    await hand.onMessage(buildResponse(1, { sessionId: 's1' }))
    const out = await hand.onMessage(buildRequest(42, 'task/dispatch', { taskId: 't1', peer: 'claude', prompt: 'read README', cwd: '/tmp' }))
    expect(onExec).toHaveBeenCalledWith({ peer: 'claude', prompt: 'read README', cwd: '/tmp' })
    expect(out).toHaveLength(1)
    const resp = parseMessage(out[0]!)
    expect(resp).toEqual({ kind: 'response', id: 42, result: { taskId: 't1', ok: true, response: 'README body' } })
  })

  it('replies ok:false when onExec returns a failure', async () => {
    const hand = createYiHand({ ...base, onExec: async () => ({ ok: false, reason: 'no agent' }) })
    const out = await hand.onMessage(buildRequest(9, 'task/dispatch', { taskId: 't2', peer: 'claude', prompt: 'x' }))
    expect(parseMessage(out[0]!)).toEqual({ kind: 'response', id: 9, result: { taskId: 't2', ok: false, reason: 'no agent' } })
  })

  it('ignores non-dispatch messages (returns no frames)', async () => {
    const hand = createYiHand({ ...base, onExec: async () => ({ ok: true, response: 'x' }) })
    expect(await hand.onMessage(buildResponse(1, { sessionId: 's1' }))).toEqual([])
  })
})

function memStore(initial: YiOutboxItem[] = []): YiOutboxStore & { saved: YiOutboxState[] } {
  let state: YiOutboxState = { completed: initial }
  const saved: YiOutboxState[] = []
  return {
    saved,
    load: () => ({ completed: [...state.completed] }),
    save: (s) => { state = { completed: [...s.completed] }; saved.push(state) },
  }
}
function helloParams(hand: ReturnType<typeof createYiHand>) {
  const m = parseMessage(hand.helloFrame())
  if (m.kind !== 'request') throw new Error('expected request')
  return m.params as Record<string, unknown>
}
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

describe('yi-hand v3 — durable outbox', () => {
  it('helloFrame advertises seats, platform, inFlightTaskIds and completedOutbox', () => {
    const seats = [{ seatId: 's1', provider: 'claude', egressTag: 'home' }]
    const hand = createYiHand({ ...base, seats, platform: 'darwin', onExec: async () => ({ ok: true, response: 'x' }) })
    expect(helloParams(hand)).toMatchObject({ seats, platform: 'darwin', inFlightTaskIds: [], completedOutbox: [] })
  })

  it('persists a finished result until acked; ack clears it', async () => {
    const store = memStore()
    const hand = createYiHand({ ...base, outboxStore: store, now: () => 777, onExec: async () => ({ ok: true, response: 'done' }) })
    await hand.onMessage(buildRequest(5, 'task/dispatch', { taskId: 't1', prompt: 'x' }))
    expect(store.load().completed).toEqual([{ taskId: 't1', requestId: 5, ok: true, response: 'done', completedAt: 777 }])
    expect(helloParams(hand).completedOutbox).toEqual([{ taskId: 't1', requestId: 5, ok: true, response: 'done', completedAt: 777 }])
    expect(await hand.onMessage(buildNotification('task/ack', { taskIds: ['t1', 'unknown'] }))).toEqual([])
    expect(store.load().completed).toEqual([])
    expect(helloParams(hand).completedOutbox).toEqual([])
  })

  it('loads the persisted outbox on start (survives a hand restart)', () => {
    const item = { taskId: 'old', ok: true, response: 'r', completedAt: 1 }
    const hand = createYiHand({ ...base, outboxStore: memStore([item]), onExec: async () => ({ ok: true, response: 'x' }) })
    expect(helloParams(hand).completedOutbox).toEqual([item])
  })

  it('a re-sent task/dispatch for a finished task replays the cached result without re-running', async () => {
    const onExec = vi.fn(async () => ({ ok: true as const, response: 'once' }))
    const hand = createYiHand({ ...base, onExec })
    await hand.onMessage(buildRequest(5, 'task/dispatch', { taskId: 't1', prompt: 'x' }))
    const out = await hand.onMessage(buildRequest(9, 'task/dispatch', { taskId: 't1', prompt: 'x' }))
    expect(onExec).toHaveBeenCalledTimes(1)
    expect(parseMessage(out[0]!)).toEqual({ kind: 'response', id: 9, result: { taskId: 't1', ok: true, response: 'once' } })
  })

  it('replays a persisted failure from a previous run, with errorKind', async () => {
    const onExec = vi.fn(async () => ({ ok: true as const, response: 'never' }))
    const hand = createYiHand({ ...base, outboxStore: memStore([{ taskId: 't9', ok: false, reason: 'rate_limited', errorKind: 'rate_limited', completedAt: 1 }]), onExec })
    const out = await hand.onMessage(buildRequest(3, 'task/dispatch', { taskId: 't9', prompt: 'x' }))
    expect(onExec).not.toHaveBeenCalled()
    expect(parseMessage(out[0]!)).toEqual({ kind: 'response', id: 3, result: { taskId: 't9', ok: false, reason: 'rate_limited', errorKind: 'rate_limited' } })
  })

  it('a duplicate dispatch while running awaits the same run (no duplicate worker)', async () => {
    const d = deferred<ExecResult>()
    const onExec = vi.fn(() => d.promise)
    const hand = createYiHand({ ...base, onExec })
    const first = hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: 't1', prompt: 'x' }))
    await Promise.resolve()
    expect(helloParams(hand).inFlightTaskIds).toEqual(['t1'])
    const second = hand.onMessage(buildRequest(2, 'task/dispatch', { taskId: 't1', prompt: 'x' }))
    d.resolve({ ok: true, response: 'shared' })
    const [o1, o2] = await Promise.all([first, second])
    expect(onExec).toHaveBeenCalledTimes(1)
    expect(parseMessage(o1[0]!)).toEqual({ kind: 'response', id: 1, result: { taskId: 't1', ok: true, response: 'shared' } })
    expect(parseMessage(o2[0]!)).toEqual({ kind: 'response', id: 2, result: { taskId: 't1', ok: true, response: 'shared' } })
    expect(helloParams(hand).inFlightTaskIds).toEqual([])
  })

  it('tags seat-level failures with errorKind and records them', async () => {
    const store = memStore()
    const hand = createYiHand({ ...base, outboxStore: store, now: () => 1, onExec: async () => ({ ok: false, reason: 'quota_exceeded' }) })
    const out = await hand.onMessage(buildRequest(4, 'task/dispatch', { taskId: 'q', prompt: 'x' }))
    expect(parseMessage(out[0]!)).toEqual({ kind: 'response', id: 4, result: { taskId: 'q', ok: false, reason: 'quota_exceeded', errorKind: 'quota_exceeded' } })
    expect(store.load().completed[0]).toMatchObject({ taskId: 'q', ok: false, errorKind: 'quota_exceeded' })
  })

  it('a thrown onExec is recorded as a failure', async () => {
    const hand = createYiHand({ ...base, onExec: async () => { throw new Error('boom') } })
    const out = await hand.onMessage(buildRequest(4, 'task/dispatch', { taskId: 'e', prompt: 'x' }))
    expect(parseMessage(out[0]!)).toEqual({ kind: 'response', id: 4, result: { taskId: 'e', ok: false, reason: 'boom' } })
    expect(helloParams(hand).completedOutbox).toMatchObject([{ taskId: 'e', ok: false, reason: 'boom' }])
  })

  it('caps the outbox, dropping the oldest', async () => {
    const hand = createYiHand({ ...base, maxOutbox: 2, onExec: async (t) => ({ ok: true, response: t.prompt }) })
    for (const id of ['a', 'b', 'c']) await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: id, prompt: id }))
    expect((helloParams(hand).completedOutbox as YiOutboxItem[]).map((i) => i.taskId)).toEqual(['b', 'c'])
  })

  it('a failing store does not break task handling', async () => {
    const store: YiOutboxStore = { load: () => { throw new Error('io') }, save: () => { throw new Error('io') } }
    const hand = createYiHand({ ...base, outboxStore: store, onExec: async () => ({ ok: true, response: 'fine' }) })
    const out = await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: 'x', prompt: 'p' }))
    expect(parseMessage(out[0]!)).toMatchObject({ kind: 'response', result: { ok: true, response: 'fine' } })
  })

  it('passes seatId / provider from the dispatch to onExec', async () => {
    const onExec = vi.fn().mockResolvedValue({ ok: true, response: 'x' })
    const hand = createYiHand({ ...base, onExec })
    await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: 's', peer: 'codex', prompt: 'p', seatId: 'home-codex', provider: 'codex' }))
    expect(onExec).toHaveBeenCalledWith({ peer: 'codex', prompt: 'p', seatId: 'home-codex', provider: 'codex' })
  })
})

describe('yi-hand v3 — progress', () => {
  it('a two-arg onExec gets ctx; emitted progress goes out via setOutbound with taskId + seq', async () => {
    const frames: string[] = []
    const hand = createYiHand({
      ...base,
      onExec: async (_task, ctx) => {
        ctx!.emitProgress({ kind: 'step', summary: 'reading' })
        ctx!.emitProgress({ kind: 'diff', summary: 'edited', data: { file: 'a.ts' } })
        return { ok: true, response: `done ${ctx!.taskId}` }
      },
    })
    hand.setOutbound((raw) => { frames.push(raw) })
    const out = await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: 'p1', prompt: 'x' }))
    expect(frames.map((f) => parseMessage(f))).toEqual([
      { kind: 'notification', method: 'task/progress', params: { kind: 'step', summary: 'reading', taskId: 'p1', seq: 1 } },
      { kind: 'notification', method: 'task/progress', params: { kind: 'diff', summary: 'edited', data: { file: 'a.ts' }, taskId: 'p1', seq: 2 } },
    ])
    expect(parseMessage(out[0]!)).toMatchObject({ result: { response: 'done p1' } })
  })

  it('progress while disconnected is dropped without error', async () => {
    const hand = createYiHand({ ...base, onExec: async (_t, ctx) => { ctx!.emitProgress({ kind: 'step', summary: 's' }); return { ok: true, response: 'ok' } } })
    hand.setOutbound(null)
    const out = await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: 'p2', prompt: 'x' }))
    expect(parseMessage(out[0]!)).toMatchObject({ result: { ok: true } })
  })
})

describe('yi-hand — seat-level error classification', () => {
  const failWith = (reason: string) => createYiHand({ ...base, onExec: async () => ({ ok: false, reason }) })

  it('real-shaped dispatchDelegate reasons get errorKind (response + outbox)', async () => {
    const cases: Array<[string, string]> = [
      ['rate_limited: HTTP 429', 'rate_limited'],
      ['unknown_peer: codex —— 这台机器可用的是 [claude, openai]', 'seat_unavailable'],
      ['no_delegate_provider: 这台机器没有任何可用的 delegate provider', 'seat_unavailable'],
      ['Error: 429 You exceeded your current quota', 'quota_exceeded'],
      ['Invalid API key provided', 'auth_error'],
      ['overloaded_error: busy', 'overloaded'],
    ]
    for (const [reason, errorKind] of cases) {
      const hand = failWith(reason)
      const out = await hand.onMessage(buildRequest(7, 'task/dispatch', { taskId: 'k', prompt: 'x' }))
      expect(parseMessage(out[0]!), reason).toEqual({ kind: 'response', id: 7, result: { taskId: 'k', ok: false, reason, errorKind } })
      expect(helloParams(hand).completedOutbox, reason).toMatchObject([{ taskId: 'k', ok: false, reason, errorKind }])
    }
  })

  it('ordinary task failures carry no errorKind', async () => {
    for (const reason of ['timeout', 'syntax error', 'permission_denied', 'command exited with code 1']) {
      const out = await failWith(reason).onMessage(buildRequest(1, 'task/dispatch', { taskId: 'o', prompt: 'x' }))
      expect(parseMessage(out[0]!), reason).toEqual({ kind: 'response', id: 1, result: { taskId: 'o', ok: false, reason } })
    }
  })

  it('a thrown seat-level error is classified too', async () => {
    const hand = createYiHand({ ...base, onExec: async () => { throw new Error('rate_limit_error: slow down') } })
    const out = await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: 'th', prompt: 'x' }))
    expect(parseMessage(out[0]!)).toMatchObject({ result: { ok: false, errorKind: 'rate_limited' } })
  })

  it('passes any provider peer through (openai / gemini / grok …); a non-string peer is dropped', async () => {
    const onExec = vi.fn().mockResolvedValue({ ok: true, response: 'x' })
    const hand = createYiHand({ ...base, onExec })
    await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: 'a', peer: 'openai', prompt: 'p', seatId: 'o1', provider: 'openai' }))
    expect(onExec).toHaveBeenLastCalledWith({ peer: 'openai', prompt: 'p', seatId: 'o1', provider: 'openai' })
    await hand.onMessage(buildRequest(2, 'task/dispatch', { taskId: 'b', peer: 42, prompt: 'p' }))
    expect(onExec.mock.lastCall![0].peer).toBeUndefined()
  })
})

describe('yi-hand — relay frame size safety', () => {
  const enc = new TextEncoder()
  const bytes = (s: string) => enc.encode(s).length

  it('utf8ByteLength matches TextEncoder (ASCII, 2/3/4-byte, lone surrogates)', () => {
    for (const s of ['', 'abc', 'é', 'ü€', '中文字符', '😀', 'a😀b中', '\ud800', 'x\udc00y', '\ud83d', JSON.stringify('\ud800 lone')]) {
      expect(utf8ByteLength(s), JSON.stringify(s)).toBe(bytes(s))
    }
  })

  it('truncateForRelay: unchanged when it fits; else head + marker within both caps; never splits a surrogate pair', () => {
    expect(truncateForRelay('short', 100, 1000)).toBe('short')
    const ascii = truncateForRelay('a'.repeat(500), 100, 10_000)
    expect(ascii.endsWith(YI_TRUNCATION_MARKER)).toBe(true)
    expect(ascii.length).toBeLessThanOrEqual(100)
    expect(ascii.startsWith('a'.repeat(100 - YI_TRUNCATION_MARKER.length))).toBe(true)
    const cjk = truncateForRelay('中'.repeat(10_000), 10_000, 3_000)
    expect(cjk.endsWith(YI_TRUNCATION_MARKER)).toBe(true)
    expect(bytes(JSON.stringify(cjk))).toBeLessThanOrEqual(3_000)
    expect(bytes(JSON.stringify(cjk))).toBeGreaterThan(2_800)   // cut close to the budget, not far below it
    for (let n = 1; n < 12; n++) {
      const emoji = truncateForRelay('😀'.repeat(50), 200, n * 8 + 60)
      const head = emoji.slice(0, emoji.length - YI_TRUNCATION_MARKER.length)
      expect(head.length % 2, `budget ${n}`).toBe(0)   // whole pairs only
    }
    // JSON escaping counts: 1000 newlines are 2000 bytes inside a frame.
    expect(bytes(JSON.stringify(truncateForRelay('\n'.repeat(1000), 5000, 500)))).toBeLessThanOrEqual(500)
  })

  it('an oversized response is truncated (default caps) before it is replied and stored', async () => {
    const store = memStore()
    const hand = createYiHand({ ...base, outboxStore: store, onExec: async () => ({ ok: true, response: 'x'.repeat(1_000_000) }) })
    const out = await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: 'big', prompt: 'x' }))
    const m = parseMessage(out[0]!)
    if (m.kind !== 'response') throw new Error('expected response')
    const response = (m.result as { response: string }).response
    expect(response.endsWith(YI_TRUNCATION_MARKER)).toBe(true)
    expect(response.length).toBeLessThanOrEqual(MAX_YI_RESPONSE_CHARS)
    expect(response.startsWith('x'.repeat(1000))).toBe(true)
    expect(utf8ByteLength(out[0]!)).toBeLessThanOrEqual(MAX_YI_OUTBOX_BATCH_BYTES)
    expect(store.load().completed[0]!.response).toBe(response)
    expect(utf8ByteLength(hand.helloFrame())).toBeLessThanOrEqual(MAX_YI_OUTBOX_BATCH_BYTES)
  })

  it('a 200k-char CJK response (~600 KB UTF-8) is cut by bytes, so its frames stay under the batch cap', async () => {
    const hand = createYiHand({ ...base, onExec: async () => ({ ok: true, response: '中'.repeat(MAX_YI_RESPONSE_CHARS) }) })
    const out = await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: 'cjk', prompt: 'x' }))
    expect(utf8ByteLength(out[0]!)).toBeLessThanOrEqual(MAX_YI_OUTBOX_BATCH_BYTES)
    expect(utf8ByteLength(hand.helloFrame())).toBeLessThanOrEqual(MAX_YI_OUTBOX_BATCH_BYTES)
    expect(parseMessage(out[0]!)).toMatchObject({ result: { ok: true } })
  })

  it('honours maxResponseChars; failure reasons are capped as well (code prefix kept ⇒ still classified)', async () => {
    const ok = createYiHand({ ...base, maxResponseChars: 100, onExec: async () => ({ ok: true, response: 'y'.repeat(150) }) })
    const r1 = parseMessage((await ok.onMessage(buildRequest(1, 'task/dispatch', { taskId: 'a', prompt: 'x' })))[0]!)
    expect((r1 as { result: { response: string } }).result.response).toBe('y'.repeat(100 - YI_TRUNCATION_MARKER.length) + YI_TRUNCATION_MARKER)
    const fail = createYiHand({ ...base, maxResponseChars: 100, onExec: async () => ({ ok: false, reason: 'rate_limited: ' + 'z'.repeat(500) }) })
    const r2 = parseMessage((await fail.onMessage(buildRequest(1, 'task/dispatch', { taskId: 'b', prompt: 'x' })))[0]!) as { result: { reason: string; errorKind: string } }
    expect(r2.result.reason.length).toBeLessThanOrEqual(100)
    expect(r2.result.reason.startsWith('rate_limited: ')).toBe(true)
    expect(r2.result.errorKind).toBe('rate_limited')
    // Short results are untouched.
    const small = createYiHand({ ...base, maxResponseChars: 100, onExec: async () => ({ ok: true, response: 'fine' }) })
    expect(parseMessage((await small.onMessage(buildRequest(1, 'task/dispatch', { taskId: 'c', prompt: 'x' })))[0]!)).toMatchObject({ result: { response: 'fine' } })
  })

  it('an oversized result persisted by an older build is clamped on load', () => {
    const legacy = { taskId: 'old', ok: true, response: 'q'.repeat(400_000), completedAt: 1 }
    const hand = createYiHand({ ...base, outboxStore: memStore([legacy]), onExec: async () => ({ ok: true, response: 'x' }) })
    const frame = hand.helloFrame()
    expect(utf8ByteLength(frame)).toBeLessThanOrEqual(MAX_YI_OUTBOX_BATCH_BYTES)
    expect((helloParams(hand).completedOutbox as YiOutboxItem[])[0]!.response!.endsWith(YI_TRUNCATION_MARKER)).toBe(true)
  })

  it('a multi-item outbox over maxOutboxBatchBytes drains completely: hello → ack → flush → ack … every frame ≤ the cap', async () => {
    const cap = 2_000
    const store = memStore()
    const hand = createYiHand({
      ...base, outboxStore: store, maxOutboxBatchBytes: cap, now: () => 5,
      onExec: async (t) => ({ ok: true, response: `${t.prompt}:` + 'r'.repeat(450) + '结果'.repeat(20) }),
    })
    const ids = Array.from({ length: 13 }, (_, i) => `task-${i}`)
    // Results finish while the brain never acks (socket down): all 13 pile up in the outbox.
    for (const id of ids) await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: id, prompt: id }))
    const totalBytes = utf8ByteLength(JSON.stringify(store.load().completed))
    expect(totalBytes).toBeGreaterThan(cap * 3)

    const delivered: YiOutboxItem[] = []
    const frameSizes: number[] = []
    const hello = hand.helloFrame()
    frameSizes.push(utf8ByteLength(hello))
    const hp = helloParams(hand)
    let batch = hp.completedOutbox as YiOutboxItem[]
    expect(batch.length).toBeGreaterThanOrEqual(1)
    expect(batch.length).toBeLessThan(ids.length)
    // The rest is announced so the brain keeps those tasks pending.
    expect(hp.pendingOutboxTaskIds).toEqual(ids.slice(batch.length))

    for (let round = 0; batch.length > 0; round++) {
      expect(round).toBeLessThan(ids.length)   // progress every round
      delivered.push(...batch)
      const out = await hand.onMessage(buildNotification('task/ack', { taskIds: batch.map((b) => b.taskId) }))
      if (out.length === 0) break
      expect(out).toHaveLength(1)
      frameSizes.push(utf8ByteLength(out[0]!))
      const m = parseMessage(out[0]!)
      if (m.kind !== 'notification' || m.method !== 'outbox/flush') throw new Error('expected outbox/flush')
      batch = (m.params as { completedOutbox: YiOutboxItem[] }).completedOutbox
      expect(batch.length).toBeGreaterThanOrEqual(1)
    }

    expect(delivered.map((d) => d.taskId)).toEqual(ids)   // all, in order, no duplicates
    expect(delivered.every((d) => d.ok && d.response!.startsWith(`${d.taskId}:`))).toBe(true)
    expect(frameSizes.length).toBeGreaterThan(2)
    for (const n of frameSizes) expect(n).toBeLessThanOrEqual(cap)
    expect(store.load().completed).toEqual([])
    expect(helloParams(hand).completedOutbox).toEqual([])
    expect(helloParams(hand).pendingOutboxTaskIds).toBeUndefined()
  })

  it('a single item larger than the batch cap is clamped so even a one-item frame fits', async () => {
    const cap = 1_500
    const hand = createYiHand({ ...base, maxOutboxBatchBytes: cap, onExec: async () => ({ ok: true, response: 'w'.repeat(10_000) }) })
    const out = await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: 'w1', prompt: 'x' }))
    await hand.onMessage(buildRequest(2, 'task/dispatch', { taskId: 'w2', prompt: 'x' }))
    expect(utf8ByteLength(out[0]!)).toBeLessThanOrEqual(cap)
    expect(utf8ByteLength(hand.helloFrame())).toBeLessThanOrEqual(cap)
    expect((helloParams(hand).completedOutbox as YiOutboxItem[]).map((i) => i.taskId)).toEqual(['w1'])
    const flush = await hand.onMessage(buildNotification('task/ack', { taskIds: ['w1'] }))
    expect(utf8ByteLength(flush[0]!)).toBeLessThanOrEqual(cap)
    expect(parseMessage(flush[0]!)).toMatchObject({ kind: 'notification', method: 'outbox/flush', params: { completedOutbox: [{ taskId: 'w2' }] } })
  })

  it('a small outbox still fits in one hello (no pendingOutboxTaskIds, ack ⇒ no flush)', async () => {
    const hand = createYiHand({ ...base, onExec: async (t) => ({ ok: true, response: t.prompt }) })
    for (const id of ['a', 'b']) await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: id, prompt: id }))
    const hp = helloParams(hand)
    expect((hp.completedOutbox as YiOutboxItem[]).map((i) => i.taskId)).toEqual(['a', 'b'])
    expect(hp.pendingOutboxTaskIds).toBeUndefined()
    expect(await hand.onMessage(buildNotification('task/ack', { taskIds: ['a', 'b'] }))).toEqual([])
  })

  it('an ack that leaves results behind pushes them as outbox/flush', async () => {
    const hand = createYiHand({ ...base, onExec: async (t) => ({ ok: true, response: t.prompt }) })
    for (const id of ['a', 'b']) await hand.onMessage(buildRequest(1, 'task/dispatch', { taskId: id, prompt: id }))
    const out = await hand.onMessage(buildNotification('task/ack', { taskIds: ['a'] }))
    expect(out.map((f) => parseMessage(f))).toMatchObject([{ kind: 'notification', method: 'outbox/flush', params: { completedOutbox: [{ taskId: 'b', ok: true, response: 'b' }] } }])
  })
})

describe('yi-hand desk/http client', () => {
  it('negotiates desk: true, round-trips desk/http, fast-fails unsupported on old brain, and settles disconnected on stream drop', async () => {
    const hand = createYiHand({ ...base, onExec: async () => ({ ok: true, response: 'ok' }) })
    const states: string[] = []
    hand.onDeskStateChange(s => states.push(s))

    // Disconnected initially.
    await expect(hand.http({ method: 'GET', path: '/v1/places' })).resolves.toEqual({ ok: false, error: 'disconnected' })

    const sent: string[] = []
    hand.setOutbound(raw => sent.push(raw))
    expect(hand.deskReady()).toBe(false)

    // Old brain omits desk: true ⇒ fast-fail unsupported with zero outbound traffic.
    await hand.onMessage(buildResponse(1, { sessionId: 's1', cli: true }))
    expect(hand.deskReady()).toBe(false)
    expect(sent).toHaveLength(0)
    await expect(hand.http({ method: 'GET', path: '/v1/places' })).resolves.toEqual({ ok: false, error: 'unsupported' })
    expect(sent).toHaveLength(0)

    // Reconnect to a brain supporting desk: true.
    hand.setOutbound(null)
    hand.setOutbound(raw => sent.push(raw))
    await hand.onMessage(buildResponse(1, { sessionId: 's2', cli: true, desk: true }))
    expect(hand.deskReady()).toBe(true)

    // Normal request-response.
    const pending = hand.http({ method: 'POST', path: '/v1/matter/owner-chat/say', body: '{"text":"hi"}' })
    const frame = parseMessage(sent[0]!)
    expect(frame.kind).toBe('request')
    if (frame.kind !== 'request') throw new Error('expected request')
    expect(frame.method).toBe('desk/http')
    await hand.onMessage(buildResponse(frame.id, { ok: true, status: 200, body: '{"accepted":true}' }))
    await expect(pending).resolves.toEqual({ ok: true, status: 200, body: '{"accepted":true}' })

    // Oversized body rejected before hitting the wire.
    await expect(hand.http({ method: 'POST', path: '/v1/big', body: 'x'.repeat(1_600_000) })).resolves.toEqual({ ok: false, error: 'payload_too_large' })

    // In-flight request settles as disconnected when stream drops.
    const inFlight = hand.http({ method: 'GET', path: '/v1/workbench' })
    hand.setOutbound(null)
    await expect(inFlight).resolves.toEqual({ ok: false, error: 'disconnected' })
    expect(states).toContain('handshake')
    expect(states).toContain('unsupported')
    expect(states).toContain('ready')
    expect(states[states.length - 1]).toBe('off')
  })
})
