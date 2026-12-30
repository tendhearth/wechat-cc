import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AssignmentsResponse } from '../../../packages/protocol/src/desktop-api'
import { createProviderRegistry } from '../../app/provider-registry'
import { delegatePeerFor } from '../../domain/capability-matrix'
import type { Mode, ProviderId } from '../../domain/conversation'
import { loadAgentConfig } from '../../lib/agent-config'
import type { AgentProvider } from '../../ports/agent-provider'
import type { AssignmentJobId } from '../../ports/assignments'
import { makeAssignments } from './assignments'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'assignments-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** 像家里那台:聊天走网关,默认 Codex,Claude 停用。 */
function setup(o: { config?: Record<string, unknown>; on?: ProviderId[]; mode?: Mode; spent?: ProviderId } = {}) {
  writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'codex', openaiModel: 'Qwen3.8', disabled_providers: ['claude'], ...o.config }))
  const cfg = () => loadAgentConfig(dir)
  const registry = createProviderRegistry({ cheapEvalProvider: () => cfg().cheapEvalProvider })
  const provider = (id: string) => ({ spawn: async () => { throw new Error('unused') }, cheapEval: async () => '', callTarget: () => ({ provider: id, model: `${id}-small` }) }) as unknown as AgentProvider
  for (const id of o.on ?? ['codex', 'openai', 'agy'] as ProviderId[]) registry.register(id, provider(id), { canResume: () => false })
  const disabled = new Set(cfg().disabled_providers as ProviderId[])
  const pick = (chosen?: string) => Object.fromEntries((['claude', 'codex', 'openai', 'agy'] as ProviderId[]).flatMap(p => {
    const peer = delegatePeerFor(p, { usable: id => registry.has(id), disabled, ...(chosen ? { chosen } : {}) })
    return peer ? [[p, peer]] : []
  }))
  let mode: Mode = o.mode ?? { kind: 'solo', provider: 'openai' }
  const port = makeAssignments({
    stateDir: dir,
    // 和工作台一样:选的那家没接上回默认;接着但用不了 ⇒ 没有默认,不自动换人
    tasks: () => {
      const works = (['codex', 'openai'] as ProviderId[]).filter(id => registry.has(id)), chosen = cfg().taskProvider as ProviderId | undefined
      const available = works.filter(id => id !== o.spent), want = chosen && works.includes(chosen) ? chosen : cfg().provider
      return { available, defaultProviderId: available.find(id => id === want) ?? null }
    },
    chat: { ownerChatId: () => 'wx', current: () => { throw new Error('unused') }, set: (_c, p, model) => { mode = { kind: 'solo', provider: p as ProviderId, ...(model ? { model } : {}) } } },
    boot: { registry, defaultProviderId: cfg().provider as ProviderId, delegatePeers: pick(cfg().delegatePeer), pickDelegatePeers: pick, delegateChoices: (['codex', 'claude', 'openai'] as ProviderId[]).filter(id => registry.has(id)),
      coordinator: { getMode: () => mode } as never },
  })
  const row = (id: AssignmentJobId) => port.view().find(r => r.id === id)!
  return { port, row, mode: () => mode }
}

