import { describe, expect, it, vi } from 'vitest'
import { createYiHub, YI_HUB_PROGRESS_BUFFER_SIZE, YI_HUB_PROGRESS_SUMMARY_MAX_CHARS, type YiHub } from './yi-hub'
import { createYiHand, utf8ByteLength, type YiHand } from './yi-hand'
import { parseMessage, parseReconcileInfo, buildRequest, buildResponse, buildNotification, buildError } from '../domain/yi-protocol'
import { PROVIDER_IDS } from '../lib/provider-ids'
import type { ExecResult } from '../ports/a2a'

describe('yi-hub', () => {
  it('dispatchTask sends task/dispatch and resolves on the correlated response', async () => {
    const hub = createYiHub()
    const sent: string[] = []
    hub.attach('home', (raw) => { sent.push(raw) })

    const p = hub.dispatchTask('home', { peer: 'claude', prompt: 'read README' }, 5000)
    const req = parseMessage(sent[0]!)
    expect(req.kind).toBe('request')
    if (req.kind !== 'request') throw new Error('expected request')
    expect(req.method).toBe('task/dispatch')
    const taskId = (req.params as { taskId: string }).taskId
    hub.onMessage('home', buildResponse(req.id, { taskId, ok: true, response: 'the readme' }))

    await expect(p).resolves.toEqual({ ok: true, response: 'the readme' })
  })

  it('ignores a response whose id is not owned by the sending hand (no cross-hand hijack)', async () => {
    const hub = createYiHub()
    const sentA: string[] = []
    hub.attach('handA', (raw) => { sentA.push(raw) })
    hub.attach('handB', () => {})
    const pA = hub.dispatchTask('handA', { peer: 'claude', prompt: 'x' }, 5000)
    const reqA = parseMessage(sentA[0]!)
    if (reqA.kind !== 'request') throw new Error('expected request')
    // Hand B replies with Hand A's request id — must be ignored, not hijack pA.
    hub.onMessage('handB', buildResponse(reqA.id, { taskId: 't', ok: true, response: 'HIJACKED' }))
    // Hand A's own reply settles it correctly.
    hub.onMessage('handA', buildResponse(reqA.id, { taskId: 't', ok: true, response: 'real' }))
    await expect(pA).resolves.toEqual({ ok: true, response: 'real' })
  })

  it('returns ok:false when the hand is not connected', async () => {
    const hub = createYiHub()
    await expect(hub.dispatchTask('ghost', { peer: 'claude', prompt: 'x' }, 1000))
      .resolves.toEqual({ ok: false, reason: 'hand_offline' })
  })

  it('times out a task with no response', async () => {
    vi.useFakeTimers()
    const hub = createYiHub()
    hub.attach('home', () => {})
    const p = hub.dispatchTask('home', { peer: 'claude', prompt: 'x' }, 1000)
    vi.advanceTimersByTime(1001)
    await expect(p).resolves.toEqual({ ok: false, reason: 'timeout' })
    vi.useRealTimers()
  })

  it('detach drops the hand (subsequent dispatch is offline)', async () => {
    const hub = createYiHub()
    hub.attach('home', () => {})
    hub.detach('home')
    await expect(hub.dispatchTask('home', { peer: 'claude', prompt: 'x' }, 1000))
      .resolves.toEqual({ ok: false, reason: 'hand_offline' })
  })

  it('isConnected reflects attach/detach', () => {
    const hub = createYiHub()
    expect(hub.isConnected('home')).toBe(false)
    hub.attach('home', () => {})
    expect(hub.isConnected('home')).toBe(true)
    hub.detach('home')
    expect(hub.isConnected('home')).toBe(false)
  })

  it('settles in-flight tasks as hand_offline when the hand detaches', async () => {
    const hub = createYiHub()
    hub.attach('home', () => {})
    const p = hub.dispatchTask('home', { peer: 'claude', prompt: 'x' }, 60_000)
    hub.detach('home')
    await expect(p).resolves.toEqual({ ok: false, reason: 'hand_offline' })
  })

  it('a stale send detaching does not evict a newer attach for the same handId', () => {
    const hub = createYiHub()
    const sendOld = () => {}
    const sendNew = () => {}
    hub.attach('home', sendOld)
    hub.attach('home', sendNew)        // reconnect: new socket takes the slot
    hub.detach('home', sendOld)        // stale socket's close fires late
    expect(hub.isConnected('home')).toBe(true)   // newer attach survives
    hub.detach('home', sendNew)
    expect(hub.isConnected('home')).toBe(false)
  })
})

/** Attach a fake hand that records frames; returns helpers to read dispatches. */
function fakeHand(hub: ReturnType<typeof createYiHub>, handId: string) {
  const sent: string[] = []
  const send = (raw: string) => { sent.push(raw) }
  hub.attach(handId, send)
  const dispatches = () => sent.map((r) => parseMessage(r)).flatMap((m) => m.kind === 'request' && m.method === 'task/dispatch'
    ? [{ id: m.id, params: m.params as { taskId: string; peer?: string; prompt: string; seatId?: string; provider?: string } }] : [])
  const acks = () => sent.map((r) => parseMessage(r)).flatMap((m) => m.kind === 'notification' && m.method === 'task/ack'
    ? [(m.params as { taskIds: string[] }).taskIds] : [])
  return { sent, send, dispatches, acks }
}

