import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDb, type Db } from '../../lib/db'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeTerminalStepStore } from '../../adapters/store/terminal-steps'
import type { MatterLog, MatterStore } from '../../ports/matters'
import { parseAll } from './activity.fixture'
import { makeTerminalSteps, STEPS_FIRST_READ, STEPS_JUMP, STOP_SETTLE_MS, withTranscriptSteps, type TerminalSteps } from './terminal-steps'
import { makeTerminalTurnLog } from '../../adapters/store/terminal-turns'

/** 终端会话记录增量读进这件事的步(M4b):不管分几次读、从哪儿断开,读出来的和整段解析一遍逐字段一样。 */
const L = (o: object) => JSON.stringify(o)
const T = '2026-11-04T10:00:00.000Z'
let db: Db, matters: MatterStore, log: MatterLog
let file: Buffer
const makeSteps = (): TerminalSteps => makeTerminalSteps({
  store: makeTerminalStepStore({ db, log, matters }),
  turns: makeTerminalTurnLog({ db, log, matters }),
  size: () => file.length,
  read: (_p, from, to) => file.subarray(from, to),
})
beforeEach(() => {
  db = openDb({ path: ':memory:' })
  matters = makeMatterStore(db); log = makeMatterLog(db)
  const m = matters.create({ kind: 'terminal', title: 'blog', origin: 'cli' })
  matters.bind(m.id, 'cli', 'S1')
  file = Buffer.alloc(0)
})
afterEach(() => db.close())
const matterId = () => matters.findBySurface('cli', 'S1')!.id
const session = { session_id: 'S1', transcript_path: '/t/S1.jsonl', source: 'claude' }