describe('谁来做', () => {
  it('没选过:每件活报真正在做的那家,停用的说停用;形状过协议', () => {
    const { port, row } = setup()
    expect(row('chat')).toMatchObject({ auto: false, why: 'chosen', now: { id: 'openai', model: 'Qwen3.8' } })
    expect(row('tasks')).toMatchObject({ auto: true, why: 'default', now: { id: 'codex' } })
    expect(row('tasks').options.map(o => o.id)).toEqual(['codex', 'openai'])
    expect(row('scheduled')).toMatchObject({ auto: true, why: 'instead', now: { id: 'codex' }, missing: { id: 'claude', reason: 'off' } })
    expect(row('opinion')).toMatchObject({ auto: true, why: 'first', now: { id: 'codex' } })
    expect(port.view().map(r => r.automatic?.id)).toEqual(['codex', 'codex', 'codex', 'codex', 'openai'])
    expect(row('opinion').options.map(o => o.id)).toEqual(['codex'])   // 不列正在聊天的那家
    expect(row('background')).toMatchObject({ auto: true, why: 'first', now: { id: 'openai', model: 'openai-small' } })
    AssignmentsResponse.parse({ ok: true, rows: port.view() })
  })

  it('选了就用选的;选「自动」把选择删掉', async () => {
    const { port, row, mode } = setup()
    expect(await port.set('tasks', 'openai', null)).toBeNull()
    expect(row('tasks')).toMatchObject({ auto: false, why: 'chosen', now: { id: 'openai' } })
    expect(await port.set('tasks', null, null)).toBeNull()
    expect(row('tasks')).toMatchObject({ auto: true, now: { id: 'codex' } })
    expect(loadAgentConfig(dir)).not.toHaveProperty('taskProvider')

    // 后台整理交给账号连接的 Gemini:私密材料它不接,另说一家
    expect(await port.set('background', 'agy', null)).toBeNull()
    expect(row('background')).toMatchObject({ auto: false, now: { id: 'agy' }, private: { id: 'openai', model: 'openai-small' } })

    expect(await port.set('chat', 'openai', 'DeepSeek-V4')).toBeNull()
    expect(row('chat')).toMatchObject({ now: { id: 'openai', model: 'DeepSeek-V4' }, ownModel: 'DeepSeek-V4' })
    // 单独选的正好等于默认的那个,也算选了;默认那家挑了模型仍是「自动」那家
    expect(await port.set('chat', 'openai', 'Qwen3.8')).toBeNull()
    expect(row('chat').ownModel).toBe('Qwen3.8')
    expect(await port.set('chat', 'codex', 'gpt-x')).toBeNull()
    expect(row('chat')).toMatchObject({ auto: true, now: { id: 'codex', model: 'gpt-x' }, ownModel: 'gpt-x' })
    expect(await port.set('chat', null, null)).toBeNull()
    expect(mode()).toEqual({ kind: 'solo', provider: 'codex' })
    expect(row('chat')).toMatchObject({ auto: true, why: 'default' })
  })

  it('不在选项里的不收', async () => {
    const { port } = setup()
    for (const [job, id] of [['scheduled', 'openai'], ['opinion', 'openai'], ['tasks', 'agy'], ['chat', 'claude']] as const) expect(await port.set(job, id, null)).toBe('unknown_provider')
  })

  it('选过的那家后来用不了:先由别家做并说明,选择还留着', () => {
    const { row } = setup({ config: { taskProvider: 'openai', jobProvider: 'claude', cheapEvalProvider: 'agy' }, on: ['codex'], mode: { kind: 'solo', provider: 'openai' } })
    for (const id of ['chat', 'tasks'] as const) expect(row(id)).toMatchObject({ auto: false, why: 'instead', now: { id: 'codex' }, missing: { id: 'openai', reason: 'missing' } })
    expect(row('scheduled')).toMatchObject({ auto: false, why: 'instead', missing: { id: 'claude', reason: 'off' } })
    expect(row('background')).toMatchObject({ auto: false, why: 'instead', now: { id: 'codex' }, missing: { id: 'agy' } })
  })

  it('没人能做就照实说', () => {
    expect(setup({ spent: 'codex' }).row('tasks')).toMatchObject({ now: null, why: 'none', missing: { id: 'codex', reason: 'unavailable' }, options: [{ id: 'openai' }] })
    const { row } = setup({ config: { provider: 'openai' }, on: ['openai'] })
    expect(row('scheduled')).toMatchObject({ now: null, why: 'none', options: [] })
  })

  it('「问谁」要等重启:现在还是原来那家,另写之后是谁', async () => {
    const { port, row } = setup({ on: ['codex', 'openai', 'claude'], config: { disabled_providers: [], provider: 'claude' }, mode: { kind: 'solo', provider: 'claude' } })
    expect(row('opinion').now).toMatchObject({ id: 'codex' })
    expect(await port.set('opinion', 'openai', null)).toBeNull()
    expect(row('opinion')).toMatchObject({ auto: false, now: { id: 'codex' }, next: { id: 'openai' } })
  })

  it('选的那家后来成了聊天的那家:说明不问自己,选择照样能清掉;一家都问不了就说没有', async () => {
    const { port, row } = setup({ on: ['codex', 'openai', 'claude'], config: { disabled_providers: [], delegatePeer: 'codex' }, mode: { kind: 'solo', provider: 'codex' } })
    expect(row('opinion')).toMatchObject({ auto: false, why: 'instead', missing: { id: 'codex', reason: 'answering' } })
    expect(await port.set('opinion', null, null)).toBeNull()
    expect(row('opinion')).toMatchObject({ auto: true })
    expect(setup({ on: ['claude'], config: { provider: 'claude', disabled_providers: [] }, mode: { kind: 'solo', provider: 'claude' } }).row('opinion')).toMatchObject({ now: null, why: 'none', automatic: null })
  })

  it('默认的那家:换了先写下来,重启之前现在还是原来那家;停用的、没接上的不收', async () => {
    const { port } = setup({ config: { model: 'gpt-old' } })
    expect(port.base()).toMatchObject({ now: { id: 'codex', model: 'gpt-old' }, options: [{ id: 'codex' }, { id: 'openai' }, { id: 'agy' }] })
    expect(port.base()).not.toHaveProperty('next')
    for (const id of ['claude', 'cursor']) expect(await port.setDefault(id)).toBe('unknown_provider')
    expect(await port.setDefault('openai')).toBeNull()
    expect(port.base()).toMatchObject({ now: { id: 'codex' }, next: { id: 'openai', model: 'Qwen3.8' } })
    // 老配置里没写是哪家的 model 跟着原来那家走,不会算到新的那家头上
    expect(port.base().models).toEqual([
      { id: 'codex', name: expect.any(String), model: 'gpt-old', own: 'gpt-old', canClear: true },
      { id: 'openai', name: expect.any(String), model: 'Qwen3.8', own: 'Qwen3.8', canClear: false },
      { id: 'agy', name: expect.any(String), model: null, own: null, canClear: false },
    ])
    AssignmentsResponse.parse({ ok: true, rows: port.view(), base: port.base() })
  })

  it('几个 AI 一起答时照实说', () => {
    expect(setup({ mode: { kind: 'parallel', participants: ['codex', 'openai'] } as Mode }).row('chat')).toMatchObject({ auto: false, why: 'multi' })
  })
})
