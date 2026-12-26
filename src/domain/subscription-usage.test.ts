import { describe, expect, it } from 'vitest'
import { connectionQuota, mergeReadings, reduceAimeterState } from './subscription-usage'

const NOW = 1_800_000_000_000, H = 3_600_000
const w = (id: string, usedPct: number, resetAt: number | null, extra = {}) => ({ id, label: id === 'five_hour' ? '5h' : 'week', usedPct, resetAt, windowMs: id === 'five_hour' ? 5 * H : 168 * H, elapsedPct: 1, pace: 'ok', rolled: false, history: [[1, 2]], ...extra })
const account = (email: string | null, extra = {}) => ({
  id: `codex:${email ?? '~/.codex'}`, email, label: 'work', home: '~/.codex', homes: ['~/.codex'], plan: 'plus', active: true, source: 'local', readingAt: NOW - H, stale: false,
  windows: [w('five_hour', 40, NOW + H), w('seven_day', 100, NOW + 24 * H)], ...extra,
})
const state = (accounts: unknown[], extra = {}) => ({ version: 1, updatedAt: NOW, providers: [{ id: 'codex', name: 'Codex', accounts }], spend: { today: 12.5 }, alerts: [{ text: 'x' }], ...extra })

describe('AI Meter 读数', () => {
  it('只取要的几样:没有邮箱、目录、花费;像邮箱的名字也不要', () => {
    const [r] = reduceAimeterState(state([account('someone@example.com', { label: 'someone@example.com' })]), NOW, 'mac')
    expect(r).toEqual({ id: expect.stringMatching(/^[0-9a-f]{16}$/), provider: 'codex', label: null, active: true, readingAt: NOW - H, stale: false, windows: [
      { id: 'five_hour', label: '5h', usedPct: 40, resetAt: NOW + H, windowMs: 5 * H }, { id: 'seven_day', label: 'week', usedPct: 100, resetAt: NOW + 24 * H, windowMs: 168 * H }] })
    expect(JSON.stringify(r)).not.toMatch(/someone|example|codex\/|~|12\.5/)
  })

  it('同一个账号在两台电脑上编号一样;没有邮箱的账号不会并到一起', () => {
    const id = (email: string | null, machine: string) => reduceAimeterState(state([account(email)]), NOW, machine)[0]!.id
    expect(id('Someone@example.com', 'a')).toBe(id('someone@example.com', 'b'))
    expect(id(null, 'a')).not.toBe(id(null, 'b'))
  })

  it('已重置的窗口(rolled / Gemini 的 pending)记成没有读数,不是 0%', () => {
    const [codex] = reduceAimeterState(state([account('a@b.c', { windows: [w('five_hour', 0, NOW + 4 * H, { rolled: true })] })]), NOW, 'mac')
    expect(codex!.windows[0]).toMatchObject({ usedPct: null, resetAt: null })
    const [gemini] = reduceAimeterState({ version: 1, providers: [{ id: 'gemini', accounts: [account('a@b.c', { windows: [], pending: ['five_hour', 'other', 7] })] }] }, NOW, 'mac')
    expect(gemini!.windows).toEqual([{ id: 'five_hour', label: '', usedPct: null, resetAt: null, windowMs: 5 * H }])
  })

  it('版本不认识、形状不对、别的供应商 ⇒ 没有;一条坏的不连累别的', () => {
    for (const bad of [null, 7, {}, { version: 2, providers: state([account('a@b.c')]).providers }, { version: 1 }]) expect(reduceAimeterState(bad, NOW, 'mac')).toEqual([])
    expect(reduceAimeterState({ version: 1, providers: [null, { id: 'cursor', accounts: [account('a@b.c')] }, { id: 'codex', accounts: [null, {}, account('a@b.c')] }] }, NOW, 'mac')).toHaveLength(1)
  })
})

describe('合并与给界面的两份', () => {
  const [r] = reduceAimeterState(state([account('a@b.c')]), NOW, 'mac')
  it('同一个账号读数新的赢;未来的、两周前的不留', () => {
    const newer = { ...r!, readingAt: NOW - 1, active: false }
    expect(mergeReadings([newer], [r!], NOW)).toEqual([newer])
    expect(mergeReadings([r!], [newer], NOW)).toEqual([newer])
    expect(mergeReadings([r!], [{ ...r!, readingAt: NOW + H }], NOW)).toEqual([r])
    expect(mergeReadings([r!], [], NOW + 20 * 24 * H)).toEqual([])
  })

  it('老客户端那份:走网关的那家不给,过期的窗口不给;新客户端那份账号都在', () => {
    const later = NOW + 2 * H
    expect(connectionQuota([r!], later, () => true).subscriptionUsage).toEqual([{ providerId: 'codex', displayName: 'Codex', windows: [{ usedPercent: 100, resetsAt: NOW + 24 * H, durationMins: 10080 }] }])
    const gateway = connectionQuota([r!], NOW, () => false)
    expect(gateway).not.toHaveProperty('subscriptionUsage')
    expect(gateway.quotaAccounts).toHaveLength(1)
    expect(connectionQuota([], NOW, () => true)).toEqual({})
  })
})