describe('yi-hub v3 — reconnect grace', () => {
  it('keeps in-flight tasks alive through a detach, settles them from the completedOutbox on reconcile, and acks', async () => {
    vi.useFakeTimers()
    try {
      const hub = createYiHub({ reconnectGraceMs: 10_000 })
      const a = fakeHand(hub, 'home')
      const p = hub.dispatchTask('home', { prompt: 'x' }, 60_000)
      const { taskId } = a.dispatches()[0]!.params
      hub.detach('home', a.send)
      expect(hub.isConnected('home')).toBe(false)
      expect(hub.listHands()).toEqual([{ handId: 'home', capabilities: [], connected: false, reconnecting: true }])
      vi.advanceTimersByTime(5_000)

      const b = fakeHand(hub, 'home')
      hub.reconcileHand('home', { capabilities: ['exec'], inFlightTaskIds: [], completedOutbox: [{ taskId, ok: true, response: 'done offline', completedAt: 1 }] })
      await expect(p).resolves.toEqual({ ok: true, response: 'done offline' })
      expect(b.acks()).toEqual([[taskId]])
      // The grace timer was cancelled: nothing fires later.
      vi.advanceTimersByTime(60_000)
      expect(hub.listHands()).toEqual([{ handId: 'home', capabilities: ['exec'], connected: true }])
    } finally { vi.useRealTimers() }
  })

  it('a task reported as in-flight stays pending (no re-dispatch) and settles from the later response', async () => {
    vi.useFakeTimers()
    try {
      const hub = createYiHub({ reconnectGraceMs: 10_000 })
      const a = fakeHand(hub, 'home')
      const p = hub.dispatchTask('home', { prompt: 'x' }, 60_000)
      const { id, params: { taskId } } = a.dispatches()[0]!
      hub.detach('home', a.send)
      const b = fakeHand(hub, 'home')
      hub.reconcileHand('home', { inFlightTaskIds: [taskId], completedOutbox: [] })
      vi.advanceTimersByTime(20_000)   // well past grace
      expect(b.dispatches()).toEqual([])
      let settled = false
      void p.then(() => { settled = true })
      await Promise.resolve()
      expect(settled).toBe(false)
      hub.onMessage('home', buildResponse(id, { taskId, ok: true, response: 'finished' }))
      await expect(p).resolves.toEqual({ ok: true, response: 'finished' })
      expect(b.acks()).toEqual([[taskId]])
    } finally { vi.useRealTimers() }
  })

  it('a task the reconnected hand neither runs nor finished settles hand_offline at once', async () => {
    const hub = createYiHub({ reconnectGraceMs: 10_000 })
    const a = fakeHand(hub, 'home')
    const lost = hub.dispatchTask('home', { prompt: 'lost' }, 60_000)
    const kept = hub.dispatchTask('home', { prompt: 'kept' }, 60_000)
    const keptId = a.dispatches()[1]!.params.taskId
    hub.detach('home', a.send)
    fakeHand(hub, 'home')
    hub.reconcileHand('home', { inFlightTaskIds: [keptId] })
    await expect(lost).resolves.toEqual({ ok: false, reason: 'hand_offline' })
    let keptSettled = false
    void kept.then(() => { keptSettled = true })
    await Promise.resolve()
    expect(keptSettled).toBe(false)
    hub.dispose()
  })

  it('grace expiry settles in-flight tasks as hand_offline', async () => {
    vi.useFakeTimers()
    try {
      const hub = createYiHub({ reconnectGraceMs: 1_000 })
      const a = fakeHand(hub, 'home')
      const p = hub.dispatchTask('home', { prompt: 'x' }, 60_000)
      hub.detach('home', a.send)
      vi.advanceTimersByTime(999)
      let settled = false
      void p.then(() => { settled = true })
      await Promise.resolve()
      expect(settled).toBe(false)
      vi.advanceTimersByTime(2)
      await expect(p).resolves.toEqual({ ok: false, reason: 'hand_offline' })
      expect(hub.listHands()[0]).toMatchObject({ connected: false })
      expect(hub.listHands()[0]!.reconnecting).toBeUndefined()
    } finally { vi.useRealTimers() }
  })

  it('clamps a huge grace to the 32-bit timer max (no immediate fire)', async () => {
    vi.useFakeTimers()
    try {
      const hub = createYiHub({ reconnectGraceMs: Number.MAX_SAFE_INTEGER })
      const a = fakeHand(hub, 'home')
      const p = hub.dispatchTask('home', { prompt: 'x' }, Number.MAX_SAFE_INTEGER)
      hub.detach('home', a.send)
      vi.advanceTimersByTime(1_000)
      let settled = false
      void p.then(() => { settled = true })
      await Promise.resolve()
      expect(settled).toBe(false)
      hub.dispose()
      await expect(p).resolves.toEqual({ ok: false, reason: 'hand_offline' })
    } finally { vi.useRealTimers() }
  })

  it('acks unknown completedOutbox entries too (so the hand can drop them)', () => {
    const hub = createYiHub({ reconnectGraceMs: 1_000 })
    const a = fakeHand(hub, 'home')
    hub.reconcileHand('home', { completedOutbox: [{ taskId: 'old', ok: true, response: 'x', completedAt: 1 }] })
    expect(a.acks()).toEqual([['old']])
  })

  it('a completedOutbox entry cannot settle another hand\'s task', async () => {
    const hub = createYiHub({ reconnectGraceMs: 1_000 })
    const a = fakeHand(hub, 'handA')
    fakeHand(hub, 'handB')
    const pA = hub.dispatchTask('handA', { prompt: 'x' }, 60_000)
    const { id, params: { taskId } } = a.dispatches()[0]!
    hub.reconcileHand('handB', { completedOutbox: [{ taskId, ok: true, response: 'HIJACK', completedAt: 1 }] })
    hub.onMessage('handA', buildResponse(id, { taskId, ok: true, response: 'real' }))
    await expect(pA).resolves.toEqual({ ok: true, response: 'real' })
  })

  it('a failed outbox entry surfaces reason (falling back to errorKind)', async () => {
    const hub = createYiHub({ reconnectGraceMs: 1_000 })
    const a = fakeHand(hub, 'home')
    const p = hub.dispatchTask('home', { prompt: 'x' }, 60_000)
    const { taskId } = a.dispatches()[0]!.params
    hub.reconcileHand('home', { completedOutbox: [{ taskId, ok: false, errorKind: 'quota_exceeded', completedAt: 1 }] })
    await expect(p).resolves.toEqual({ ok: false, reason: 'quota_exceeded' })
  })

  it('taskIds are unique across hub instances (durable outbox replay safety)', () => {
    const h1 = createYiHub(); const h2 = createYiHub()
    const a = fakeHand(h1, 'x'); const b = fakeHand(h2, 'x')
    void h1.dispatchTask('x', { prompt: '1' }, 1_000); void h2.dispatchTask('x', { prompt: '1' }, 1_000)
    expect(a.dispatches()[0]!.params.taskId).not.toBe(b.dispatches()[0]!.params.taskId)
    h1.detach('x'); h2.detach('x')
  })
})