const CLAUDE = [
  L({ type: 'user', timestamp: T, message: { content: '把测试修好' } }),
  L({ type: 'assistant', timestamp: T, message: { content: [{ type: 'text', text: '先看看' }, { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/p/a.ts' } }] } }),
  L({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r2', name: 'Read', input: { file_path: '/p/a.ts' } }] } }),
  L({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'x' }, { type: 'tool_result', tool_use_id: 'r2', content: 'y' }] } }),
  L({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/p/a.ts', old_string: 'const b = 2', new_string: 'const b = 3' } },
    { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test' } },
  ] } }),
  L({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] } }),
  L({ type: 'user', timestamp: T, message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: '1 failed\nTOKEN=abcd1234zz', is_error: true }] } }),
  L({ type: 'assistant', timestamp: T, message: { content: [{ type: 'text', text: '有一个没过,我再改' }, { type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'npm test' } }] } }),
  L({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b2', content: 'Tests 3 passed' }] } }),
].join('\n') + '\n'

describe('terminal-steps', () => {
  it('旧分页仅在原代、原字节位置和原话与 Claude 顶层标记相符时纠正，不追加或重排', () => {
    const body = 'This session is being continued from a previous conversation that ran out of context.\n<system-reminder>log</system-reminder>'
    const first = L({ type: 'user', isCompactSummary: true, timestamp: T, message: { content: body } }) + '\n'
    const second = L({ type: 'user', timestamp: T, message: { content: body } }) + '\n'
    file = Buffer.from(first + second)
    const legacy = {kind: 'you', text: body, at: Date.parse(T)}
    const store = makeTerminalStepStore({ db, log, matters })
    store.apply(matterId(), [0, Buffer.byteLength(first)].map(offset => ({
      key: `t:0:${offset}:0`, kind: 'user_message', status: 'completed', payload: legacy,
    })), {path: session.transcript_path, gen: 0, offset: file.length, pending: {}})
    const steps = makeSteps()
    expect(steps.page(session, 2)?.items).toMatchObject([
      {id: '1', kind: 'step', notice: 'claude_compaction', full: body}, {id: '2', kind: 'you', text: body},
    ])
    expect(steps.page(session, 2)?.items.map(row => row.id)).toEqual(['1', '2'])
    expect(log.items(matterId())).toHaveLength(2)
    // 同内容的粘贴，以及旧位置恰好对应另一条自动消息，都不能凭前缀归类。
    file = Buffer.from(first.replace('"timestamp":"2026', '"timestamp":"2025') + second)
    expect(makeSteps().page(session, 2)?.items.map(row => row.kind)).toEqual(['you', 'you'])
    file = Buffer.from(first + second)
    store.apply(matterId(), [], {path: session.transcript_path, gen: 1, offset: file.length, pending: {}})
    expect(makeSteps().page(session, 2)?.items.map(row => row.kind)).toEqual(['you', 'you'])
  })

  it('真实 BX 的代次形状：只跨连续向前大跳，回卷、代次缺口或原文不合照旧', () => {
    const marker = '::browser-complete{title="Opened settings"}'
    const head = L({ type: 'session_meta', payload: { id: 'S1' } }) + '\n'
    const record = L({ type: 'response_item', timestamp: T, payload: { type: 'message', role: 'assistant', phase: 'commentary',
      content: [{ type: 'output_text', text: marker }] } }) + '\n'
    const first = Buffer.byteLength(head), middle = first + STEPS_JUMP + 10, latest = middle + STEPS_JUMP + 10
    file = Buffer.alloc(latest + Buffer.byteLength(record), 10)
    file.write(head); for (const at of [first, middle, latest]) file.write(record, at)
    const old = { kind: 'said', text: marker, at: Date.parse(T) }
    const store = makeTerminalStepStore({ db, log, matters })
    const state = { path: session.transcript_path, gen: 4, offset: file.length, pending: {} }
    store.apply(matterId(), [[0, middle], [1, first], [2, first], [3, middle], [4, latest]].map(([gen, at]) => ({
      key: 't:' + gen + ':' + at + ':0', kind: 'agent_message', status: 'completed', payload: old,
    })), state)
    const page = () => makeSteps().page({ ...session, source: 'codex' }, 5)!.items.map(item => item.kind)
    expect(page()).toEqual(['said', 'said', 'step', 'step', 'step'])
    file.write(record.replace('Opened settings', 'Closed settings'), middle)
    expect(page()).toEqual(['said', 'said', 'step', 'said', 'step'])
    store.apply(matterId(), [], { ...state, gen: 6 })
    expect(page()).toEqual(Array(5).fill('said'))
  })

  it('新导入的 Codex 浏览器操作只写一次，原文件移除后仍可在归档详情查看', () => {
    const marker = '::browser-complete{title="Opened settings"}'
    file = Buffer.from(L({ type: 'session_meta', payload: { id: 'S1' } }) + '\n' +
      L({ type: 'response_item', timestamp: T, payload: { type: 'message', role: 'assistant', phase: 'commentary',
        content: [{ type: 'output_text', text: marker }] } }) + '\n')
    const steps = makeSteps(), codex = { ...session, source: 'codex' }
    const live = steps.page(codex, 1)
    expect(live?.items).toMatchObject([{ kind: 'step', text: 'Opened settings', detail: marker }])
    expect(steps.page(codex, 1)).toEqual(live)
    expect(log.items(matterId()).map(item => item.kind)).toEqual(['tool_call'])
    file = Buffer.alloc(0)
    expect(steps.storedPage('S1', 1)).toEqual(live)
  })

  it('旧 Codex 混排记录原位保留主人任务与项目说明；同文粘贴和缺失来源保持原样', () => {
    const context = '# AGENTS.md instructions for /w/blog\n\n<INSTRUCTIONS>\n项目约定\n</INSTRUCTIONS>'
    const task = '修一下动画', text = context + '\n' + task
    const head = L({ type: 'session_meta', payload: { id: session.session_id } }) + '\n'
    const message = (typed: boolean, metadata = true) => {
      const parts = typed ? [text] : [context, task]
      const kinds = typed ? ['user.text'] : ['agents_md.instructions', 'user.text']
      const sources = typed ? ['user'] : ['agents_md', 'user']
      return L({ type: 'response_item', timestamp: T, payload: { type: 'message', role: 'user',
        content: parts.map(value => ({ type: 'input_text', text: value })),
        ...(metadata && { internal_chat_message_metadata_passthrough: {
          content_item_kinds: kinds, content_item_metadata: sources.map(type => ({ provenance: { type } })),
        } }),
      } }) + '\n'
    }
    const records = [message(false), message(true), message(false, false)]
    file = Buffer.from(head + records.join(''))
    const old = { kind: 'you', text, at: Date.parse(T) }
    const store = makeTerminalStepStore({ db, log, matters })
    let offset = Buffer.byteLength(head)
    store.apply(matterId(), records.map(record => {
      const key = 't:0:' + offset + ':0'
      offset += Buffer.byteLength(record)
      return { key, kind: 'user_message', status: 'completed', payload: old }
    }), { path: session.transcript_path, gen: 0, offset: file.length, pending: {} })
    const actual = makeSteps().page({ ...session, source: 'codex' }, 3)?.items
    expect(actual).toEqual([
      { id: '1', kind: 'you', text: task, at: old.at, codexInstructions: context },
      { id: '2', ...old, codexUserAuthored: true },
      { id: '3', ...old },
    ])
    expect(log.items(matterId()).map(item => item.payload)).toEqual([old, old, old])
  })

  it('一次读完 ⇒ 和 parseAll 整段解析逐字段一样(合并「一串读 x」、结果挂回调用、报错、打码)', () => {
    file = Buffer.from(CLAUDE)
    expect(makeSteps().view(session, 40)).toEqual(parseAll(CLAUDE, 'claude'))
  })

  it('从每一个字节位置断开分两次读(包括断在一行中间、断在中文字中间)⇒ 结果都一样;第二次读换一个实例(重启后接得上)', () => {
    const whole = Buffer.from(CLAUDE)
    const want = parseAll(CLAUDE, 'claude')
    // 每个断点一个新会话(新的一件事、新的 session id),同一个库:以前每个断点重开 :memory: 库、整套迁移重跑一遍,
    // Windows runner 上几百遍迁移撞 30 秒超时(dev 243eb0ff 等,重跑照红)。断点、两次读、换实例都不变。
    for (let cut = 1; cut < whole.length; cut += 7) {
      const id = `S1-${cut}`, s = { ...session, session_id: id, transcript_path: `/t/${id}.jsonl` }
      matters.bind(matters.create({ kind: 'terminal', title: 'blog', origin: 'cli' }).id, 'cli', id)
      file = whole.subarray(0, cut)
      makeSteps().ingest(id, s.transcript_path, 'claude')
      file = whole
      expect(makeSteps().view(s, 40)).toEqual(want)
    }
  })

  it('一行一行地读(每次只多一行)⇒ 结果一样;读到一半的那一行留给下一次', () => {
    const lines = CLAUDE.split('\n').filter(Boolean)
    const steps = makeSteps()
    let acc = ''
    for (const line of lines) {
      file = Buffer.from(acc + line)            // 先只有半截(没换行)
      steps.ingest('S1', session.transcript_path, 'claude')
      acc += line + '\n'
      file = Buffer.from(acc)
      steps.ingest('S1', session.transcript_path, 'claude')
    }
    expect(steps.view(session, 40)).toEqual(parseAll(CLAUDE, 'claude'))
  })

  it('最后一行没换行但已经完整 ⇒ 也读进来;之后接着写(先补换行)不重复', () => {
    const lines = CLAUDE.split('\n').filter(Boolean)
    const steps = makeSteps()
    file = Buffer.from(lines.slice(0, 2).join('\n'))
    expect(steps.view(session, 40)!.map(i => i.text)).toEqual(['把测试修好', '先看看', '读 a.ts'])
    file = Buffer.from(CLAUDE)
    expect(steps.view(session, 40)).toEqual(parseAll(CLAUDE, 'claude'))
  })

  it('步的种类:你说的 = user_message、它说的 = agent_message、动作 = tool_call(报错 ⇒ failed);挂在跑着的那一轮上', () => {
    const turn = log.startTurn({ matterId: matterId(), executor: 'claude' })
    file = Buffer.from(CLAUDE)
    makeSteps().ingest('S1', session.transcript_path, 'claude')
    const items = log.items(matterId())
    expect(items.map(i => `${i.kind}:${i.status}`)).toEqual([
      'user_message:completed', 'agent_message:completed', 'tool_call:completed', 'tool_call:completed', 'tool_call:failed', 'agent_message:completed', 'tool_call:completed',
    ])
    expect(items.every(i => i.turnId === turn.id)).toBe(true)
  })

  it('第一次读一个很大的记录:只从尾巴 256KB 起、丢掉被截断的第一行(同以前「看着它跑」读的那一截)', () => {
    const filler = L({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(1000) }] } }) + '\n'
    const big = filler.repeat(Math.ceil(STEPS_FIRST_READ / filler.length) + 5) + CLAUDE
    file = Buffer.from(big)
    const tail = big.slice(big.length - STEPS_FIRST_READ)
    expect(makeSteps().view(session, 40)).toEqual(parseAll(tail.slice(tail.indexOf('\n') + 1), 'claude'))
  })

  it('记录被截短了(比读到的位置还短)⇒ 从头重读;没报记录路径 ⇒ view 给空', () => {
    file = Buffer.from(CLAUDE)
    const steps = makeSteps()
    steps.ingest('S1', session.transcript_path, 'claude')
    const n = log.items(matterId()).length
    file = Buffer.from(L({ type: 'user', timestamp: T, message: { content: '重新来' } }) + '\n')
    expect(steps.view(session, 40)!.at(-1)).toMatchObject({ kind: 'you', text: '重新来' })
    expect(log.items(matterId()).length).toBe(n + 1)
    expect(steps.view({ ...session, transcript_path: null }, 40)).toEqual([])
  })

  it('第一次有人来看、还没有那件事(钩子没来过的老会话)⇒ 当场建那件事、导入一次;之后只读步(M6d)', () => {
    file = Buffer.from(CLAUDE)
    const steps = makeSteps()
    const old = { session_id: 'OLD', transcript_path: '/t/OLD.jsonl', source: 'claude', cwd: '/w/blog', machine: 'mac' }
    expect(matters.findBySurface('cli', 'OLD')).toBeNull()
    expect(steps.view(old, 40)).toEqual(parseAll(CLAUDE, 'claude'))
    const m = matters.findBySurface('cli', 'OLD')!
    expect(m).toMatchObject({ kind: 'terminal', title: 'blog', origin: 'cli' })
    // 导入一次:再看不重复写,也不再建第二件
    const n = log.items(m.id).length
    expect(steps.view(old, 40)).toEqual(parseAll(CLAUDE, 'claude'))
    expect(log.items(m.id).length).toBe(n)
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM matters WHERE kind='terminal'").get()!.n).toBe(2)
  })

  it('第一次看、记录读不了 ⇒ 抛,不为它建一件空的事', () => {
    const steps = makeTerminalSteps({ store: makeTerminalStepStore({ db, log, matters }), turns: makeTerminalTurnLog({ db, log, matters }), size: () => { throw new Error('ENOENT') }, read: () => Buffer.alloc(0) })
    expect(() => steps.view({ session_id: 'GONE', transcript_path: '/gone.jsonl', source: 'claude', cwd: '/w/x' }, 40)).toThrow('ENOENT')
    expect(matters.findBySurface('cli', 'GONE')).toBeNull()
  })

  it('第一次看一个很大的记录(还没有那件事)⇒ 也只从尾巴 256KB 起', () => {
    const filler = L({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(1000) }] } }) + '\n'
    const big = filler.repeat(Math.ceil(STEPS_FIRST_READ / filler.length) + 5) + CLAUDE
    file = Buffer.from(big)
    const reads: Array<[number, number]> = []
    const steps = makeTerminalSteps({ store: makeTerminalStepStore({ db, log, matters }), turns: makeTerminalTurnLog({ db, log, matters }), size: () => file.length, read: (_p, from, to) => { reads.push([from, to]); return file.subarray(from, to) } })
    steps.view({ session_id: 'BIG', transcript_path: '/t/BIG.jsonl', source: 'claude', cwd: '/w/blog' }, 40)
    expect(reads).toEqual([[file.length - STEPS_FIRST_READ, file.length]])
  })

  it('没有新内容 ⇒ 不写库(游标不动)', () => {
    file = Buffer.from(CLAUDE)
    const steps = makeSteps()
    steps.ingest('S1', session.transcript_path, 'claude')
    const before = db.query<{ value: number }, []>('SELECT value FROM matter_log_cursor').get()!.value
    steps.view(session, 40)
    expect(db.query<{ value: number }, []>('SELECT value FROM matter_log_cursor').get()!.value).toBe(before)
  })
})

