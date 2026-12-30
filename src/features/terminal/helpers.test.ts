import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { HELPER_COUNT_MS, HELPER_STALE_MS, HELPER_STEPS_MAX, makeHelpers } from './helpers'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const root = () => { const d = mkdtempSync(join(tmpdir(), 'helpers-')); dirs.push(d); return d }
const put = (path: string, rows: unknown[]) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, rows.map(r => JSON.stringify(r) + '\n').join('')); return path }
const said = (text: string, model = 'claude-opus-5-6') => ({ type: 'assistant', isSidechain: true, timestamp: '2026-12-28T10:00:02Z', message: { role: 'assistant', model, content: [{ type: 'text', text }] } })
const reads = (file: string) => ({ type: 'assistant', isSidechain: true, timestamp: '2026-12-28T10:00:01Z', message: { role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: file } }] } })
const asks = (text: string) => ({ type: 'user', isSidechain: true, timestamp: '2026-12-28T10:00:00Z', message: { role: 'user', content: text } })

describe('Claude 会话的小助手', () => {
  function setup() {
    const d = root(), main = put(join(d, 'p', 's1.jsonl'), [asks('主会话')]), sub = join(d, 'p', 's1', 'subagents')
    const add = (id: string, meta: object | null, rows: unknown[]) => { put(join(sub, `agent-${id}.jsonl`), rows); if (meta) writeFileSync(join(sub, `agent-${id}.meta.json`), JSON.stringify(meta)) }
    return { sub, add, s: { session_id: 's1', source: 'claude', transcript_path: main } }
  }
  it('在做的说此刻那一步,做完的说做完;活、模型、种类照记录', () => {
    const { add, s } = setup()
    add('a1', { description: '查登录流程', agentType: 'Explore', model: 'opus', finished: true }, [asks('去查'), said('查完了')])
    add('a2', { description: '核对接口', agentType: 'general-purpose', model: 'inherit' }, [asks('去核对'), reads('/x/auth.ts')])
    const by = Object.fromEntries(makeHelpers().list(s).map(h => [h.id, h]))
    expect(by.a1).toMatchObject({ job: '查登录流程', kind: 'Explore', model: 'claude-opus-5-6', state: 'done', now: null })
    expect(by.a2).toMatchObject({ job: '核对接口', kind: null, state: 'running', now: { text: '读 auth.ts', verb: 'read', target: 'auth.ts' } })
  })
  it('没说做完、又 30 分钟没动静 ⇒ 停了;没有说明的拿派活那句顶上;密钥打码', () => {
    const { sub, add, s } = setup()
    add('old', null, [asks('看看 sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH')])
    const at = (Date.now() - HELPER_STALE_MS - 1000) / 1000
    utimesSync(join(sub, 'agent-old.jsonl'), at, at)
    const [h] = makeHelpers().list(s)
    expect(h).toMatchObject({ state: 'stopped' })
    expect(h!.job).toContain('看看')
    expect(h!.job).not.toContain('abcdefghijklmnop')
  })
  it('点开看到每一步和最后的话;写了新的就读到新的;别的 id 打不开', () => {
    const { add, s } = setup(), helpers = makeHelpers()
    add('a1', { description: '查' }, [asks('去查'), reads('/x/a.ts')])
    expect(helpers.open(s, 'a1')!.items.map(i => i.kind)).toEqual(['you', 'step'])
    add('a1', { description: '查', finished: true }, [asks('去查'), reads('/x/a.ts'), said('结论')])
    expect(helpers.open(s, 'a1')!.items.at(-1)).toMatchObject({ kind: 'said', text: '结论' })
    expect(helpers.open(s, 'a1')!.helper.state).toBe('done')
    expect(helpers.open(s, '../s1')).toBeNull()
  })
  it('步太多只给最近的,并说明;最后一条特别长也读得到', () => {
    const { add, s } = setup(), helpers = makeHelpers()
    add('many', { description: '多' }, [asks('去'), ...Array.from({ length: 150 }, (_, i) => reads(`/x/${i}.ts`))])
    expect(helpers.open(s, 'many')).toMatchObject({ cut: true, items: { length: HELPER_STEPS_MAX } })
    add('long', { description: '长' }, [asks('x'.repeat(1000)), reads('/x/a.ts'), said('结'.repeat(200_000))])
    const long = helpers.open(s, 'long')!
    expect(long.items.at(-1)).toMatchObject({ kind: 'said' })
    expect(long.helper.model).toBe('claude-opus-5-6')
  })
  it('数还在做的:做完的、很久没动静的不算;几秒内不重数', () => {
    const { sub, add, s } = setup()
    let at = Date.now()
    const helpers = makeHelpers({ now: () => at })
    expect(helpers.running(s)).toBe(0)
    add('a1', { description: '查', finished: true }, [asks('去查')])
    add('a2', { description: '写' }, [asks('去写')])
    add('a3', { description: '旧' }, [asks('去')])
    const old = (at - HELPER_STALE_MS - 1000) / 1000
    utimesSync(join(sub, 'agent-a3.jsonl'), old, old)
    expect(helpers.running(s)).toBe(0)
    at += HELPER_COUNT_MS
    expect(helpers.running(s)).toBe(1)
  })
  it('没派过、Cursor 的会话 ⇒ 空', () => {
    const { s } = setup()
    expect(makeHelpers().list(s)).toEqual([])
    expect(makeHelpers().list({ ...s, source: 'cursor' })).toEqual([])
  })
})

