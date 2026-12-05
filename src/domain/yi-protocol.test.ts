import { describe, expect, it } from 'vitest'
import {
  buildRequest, buildResponse, buildError, buildNotification, parseMessage,
  parseSeatDescriptor, parseSeatList, parseOutboxItem, parseOutboxList, parseProgressEvent,
  parseHandDescriptor, parseReconcileInfo, parseAckTaskIds, isYiErrorKind, isYiPlatform,
} from './yi-protocol'

describe('yi-protocol', () => {
  it('builds + parses a request', () => {
    const raw = buildRequest(7, 'task/dispatch', { taskId: 't1', peer: 'claude', prompt: 'hi' })
    const msg = parseMessage(raw)
    expect(msg).toEqual({ kind: 'request', id: 7, method: 'task/dispatch', params: { taskId: 't1', peer: 'claude', prompt: 'hi' } })
  })
  it('builds + parses a response', () => {
    const msg = parseMessage(buildResponse(7, { taskId: 't1', ok: true, response: 'done' }))
    expect(msg).toEqual({ kind: 'response', id: 7, result: { taskId: 't1', ok: true, response: 'done' } })
  })
  it('builds + parses an error', () => {
    const msg = parseMessage(buildError(7, -32603, 'boom'))
    expect(msg).toEqual({ kind: 'error', id: 7, error: { code: -32603, message: 'boom' } })
  })
  it('builds + parses a notification (no id)', () => {
    const msg = parseMessage(buildNotification('initialized'))
    expect(msg).toEqual({ kind: 'notification', method: 'initialized', params: undefined })
  })
  it('returns a malformed marker for non-JSON / non-2.0', () => {
    expect(parseMessage('not json').kind).toBe('malformed')
    expect(parseMessage(JSON.stringify({ id: 1 })).kind).toBe('malformed')
  })
})

describe('yi-protocol v3 parsers', () => {
  it('parses a seat descriptor (egressTag optional) and rejects garbage', () => {
    expect(parseSeatDescriptor({ seatId: 's1', provider: 'claude' })).toEqual({ seatId: 's1', provider: 'claude' })
    expect(parseSeatDescriptor({ seatId: 's1', provider: 'claude', egressTag: 'home-ip' })).toEqual({ seatId: 's1', provider: 'claude', egressTag: 'home-ip' })
    expect(parseSeatDescriptor({ seatId: '', provider: 'claude' })).toBeNull()
    expect(parseSeatDescriptor({ seatId: 's1' })).toBeNull()
    expect(parseSeatDescriptor('s1')).toBeNull()
    expect(parseSeatList([{ seatId: 's1', provider: 'codex' }, 42, { nope: 1 }])).toEqual([{ seatId: 's1', provider: 'codex' }])
    expect(parseSeatList(undefined)).toBeUndefined()
  })

  it('parses outbox items, dropping unknown errorKind and bad entries', () => {
    expect(parseOutboxItem({ taskId: 't1', requestId: 3, ok: true, response: 'r', completedAt: 10 }))
      .toEqual({ taskId: 't1', requestId: 3, ok: true, response: 'r', completedAt: 10 })
    expect(parseOutboxItem({ taskId: 't2', ok: false, reason: 'x', errorKind: 'rate_limited', completedAt: 1 }))
      .toEqual({ taskId: 't2', ok: false, reason: 'x', errorKind: 'rate_limited', completedAt: 1 })
    expect(parseOutboxItem({ taskId: 't3', ok: false, errorKind: 'bogus' })).toEqual({ taskId: 't3', ok: false, completedAt: 0 })
    expect(parseOutboxItem({ taskId: 't4' })).toBeNull()
    expect(parseOutboxList([{ taskId: 'a', ok: true, completedAt: 1 }, null])).toEqual([{ taskId: 'a', ok: true, completedAt: 1 }])
    expect(parseOutboxList('x')).toBeUndefined()
  })

  it('parses progress events', () => {
    expect(parseProgressEvent({ taskId: 't1', seq: 1, kind: 'step', summary: 'reading' }))
      .toEqual({ taskId: 't1', seq: 1, kind: 'step', summary: 'reading' })
    expect(parseProgressEvent({ taskId: 't1', seq: 2, kind: 'diff', summary: 'd', data: { file: 'a.ts' } }))
      .toEqual({ taskId: 't1', seq: 2, kind: 'diff', summary: 'd', data: { file: 'a.ts' } })
    expect(parseProgressEvent({ taskId: 't1', seq: 2, kind: 'weird', summary: 'd' })).toBeNull()
    expect(parseProgressEvent({ taskId: 't1', kind: 'step', summary: 'd' })).toBeNull()
    expect(parseProgressEvent({ taskId: 't1', seq: 1, kind: 'step' })).toBeNull()
  })

  it('parses a hand descriptor', () => {
    expect(parseHandDescriptor({ handId: 'h', capabilities: ['exec', 3], seats: [{ seatId: 's', provider: 'claude' }], platform: 'linux' }))
      .toEqual({ handId: 'h', capabilities: ['exec'], seats: [{ seatId: 's', provider: 'claude' }], platform: 'linux' })
    expect(parseHandDescriptor({ handId: 'h', platform: 'beos' })).toEqual({ handId: 'h', capabilities: [] })
    expect(parseHandDescriptor({})).toBeNull()
  })

  it('parses reconcile info from initialize params, leaving absent fields absent', () => {
    expect(parseReconcileInfo({ handId: 'h', authToken: 'x', capabilities: ['exec'] })).toEqual({ capabilities: ['exec'] })
    expect(parseReconcileInfo({
      capabilities: [], platform: 'darwin', inFlightTaskIds: ['t1', 5],
      completedOutbox: [{ taskId: 't2', ok: true, response: 'r', completedAt: 2 }],
    })).toEqual({ capabilities: [], platform: 'darwin', inFlightTaskIds: ['t1'], completedOutbox: [{ taskId: 't2', ok: true, response: 'r', completedAt: 2 }] })
    expect(parseReconcileInfo(null)).toEqual({})
  })

  it('parses ack task ids and type guards', () => {
    expect(parseAckTaskIds({ taskIds: ['a', '', 1, 'b'] })).toEqual(['a', 'b'])
    expect(parseAckTaskIds(undefined)).toEqual([])
    expect(isYiErrorKind('quota_exceeded')).toBe(true)
    expect(isYiErrorKind('overloaded')).toBe(false)
    expect(isYiPlatform('win32')).toBe(true)
    expect(isYiPlatform('android')).toBe(false)
  })
})