describe('yi-hub v3 — progress', () => {
  it('forwards task/progress from the owning hand only; unsubscribe works', async () => {
    const hub = createYiHub()
    const a = fakeHand(hub, 'home')
    fakeHand(hub, 'evil')
    const events: Array<[string, unknown]> = []
    const off = hub.onProgress((h, ev) => { events.push([h, ev]) })
    const p = hub.dispatchTask('home', { prompt: 'x' }, 60_000)
    const { id, params: { taskId } } = a.dispatches()[0]!
    hub.onMessage('home', buildNotification('task/progress', { taskId, seq: 1, kind: 'step', summary: 'reading' }))
    hub.onMessage('evil', buildNotification('task/progress', { taskId, seq: 2, kind: 'step', summary: 'spoof' }))
    hub.onMessage('home', buildNotification('task/progress', { taskId, seq: 3, kind: 'nonsense', summary: 'bad' }))
    expect(events).toEqual([['home', { taskId, seq: 1, kind: 'step', summary: 'reading' }]])
    off()
    hub.onMessage('home', buildNotification('task/progress', { taskId, seq: 4, kind: 'diff', summary: 'later' }))
    expect(events).toHaveLength(1)
    hub.onMessage('home', buildResponse(id, { taskId, ok: true, response: 'ok' }))
    await p
  })
})

