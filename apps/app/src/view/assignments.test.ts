import { describe, expect, it } from 'vitest'
import type { AssignmentRowT } from '@wechat-cc/protocol/desktop-api'
import { pickedId, whoLine, whyLines } from './assignments'

const codex = { id: 'codex', name: 'Codex', model: 'gpt-6.3' }, claude = { id: 'claude', name: 'Claude', reason: 'off' as const }
const row = (over: Partial<AssignmentRowT>): AssignmentRowT => ({ id: 'tasks', auto: true, now: codex, why: 'default', automatic: codex, options: [codex], ...over })
const zh = (over: Partial<AssignmentRowT>) => whyLines(row(over), 'zh-Hans')

describe('谁来做:每一行的话', () => {
  it('为什么是它', () => {
    expect(whoLine(codex)).toBe('Codex · gpt-6.3')
    expect(whoLine({ name: 'Codex', model: null })).toBe('Codex')
    expect(zh({ why: 'chosen' })).toEqual(['你选的'])
    expect(zh({ why: 'instead', missing: claude })).toEqual(['Claude 停用了，所以由 Codex 来做'])
    expect(zh({ why: 'instead', missing: { ...claude, reason: 'missing' } })).toEqual(['Claude 没接上，所以由 Codex 来做'])
    expect(whyLines(row({ why: 'instead', missing: claude }), 'en')).toEqual(['Claude is turned off, so Codex does this'])
  })
  it('没人能做、还没生效、私密的另走一家,都写出来', () => {
    expect(zh({ now: null, why: 'none', missing: claude })).toEqual(['Claude 停用了，也没有别家能做'])
    expect(zh({ id: 'opinion', now: null, why: 'none' })).toEqual(['没有别的 AI 可问'])
    expect(zh({ why: 'first', next: { ...codex, name: '自定义 AI 服务' } })).toEqual(['自动选的', 'CC 空下来会重启一下，之后换成 自定义 AI 服务'])
    expect(zh({ why: 'chosen', private: { id: 'openai', name: '自定义 AI 服务', model: 'DeepSeek' } })).toEqual(['你选的', '私密的内容只交给 自定义 AI 服务 · DeepSeek'])
  })
  it('勾在选的那个上,不在顶替的那家上', () => {
    expect(pickedId(row({}))).toBeNull()
    expect(pickedId(row({ auto: false, why: 'chosen' }))).toBe('codex')
    expect(pickedId(row({ auto: false, why: 'instead', missing: claude }))).toBe('claude')
    expect(pickedId(row({ auto: false, why: 'first', next: { id: 'openai', name: 'x', model: null } }))).toBe('openai')
    expect(pickedId(row({ auto: false, why: 'multi' }))).toBeUndefined()
  })
})