describe('钩子事件 + 读记录(withTranscriptSteps)', () => {
  const hooked = (lookup: Record<string, string> = {}) => {
    const turns = makeTerminalTurnLog({ db, log, matters })
    const logs: string[] = [], timers: { fn: () => void; ms: number }[] = []
    return { logs, timers, turns: withTranscriptSteps({ turns, steps: makeSteps(), localMachine: 'mac', lookup: id => (lookup[id] ? { session_id: id, transcript_path: lookup[id] } : null), log: l => logs.push(l), later: (fn, ms) => timers.push({ fn, ms }) }) }
  }
  const kinds = (sid: string) => log.items(matters.findBySurface('cli', sid)!.id).map(i => `${i.kind}:${String(i.payload.text ?? '')}`)
  const ev = (kind: 'prompt' | 'stop' | 'session_end', sid: string, over: Record<string, unknown> = {}) => ({ source: 'claude', kind, session_id: sid, cwd: '/w/blog', machine: 'mac', ...over })

  it('第一个钩子就是 stop(部署前就开着的会话)⇒ 先建这件事再读;最后一句只有记录里那一份,不重(Codex 评审)', () => {
    file = Buffer.from(L({ type: 'user', timestamp: T, message: { content: '修一下' } }) + '\n' + L({ type: 'assistant', timestamp: T, message: { content: [{ type: 'text', text: '修好了' }] } }) + '\n')
    const { turns } = hooked()
    turns.event(ev('stop', 'S9', { text: '修好了', transcript_path: '/t/S9.jsonl' }), 1_000)
    expect(kinds('S9')).toEqual(['user_message:修一下', 'agent_message:修好了'])
    makeSteps().view({ session_id: 'S9', transcript_path: '/t/S9.jsonl', source: 'claude' }, 40)
    expect(kinds('S9')).toEqual(['user_message:修一下', 'agent_message:修好了'])
  })

  it('答完那一刻最后一句还没写进记录(真机:和钩子同一秒)⇒ 过一会儿补读一次,最后一句进步;只补一次、不重(M4d)', () => {
    file = Buffer.from(L({ type: 'user', timestamp: T, message: { content: '修一下' } }) + '\n')
    const { turns, timers } = hooked()
    turns.event(ev('prompt', 'S4', { transcript_path: '/t/S4.jsonl' }), 1_000)
    expect(timers).toEqual([])
    turns.event(ev('stop', 'S4', { text: '修好了', transcript_path: '/t/S4.jsonl' }), 2_000)
    expect(kinds('S4')).toEqual(['user_message:修一下'])
    expect(timers).toMatchObject([{ ms: STOP_SETTLE_MS }])
    file = Buffer.concat([file, Buffer.from(L({ type: 'assistant', timestamp: T, message: { content: [{ type: 'text', text: '修好了' }] } }) + '\n')])
    timers[0]!.fn()
    timers[0]!.fn()
    expect(kinds('S4')).toEqual(['user_message:修一下', 'agent_message:修好了'])
  })

  it('读不了记录 ⇒ 钩子照旧写发问那一步和最后一句(Codex 评审:别丢);记一行日志', () => {
    const turns0 = makeTerminalTurnLog({ db, log, matters })
    const logs: string[] = []
    const turns = withTranscriptSteps({ turns: turns0, steps: { ingest: () => { throw new Error('ENOENT') } }, localMachine: 'mac', lookup: () => null, log: l => logs.push(l) })
    turns.event(ev('prompt', 'S8', { transcript_path: '/gone.jsonl' }), 1_000)
    turns.event(ev('stop', 'S8', { text: '好了', transcript_path: '/gone.jsonl' }), 2_000)
    expect(kinds('S8')).toEqual(['user_message:', 'agent_message:好了'])
    expect(logs.length).toBe(2)
  })

  it('发问 → 答完:这一轮的步从记录来(发问原文、动作、最后一句),都挂在这一轮上;路径从登记处补', () => {
    const { turns } = hooked({ S7: '/t/S7.jsonl' })
    turns.event(ev('prompt', 'S7'), 1_000)
    file = Buffer.from(CLAUDE)
    turns.event(ev('stop', 'S7', { text: '有一个没过,我再改' }), 2_000)
    const id = matters.findBySurface('cli', 'S7')!.id
    const [turn] = log.turns(id)
    expect(turn).toMatchObject({ status: 'completed', endedAt: 2_000 })
    expect(log.items(id).map(i => i.turnId)).toEqual(log.items(id).map(() => turn!.id))
    expect(kinds('S7')[0]).toBe('user_message:把测试修好')
    expect(kinds('S7').filter(k => k.startsWith('agent_message'))).toEqual(['agent_message:先看看', 'agent_message:有一个没过,我再改'])
  })

  it('那边的会话(别的机器 / 经 A2A)⇒ 不读,钩子照旧写', () => {
    const { turns } = hooked()
    file = Buffer.from(CLAUDE)
    turns.event(ev('stop', 'S6', { text: '那边的', machine: 'pc', transcript_path: '/t/x.jsonl' }), 1_000)
    turns.event(ev('stop', 'S5', { text: '转来的', origin_agent: 'hand', transcript_path: '/t/x.jsonl' }), 1_000)
    expect(kinds('S6')).toEqual(['agent_message:那边的'])
    expect(kinds('S5')).toEqual(['agent_message:转来的'])
  })
})