describe('yi-hub Wave 5B — recentProgress ring buffer', () => {
  const progress = (taskId: string, seq: number, summary: string, kind = 'step') =>
    buildNotification('task/progress', { taskId, seq, kind, summary })

  it('records accepted progress newest-first with the hub clock; skips spoofed / malformed / unowned frames', async () => {
    let t = 1_000
    const hub = createYiHub({ now: () => t })
    const home = fakeHand(hub, 'home')
    fakeHand(hub, 'evil')
    expect(hub.recentProgress()).toEqual([])
    const p = hub.dispatchTask('home', { prompt: 'x' }, 60_000)
    const { id, params: { taskId } } = home.dispatches()[0]!
    hub.onMessage('home', progress(taskId, 1, 'tool: Read'))
    t = 1_500
    hub.onMessage('home', progress(taskId, 2, 'edit: Write', 'artifact'))
    hub.onMessage('evil', progress(taskId, 3, 'spoof'))                 // not the owner
    hub.onMessage('home', progress(taskId, 4, 'bad', 'nonsense'))        // malformed kind
    hub.onMessage('home', progress('t-unknown', 5, 'stray'))             // not a pending task
    hub.onMessage('home', 'not json at all')
    expect(hub.recentProgress()).toEqual([
      { handId: 'home', taskId, seq: 2, kind: 'artifact', summary: 'edit: Write', at: 1_500 },
      { handId: 'home', taskId, seq: 1, kind: 'step', summary: 'tool: Read', at: 1_000 },
    ])
    hub.onMessage('home', buildResponse(id, { taskId, ok: true, response: 'ok' }))
    await p
    // After the task settles further progress for it is no longer owned ⇒ not recorded.
    hub.onMessage('home', progress(taskId, 6, 'late'))
    expect(hub.recentProgress()).toHaveLength(2)
  })

  it(`keeps only the last ${YI_HUB_PROGRESS_BUFFER_SIZE} entries across all hands (oldest evicted first)`, () => {
    const hub = createYiHub()
    const a = fakeHand(hub, 'a')
    const b = fakeHand(hub, 'b')
    void hub.dispatchTask('a', { prompt: 'x' }, 60_000)
    void hub.dispatchTask('b', { prompt: 'y' }, 60_000)
    const ta = a.dispatches()[0]!.params.taskId
    const tb = b.dispatches()[0]!.params.taskId
    for (let i = 1; i <= 70; i++) {
      if (i % 2) hub.onMessage('a', progress(ta, i, `a${i}`))
      else hub.onMessage('b', progress(tb, i, `b${i}`))
    }
    const all = hub.recentProgress()
    expect(all).toHaveLength(YI_HUB_PROGRESS_BUFFER_SIZE)
    expect(all[0]!.seq).toBe(70)
    expect(all.at(-1)!.seq).toBe(70 - YI_HUB_PROGRESS_BUFFER_SIZE + 1)
    expect(all.map(e => e.seq)).toEqual([...all.map(e => e.seq)].sort((x, y) => y - x))
    hub.dispose()
  })

  it('filters by handId and honours limit (floored; ≤ 0 / NaN ⇒ none; larger than the buffer ⇒ all)', () => {
    const hub = createYiHub()
    const a = fakeHand(hub, 'a')
    const b = fakeHand(hub, 'b')
    void hub.dispatchTask('a', { prompt: 'x' }, 60_000)
    void hub.dispatchTask('b', { prompt: 'y' }, 60_000)
    const ta = a.dispatches()[0]!.params.taskId
    const tb = b.dispatches()[0]!.params.taskId
    hub.onMessage('a', progress(ta, 1, 'a1'))
    hub.onMessage('b', progress(tb, 1, 'b1'))
    hub.onMessage('a', progress(ta, 2, 'a2'))
    hub.onMessage('b', progress(tb, 2, 'b2'))
    hub.onMessage('a', progress(ta, 3, 'a3'))
    expect(hub.recentProgress('a').map(e => e.summary)).toEqual(['a3', 'a2', 'a1'])
    expect(hub.recentProgress('b').map(e => e.summary)).toEqual(['b2', 'b1'])
    expect(hub.recentProgress('ghost')).toEqual([])
    expect(hub.recentProgress(undefined, 2).map(e => e.summary)).toEqual(['a3', 'b2'])
    expect(hub.recentProgress('a', 2.9).map(e => e.summary)).toEqual(['a3', 'a2'])
    expect(hub.recentProgress('a', 0)).toEqual([])
    expect(hub.recentProgress('a', -1)).toEqual([])
    expect(hub.recentProgress('a', Number.NaN)).toEqual([])
    expect(hub.recentProgress(undefined, 1_000)).toHaveLength(5)
    hub.dispose()
  })

  it('returns copies (mutating them never touches the buffer) and caps oversized summaries; listeners still get the full event', () => {
    const hub = createYiHub()
    const a = fakeHand(hub, 'a')
    void hub.dispatchTask('a', { prompt: 'x' }, 60_000)
    const ta = a.dispatches()[0]!.params.taskId
    const live: string[] = []
    hub.onProgress((_h, ev) => { live.push(ev.summary) })
    const huge = 'z'.repeat(YI_HUB_PROGRESS_SUMMARY_MAX_CHARS * 3)
    hub.onMessage('a', progress(ta, 1, huge))
    expect(live).toEqual([huge])
    const [entry] = hub.recentProgress('a')
    expect(entry!.summary).toHaveLength(YI_HUB_PROGRESS_SUMMARY_MAX_CHARS)
    expect(entry!.summary.endsWith('…')).toBe(true)
    ;(entry as { summary: string }).summary = 'mutated'
    expect(hub.recentProgress('a')[0]!.summary).not.toBe('mutated')
    hub.dispose()
  })

  it('a throwing progress listener does not stop the entry from being buffered', () => {
    const hub = createYiHub()
    const a = fakeHand(hub, 'a')
    void hub.dispatchTask('a', { prompt: 'x' }, 60_000)
    hub.onProgress(() => { throw new Error('listener bug') })
    hub.onMessage('a', progress(a.dispatches()[0]!.params.taskId, 1, 'tool: Bash'))
    expect(hub.recentProgress('a').map(e => e.summary)).toEqual(['tool: Bash'])
    hub.dispose()
  })

  it('Hub ⇄ Hand integration: a two-arg onExec streams emitProgress into the hub buffer before the result settles', async () => {
    const hub = createYiHub()
    let resultSeenProgress = -1
    const hand = createYiHand({
      handId: 'home', authToken: '', capabilities: ['exec'],
      onExec: async (_task, ctx) => {
        ctx!.emitProgress({ kind: 'step', summary: 'tool: Read' })
        ctx!.emitProgress({ kind: 'artifact', summary: 'edit: Write' })
        resultSeenProgress = hub.recentProgress('home').length
        return { ok: true, response: 'done' }
      },
    })
    const toHub = (raw: string) => hub.onMessage('home', raw)
    hand.setOutbound(toHub)
    hub.attach('home', (raw) => { void hand.onMessage(raw).then((frames) => frames.forEach(toHub)) })
    await expect(hub.dispatchTask('home', { prompt: 'go' }, 5_000)).resolves.toEqual({ ok: true, response: 'done' })
    expect(resultSeenProgress).toBe(2)   // live: buffered while the task was still running
    expect(hub.recentProgress('home').map(e => [e.seq, e.kind, e.summary])).toEqual([[2, 'artifact', 'edit: Write'], [1, 'step', 'tool: Read']])
    hub.dispose()
  })
})

