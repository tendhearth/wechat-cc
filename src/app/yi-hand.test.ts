import { describe, expect, it, vi } from 'vitest'
import { createYiHand } from './yi-hand'
import { parseMessage, buildResponse, buildRequest, buildNotification, type YiOutboxItem } from '../domain/yi-protocol'
import type { YiOutboxState, YiOutboxStore } from '../ports/yi-outbox'
import type { ExecResult } from '../ports/a2a'

const base = { handId: 'home', authToken: 'k'.repeat(16), capabilities: ['exec'] }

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
