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