describe('yi-hub v3 — capability / seat routing', () => {
  const seatsHome = [{ seatId: 'home-claude', provider: 'claude' }, { seatId: 'home-codex', provider: 'codex' }]

  it('listHands reports reconciled descriptors', () => {
    const hub = createYiHub()
    fakeHand(hub, 'home')
    hub.reconcileHand('home', { capabilities: ['exec'], seats: seatsHome, platform: 'darwin' })
    expect(hub.listHands()).toEqual([{ handId: 'home', capabilities: ['exec'], seats: seatsHome, platform: 'darwin', connected: true }])
  })

  it('routes by capability and passes seat/provider (+ peer) in the dispatch', async () => {
    const hub = createYiHub()
    fakeHand(hub, 'office')
    hub.reconcileHand('office', { capabilities: ['exec'] })
    const home = fakeHand(hub, 'home')
    hub.reconcileHand('home', { capabilities: ['exec', 'gpu'], seats: seatsHome })
    const p = hub.dispatchByCapability({ prompt: 'train', requiredCapabilities: ['gpu'], preferredProvider: 'codex', cwd: '/w' }, 5_000)
    const d = home.dispatches()[0]!
    expect(d.params).toMatchObject({ prompt: 'train', cwd: '/w', peer: 'codex', seatId: 'home-codex', provider: 'codex' })
    hub.onMessage('home', buildResponse(d.id, { taskId: d.params.taskId, ok: true, response: 'trained' }))
    await expect(p).resolves.toEqual({ ok: true, response: 'trained', handId: 'home', seatId: 'home-codex' })
  })

  it('no matching hand ⇒ no_hand_available', async () => {
    const hub = createYiHub()
    fakeHand(hub, 'home')
    await expect(hub.dispatchByCapability({ prompt: 'x', requiredCapabilities: ['gpu'] }, 1_000)).resolves.toEqual({ ok: false, reason: 'no_hand_available' })
  })

  it('retries once on a backup seat after a seat-level failure, cooling the failed seat', async () => {
    let t = 1_000
    const hub = createYiHub({ now: () => t, seatCooldownMs: 30_000 })
    const home = fakeHand(hub, 'home')
    hub.reconcileHand('home', { capabilities: ['exec'], seats: [{ seatId: 'a', provider: 'claude' }] })
    const office = fakeHand(hub, 'office')
    hub.reconcileHand('office', { capabilities: ['exec'], seats: [{ seatId: 'b', provider: 'claude' }] })

    const p = hub.dispatchByCapability({ prompt: 'x', preferredProvider: 'claude' }, 5_000)
    const d1 = home.dispatches()[0]!
    expect(d1.params.seatId).toBe('a')
    hub.onMessage('home', buildResponse(d1.id, { taskId: d1.params.taskId, ok: false, reason: 'claude said 429', errorKind: 'rate_limited' }))
    await vi.waitFor(() => expect(office.dispatches()).toHaveLength(1))
    const d2 = office.dispatches()[0]!
    expect(d2.params.seatId).toBe('b')
    hub.onMessage('office', buildResponse(d2.id, { taskId: d2.params.taskId, ok: true, response: 'via b' }))
    await expect(p).resolves.toEqual({ ok: true, response: 'via b', handId: 'office', seatId: 'b' })

    // Seat a is cooling down now ⇒ the next task goes straight to b.
    const p2 = hub.dispatchByCapability({ prompt: 'y', preferredProvider: 'claude' }, 5_000)
    expect(home.dispatches()).toHaveLength(1)
    const d3 = office.dispatches()[1]!
    hub.onMessage('office', buildResponse(d3.id, { taskId: d3.params.taskId, ok: true, response: 'b again' }))
    await expect(p2).resolves.toMatchObject({ ok: true, seatId: 'b' })
    // After the cooldown, a is eligible again.
    t += 30_001
    void hub.dispatchByCapability({ prompt: 'z', preferredProvider: 'claude' }, 5_000)
    expect(home.dispatches()).toHaveLength(2)
  })

  it('retries at most once', async () => {
    const hub = createYiHub()
    const h = fakeHand(hub, 'home')
    hub.reconcileHand('home', { capabilities: [], seats: [{ seatId: 'a', provider: 'claude' }, { seatId: 'b', provider: 'claude' }, { seatId: 'c', provider: 'claude' }] })
    const p = hub.dispatchByCapability({ prompt: 'x' }, 5_000)
    const d1 = h.dispatches()[0]!
    hub.onMessage('home', buildResponse(d1.id, { taskId: d1.params.taskId, ok: false, reason: 'quota_exceeded' }))
    await vi.waitFor(() => expect(h.dispatches()).toHaveLength(2))
    const d2 = h.dispatches()[1]!
    expect(d2.params.seatId).toBe('b')
    hub.onMessage('home', buildResponse(d2.id, { taskId: d2.params.taskId, ok: false, reason: 'auth_error' }))
    await expect(p).resolves.toEqual({ ok: false, reason: 'auth_error', handId: 'home', seatId: 'b' })
    expect(h.dispatches()).toHaveLength(2)
  })

  it('does not retry a non-seat failure', async () => {
    const hub = createYiHub()
    const h = fakeHand(hub, 'home')
    hub.reconcileHand('home', { seats: [{ seatId: 'a', provider: 'claude' }, { seatId: 'b', provider: 'claude' }] })
    const p = hub.dispatchByCapability({ prompt: 'x' }, 5_000)
    const d1 = h.dispatches()[0]!
    hub.onMessage('home', buildError(d1.id, -32603, 'tests failed'))
    await expect(p).resolves.toEqual({ ok: false, reason: 'tests failed', handId: 'home', seatId: 'a' })
    expect(h.dispatches()).toHaveLength(1)
  })

  it('a pinned seat is cooled down on failure but never migrated', async () => {
    const hub = createYiHub()
    const home = fakeHand(hub, 'home')
    hub.reconcileHand('home', { seats: [{ seatId: 'a', provider: 'claude' }] })
    const office = fakeHand(hub, 'office')
    hub.reconcileHand('office', { seats: [{ seatId: 'b', provider: 'claude' }] })
    const p = hub.dispatchByCapability({ prompt: 'x', pinnedSeatId: 'a' }, 5_000)
    const d1 = home.dispatches()[0]!
    hub.onMessage('home', buildResponse(d1.id, { taskId: d1.params.taskId, ok: false, reason: 'rate_limited' }))
    await expect(p).resolves.toEqual({ ok: false, reason: 'rate_limited', handId: 'home', seatId: 'a' })
    expect(office.dispatches()).toHaveLength(0)
    await expect(hub.dispatchByCapability({ prompt: 'y', pinnedSeatId: 'a' }, 5_000)).resolves.toEqual({ ok: false, reason: 'no_hand_available' })
  })

  it('markSeatCooldown with explicit ms', async () => {
    let t = 0
    const hub = createYiHub({ now: () => t })
    const h = fakeHand(hub, 'home')
    hub.reconcileHand('home', { seats: [{ seatId: 'a', provider: 'claude' }] })
    hub.markSeatCooldown('a', 100)
    await expect(hub.dispatchByCapability({ prompt: 'x' }, 1_000)).resolves.toEqual({ ok: false, reason: 'no_hand_available' })
    t = 101
    void hub.dispatchByCapability({ prompt: 'x' }, 1_000)
    expect(h.dispatches()).toHaveLength(1)
  })
})

