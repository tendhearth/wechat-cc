import { makeCanUseTool } from './permission-relay'
import { describe, it, expect, vi } from 'vitest'
import { createClaudeAgentProvider, makeWorkbenchClaudeCanUseTool, tierProfileToClaudeSdkOpts } from './claude-agent-provider'
import type { AgentEvent } from '../../../ports/agent-provider'
import { TIER_PROFILES } from '../../../domain/user-tier'
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, unlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeRunPermissions } from '../../workbench/permissions'

// Helper: drain an async iterable into an array for assertion.
async function drain(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = []
  for await (const ev of events) out.push(ev)
  return out
}

// We monkeypatch @anthropic-ai/claude-agent-sdk's `query` so the test
// doesn't actually spawn `claude`. The harness controls the message
// stream the provider sees and asserts that dispatch() yields events
// in the correct sequence.

vi.mock('@anthropic-ai/claude-agent-sdk', () => {
  const sentMessages: unknown[] = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let yieldFn: ((msg: any) => void) | null = null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let endFn: (() => void) | null = null
  let interruptCount = 0
  let interruptFailureMode: 'none' | 'throw' | 'reject' = 'none'

  function makeStream() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const buffer: any[] = []
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resolvers: ((v: IteratorResult<any>) => void)[] = []
    let closed = false
    yieldFn = (msg) => {
      const r = resolvers.shift()
      if (r) r({ value: msg, done: false })
      else buffer.push(msg)
    }
    endFn = () => {
      closed = true
      const r = resolvers.shift()
      if (r) r({ value: undefined, done: true })
    }
    // Return an object that both implements AsyncIterable AND carries an
    // `interrupt` method — mirrors the shape of @anthropic-ai/claude-agent-sdk's
    // `query()` return value (Query is a Promise + AsyncIterable with helpers).
    return {
      supportedModels: async()=>[{value:'native-a',displayName:'Native A',description:'Native',supportsEffort:true,supportedEffortLevels:['low','max'],supportsAdaptiveThinking:true}],
      close() { endFn?.() },
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (buffer.length > 0) return Promise.resolve({ value: buffer.shift(), done: false })
            if (closed) return Promise.resolve({ value: undefined, done: true })
            return new Promise<IteratorResult<unknown>>(res => resolvers.push(res))
          },
        }
      },
      interrupt() {
        interruptCount++
        if (interruptFailureMode === 'throw') {
          throw new Error('ProcessTransport is not ready for writing')
        }
        if (interruptFailureMode === 'reject') {
          return Promise.reject(new Error('ProcessTransport is not ready for writing'))
        }
      },
    }
  }

  let lastQueryOptions: unknown = undefined
  return {
    query: ({ prompt, options }: { prompt: AsyncIterable<unknown> | string; options?: unknown }) => {
      lastQueryOptions = options
      // cheapEval passes prompt as a string, not an iterable; only iterate
      // when it actually has Symbol.asyncIterator.
      if (typeof prompt !== 'string' && (prompt as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator]) {
        ;(async () => {
          for await (const m of prompt as AsyncIterable<unknown>) sentMessages.push(m)
        })()
      }
      return makeStream()
    },
    __test_yield: (msg: unknown) => yieldFn?.(msg),
    __test_end: () => endFn?.(),
    __test_last_options: () => lastQueryOptions,
    __test_sent: () => sentMessages,
    __test_interrupt_count: () => interruptCount,
    __test_reset_interrupt: () => { interruptCount = 0; interruptFailureMode = 'none' },
    __test_set_interrupt_failure: (mode: 'none' | 'throw' | 'reject') => { interruptFailureMode = mode },
  }
})

import * as sdk from '@anthropic-ai/claude-agent-sdk'

const emitSdk = (message: unknown) => (sdk as unknown as { __test_yield: (message: unknown) => void }).__test_yield(message)
const finishSdkTurn = () => emitSdk({ type: 'result', subtype: 'success', session_id: 'timeline-session', num_turns: 1, duration_ms: 1 })

describe('Claude native execution choice',()=>{
  const project={alias:'task',path:'/tmp'}
  const context={tierProfile:TIER_PROFILES.trusted,permissionMode:'strict' as const,chatId:'task'}
  const options=()=> (sdk as unknown as {__test_last_options:()=>any}).__test_last_options()
  it.each(['init', 'result'])('leaves the default to the SDK and reports the real model from %s', async source => {
    const reportExecution = vi.fn()
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn(project, { ...context, reportExecution })
    try {
      expect(options()).not.toHaveProperty('model')
      expect(reportExecution).not.toHaveBeenCalled()
      const run = drain(session.dispatch('offline'))
      emitSdk({ type: 'system', subtype: 'init', session_id: 's', ...(source === 'init' ? { model: 'cli-selected' } : {}) })
      emitSdk({ type: 'result', subtype: 'success', result: 'done', session_id: 's', ...(source === 'result' ? { modelUsage: { 'cli-selected': { contextWindow: 200000 } } } : {}) })
      await run
      expect(reportExecution).toHaveBeenCalledExactlyOnceWith({ model: 'cli-selected', sessionId: 's', source: 'native_message' })
    } finally { await session.close() }
  })
  it('opens a chat with the pinned model', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({ model: 'default-model' }) })
    const session = await provider.spawn(project, { ...context, model: 'pinned-model' })
    try {
      expect(options().model).toBe('pinned-model')
      expect(session.callTarget?.()?.model).toBe('pinned-model')
    } finally { await session.close() }
  })
  it('oneoff disables cwd-based native auto memory while retaining project hard rules',async()=>{
    const provider=createClaudeAgentProvider({sdkOptionsForProject:()=>({settingSources:['project','local'],settings:{autoMemoryEnabled:true}})})
    const session=await provider.spawn(project,{...context,ephemeral:true,oneoff:true})
    expect(options().settings.autoMemoryEnabled).toBe(false)
    expect(options().settingSources).toEqual(['project','local'])
    expect(options().persistSession).toBe(false)
    await session.close()
  })
  it('discovers a bounded native catalog without prompt, tool, hook or session persistence',async()=>{
    const abortController=new AbortController()
    const provider=createClaudeAgentProvider({sdkOptionsForProject:()=>({abortController,mcpServers:{user:{command:'must-not-start'}},hooks:{},model:'cc-fallback'})})
    expect(typeof provider.modelCatalog).toBe('function')
    expect(await provider.modelCatalog!(project)).toEqual({source:'native',models:[{id:'native-a',displayName:'Native A',description:'Native',reasoningEfforts:['low','max']}]})
    expect(options()).toMatchObject({tools:[],mcpServers:{},strictMcpConfig:true,persistSession:false,hooks:{},plugins:[],settings:{disableAllHooks:true}})
    expect(options().abortController.signal.aborted).toBe(true)
    expect(abortController.signal.aborted).toBe(true)
  })
  it.each(['provider','native'] as const)('omits global fallback on opted-in %s auto resume',async(defaults)=>{
    const provider=createClaudeAgentProvider({sdkOptionsForProject:()=>({model:'cc-fallback',effort:'high',thinking:{type:'disabled'}})})
    const session=await provider.spawn(project,{...context,resumeSessionId:'existing',execution:{defaults,model:null,reasoningEffort:null}})
    expect(options()).not.toHaveProperty('model'); expect(options()).not.toHaveProperty('effort')
    expect(options()).not.toHaveProperty('thinking')
    expect(options().resume).toBe('existing'); await session.close()
  })
  it('maps explicit model and effort while preserving strict options and reports native response models',async()=>{
    const reportExecution=vi.fn()
    const provider=createClaudeAgentProvider({sdkOptionsForProject:()=>({model:'cc-fallback',permissionMode:'default',allowDangerouslySkipPermissions:false})})
    const session=await provider.spawn(project,{...context,execution:{defaults:'provider',model:'native-a',reasoningEffort:'max'},reportExecution})
    expect(options()).toMatchObject({model:'native-a',effort:'max',permissionMode:'default',allowDangerouslySkipPermissions:false})
    expect(reportExecution).not.toHaveBeenCalled()
    const run=drain(session.dispatch('hello'))
    emitSdk({type:'system',subtype:'init',session_id:'native-session',model:'native-resolved'})
    emitSdk({type:'assistant',parent_tool_use_id:'child',message:{model:'child-model',content:[]}})
    emitSdk({type:'assistant',parent_tool_use_id:null,message:{model:'fallback-native',content:[{type:'text',text:'Done'}]}})
    finishSdkTurn(); await run; await session.close()
    expect(reportExecution.mock.calls.map(call=>call[0])).toEqual([{model:'native-resolved',sessionId:'native-session',source:'native_message'},{model:'fallback-native',sessionId:'native-session',source:'native_message'}])
  })
  it('rejects unknown explicit models and model-specific effort before dispatch',async()=>{
    for(const [model,reasoningEffort] of [['unknown',null],['native-a','medium']]){
      const abortController=new AbortController()
      const provider=createClaudeAgentProvider({sdkOptionsForProject:()=>({abortController})})
      await expect(provider.spawn(project,{...context,execution:{defaults:'native',model:model!,reasoningEffort:reasoningEffort??null}})).rejects.toThrow(/execution_(model|effort)_unsupported/)
      expect(abortController.signal.aborted).toBe(true)
    }
  })
})

