import { describe, expect, it } from 'vitest'
import { isSeatFailoverReason, isSeatCoolingDown, selectHandAndSeat, type YiHandCandidate } from './yi-routing'

const home: YiHandCandidate = {
  handId: 'home', connected: true, capabilities: ['exec', 'gpu'],
  seats: [{ seatId: 'home-claude', provider: 'claude', egressTag: 'home' }, { seatId: 'home-codex', provider: 'codex' }],
}
const office: YiHandCandidate = {
  handId: 'office', connected: true, capabilities: ['exec'],
  seats: [{ seatId: 'office-claude', provider: 'claude', egressTag: 'office' }],
}
const bare: YiHandCandidate = { handId: 'bare', connected: true, capabilities: ['exec'] }

describe('isSeatFailoverReason', () => {
  it('recognises seat-level failures only', () => {
    for (const r of ['auth_error', 'rate_limited', 'quota_exceeded', 'overloaded', 'seat_unavailable']) expect(isSeatFailoverReason(r)).toBe(true)
    for (const r of [undefined, '', 'timeout', 'hand_offline', 'execution_error']) expect(isSeatFailoverReason(r)).toBe(false)
  })

  it('recognises real-shaped dispatchDelegate / provider reasons', () => {
    for (const r of [
      'rate_limited: HTTP 429',
      'unknown_peer: codex —— 这台机器可用的是 [claude, openai]',
      'no_delegate_provider: 这台机器没有任何可用的 delegate provider',
      'quota_exceeded: monthly cap',
      'auth_error: token expired',
      'overloaded_error: busy',
      'Error: 429 You exceeded your current quota',
      'Invalid API key provided',
      'Anthropic API is temporarily overloaded',
    ]) expect(isSeatFailoverReason(r), r).toBe(true)
  })

  it('does not fail over on ordinary task / tool errors', () => {
    for (const r of ['timeout', 'syntax error', 'permission_denied', 'command exited with code 1', 'tests failed', 'no agent']) {
      expect(isSeatFailoverReason(r), r).toBe(false)
    }
  })
})

describe('isSeatCoolingDown', () => {
  it('compares cooldownUntil against now', () => {
    const cd = new Map([['s', 100]])
    expect(isSeatCoolingDown('s', 99, cd)).toBe(true)
    expect(isSeatCoolingDown('s', 100, cd)).toBe(false)
    expect(isSeatCoolingDown('other', 0, cd)).toBe(false)
    expect(isSeatCoolingDown('s', 0)).toBe(false)
  })
})

describe('selectHandAndSeat', () => {
  it('ignores disconnected / reconnecting hands', () => {
    expect(selectHandAndSeat([{ ...bare, connected: false, reconnecting: true }], {})).toBeNull()
    expect(selectHandAndSeat([{ ...bare, connected: false }, office], {})).toEqual({ handId: 'office', seatId: 'office-claude', provider: 'claude' })
  })

  it('requires every capability', () => {
    expect(selectHandAndSeat([office, home], { requiredCapabilities: ['exec', 'gpu'] })?.handId).toBe('home')
    expect(selectHandAndSeat([office], { requiredCapabilities: ['gpu'] })).toBeNull()
    expect(selectHandAndSeat([bare], { requiredCapabilities: [] })).toEqual({ handId: 'bare' })
  })

  it('pinned seat only ever matches its owning hand', () => {
    expect(selectHandAndSeat([office, home], { pinnedSeatId: 'home-claude' })).toEqual({ handId: 'home', seatId: 'home-claude', provider: 'claude' })
  })

  it('pinned seat never migrates when the owner is offline', () => {
    expect(selectHandAndSeat([{ ...home, connected: false }, office, bare], { pinnedSeatId: 'home-claude', preferredProvider: 'claude' })).toBeNull()
  })

  it('pinned seat in cooldown / excluded ⇒ null (no migration)', () => {
    const cooldowns = new Map([['home-claude', 1_000]])
    expect(selectHandAndSeat([home, office], { pinnedSeatId: 'home-claude' }, { nowMs: 500, cooldowns })).toBeNull()
    expect(selectHandAndSeat([home, office], { pinnedSeatId: 'home-claude' }, { nowMs: 1_500, cooldowns })?.seatId).toBe('home-claude')
    expect(selectHandAndSeat([home, office], { pinnedSeatId: 'home-claude', excludeSeatIds: ['home-claude'] })).toBeNull()
  })

  it('pinned seat missing the required capability ⇒ null', () => {
    expect(selectHandAndSeat([office], { pinnedSeatId: 'office-claude', requiredCapabilities: ['gpu'] })).toBeNull()
  })

  it('prefers a healthy seat of the preferred provider', () => {
    expect(selectHandAndSeat([home, office], { preferredProvider: 'codex' })).toEqual({ handId: 'home', seatId: 'home-codex', provider: 'codex' })
    expect(selectHandAndSeat([home, office], { preferredProvider: 'claude' })?.seatId).toBe('home-claude')
  })

  it('skips cooled-down and excluded seats', () => {
    const cooldowns = new Map([['home-claude', 10_000]])
    expect(selectHandAndSeat([home, office], { preferredProvider: 'claude' }, { nowMs: 1, cooldowns })?.seatId).toBe('office-claude')
    expect(selectHandAndSeat([home, office], { preferredProvider: 'claude', excludeSeatIds: ['home-claude'] })?.seatId).toBe('office-claude')
  })

  it('falls back to any healthy seat, then to a seatless hand, unless strict', () => {
    expect(selectHandAndSeat([office, home], { preferredProvider: 'grok' })).toEqual({ handId: 'office', seatId: 'office-claude', provider: 'claude' })
    expect(selectHandAndSeat([office, bare], { preferredProvider: 'grok', excludeSeatIds: ['office-claude'] })).toEqual({ handId: 'bare' })
    expect(selectHandAndSeat([office, home, bare], { preferredProvider: 'grok', strictProvider: true })).toBeNull()
  })

  it('without a provider preference takes the first usable hand', () => {
    expect(selectHandAndSeat([bare, home], {})).toEqual({ handId: 'bare' })
    expect(selectHandAndSeat([office, home], { excludeSeatIds: ['office-claude'] })).toEqual({ handId: 'home', seatId: 'home-claude', provider: 'claude' })
    expect(selectHandAndSeat([office], { excludeSeatIds: ['office-claude'] })).toBeNull()
    expect(selectHandAndSeat([], {})).toBeNull()
  })
})