describe('yi-hub — real-shaped seat failures fail over (multi-provider)', () => {
  it('"rate_limited: HTTP 429" (no errorKind, v2-style) cools the seat and fails over to the openai seat', async () => {
    let t = 0
    const hub = createYiHub({ now: () => t, seatCooldownMs: 10_000 })
    const home = fakeHand(hub, 'home')
    hub.reconcileHand('home', { capabilities: ['exec'], seats: [{ seatId: 'home-claude', provider: 'claude' }] })
    const office = fakeHand(hub, 'office')
    hub.reconcileHand('office', { capabilities: ['exec'], seats: [{ seatId: 'office-openai', provider: 'openai' }] })

    const p = hub.dispatchByCapability({ prompt: 'x' }, 5_000)
    const d1 = home.dispatches()[0]!
    expect(d1.params).toMatchObject({ peer: 'claude', seatId: 'home-claude', provider: 'claude' })
    hub.onMessage('home', buildResponse(d1.id, { taskId: d1.params.taskId, ok: false, reason: 'rate_limited: HTTP 429' }))
    await vi.waitFor(() => expect(office.dispatches()).toHaveLength(1))
    const d2 = office.dispatches()[0]!
    expect(d2.params).toMatchObject({ peer: 'openai', seatId: 'office-openai', provider: 'openai' })
    hub.onMessage('office', buildResponse(d2.id, { taskId: d2.params.taskId, ok: true, response: 'via openai' }))
    await expect(p).resolves.toEqual({ ok: true, response: 'via openai', handId: 'office', seatId: 'office-openai' })

    // home-claude is cooling down: the next task skips it; after the cooldown it is eligible again.
    void hub.dispatchByCapability({ prompt: 'y' }, 5_000)
    expect(home.dispatches()).toHaveLength(1)
    expect(office.dispatches()).toHaveLength(2)
    t = 10_001
    void hub.dispatchByCapability({ prompt: 'z' }, 5_000)
    expect(home.dispatches()).toHaveLength(2)
  })

  it('"unknown_peer: codex …" fails over to the openai seat on the same hand', async () => {
    const hub = createYiHub()
    const home = fakeHand(hub, 'home')
    hub.reconcileHand('home', { seats: [{ seatId: 'home-codex', provider: 'codex' }, { seatId: 'home-openai', provider: 'openai' }] })
    const p = hub.dispatchByCapability({ prompt: 'x' }, 5_000)
    const d1 = home.dispatches()[0]!
    expect(d1.params).toMatchObject({ peer: 'codex', seatId: 'home-codex' })
    hub.onMessage('home', buildResponse(d1.id, { taskId: d1.params.taskId, ok: false, reason: 'unknown_peer: codex —— 这台机器可用的是 [claude, openai]' }))
    await vi.waitFor(() => expect(home.dispatches()).toHaveLength(2))
    const d2 = home.dispatches()[1]!
    expect(d2.params).toMatchObject({ peer: 'openai', seatId: 'home-openai', provider: 'openai' })
    hub.onMessage('home', buildResponse(d2.id, { taskId: d2.params.taskId, ok: true, response: 'ok' }))
    await expect(p).resolves.toEqual({ ok: true, response: 'ok', handId: 'home', seatId: 'home-openai' })
  })

  it('an ordinary task failure ("command exited with code 1") does not fail over', async () => {
    const hub = createYiHub()
    const home = fakeHand(hub, 'home')
    hub.reconcileHand('home', { seats: [{ seatId: 'a', provider: 'codex' }, { seatId: 'b', provider: 'openai' }] })
    const p = hub.dispatchByCapability({ prompt: 'x' }, 5_000)
    const d1 = home.dispatches()[0]!
    hub.onMessage('home', buildResponse(d1.id, { taskId: d1.params.taskId, ok: false, reason: 'command exited with code 1' }))
    await expect(p).resolves.toEqual({ ok: false, reason: 'command exited with code 1', handId: 'home', seatId: 'a' })
    expect(home.dispatches()).toHaveLength(1)
  })

  it('every known provider is passed as peer; an unknown provider is passed as provider only', async () => {
    for (const provider of [...PROVIDER_IDS]) {
      const hub = createYiHub()
      const h = fakeHand(hub, 'home')
      hub.reconcileHand('home', { seats: [{ seatId: `s-${provider}`, provider }] })
      void hub.dispatchByCapability({ prompt: 'x', preferredProvider: provider, strictProvider: true }, 1_000)
      expect(h.dispatches()[0]!.params, provider).toMatchObject({ peer: provider, seatId: `s-${provider}`, provider })
      hub.dispose()
    }
    const hub = createYiHub()
    const h = fakeHand(hub, 'home')
    hub.reconcileHand('home', { seats: [{ seatId: 's-kimi', provider: 'kimi' }] })
    void hub.dispatchByCapability({ prompt: 'x' }, 1_000)
    expect(h.dispatches()[0]!.params.provider).toBe('kimi')
    expect(h.dispatches()[0]!.params.peer).toBeUndefined()
  })
})