describe('终端历史', () => {
  it('长原话另存、短原话省略全文,同一条重读就地更新', () => {
    const said = (text: string) => L({ type: 'assistant', message: { content: text } }) + '\n'
    const candidate = '甲'.repeat(40_001)
    const short = '乙'.repeat(600)
    const tool = L({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'x'.repeat(200) } },
    ] } }) + '\n'
    const result = L({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: '丙'.repeat(2000) }] } }) + '\n'
    file = Buffer.from(said(candidate) + said(short) + tool + result)
    const steps = makeSteps()
    steps.ingest('S1', session.transcript_path, 'claude')

    const [long, boundary, step] = log.items(matterId())
    expect(long?.payload).toEqual({ kind: 'said', text: '甲'.repeat(599) + '…', full: '甲'.repeat(39_999) + '…', at: null })
    expect(boundary?.payload).toEqual({ kind: 'said', text: short, at: null })
    expect(step?.payload.text).toBe('运行 ' + 'x'.repeat(116) + '…')
    expect(step?.payload.detail).toBe('…' + '丙'.repeat(1499))
    expect(step?.payload).not.toHaveProperty('full')

    // 从原位置重放,走相同的稳定 key 与 apply 更新路径。
    const store = makeTerminalStepStore({ db, log, matters })
    const state = store.readState(matterId())!
    store.apply(matterId(), [], { ...state, offset: 0 })
    const updated = '丁'.repeat(601)
    file = Buffer.from(said(updated) + said(short) + tool + result)
    steps.ingest('S1', session.transcript_path, 'claude')
    const reread = log.item(matterId(), long!.key!)!
    expect(reread.seq).toBe(long!.seq)
    expect(reread.payload).toEqual({ kind: 'said', text: '丁'.repeat(599) + '…', at: null, full: updated })
    store.apply(matterId(), [], { ...state, offset: 0 })
    file = Buffer.from(said(short) + tool + result)
    steps.ingest('S1', session.transcript_path, 'claude')
    expect(log.item(matterId(), long!.key!)?.payload).toEqual({ kind: 'said', text: short, at: null })
  })

  it('游标在锚点就地更新及数据库重开后仍可用,只能用于原会话', () => {
    const dir = mkdtempSync(join(tmpdir(), 'terminal-step-cursor-'))
    const path = join(dir, 'test.db')
    let database = openDb({ path })
    try {
      const makeStore = () => makeTerminalStepStore({ db: database, log: makeMatterLog(database), matters: makeMatterStore(database) })
      const repo = makeMatterStore(database)
      const matter = repo.create({ kind: 'terminal', title: '本会话' })
      const other = repo.create({ kind: 'terminal', title: '另一会话' })
      const write = (n: number, text = String(n)) => ({
        key: `t:0:${n}:0`, kind: 'agent_message' as const, status: 'completed' as const,
        payload: { kind: 'said', text, at: null },
      })
      const state = { path: '/transcript.jsonl', offset: 0, gen: 0, pending: {} }
      const store = makeStore()
      store.apply(matter.id, [write(1), write(2), write(3), write(4)], state)
      store.apply(other.id, [write(1), write(2), write(3)], state)
      const first = store.page(matter.id, 2)!
      expect(first.items.map(i => i.text)).toEqual(['3', '4'])
      expect(typeof first.earlier).toBe('string')
      store.apply(matter.id, [write(3, '就地更新'), write(5)], state)
      database.close()
      database = openDb({ path })
      const reopened = makeStore()
      expect(reopened.page(other.id, 2, first.earlier!)).toBeNull()
      const older = reopened.page(matter.id, 2, first.earlier!)!
      expect(older.items.map(i => i.text)).toEqual(['1', '2'])
      expect(older.earlier).toBeNull()
      const latest = reopened.page(matter.id, 3)!
      expect(latest.items.map(i => i.text)).toEqual(['就地更新', '4', '5'])
      expect(latest.items.slice(0, 2).map(i => i.id)).toEqual(first.items.map(i => i.id))
      expect(new Set([...older.items, ...latest.items].map(i => i.id)).size).toBe(5)
    } finally {
      database.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
