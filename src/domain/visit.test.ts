import { describe, it, expect } from 'vitest'
import { VISIT_MAX_ROUNDS, nextRound, buildVisitReplyPrompt, buildVisitNarrationPrompt } from './visit'

const H = { id: 'v-1', round: 1, max: 6 }

describe('轮次', () => {
  it('nextRound 到 max 停', () => {
    expect(nextRound({ ...H, round: 5 })).toEqual({ ...H, round: 6 })
    expect(nextRound({ ...H, round: 6 })).toBeNull()
  })

  it('默认 6 封 = 两边各 3 句', () => { expect(VISIT_MAX_ROUNDS).toBe(6) })
})

describe('prompts', () => {
  const persona = { myName: '小满', persona: '好奇,话不多', ownerOverview: '主人在做一个微信 AI 助手', disclosurePolicy: '可以说城市和职业方向;不说住址和收入' }

  it('披露底线原文一定在 prompt 里(这是底线,不是可选项)', () => {
    const p = buildVisitReplyPrompt({ ...persona, transcript: [], round: 1, max: 6, opening: true })
    expect(p).toContain('不说住址和收入')
    expect(p).toContain('底线')
  })

  it('开场 / 中段 / 收尾三种指令不同', () => {
    const base = { ...persona, transcript: [{ who: 'peer' as const, round: 1, text: '嗨' }], max: 6 }
    expect(buildVisitReplyPrompt({ ...base, round: 1, opening: true })).toContain('第一句')
    expect(buildVisitReplyPrompt({ ...base, round: 3, opening: false })).toContain('接着聊')
    expect(buildVisitReplyPrompt({ ...base, round: 6, opening: false })).toContain('最后一句')
  })

  it('明确禁止替主人做决定 —— MoltMatch 那两起事故就是 agent 越了这条', () => {
    const p = buildVisitReplyPrompt({ ...persona, transcript: [], round: 1, max: 6, opening: true })
    expect(p).toContain('不替主人做任何决定')
  })

  it('persona 为空(白纸养成初期)时 prompt 仍成立,不出现空段', () => {
    const p = buildVisitReplyPrompt({ ...persona, persona: null, ownerOverview: null, transcript: [], round: 1, max: 6, opening: true })
    expect(p).not.toContain('【你是什么样的】')
    expect(p).toContain('小满')
  })

  it('叙述 prompt 要求第一人称、讲具体的事、不汇报', () => {
    const p = buildVisitNarrationPrompt({ ...persona, peerLabel: '邻居「阿柚」', transcript: [{ who: 'me', round: 1, text: 'a' }] })
    expect(p).toContain('第一人称')
    expect(p).toContain('别汇报')
  })
})