describe('yi-hub — outbox/flush', () => {
  it('settles the owning hand\'s pending tasks from the batch and acks every reported taskId', async () => {
    const hub = createYiHub()
    const h = fakeHand(hub, 'home')
    const p1 = hub.dispatchTask('home', { prompt: 'a' }, 5_000)
    const p2 = hub.dispatchTask('home', { prompt: 'b' }, 5_000)
    const [t1, t2] = h.dispatches().map((d) => d.params.taskId)
    hub.onMessage('home', buildNotification('outbox/flush', { completedOutbox: [
      { taskId: t1, ok: true, response: 'A', completedAt: 1 },
      { taskId: 'stranger', ok: true, response: '?', completedAt: 1 },
      { taskId: t2, ok: false, reason: 'quota_exceeded: cap', errorKind: 'quota_exceeded', completedAt: 1 },
      { garbage: true },
    ] }))
    await expect(p1).resolves.toEqual({ ok: true, response: 'A' })
    await expect(p2).resolves.toEqual({ ok: false, reason: 'quota_exceeded: cap' })
    expect(h.acks()).toEqual([[t1, 'stranger', t2]])
  })

  it('cannot settle another hand\'s task; empty / garbage params ack nothing', async () => {
    vi.useFakeTimers()
    try {
      const hub = createYiHub()
      const a = fakeHand(hub, 'a')
      const b = fakeHand(hub, 'b')
      const pa = hub.dispatchTask('a', { prompt: 'x' }, 1_000)
      const ta = a.dispatches()[0]!.params.taskId
      hub.onMessage('b', buildNotification('outbox/flush', { completedOutbox: [{ taskId: ta, ok: true, response: 'HIJACK', completedAt: 1 }] }))
      hub.onMessage('b', buildNotification('outbox/flush', {}))
      hub.onMessage('b', buildNotification('outbox/flush'))
      expect(b.acks()).toEqual([[ta]])
      vi.advanceTimersByTime(1_001)
      await expect(pa).resolves.toEqual({ ok: false, reason: 'timeout' })
    } finally { vi.useRealTimers() }
  })

  it('reconcile keeps pendingOutboxTaskIds pending (they arrive via outbox/flush), not hand_offline', async () => {
    const hub = createYiHub({ reconnectGraceMs: 10_000 })
    const a = fakeHand(hub, 'home')
    const p1 = hub.dispatchTask('home', { prompt: '1' }, 5_000)
    const p2 = hub.dispatchTask('home', { prompt: '2' }, 5_000)
    const p3 = hub.dispatchTask('home', { prompt: '3' }, 5_000)
    const [t1, t2, t3] = a.dispatches().map((d) => d.params.taskId)
    hub.detach('home', a.send)
    const b = fakeHand(hub, 'home')
    hub.reconcileHand('home', { inFlightTaskIds: [], completedOutbox: [{ taskId: t1!, ok: true, response: 'one', completedAt: 1 }], pendingOutboxTaskIds: [t2!] })
    await expect(p1).resolves.toEqual({ ok: true, response: 'one' })
    await expect(p3).resolves.toEqual({ ok: false, reason: 'hand_offline' })   // unknown to the hand
    hub.onMessage('home', buildNotification('outbox/flush', { completedOutbox: [{ taskId: t2, ok: true, response: 'two', completedAt: 2 }] }))
    await expect(p2).resolves.toEqual({ ok: true, response: 'two' })
    expect(b.acks()).toEqual([[t1], [t2]])
    expect(t3).toBeDefined()
    hub.dispose()
  })
})

/** Wire a real hub and a real hand together in memory (what yi-ws-server / yi-ws-client do over a socket). */
function link(hub: YiHub, handId: string, hand: YiHand, onFrame: (raw: string) => void = () => {}) {
  const send = (raw: string) => {
    void hand.onMessage(raw).then((frames) => { for (const f of frames) { onFrame(f); hub.onMessage(handId, f) } })
  }
  hub.attach(handId, send)
  hand.setOutbound((raw) => { onFrame(raw); hub.onMessage(handId, raw) })
  const hello = hand.helloFrame()
  onFrame(hello)
  const m = parseMessage(hello)
  if (m.kind !== 'request') throw new Error('expected initialize')
  hub.reconcileHand(handId, parseReconcileInfo(m.params))
  return send
}

