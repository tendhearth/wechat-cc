import { describe, expect, it } from 'vitest'
import { formatRelativeTimeShort } from './relative-time.js'

describe('formatRelativeTimeShort', () => {
  it('< 1 hr → 刚刚', () => {
    expect(formatRelativeTimeShort(new Date(Date.now() - 30 * 60_000).toISOString())).toBe('刚刚')
  })
  it('1-23 hr → N 小时前', () => {
    expect(formatRelativeTimeShort(new Date(Date.now() - 3 * 3600_000).toISOString())).toBe('3 小时前')
  })
  it('1-29 days → N 天前', () => {
    expect(formatRelativeTimeShort(new Date(Date.now() - 5 * 86400_000).toISOString())).toBe('5 天前')
  })
  it('older → YYYY-MM-DD', () => {
    expect(formatRelativeTimeShort('2025-01-15T00:00:00Z')).toBe('2025-01-15')
  })
})
