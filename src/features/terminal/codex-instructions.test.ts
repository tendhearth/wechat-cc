import { expect, it } from 'vitest'
import { parseTranscript } from '../../domain/cli-transcript'
import type { TerminalStepPayload } from '../../ports/terminal-steps'
import { ACTIVITY_FULL_MAX, feedActivity } from './cli-activity'

const instructions = '# AGENTS.md instructions for /work/demo\n\n<INSTRUCTIONS>\nread this\n</INSTRUCTIONS>'
const env = '<environment_context>\n  <cwd>/work/demo</cwd>\n</environment_context>'
const task = '给对话加上渐变'
const agent = [instructions, 'agents_md.instructions', 'agents_md'] as const
const environment = [env, 'environments.environment_context', 'harness'] as const
const typed = (text: string) => [text, 'user.text', 'user'] as const

function record(...parts: ReadonlyArray<readonly [string, string, string]>) {
  return { type: 'response_item', payload: { type: 'message', role: 'user',
    content: parts.map(([text]) => ({ type: 'input_text', text })),
    internal_chat_message_metadata_passthrough: {
      content_item_kinds: parts.map(([, kind]) => kind),
      content_item_metadata: parts.map(([, , type]) => ({ provenance: { type } })),
    } } }
}

function project(row: unknown) {
  const items: TerminalStepPayload[] = []
  const offsets: number[] = []
  feedActivity(JSON.stringify(row), 'codex', { last: () => null, update() {}, claim() {}, take: () => null,
    push(item, at) { items.push(item); offsets.push(at.index); return at.index } })
  return { items, offsets }
}

it('Codex 项目说明与环境进入一条能展开的动作，混排任务独立并保留稳定的索引', () => {
  const row = record(agent, environment, typed(task))
  expect(project(row)).toEqual({ items: [
    { kind: 'step', notice: 'codex_instructions', text: 'Codex 加载了项目说明', full: instructions + '\n' + env, at: null },
    { kind: 'you', text: task, at: null },
  ], offsets: [0, 1] })
  expect(parseTranscript(JSON.stringify(row), 'codex')).toEqual([{ role: 'user', text: task }])
  expect(parseTranscript(JSON.stringify(record(agent, environment)), 'codex')).toEqual([])
})

it('同一段规则由主人粘贴时保留原文；来源不明或错位的记录不折叠', () => {
  const pasted = instructions + '\n' + env
  for (const row of [record(typed(pasted)), record([pasted, 'agents_md.instructions', 'user'])]) {
    expect(project(row).items).toMatchObject([{ kind: 'you', text: pasted }])
  }
  const bad = record(agent, environment)
  bad.payload.internal_chat_message_metadata_passthrough.content_item_metadata.pop()
  expect(project(bad).items).toMatchObject([{ kind: 'you', text: pasted }])
  expect(project(record(typed(env))).items).toMatchObject([{ kind: 'you', text: env }])
})

it('折叠详情沿用打码与长度上限', () => {
  const rule = instructions.replace('read this', 'TOKEN=privateABC\n' + 'a'.repeat(ACTIVITY_FULL_MAX))
  const [notice] = project(record([rule, agent[1], agent[2]], environment)).items
  expect(notice?.full?.length).toBe(ACTIVITY_FULL_MAX)
  expect(notice?.full).toContain('TOKEN=[已打码]')
  expect(notice?.full).not.toContain('privateABC')
})

it('旧设备及精简投影没有项目说明全文，桌面展开保留并限制大小', async () => {
  const { CliActivityPage } = await import('@wechat-cc/protocol')
  const { routePhone } = await import('../../lib/phone-route-table')
  const { terminalOwnerHandlers } = await import('./phone-routes')
  const items = [
    { id: '7', kind: 'step', text: 'Codex 加载了项目说明', notice: 'codex_instructions', at: null, full: instructions },
    { id: '8', kind: 'you', text: task, at: null, codexInstructions: env + 'a'.repeat(ACTIVITY_FULL_MAX) },
    { id: '9', kind: 'you', text: instructions, at: null, codexUserAuthored: true },
  ] as const
  const actions = { activity: () => ({ ok: true, items: [...items] }) } as unknown as import('./phone-actions').CliPhoneActions
  for (const [operator, full] of [[false, true], [true, false], [true, true]] as const) {
    const url = new URL('http://local/v1/cli/activity?session_id=c&limit=4' + (full ? '&full=1' : ''))
    const response = await routePhone(terminalOwnerHandlers({ cliActions: actions }), url, new Request(url), { operator })
    const raw = await response!.json()
    const [notice, mixed] = CliActivityPage.parse(raw).items
    expect(raw.items[2]).not.toHaveProperty('codexUserAuthored')
    if (full && operator) {
      expect(notice?.full).toBe(instructions)
      expect(mixed?.codexInstructions).toHaveLength(ACTIVITY_FULL_MAX)
    } else {
      expect(raw.items[0]).not.toHaveProperty('full')
      expect(raw.items[1]).not.toHaveProperty('codexInstructions')
    }
  }
})

it('公开会话中普通 Codex 对话仍沿用工具片段过滤', () => {
  expect(parseTranscript(JSON.stringify(record(typed('任务<tool_call>不可公开</tool_call>完成'))), 'codex'))
    .toEqual([{ role: 'user', text: '任务完成' }])
})
