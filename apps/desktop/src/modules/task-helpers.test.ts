// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { renderTaskHelpersJs } from '../../../../scripts/gen-routes'
import { patchTaskHelpers, renderTaskHelpers, taskHelpers, touchesHelper } from './task-helpers.js'

type Event = Parameters<typeof taskHelpers>[0][number]
let n = 0
const event = (activity: object) => ({ id: String(++n), taskId: 'A', kind: 'tool_call', text: '', createdAt: n, activity }) as unknown as Event
const helper = (id: string, over: object = {}) => event({ id, type: 'agent', status: 'running', label: '查登录流程', ...over })
const escape = (v: unknown) => String(v).replaceAll('<', '&lt;')

describe('任务里的小助手', () => {
  it('桌面用的和后台给手机算的是同一份', () => {
    expect(readFileSync(`${__dirname}/../generated/task-helpers.js`, 'utf8')).toBe(renderTaskHelpersJs())
  })
  it('写清活、模型、此刻在做什么;做完就说做完;在做的排前面', () => {
    const events = [
      helper('claude:task:1', { model: 'claude-opus-5-6' }), helper('claude:task:1', { model: 'claude-opus-5-6', status: 'completed', output: '结论' }),
      helper('claude:task:2', { label: '核对接口', model: 'claude-sonnet-5-6' }), event({ id: 't', type: 'read', status: 'running', label: '读取文件', parentId: 'claude:task:2' }),
    ]
    expect(taskHelpers(events)).toMatchObject([{ job: '核对接口', status: 'Sonnet 5.6 · 读取文件' }, { job: '查登录流程', status: 'Opus 5.6 · 做完了', output: '结论' }])
    expect(taskHelpers([...events, event({ id: 't', type: 'read', status: 'completed', label: '读取文件', parentId: 'claude:task:2' })])[0]!.status).toBe('Sonnet 5.6 · 正在做')
    // CC 中途断过:任务已经不在跑,就不能还说它在做
    expect(taskHelpers(events, false)[1]).toMatchObject({ job: '核对接口', running: false, status: 'Sonnet 5.6 · 停了，没说做完' })
  })
  it('同时开着几步:后开的先做完,还说得出先开的那一步', () => {
    const step = (id: string, status: string, label: string) => event({ id, type: 'read', status, label, parentId: 'claude:task:1' })
    expect(taskHelpers([helper('claude:task:1'), step('a', 'running', '读取文件'), step('b', 'running', '搜索内容'), step('b', 'completed', '搜索内容')])[0]!.status).toBe('读取文件')
  })
  it('只换那一格:展开着的照旧展开;还没有那一格就交回整页重画', () => {
    document.body.innerHTML = '<main></main>'
    const root = document.querySelector('main')!, done = helper('claude:task:1', { status: 'completed', output: '结论' })
    expect(patchTaskHelpers(root, renderTaskHelpers([done], escape))).toBe(false)
    root.innerHTML = renderTaskHelpers([done], escape)
    for (const d of root.querySelectorAll('details')) d.open = true
    expect(patchTaskHelpers(root, renderTaskHelpers([done, helper('claude:task:2', { label: '核对接口' })], escape))).toBe(true)
    expect(root.textContent).toContain('核对接口')
    expect([...root.querySelectorAll('details')].map(d => d.open)).toEqual([true, true])
  })
  it('Codex 的同一个小助手再问一轮仍是一行;派活那次操作不算小助手', () => {
    const events = [event({ id: 'spawn', type: 'agent', status: 'completed', label: '创建子助手', agentIds: ['c'] }),
      helper('codex-child:c:1', { agentIds: ['c'], status: 'completed' }), helper('codex-child:c:2', { agentIds: ['c'], status: 'interrupted' })]
    expect(taskHelpers(events)).toMatchObject([{ id: 'codex-child:c:2', status: '停了，没说做完' }])
    expect(touchesHelper([events[0]!])).toBe(false)
    expect(touchesHelper([events[1]!])).toBe(true)
  })
  it('没派过不出现;内容转义', () => {
    expect(renderTaskHelpers([event({ id: 'x', type: 'command', status: 'running', label: '运行命令' })], escape)).toBe('')
    const html = renderTaskHelpers([helper('claude:task:1', { label: '<b>活</b>', output: '<script>', status: 'completed' })], escape)
    expect(html).toContain('1 个小助手 · 都停下了')
    expect(html).not.toMatch(/<b>活|<script>/)
  })
})