describe('yi-hub × yi-hand — end to end in memory', () => {
  it('a hand whose delegate lacks codex reports unknown_peer ⇒ the hub fails over to its openai seat', async () => {
    const calls: Array<string | undefined> = []
    // Shaped like dispatchDelegate + wire-yi's onExec (provider wins over peer).
    const available = ['claude', 'openai']
    const hand = createYiHand({
      handId: 'home', authToken: 'k'.repeat(16), capabilities: ['exec'],
      seats: [{ seatId: 'home-codex', provider: 'codex' }, { seatId: 'home-openai', provider: 'openai' }],
      onExec: async (t): Promise<ExecResult> => {
        const peer = t.provider ?? t.peer
        calls.push(peer)
        if (!peer || !available.includes(peer)) return { ok: false, reason: `unknown_peer: ${peer} —— 这台机器可用的是 [${available.join(', ')}]` }
        return { ok: true, response: `${peer} did ${t.prompt}` }
      },
    })
    const hub = createYiHub()
    link(hub, 'home', hand)
    await expect(hub.dispatchByCapability({ prompt: 'fix it' }, 5_000)).resolves.toEqual({ ok: true, response: 'openai did fix it', handId: 'home', seatId: 'home-openai' })
    expect(calls).toEqual(['codex', 'openai'])
    // The codex seat is cooling down: the next task goes straight to openai.
    await expect(hub.dispatchByCapability({ prompt: 'again' }, 5_000)).resolves.toMatchObject({ ok: true, seatId: 'home-openai' })
    expect(calls).toEqual(['codex', 'openai', 'openai'])
  })

  it('results finished while offline drain across several relay-sized frames on reconnect; every task settles', async () => {
    const cap = 1_800
    const hand = createYiHand({
      handId: 'home', authToken: 'k'.repeat(16), capabilities: ['exec'], maxOutboxBatchBytes: cap,
      onExec: async (t) => ({ ok: true, response: `done ${t.prompt} ` + 'x'.repeat(500) }),
    })
    const hub = createYiHub({ reconnectGraceMs: 30_000 })
    try {
      // Connection 1: tasks reach the hand, but every reply is lost (link dies before they get back).
      const lossy = (raw: string) => { void hand.onMessage(raw) }
      hub.attach('home', lossy)
      const prompts = Array.from({ length: 9 }, (_, i) => `job${i}`)
      const results = prompts.map((p) => hub.dispatchTask('home', { prompt: p }, 10_000))
      await vi.waitFor(() => {
        const m = parseMessage(hand.helloFrame())
        expect(m.kind === 'request' && (m.params as { inFlightTaskIds: string[] }).inFlightTaskIds).toEqual([])
      })
      hub.detach('home', lossy)

      // Connection 2: hello carries the first batch, then task/ack ⇒ outbox/flush ⇒ task/ack … until empty.
      const frames: string[] = []
      link(hub, 'home', hand, (f) => frames.push(f))
      const settled = await Promise.all(results)
      expect(settled).toEqual(prompts.map((p) => ({ ok: true, response: `done ${p} ` + 'x'.repeat(500) })))

      const flushes = frames.filter((f) => { const m = parseMessage(f); return m.kind === 'notification' && m.method === 'outbox/flush' })
      expect(flushes.length).toBeGreaterThanOrEqual(2)
      for (const f of frames) expect(utf8ByteLength(f)).toBeLessThanOrEqual(cap)
      await vi.waitFor(() => {
        const m = parseMessage(hand.helloFrame())
        expect(m.kind === 'request' && (m.params as { completedOutbox: unknown[] }).completedOutbox).toEqual([])
      })
    } finally { hub.dispose() }
  })

  it('desk/http routes from hand to home handler; drops stale connection replies; unsupported when unset; disconnect closes socket', async () => {
    const hub = createYiHub()
    const replies1: string[] = []
    const replies2: string[] = []
    const close1 = vi.fn()
    const out1 = (raw: string) => replies1.push(raw)
    hub.attach('h1', out1, close1)

    // Without handler set, desk/http fails fast with unsupported.
    hub.onMessage('h1', buildRequest(10, 'desk/http', { method: 'GET', path: '/v1/places' }), out1)
    await vi.waitFor(() => expect(replies1).toHaveLength(1))
    expect(parseMessage(replies1[0]!)).toEqual({ kind: 'response', id: 10, result: { ok: false, error: 'unsupported' } })

    let resolveSlow!: () => void
    hub.setDeskHttpHandler(async (_handId, req) => {
      if (req.path === '/slow') await new Promise<void>(r => { resolveSlow = r })
      return { ok: true, status: 200, body: JSON.stringify({ path: req.path }) }
    })

    // Start a slow request on connection 1, then replace with connection 2 before it settles.
    hub.onMessage('h1', buildRequest(11, 'desk/http', { method: 'GET', path: '/slow' }), out1)
    const out2 = (raw: string) => replies2.push(raw)
    hub.attach('h1', out2)
    hub.onMessage('h1', buildRequest(12, 'desk/http', { method: 'GET', path: '/fast' }), out2)
    resolveSlow()
    await vi.waitFor(() => expect(replies2).toHaveLength(1))
    expect(parseMessage(replies2[0]!)).toEqual({ kind: 'response', id: 12, result: { ok: true, status: 200, body: '{"path":"/fast"}' } })
    // Connection 1's stale reply must not leak onto connection 1 or 2.
    expect(replies1).toHaveLength(1)
    expect(replies2).toHaveLength(1)

    const close2 = vi.fn()
    hub.attach('h1', out2, close2)
    expect(hub.isConnected('h1')).toBe(true)
    expect(hub.disconnect('h1')).toBe(true)
    expect(close2).toHaveBeenCalledOnce()
    expect(hub.isConnected('h1')).toBe(false)
    expect(hub.disconnect('h1')).toBe(false)
    hub.dispose()
  })
})