describe('Codex 会话的小助手', () => {
  const meta = (id: string, spawn?: object) => ({ type: 'session_meta', payload: { id, source: spawn ? { subagent: { thread_spawn: spawn } } : 'cli' } })
  const event = (type: string) => ({ type: 'event_msg', payload: { type } })
  const turn = { type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }
  it('按 parent_thread_id 认,名字就是活;隔天的、再派的都算,别家的不算', () => {
    const d = join(root(), 'sessions'), day = (n: string, id: string, rows: unknown[]) => put(join(d, '2026', '12', n, `rollout-${id}.jsonl`), rows)
    const main = day('27', 'main', [meta('main'), event('task_started')])
    day('27', 'c1', [meta('c1', { parent_thread_id: 'main', agent_path: '/root/review_auth', agent_nickname: 'Ada', agent_role: null }), turn, event('task_started'), event('task_complete')])
    day('28', 'c2', [meta('c2', { parent_thread_id: 'c1', agent_path: '/root/review_auth/check_tokens', agent_role: 'explorer' }), turn, event('task_started')])
    day('28', 'c3', [meta('c3', { parent_thread_id: 'main', agent_nickname: 'Bo' }), turn, event('task_started'), event('turn_aborted')])
    day('28', 'x', [meta('x', { parent_thread_id: 'someone-else', agent_path: '/root/other' }), turn])
    const by = Object.fromEntries(makeHelpers().list({ session_id: 'main', source: 'codex', transcript_path: main }).map(h => [h.id, h]))
    expect(Object.keys(by).sort()).toEqual(['c1', 'c2', 'c3'])
    expect(by.c1).toMatchObject({ job: 'review auth', model: 'gpt-6.3-astra', state: 'done', parent: null })
    expect(by.c2).toMatchObject({ job: 'check tokens', kind: 'explorer', state: 'running', parent: 'c1' })
    expect(by.c3).toMatchObject({ job: 'Bo', state: 'stopped' })
    expect(makeHelpers().running({ session_id: 'main', source: 'codex', transcript_path: main })).toBe(1)
  })
  it('隔了很久又接着说:最近派的也找得到', () => {
    const d = join(root(), 'sessions'), main = put(join(d, '2026', '10', '01', 'rollout-main.jsonl'), [meta('main')])
    put(join(d, '2026', '12', '27', 'rollout-late.jsonl'), [meta('late', { parent_thread_id: 'main', agent_path: '/root/late_one' }), turn])
    expect(makeHelpers({ now: () => Date.UTC(2026, 11, 28) }).list({ session_id: 'main', source: 'codex', transcript_path: main }).map(h => h.job)).toEqual(['late one'])
  })
})
