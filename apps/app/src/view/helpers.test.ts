import { describe, expect, it } from 'vitest'
import type { CliHelperT } from '@wechat-cc/protocol/desktop-api'
import { helperJob, helpersInOrder, helpersLine, helperStatus, matterHelperRows, modelName } from './helpers'

const h = (over: Partial<CliHelperT> = {}): CliHelperT => ({ id: 'a', job: '查登录', kind: null, model: 'claude-opus-5-6', parent: null, state: 'running', startedAt: 1, updatedAt: 1, now: { text: '读 auth.ts', verb: 'read', target: 'auth.ts' }, ...over })

describe('小助手怎么说', () => {
  it('在做的说此刻那一步,停了的不说成做完', () => {
    expect(helperStatus(h(), 'zh-Hans')).toBe('Opus 5.6 · 读 auth.ts')
    expect(helperStatus(h(), 'en')).toBe('Opus 5.6 · Working on auth.ts')
    expect(helperStatus(h({ state: 'done', now: null, model: null }), 'zh-Hans')).toBe('做完了')
    expect(helperStatus(h({ state: 'stopped', now: null }), 'zh-Hans')).toBe('Opus 5.6 · 停了，没说做完')
    expect(helperJob(h({ job: '' }), 'zh-Hans')).toBe('没写是什么活')
  })
  it('总说一行;在做的排前面,其余新的在前', () => {
    const rows = [h({ id: 'old', state: 'done', startedAt: 1 }), h({ id: 'busy', startedAt: 2 }), h({ id: 'new', state: 'done', startedAt: 3 })]
    expect(helpersLine(rows, 'zh-Hans')).toBe('3 个小助手 · 1 个在做')
    expect(helpersLine([rows[0]!], 'zh-Hans')).toBe('1 个小助手 · 都停下了')
    expect(helpersInOrder(rows).map(r => r.id)).toEqual(['busy', 'new', 'old'])
  })
  it('模型名', () => {
    expect(['claude-opus-5-6', 'sonnet', 'claude-haiku-5-5-20261001', 'gpt-6.3-astra', null].map(modelName)).toEqual(['Opus 5.6', 'Sonnet', 'Haiku 5.5', 'gpt-6.3-astra', null])
  })
})

describe('CC 自己任务里的小助手', () => {
  const m = { id: 'a', job: '核对接口', model: 'claude-sonnet-5-6', state: 'running' as const, now: '读取文件', said: null, startedAt: 1, updatedAt: 2 }
  it('和终端会话那一格同一种说法;没做成的说没做成;老电脑没送这一块 ⇒ 空', () => {
    const [busy, failed] = matterHelperRows([m, { ...m, id: 'b', state: 'failed', now: null }])
    expect(helperStatus(busy!, 'zh-Hans')).toBe('Sonnet 5.6 · 读取文件')
    expect(helperStatus(busy!, 'en')).toBe('Sonnet 5.6 · Working')
    expect(helperStatus(failed!, 'zh-Hans')).toBe('Sonnet 5.6 · 没做成')
    expect(matterHelperRows(undefined)).toEqual([])
  })
})