describe('claude-agent-provider', () => {
  it('supports image-only messages without an empty native text block', async () => {
    const session = await createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) }).spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })
    const sent = () => (sdk as unknown as { __test_sent: () => any[] }).__test_sent()
    try {
      const before = sent().length, done = drain(session.dispatch('', [{ name: 'image.png', mime: 'image/png', path: '/not-read.png', sha256: 'a'.repeat(64), data: 'UE5H' }]))
      await expect.poll(() => sent().length).toBe(before + 1)
      expect(sent().at(-1).message.content).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'UE5H' } }])
      finishSdkTurn(); await done
    } finally { await session.close() }
  })
  it('appends direct image content and safe ordinary-file metadata to successive native user messages', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })
    const sent = () => (sdk as unknown as { __test_sent: () => any[] }).__test_sent()
    const file = { name: 'data\n"quoted".csv', mime: 'text/csv', path: '/task/data.csv', sha256: 'b'.repeat(64) }
    try {
      for (let i = 0; i < 2; i++) {
        const before = sent().length
        const done = drain(session.dispatch('inspect', [{ name: 'image.png', mime: 'image/png', path: '/not-read.png', sha256: 'a'.repeat(64), data: 'UE5H' }, file]))
        await expect.poll(() => sent().length).toBe(before + 1)
        const content = sent().at(-1).message.content
        expect(content[0]).toEqual({ type: 'text', text: 'inspect' })
        expect(content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'UE5H' } })
        expect(content[2].text).toContain(JSON.stringify(file))
        finishSdkTurn(); await done
      }
    } finally { await session.close() }
  })
  it('sends a direct PDF document block when resuming the specified native session', async () => {
    const session = await createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) }).spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test', resumeSessionId: 'native-existing' })
    const sent = () => (sdk as unknown as { __test_sent: () => any[] }).__test_sent()
    try {
      const before = sent().length, done = drain(session.dispatch('review', [{ name: 'report.pdf', mime: 'application/pdf', path: '/not-read.pdf', sha256: 'a'.repeat(64), data: 'UERG' }]))
      await expect.poll(() => sent().length).toBe(before + 1)
      expect(sent().at(-1).message.content[1]).toEqual({ type: 'document', title: 'report.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'UERG' } })
      expect((sdk as unknown as { __test_last_options: () => unknown }).__test_last_options()).toMatchObject({ resume: 'native-existing' })
      finishSdkTurn(); await done
    } finally { await session.close() }
  })
  it.each(['image/png', 'application/pdf'])('rejects missing %s bytes without occupying the session dispatch queue', async mime => {
    const session = await createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) }).spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })
    try {
      expect(() => session.dispatch('inspect', [{ name: 'missing', mime, path: '/missing', sha256: 'a'.repeat(64) }])).toThrow('attachment_data_missing')
      const done = drain(session.dispatch('still works')); finishSdkTurn(); await done
    } finally { await session.close() }
  })
  // 回复交付第 5 步:result.result 只在成功轮作为 finalText 带出来(只用于核对);子 agent 的文字不发 text。
  it('result carries finalText only on a clean turn; subagent text is never a text event', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })
    const p1 = drain(session.dispatch('one'))
    emitSdk({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: {} }] } })
    emitSdk({ type: 'assistant', parent_tool_use_id: 'task-1', message: { content: [{ type: 'text', text: 'SUBAGENT_NOTES' }, { type: 'tool_use', id: 'g1', name: 'Grep', input: {} }] } })
    emitSdk({ type: 'assistant', message: { content: [{ type: 'text', text: 'Final answer' }] } })
    emitSdk({ type: 'result', subtype: 'success', session_id: 's', num_turns: 2, duration_ms: 1, is_error: false, result: 'Final answer' })
    const e1 = await p1
    expect(JSON.stringify(e1)).not.toContain('SUBAGENT_NOTES')
    expect(e1.filter(e => e.kind === 'text')).toEqual([{ kind: 'text', text: 'Final answer' }])
    expect(e1[e1.length - 1]).toMatchObject({ kind: 'result', finalText: 'Final answer' })
    // is_error 的 result:result.result 是错误原文 —— 不带 finalText,补一个带码的 error。
    const p2 = drain(session.dispatch('two'))
    emitSdk({ type: 'result', subtype: 'success', session_id: 's', num_turns: 1, duration_ms: 1, is_error: true, result: 'API Error: 500 boom' })
    const e2 = await p2
    expect(e2.find(e => e.kind === 'error')).toMatchObject({ code: 'provider_error' })
    expect(e2[e2.length - 1]).not.toHaveProperty('finalText')
    await session.close()
  })

  // 回复交付第 5 步(2026-10-03):以前这里钉的是「先发 tool_call、再发拼起来的文字」(BeforeAfter)—— 那正是
  // spec §4.2 要修的顺序:开场「Before」被算进工具之后的段。现在按块的顺序发,工具前后各是一段。
  it('emits chat events in block order (text before a tool_use is its own segment) and ignores tool-result lifecycle', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })
    const eventsPromise = drain(session.dispatch('inspect'))
    emitSdk({ type: 'assistant', uuid: 'message-chat', message: { content: [
      { type: 'text', text: 'Before' }, { type: 'tool_use', id: 'read-1', name: 'Read', input: {} }, { type: 'text', text: 'After' },
    ] } })
    emitSdk({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read-1', content: 'done' }] } })
    finishSdkTurn()
    expect((await eventsPromise).slice(0, -1)).toEqual([{ kind: 'text', text: 'Before' }, { kind: 'tool_call', tool: 'Read' }, { kind: 'text', text: 'After' }])
    await session.close()
  })

  // 一起做的时间线(itemId / activity / 工具结果)只在常驻会话那一边有,测试在 claude-workbench-runtime.test.ts;
  // 对话侧原来那份按 workbenchTimeline 开的抄本已删(B1b,生产里只有和 workbenchLifecycle 一起传过)。
  it('workbenchTimeline without workbenchLifecycle is plain chat: no itemId, no activity, tool results ignored', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test', workbenchTimeline: true })
    expect(session.workbenchRuntime).toBeUndefined()
    const eventsPromise = drain(session.dispatch('inspect'))
    emitSdk({ type: 'assistant', uuid: 'message-1', message: { content: [{ type: 'text', text: 'Before' }, { type: 'tool_use', id: 'read-1', name: 'Read', input: {} }] } })
    emitSdk({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read-1', content: 'done' }] } })
    finishSdkTurn()
    expect((await eventsPromise).slice(0, -1)).toEqual([{ kind: 'text', text: 'Before' }, { kind: 'tool_call', tool: 'Read' }])
    await session.close()
  })

  it('routes AskUserQuestion through structured input before permission classification', async () => {
    const requestPermission = vi.fn(async () => true)
    const requestUserInput = vi.fn(async () => ({ 'question-tool:0': ['PDF', 'Word'], 'question-tool:1': ['Custom note'] }))
    const signal = new AbortController().signal
    const input = { questions: [
      { header: 'Formats', question: 'Which formats?', options: [{ label: 'PDF', description: 'Fixed' }, { label: 'Word', description: 'Editable' }], multiSelect: true },
      { header: 'Note', question: 'Which note?', options: [{ label: 'Brief', description: 'Short' }, { label: 'Full', description: 'Long' }], multiSelect: false },
    ], metadata: { source: 'review' } }
    const gate = makeWorkbenchClaudeCanUseTool(requestPermission, requestUserInput, [], null)
    await expect(gate('AskUserQuestion', input, { signal, toolUseID: 'question-tool' })).resolves.toEqual({ behavior: 'allow', updatedInput: { ...input, answers: { 'Which formats?': 'PDF, Word', 'Which note?': 'Custom note' } } })
    expect(requestUserInput).toHaveBeenCalledWith({ questions: [
      { id: 'question-tool:0', header: 'Formats', question: 'Which formats?', options: input.questions[0]!.options, multiSelect: true, allowOther: true },
      { id: 'question-tool:1', header: 'Note', question: 'Which note?', options: input.questions[1]!.options, multiSelect: false, allowOther: true },
    ] }, signal)
    expect(requestPermission).not.toHaveBeenCalled()
  })

  it.each(['missing', 'declined', 'failed', 'invalid-answer', 'aborted'])('denies unanswered Claude questions on %s', async reason => {
    const controller = new AbortController()
    const input = { questions: [{ header: 'Format', question: 'Which format?', options: [{ label: 'PDF', description: 'Fixed' }, { label: 'Word', description: 'Editable' }], multiSelect: false }] }
    const requestUserInput = reason === 'missing' ? undefined : async (): Promise<Record<string, string[]> | null> => {
      if (reason === 'failed') throw new Error('UI gone')
      if (reason === 'aborted') controller.abort()
      if (reason === 'invalid-answer') return { unknown: ['PDF'] }
      return reason === 'declined' ? null : { 'question-tool:0': ['PDF'] }
    }
    const gate = makeWorkbenchClaudeCanUseTool(undefined, requestUserInput, [], null)
    await expect(gate('AskUserQuestion', input, { signal: controller.signal, toolUseID: 'question-tool' })).resolves.toMatchObject({ behavior: 'deny' })
  })

  it('rejects duplicate Claude question text because native answers are keyed by question text', async () => {
    const requestUserInput = vi.fn(async () => ({ 'question-tool:0': ['PDF'], 'question-tool:1': ['Word'] }))
    const q = { header: 'Format', question: 'Which format?', options: [{ label: 'PDF', description: 'Fixed' }, { label: 'Word', description: 'Editable' }], multiSelect: false }
    const gate = makeWorkbenchClaudeCanUseTool(undefined, requestUserInput, [], null)
    await expect(gate('AskUserQuestion', { questions: [q, q] }, { signal: new AbortController().signal, toolUseID: 'question-tool' })).resolves.toMatchObject({ behavior: 'deny' })
    expect(requestUserInput).not.toHaveBeenCalled()
  })

  it('forwards spawnOpts.appendInstructions to sdkOptionsForProject (unified prompt seam)', async () => {
    const seen: unknown[] = []
    const provider = createClaudeAgentProvider({
      sdkOptionsForProject: (...args: unknown[]) => { seen.push(args); return {} },
    })
    await provider.spawn({ alias: 'foo', path: '/tmp' }, {
      tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test',
      mcpEnv: { WECHAT_SESSION_TIER: 'admin' },
      appendInstructions: 'SELF-HEAL-PROMPT',
    })
    // The final context lets a task-only options builder consume its local
    // permission callback without changing ordinary chat builders.
    expect(seen[0]).toEqual([
      'foo', '/tmp', TIER_PROFILES.admin, '_test',
      { WECHAT_SESSION_TIER: 'admin' }, 'SELF-HEAL-PROMPT',
      expect.objectContaining({ chatId: '_test', appendInstructions: 'SELF-HEAL-PROMPT' }),
    ])
  })

  it('builds a task-only gate that preserves trusted solo strict policy and SDK abort', async () => {
    const signal = new AbortController().signal
    const requestPermission = vi.fn(async () => true)
    const gate = makeWorkbenchClaudeCanUseTool(requestPermission, undefined, [], null)

    await expect(gate('Read', { file_path: '/tmp/report.md' }, { signal } as never)).resolves.toEqual({ behavior: 'allow' })
    await expect(gate('Bash', { command: 'rm -rf build' }, { signal, title: 'Remove build output' } as never)).resolves.toEqual({ behavior: 'allow' })
    expect(requestPermission).toHaveBeenCalledWith({ tool: 'Bash', description: 'Remove build output\ncommand=rm -rf build', command: 'rm -rf build', display: { body: { kind: 'command', command: 'rm -rf build' }, note: 'Remove build output' }, onDenied: expect.any(Function) }, signal)
  })

  it('denies task MCP tools and relay requests without an active callback', async () => {
    const signal = new AbortController().signal
    const gate = makeWorkbenchClaudeCanUseTool(undefined, undefined, [], null)
    await expect(gate('mcp__wechat__reply', {}, { signal } as never)).resolves.toMatchObject({ behavior: 'deny' })
    await expect(gate('Bash', { command: 'git reset --hard HEAD' }, { signal } as never)).resolves.toMatchObject({ behavior: 'deny' })
  })

  it('asks the owning task before using an admitted native MCP and redacts credential fields', async () => {
    const permission = vi.fn(async (_request: {tool:string;description:string}, _signal?: AbortSignal) => true), signal = new AbortController().signal
    const gate = makeWorkbenchClaudeCanUseTool(permission, undefined, ['my_catalog'], null)
    await expect(gate('mcp__my_catalog__lookup', { query:'item', api_key:'never-store', url:'https://user:url-secret@example.test/?token=query-secret', headers:[{name:'Authorization',value:'Bearer header-secret'}] }, { signal } as never)).resolves.toMatchObject({ behavior:'allow' })
    expect(permission).toHaveBeenCalledOnce()
    expect(permission.mock.calls[0]?.[0]).toMatchObject({ tool:'mcp__my_catalog__lookup', description:expect.stringContaining('item') })
    expect(JSON.stringify(permission.mock.calls)).not.toContain('never-store')
    for (const value of ['url-secret','query-secret','header-secret']) expect(JSON.stringify(permission.mock.calls)).not.toContain(value)
    for (const tool of ['mcp__my_catalog_other__lookup','mcp__wechat__reply','mcp__delegate__run']) {
      await expect(gate(tool, {}, { signal } as never)).resolves.toMatchObject({ behavior:'deny' })
    }
    expect(permission).toHaveBeenCalledOnce()
  })

  it('denies admitted MCP when approval is missing, refused, failed or cancelled', async () => {
    for (const result of ['missing','refused','failed','cancelled']) {
      const controller = new AbortController()
      const permission = result === 'missing' ? undefined : async () => {
        if (result === 'failed') throw Error('closed')
        if (result === 'cancelled') controller.abort()
        return result !== 'refused'
      }
      const gate = makeWorkbenchClaudeCanUseTool(permission, undefined, ['catalog'], null)
      await expect(gate('mcp__catalog__lookup', { query:'item' }, { signal:controller.signal } as never)).resolves.toMatchObject({ behavior:'deny' })
    }
  })

  it('fails closed when the full destructive input cannot fit in the bounded permission detail', async () => {
    const signal = new AbortController().signal
    const requestPermission = vi.fn(async () => false)
    const gate = makeWorkbenchClaudeCanUseTool(requestPermission, undefined, [], null)
    await expect(gate('Bash', { command: `rm -rf ${'secret'.repeat(4000)}`, ignored: 'x'.repeat(1000) }, { signal } as never)).resolves.toMatchObject({ behavior: 'deny' })
    expect(requestPermission).not.toHaveBeenCalled()
  })

  it('denies an already-aborted tool call before any policy branch can allow it', async () => {
    const controller=new AbortController(); controller.abort()
    const requestPermission=vi.fn(async()=>true)
    const gate=makeWorkbenchClaudeCanUseTool(requestPermission, undefined, [], null)
    await expect(gate('Read',{file_path:'/tmp/report.md'},{signal:controller.signal} as never)).resolves.toMatchObject({behavior:'deny'})
    expect(requestPermission).not.toHaveBeenCalled()
  })

  it('denies an allow-policy tool when the SDK has already aborted', async () => {
    const controller = new AbortController()
    const gate = makeWorkbenchClaudeCanUseTool(vi.fn(async () => true), undefined, [], null)
    controller.abort()
    const decision = gate('Read', { file_path: '/tmp/report.md' }, { signal: controller.signal } as never)
    await expect(decision).resolves.toMatchObject({ behavior: 'deny' })
  })

  it('denies an approved relay when the SDK aborts before the approval continuation', async () => {
    const controller = new AbortController()
    let approve!: (allowed: boolean) => void
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const requestPermission = vi.fn(() => {
      markStarted()
      return new Promise<boolean>(resolve => { approve = resolve })
    })
    const gate = makeWorkbenchClaudeCanUseTool(requestPermission, undefined, [], null)
    const decision = gate('Bash', { command: 'rm -rf build' }, { signal: controller.signal } as never)
    await started
    approve(true)
    controller.abort()
    await expect(decision).resolves.toMatchObject({ behavior: 'deny' })
  })

  it('R2: the one-shot request carries the complete command and the SDK receives one allow', async () => {
    const command = `echo ${'x'.repeat(2500)}; rm -rf build`, requestPermission = vi.fn(async () => true)
    const gate = makeWorkbenchClaudeCanUseTool(requestPermission, undefined, [], null)
    await expect(gate('Bash', { command }, { signal: new AbortController().signal } as never)).resolves.toMatchObject({ behavior: 'allow' })
    expect(requestPermission).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command }), expect.any(AbortSignal))
  })

  it.each([false, true].flatMap(truncated => ['replace', 'symlink'].map(change => ({ truncated, change }))))('P1-4: honors one-shot invocation approval at the SDK continuation barrier ($change, longCommand=$truncated)', async ({ change, truncated }) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cc-claude-script-barrier-')))
    const permissions = makeRunPermissions({ taskId: 'task', root, provider: 'claude' })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    writeFileSync(join(root, 'check.sh'), 'echo reviewed\n')
    try {
      const gate = makeWorkbenchClaudeCanUseTool(async (request, signal) => {
        const allowed = await permissions.request({ ...request, cwd: root }, signal)
        await barrier // approval returned; SDK has not received its decision yet
        return allowed
      }, undefined, [], null)
      const command = truncated ? `echo ${'x'.repeat(1995)}; bash check.sh rm -rf build` : 'bash check.sh rm -rf build'
      const result = gate('Bash', { command }, { signal: new AbortController().signal } as never)
      const card = permissions.pending()[0]!
      if (!truncated) expect(card.scripts?.[0]?.content).toBe('echo reviewed\n')
      expect(card.description).toContain('预览是批准时的快照，运行以当时内容为准')
      expect(card.canAllowTask).not.toBe(true)
      expect(permissions.resolve(card.id, 'allow')).toBe(true)
      if (change === 'replace') writeFileSync(join(root, 'check.sh'), 'echo replaced\n')
      else { writeFileSync(join(root, 'other.sh'), 'echo replacement\n'); unlinkSync(join(root, 'check.sh')); symlinkSync('other.sh', join(root, 'check.sh')) }
      release()
      await expect(result).resolves.toMatchObject({ behavior: 'allow' })
      expect(permissions.resolve(card.id, 'allow')).toBe(false)
    } finally { release(); permissions.rejectAll(); rmSync(root, { recursive: true, force: true }) }
  })

  it('yields init then text then result for a simple turn', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    const eventsPromise = drain(session.dispatch('hi'))

    // Give the background task a tick to start consuming
    await new Promise(r => setTimeout(r, 0))

    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'system', subtype: 'init', session_id: 's1',
    })
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] },
    })
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'success', session_id: 's1', num_turns: 1, duration_ms: 100,
    })

    const events = await eventsPromise
    expect(events).toEqual([
      { kind: 'init', sessionId: 's1' },
      { kind: 'text', text: 'hello' },
      { kind: 'result', sessionId: 's1', numTurns: 1, durationMs: 100 },
    ])
    await session.close()
  })

  it('yields tool_call for `mcp__wechat__reply` with `{server:"wechat", tool:"reply"}`', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    const eventsPromise = drain(session.dispatch('reply please'))

    await new Promise(r => setTimeout(r, 0))

    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'assistant',
      message: { content: [
        { type: 'text', text: 'thinking aloud' },
        { type: 'tool_use', name: 'mcp__wechat__reply', input: { chat_id: 'c', text: 'hi back' } },
      ] },
    })
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'success', session_id: 's2', num_turns: 1, duration_ms: 50,
    })

    const events = await eventsPromise
    const toolCall = events.find(e => e.kind === 'tool_call')
    expect(toolCall).toBeDefined()
    expect(toolCall).toEqual({ kind: 'tool_call', server: 'wechat', tool: 'reply' })
    await session.close()
  })

  it('yields tool_call for built-in tools without server prefix', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    const eventsPromise = drain(session.dispatch('read a file'))

    await new Promise(r => setTimeout(r, 0))

    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'assistant',
      message: { content: [
        { type: 'tool_use', name: 'Read', input: { file_path: '/img.jpg' } },
      ] },
    })
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'success', session_id: 's3', num_turns: 1, duration_ms: 0,
    })

    const events = await eventsPromise
    const toolCall = events.find(e => e.kind === 'tool_call')
    expect(toolCall).toBeDefined()
    expect((toolCall as { server?: string }).server).toBeUndefined()
    expect((toolCall as { tool: string }).tool).toBe('Read')
    await session.close()
  })

  it('yields error event for non-success result subtype', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    const eventsPromise = drain(session.dispatch('hi'))

    await new Promise(r => setTimeout(r, 0))

    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'error', result: 'tool execution failed', session_id: 's4', num_turns: 1, duration_ms: 0,
    })

    const events = await eventsPromise
    expect(events.some(e => e.kind === 'error')).toBe(true)
    const errorEvent = events.find(e => e.kind === 'error')
    expect((errorEvent as { message: string }).message).toContain('error')
    // result event should still come after error event
    expect(events.some(e => e.kind === 'result')).toBe(true)
    await session.close()
  })

  it('translates "Please run /login" assistant text into an auth_failed error event (not a normal text reply)', async () => {
    // When claude is unauthenticated, its binary streams the literal text
    // "Not logged in · Please run /login" as an assistant message. Without
    // interception that string leaks to the user as if it were a real reply.
    // The provider must intercept it and surface a structured error so the
    // coordinator can suppress the fallback path.
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    const eventsPromise = drain(session.dispatch('hi'))

    await new Promise(r => setTimeout(r, 0))

    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] },
    })
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'success', session_id: 's-auth', num_turns: 1, duration_ms: 0,
    })

    const events = await eventsPromise
    // The auth-fail text MUST NOT pass through as a normal text event.
    expect(events.find(e => e.kind === 'text')).toBeUndefined()
    // It must be surfaced as a structured error with a specific code.
    const errorEvent = events.find(e => e.kind === 'error')
    expect(errorEvent).toBeDefined()
    expect((errorEvent as { code?: string }).code).toBe('auth_failed')
    // Result event still arrives last so the iterator closes cleanly.
    expect(events[events.length - 1]?.kind).toBe('result')
    await session.close()
  })

  it('routes a "Not logged in" assistant chunk to auth_failed even when "/login" arrives separately', async () => {
    // The SDK is free to split the auth-fail sentinel across multiple
    // assistant messages — observed shape from the claude binary's string
    // table is two distinct strings, "Not logged in" and "Please run /login".
    // The provider must catch the first chunk; otherwise that chunk flows to
    // the user as a normal reply before the second one trips the error path.
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    const eventsPromise = drain(session.dispatch('hi'))
    await new Promise(r => setTimeout(r, 0))

    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Not logged in' }] },
    })
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'success', session_id: 's-auth-split', num_turns: 1, duration_ms: 0,
    })

    const events = await eventsPromise
    expect(events.find(e => e.kind === 'text')).toBeUndefined()
    const errorEvent = events.find(e => e.kind === 'error')
    expect(errorEvent).toBeDefined()
    expect((errorEvent as { code?: string }).code).toBe('auth_failed')
    await session.close()
  })

  it('returns an empty iterable after close()', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })
    await session.close()
    const events = await drain(session.dispatch('after close'))
    expect(events).toEqual([])
  })

  it('throws if dispatch is called while a previous dispatch is in flight', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    // Start first dispatch — do NOT drain it yet (keep it in-flight)
    const first = session.dispatch('a')
    // Start consuming the iterator to set the active queue
    const firstIterator = first[Symbol.asyncIterator]()
    // Kick off the iterator — don't await so it's in-flight
    const firstNextPromise = firstIterator.next()

    await new Promise(r => setTimeout(r, 0))

    // Second dispatch while first is in flight should throw
    expect(() => session.dispatch('b')).toThrow(/in flight/)

    // Finish first dispatch cleanly
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'success', session_id: 's5', num_turns: 1, duration_ms: 0,
    })

    await firstNextPromise
    // Drain the rest
    for await (const _ of { [Symbol.asyncIterator]: () => firstIterator }) { /* drain */ }
    await session.close()
  })

  it('cancel() calls SDK interrupt without closing the session', async () => {
    ;(sdk as unknown as { __test_reset_interrupt: () => void }).__test_reset_interrupt()
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    // Start a dispatch and leave it in-flight.
    const eventsPromise = drain(session.dispatch('first'))
    await new Promise(r => setTimeout(r, 0))

    // Cancel mid-stream — should hit SDK.interrupt exactly once.
    await session.cancel?.()
    expect((sdk as unknown as { __test_interrupt_count: () => number }).__test_interrupt_count()).toBe(1)

    // The dispatch iterator stays open until the SDK emits a final event;
    // in production the SDK responds to interrupt with a result message.
    // Simulate that here so the iterator winds down.
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'success', session_id: 's-cancel', num_turns: 1, duration_ms: 5,
    })
    await eventsPromise

    // Session is NOT closed — a second dispatch still works.
    const eventsPromise2 = drain(session.dispatch('second'))
    await new Promise(r => setTimeout(r, 0))
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'assistant', message: { content: [{ type: 'text', text: 'still alive' }] },
    })
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'success', session_id: 's-cancel', num_turns: 2, duration_ms: 5,
    })
    const events2 = await eventsPromise2
    expect(events2.some(e => e.kind === 'text' && e.text === 'still alive')).toBe(true)

    await session.close()
  })

  it('real permission relay resets denied tools on each dispatch and ends pending cards on cancel', async () => {
    const cards = new Set<string>()
    let asks = 0, pending = false, answer!: (v: 'allow') => void
    const gate = makeCanUseTool({
      askUser: async (_to, _prompt, hash) => { asks++; if (!pending) return 'deny'; cards.add(hash); return new Promise<'allow'>(r => { answer = r }) },
      revoke: hash => { cards.delete(hash) }, initiatingChatId: () => 'owner', adminChatId: () => 'owner', resolveTier: () => 'admin', log: () => {}, mode: () => 'solo', provider: 'claude', permissionMode: 'strict',
    })
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({ canUseTool: gate }) })
    const session = await provider.spawn({ alias: 'offline', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: 'owner' })
    const invoke = (id: string) => gate('mcp__wechat__matter_handoff', {}, { signal: new AbortController().signal, toolUseID: id } as any)
    const finish = () => (sdk as unknown as { __test_yield(m: unknown): void }).__test_yield({ type: 'result', subtype: 'success', session_id: 'offline', num_turns: 1, duration_ms: 0 })
    let work = drain(session.dispatch('first'))
    try {
      expect((await invoke('first')).behavior).toBe('deny')
      expect((await invoke('repeat')).behavior).toBe('deny')
      expect(asks).toBe(1)
      finish(); await work
      work = drain(session.dispatch('second'))
      pending = true
      let settled = false
      const permission = invoke('second').then(r => { settled = true; return r })
      await expect.poll(() => cards.size).toBe(1)
      expect(asks).toBe(2)
      await session.cancel!()
      await expect.poll(() => settled, { timeout: 200 }).toBe(true)
      expect((await permission).behavior).toBe('deny')
      expect(cards.size).toBe(0)
      answer('allow')
      finish(); await work
    } finally { answer?.('allow'); await session.close(); await work }
  })

  it('close() survives a dead SDK ProcessTransport (sync throw)', async () => {
    // Regression: 2026-05-28 PDT — daemon crashed twice with exit 1.
    // sweepIdle → release → close → SDK.interrupt() threw "ProcessTransport
    // is not ready for writing" because the claude subprocess had already
    // exited. The throw was inside a fire-and-forget call, so Bun killed
    // the daemon on unhandled rejection. close() must absorb this.
    ;(sdk as unknown as { __test_reset_interrupt: () => void }).__test_reset_interrupt()
    ;(sdk as unknown as { __test_set_interrupt_failure: (m: 'throw') => void }).__test_set_interrupt_failure('throw')

    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    await expect(session.close()).resolves.toBeUndefined()
  })

  it('close() survives a dead SDK ProcessTransport (async rejection)', async () => {
    // Same regression — but SDK returns a rejected promise instead of
    // throwing synchronously. Bun's default unhandled-rejection behaviour
    // is fatal, so the fire-and-forget invoker must attach a .catch.
    ;(sdk as unknown as { __test_reset_interrupt: () => void }).__test_reset_interrupt()
    ;(sdk as unknown as { __test_set_interrupt_failure: (m: 'reject') => void }).__test_set_interrupt_failure('reject')

    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    await expect(session.close()).resolves.toBeUndefined()
    // Wait a tick so any unhandled rejection would surface before the
    // test exits.
    await new Promise(r => setTimeout(r, 10))
  })

  it('cancel() survives a dead SDK ProcessTransport', async () => {
    ;(sdk as unknown as { __test_reset_interrupt: () => void }).__test_reset_interrupt()
    ;(sdk as unknown as { __test_set_interrupt_failure: (m: 'reject') => void }).__test_set_interrupt_failure('reject')

    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    await expect(session.cancel?.()).resolves.toBeUndefined()
    await new Promise(r => setTimeout(r, 10))

    // Tidy up — close() also must not crash.
    await session.close()
  })

  it('passes an AbortController into query() and aborts it on close() (clean subprocess teardown)', async () => {
    // Problem 5 (zombie subprocesses): the best-effort interrupt()/close()
    // calls no-op against a dead/wedged ProcessTransport, leaving the claude
    // child running. The SDK's abortController is the documented "stop and
    // clean up resources" path — close() must trip it so the watchdog's
    // release→close actually tears the subprocess down.
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })
    const opts = (sdk as unknown as { __test_last_options: () => unknown }).__test_last_options() as { abortController?: AbortController }
    expect(opts.abortController).toBeInstanceOf(AbortController)
    expect(opts.abortController!.signal.aborted).toBe(false)
    await session.close()
    expect(opts.abortController!.signal.aborted).toBe(true)
  })

  it('cheapEval returns concatenated assistant text (PR F)', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const cheapPromise = provider.cheapEval?.('what is 9-1?')
    await new Promise(r => setTimeout(r, 0))
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'assistant', message: { content: [{ type: 'text', text: '8' }] },
    })
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'success', session_id: 'c1', num_turns: 1, duration_ms: 50,
    })
    // Mock's stream doesn't auto-close after `result` — manually end so
    // the for-await loop inside cheapEval can return.
    ;(sdk as unknown as { __test_end: () => void }).__test_end()
    const text = await cheapPromise
    expect(text).toBe('8')
  })

  it('cheapEval falls back to result text when no assistant event is emitted', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const cheapPromise = provider.cheapEval?.('return JSON')
    await new Promise(r => setTimeout(r, 0))
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'success', result: '{"shouldPaint":false}',
      session_id: 'c-result-only', num_turns: 1, duration_ms: 50,
    })
    ;(sdk as unknown as { __test_end: () => void }).__test_end()
    await expect(cheapPromise).resolves.toBe('{"shouldPaint":false}')
    const options = (sdk as unknown as { __test_last_options: () => unknown }).__test_last_options() as {
      settingSources?: string[]; tools?: string[]; persistSession?: boolean
    }
    expect(options.settingSources).toEqual([])
    expect(options.tools).toEqual([])
    expect(options.persistSession).toBe(false)
  })

  it('cheapEval respects WECHAT_CLAUDE_CHEAP_MODEL env override (PR F)', async () => {
    const prior = process.env['WECHAT_CLAUDE_CHEAP_MODEL']
    process.env['WECHAT_CLAUDE_CHEAP_MODEL'] = 'claude-haiku-99-experimental'
    try {
      const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
      expect(provider.cheapEval).toBeDefined()
      const cheapPromise = provider.cheapEval?.('hi')
      await new Promise(r => setTimeout(r, 0))
      ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
        type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] },
      })
      ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
        type: 'result', subtype: 'success', session_id: 'c2', num_turns: 1, duration_ms: 50,
      })
      ;(sdk as unknown as { __test_end: () => void }).__test_end()
      expect(await cheapPromise).toBe('ok')
      // Verify the env value actually reached query() — otherwise a
      // regression that drops the env read would still pass.
      const lastOpts = (sdk as unknown as { __test_last_options: () => unknown }).__test_last_options()
      expect((lastOpts as { model?: string })?.model).toBe('claude-haiku-99-experimental')
    } finally {
      if (prior === undefined) delete process.env['WECHAT_CLAUDE_CHEAP_MODEL']
      else process.env['WECHAT_CLAUDE_CHEAP_MODEL'] = prior
    }
  })

  it('cheapEval defaults to claude-haiku-4-5 when no env override (PR F)', async () => {
    const prior = process.env['WECHAT_CLAUDE_CHEAP_MODEL']
    delete process.env['WECHAT_CLAUDE_CHEAP_MODEL']
    try {
      const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
      const cheapPromise = provider.cheapEval?.('hi')
      await new Promise(r => setTimeout(r, 0))
      ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
        type: 'result', subtype: 'success', session_id: 'c3', num_turns: 1, duration_ms: 0,
      })
      ;(sdk as unknown as { __test_end: () => void }).__test_end()
      await cheapPromise
      const lastOpts = (sdk as unknown as { __test_last_options: () => unknown }).__test_last_options()
      expect((lastOpts as { model?: string })?.model).toBe('claude-haiku-4-5')
    } finally {
      if (prior !== undefined) process.env['WECHAT_CLAUDE_CHEAP_MODEL'] = prior
    }
  })

  it('cancel() is a no-op after close()', async () => {
    ;(sdk as unknown as { __test_reset_interrupt: () => void }).__test_reset_interrupt()
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })
    await session.close()
    // close() itself calls interrupt — record that baseline, then verify
    // cancel() does NOT add another call.
    const baseline = (sdk as unknown as { __test_interrupt_count: () => number }).__test_interrupt_count()
    await session.cancel?.()
    expect((sdk as unknown as { __test_interrupt_count: () => number }).__test_interrupt_count()).toBe(baseline)
  })

  describe('tierProfileToClaudeSdkOpts', () => {
    it('dangerously mode → permissionMode=bypassPermissions regardless of tier', () => {
      // Operator override: --dangerously short-circuits all tiers.
      expect(tierProfileToClaudeSdkOpts(TIER_PROFILES.admin, 'dangerously').permissionMode).toBe('bypassPermissions')
      expect(tierProfileToClaudeSdkOpts(TIER_PROFILES.trusted, 'dangerously').permissionMode).toBe('bypassPermissions')
      expect(tierProfileToClaudeSdkOpts(TIER_PROFILES.guest, 'dangerously').permissionMode).toBe('bypassPermissions')
    })

    it('strict + admin → permissionMode=default + canUseTool (admin tier relay set fires for destructive)', () => {
      // Post-RFC-05: admin in strict no longer auto-bypasses. canUseTool
      // fires for every tool; admin's tier policy auto-allows safe tools
      // and relays destructive Bash / memory_delete via permission-relay.
      const out = tierProfileToClaudeSdkOpts(TIER_PROFILES.admin, 'strict')
      expect(out.permissionMode).toBe('default')
      expect(out.disallowedTools).toBeUndefined()
    })

    it('strict + trusted → permissionMode=default, no disallowedTools (canUseTool relays destructive)', () => {
      const out = tierProfileToClaudeSdkOpts(TIER_PROFILES.trusted, 'strict')
      expect(out.permissionMode).toBe('default')
      // shell_destructive is relayed via canUseTool, not via disallowedTools —
      // because disallowedTools blocks at the tool name level and we'd lose
      // the ability to allow non-destructive Bash.
      expect(out.disallowedTools).toBeUndefined()
    })

    it('strict + guest → permissionMode=default + disallowedTools blocks non-allowed built-ins', () => {
      const out = tierProfileToClaudeSdkOpts(TIER_PROFILES.guest, 'strict')
      expect(out.permissionMode).toBe('default')
      expect(out.disallowedTools).toBeDefined()
      expect(out.disallowedTools).toContain('Bash')
      expect(out.disallowedTools).toContain('Write')
    })

    it('guest disallowedTools is exactly the built-in tools mapped to non-allow ToolKinds', () => {
      const out = tierProfileToClaudeSdkOpts(TIER_PROFILES.guest, 'strict')
      const set = new Set(out.disallowedTools ?? [])
      expect(set.has('Bash')).toBe(true)
      expect(set.has('KillShell')).toBe(true)
      expect(set.has('Write')).toBe(true)
      expect(set.has('Edit')).toBe(true)
      expect(set.has('NotebookEdit')).toBe(true)
      expect(set.has('Read')).toBe(true)
      expect(set.has('Glob')).toBe(true)
      expect(set.has('Grep')).toBe(true)
      expect(set.has('LS')).toBe(true)
      expect(set.has('WebFetch')).toBe(true)
      expect(set.has('WebSearch')).toBe(true)
      expect(set.has('Task')).toBe(true)
      // MCP tools are NOT included in disallowedTools — they're filtered by
      // canUseTool instead (because the wechat MCP server exposes them
      // dynamically; we can't pre-enumerate the names here without
      // double-maintaining a list).
    })
  })

  it('assistant text arriving with no active queue is dropped with [STREAM_DROP] warn', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({}) })
    const session = await provider.spawn({ alias: 'foo', path: '/tmp' }, { tierProfile: TIER_PROFILES.admin, permissionMode: 'strict', chatId: '_test' })

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    // Emit assistant text before any dispatch is in flight
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'assistant', message: { content: [{ type: 'text', text: 'orphan' }] },
    })
    // Give the iterator loop a tick to consume the yielded message
    await new Promise(r => setTimeout(r, 10))
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('STREAM_DROP'))

    // Now dispatch — the result must contain ONLY this turn's text, not the orphan
    const eventsPromise = drain(session.dispatch('hello'))

    await new Promise(r => setTimeout(r, 0))

    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'assistant', message: { content: [{ type: 'text', text: 'fresh' }] },
    })
    ;(sdk as unknown as { __test_yield: (m: unknown) => void }).__test_yield({
      type: 'result', subtype: 'success', session_id: 'sid-1', num_turns: 1, duration_ms: 100,
    })

    const events = await eventsPromise
    const textEvents = events.filter(e => e.kind === 'text')
    expect(textEvents).toEqual([{ kind: 'text', text: 'fresh' }])
    stderrSpy.mockRestore()
    await session.close()
  })
})

// 评审 #193 P1-1:Claude Code 子进程在 spawn 那一刻拿到 ANTHROPIC_BASE_URL;之后 daemon 的环境再怎么变,
// 这条会话还连着原来那个端点。守护必须按 spawn 时捕获的那一个判。
describe('Claude call target is captured at spawn (review #193 P1)', () => {
  const project = { alias: 'a', path: '/tmp' }
  const context = { tierProfile: TIER_PROFILES.trusted, permissionMode: 'strict' as const, chatId: 'c' }
  it('session keeps the ANTHROPIC_BASE_URL (and model) it was spawned with', async () => {
    const saved = process.env.ANTHROPIC_BASE_URL
    try {
      delete process.env.ANTHROPIC_BASE_URL   // spawn 时:官方端点
      const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({ model: 'claude-x' }) })
      const session = await provider.spawn(project, context)
      process.env.ANTHROPIC_BASE_URL = 'https://gw.example.com'   // 之后 daemon 环境变了
      expect(session.callTarget?.()).toEqual({ provider: 'claude', model: 'claude-x', baseUrl: null })
      expect(provider.callTarget?.('session', {})).toMatchObject({ provider: 'claude', baseUrl: 'https://gw.example.com' })
      await session.close()
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = saved
    }
  })
  it('an explicit options.env (workbench) is what the subprocess gets — that is the captured endpoint', async () => {
    const provider = createClaudeAgentProvider({ sdkOptionsForProject: () => ({ model: 'claude-x', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080' } }) })
    const session = await provider.spawn(project, context)
    expect(session.callTarget?.()).toEqual({ provider: 'claude', model: 'claude-x', baseUrl: 'http://127.0.0.1:8080' })
    await session.close()
  })
})

it('owner continuity: occupancy is the last parent request input, first overhead stays fixed, and ephemeral resume is explicit',async()=>{
 const provider=createClaudeAgentProvider({sdkOptionsForProject:()=>({})})
 const session=await provider.spawn({alias:'companion:test',path:'/tmp'},{tierProfile:TIER_PROFILES.admin,permissionMode:'strict',chatId:'owner',resumeSessionId:'valid-native',ephemeral:true})
 const events=drain(session.dispatch('接着聊'))
 emitSdk({type:'assistant',message:{id:'one',model:'claude-actual',usage:{input_tokens:100,cache_read_input_tokens:900,cache_creation_input_tokens:20},content:[{type:'tool_use',id:'tool1',name:'Read'}]}})
 emitSdk({type:'assistant',parent_tool_use_id:'child',message:{usage:{input_tokens:900000},content:[]}})
 emitSdk({type:'assistant',message:{id:'two',model:'claude-actual',usage:{input_tokens:200,cache_read_input_tokens:1500,cache_creation_input_tokens:10},content:[{type:'text',text:'连着呢'}]}})
 emitSdk({type:'result',subtype:'success',session_id:'valid-native',usage:{input_tokens:900000,output_tokens:100000},num_turns:3,duration_ms:1})
 await events
 expect(session.contextUsage?.()).toMatchObject({tokens:1710,firstInputTokens:1020,model:'claude-actual'})
 expect(session.resumedHistory).toBe(true)
 expect((sdk as unknown as {__test_last_options:()=>any}).__test_last_options().persistSession).toBe(false)
 await session.close()
})
it('owner continuity: repeated request blocks retain usage, and a later failed turn does not reuse stale input',async()=>{
 const provider=createClaudeAgentProvider({sdkOptionsForProject:()=>({})}),session=await provider.spawn({alias:'p',path:'/tmp'},{tierProfile:TIER_PROFILES.admin,permissionMode:'strict',chatId:'owner'})
 try{
  const first=drain(session.dispatch('一'))
  emitSdk({type:'assistant',message:{id:'same',usage:{input_tokens:1000},content:[]}})
  emitSdk({type:'assistant',message:{id:'same',content:[{type:'text',text:'在呢'}]}});finishSdkTurn();await first
  expect(session.contextUsage?.().tokens).toBe(1000)
  const second=drain(session.dispatch('二'));emitSdk({type:'result',subtype:'error',session_id:'s'});await second
  expect(session.contextUsage?.().tokens).toBeUndefined();expect(session.contextUsage?.().firstInputTokens).toBe(1000)
 }finally{await session.close()}
})
it('owner continuity: an unmeasured first request never makes a later tool request the fixed overhead',async()=>{
 const provider=createClaudeAgentProvider({sdkOptionsForProject:()=>({})}),session=await provider.spawn({alias:'p',path:'/tmp'},{tierProfile:TIER_PROFILES.admin,permissionMode:'strict',chatId:'owner'})
 try{
  const turn=drain(session.dispatch('一'))
  emitSdk({type:'assistant',message:{id:'first',content:[{type:'tool_use',id:'t',name:'Read'}]}})
  emitSdk({type:'assistant',message:{id:'second',usage:{input_tokens:90000},content:[{type:'text',text:'在呢'}]}});finishSdkTurn();await turn
  expect(session.contextUsage?.()).toMatchObject({tokens:90000,firstInputTokens:null})
 }finally{await session.close()}
})

for(const usageKey of ['claude-opus-4-8[1m]','opus'])it(`SDK-shaped result window resolves ${usageKey} to the actual parent model`,async()=>{
 const result={type:'result',subtype:'success',duration_ms:1,duration_api_ms:1,is_error:false,num_turns:1,result:'在呢',stop_reason:'end_turn',total_cost_usd:0,
 usage:{cache_creation:{ephemeral_1h_input_tokens:0,ephemeral_5m_input_tokens:0},cache_creation_input_tokens:0,cache_read_input_tokens:0,inference_geo:'not_available',input_tokens:1000,iterations:[],output_tokens:10,server_tool_use:{web_fetch_requests:0,web_search_requests:0},service_tier:'standard',speed:'standard'},
 modelUsage:{[usageKey]:{inputTokens:1000,outputTokens:10,cacheReadInputTokens:0,cacheCreationInputTokens:0,webSearchRequests:0,costUSD:0,contextWindow:usageKey.endsWith('[1m]')?131072:262144,maxOutputTokens:64000}},permission_denials:[],uuid:'00000000-0000-4000-8000-000000000001',session_id:'00000000-0000-4000-8000-000000000002'} satisfies import('@anthropic-ai/claude-agent-sdk').SDKResultMessage
 const provider=createClaudeAgentProvider({sdkOptionsForProject:()=>({model:'opus'})}),session=await provider.spawn({alias:'p',path:'/tmp'},{tierProfile:TIER_PROFILES.admin,permissionMode:'strict',chatId:'owner'})
 try{const events=drain(session.dispatch('接着聊'));emitSdk({type:'assistant',message:{id:'parent',model:'claude-opus-4-8',usage:{input_tokens:1000},content:[{type:'text',text:'在呢'}]}});emitSdk(result);await events
 expect(session.contextUsage?.().model).toBe('claude-opus-4-8')
 expect(provider.contextWindowTokens?.('claude-opus-4-8')).toBe(usageKey.endsWith('[1m]')?131072:262144)
 expect(provider.contextWindowTokens?.('opus[1m]')).toBe(usageKey.endsWith('[1m]')?131072:200000)
 }finally{await session.close()}
})
it('Claude unknown window uses conservative 200k instead of the generic 32k assumption',()=>{
 const p=createClaudeAgentProvider({sdkOptionsForProject:()=>({})});expect(p.fallbackContextWindowTokens).toBe(200000);expect(p.contextWindowTokens?.('claude-unknown')).toBeUndefined()
})
it('synthetic overflow does not replace the actual model with a synthetic error model',async()=>{
 const provider=createClaudeAgentProvider({sdkOptionsForProject:()=>({})}),session=await provider.spawn({alias:'p',path:'/tmp'},{tierProfile:TIER_PROFILES.admin,permissionMode:'strict',chatId:'owner'})
 try{const events=drain(session.dispatch('继续'));emitSdk({type:'assistant',message:{id:'parent',model:'claude-opus-4-8',usage:{input_tokens:1234},content:[{type:'tool_use',name:'Read'}]}});emitSdk({type:'assistant',error:'invalid_request',message:{model:'<synthetic>',content:[{type:'text',text:'prompt is too long: 210000 tokens'}]}});emitSdk({type:'result',subtype:'error_during_execution',is_error:true,errors:['prompt is too long: 210000 tokens']});const got=await events
 expect(session.contextUsage?.()).toMatchObject({tokens:1234,model:'claude-opus-4-8'});expect(got.filter(e=>e.kind==='error').every(e=>e.kind==='error'&&e.code==='context_overflow')).toBe(true)
 }finally{await session.close()}
})

it('a first rejected Claude request retains the actual init model for persisted overflow capacity',async()=>{
 const provider=createClaudeAgentProvider({sdkOptionsForProject:()=>({model:'opus'})}),session=await provider.spawn({alias:'p',path:'/tmp'},{tierProfile:TIER_PROFILES.admin,permissionMode:'strict',chatId:'owner'})
 try{const events=drain(session.dispatch('继续'));emitSdk({type:'system',subtype:'init',session_id:'s',model:'claude-opus-4-8'});emitSdk({type:'assistant',error:'invalid_request',message:{model:'<synthetic>',content:[{type:'text',text:'prompt is too long: 210000 tokens'}]}});emitSdk({type:'result',subtype:'error_during_execution',is_error:true,errors:['prompt is too long: 210000 tokens']});await events
 expect(session.contextUsage?.().model).toBe('claude-opus-4-8')
 }finally{await session.close()}
})
