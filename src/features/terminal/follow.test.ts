import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import type { CliSyncRequestT } from '@wechat-cc/protocol/desktop-api'
import { makeCliSessionStore } from '../../adapters/store/cli-session-store'
import { makeKeptLocal } from '../../adapters/store/kept-local'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { makeOwnComputers } from '../../adapters/store/own-computers'
import { makeTerminalTurnLog } from '../../adapters/store/terminal-turns'
import { readWorkResults } from '../../daemon/threads/work-results'
import { openTestDb, type Db } from '../../lib/db'
import { removeTempDir } from '../../lib/test-temp'
import { localTopicContext, topicMatterAccess } from '../../lib/topic-provenance'
import { makeFollowHand, makeKeepsLocal, readFollowBatch } from './follow-hand'
import { makeFollowHome } from './follow-home'

const OLD = Date.parse('2026-12-10T08:00:00Z')
const TOKEN = 'token-of-the-laptop-0000'
const ID = { key: '/w/app/.git', roots: ['/w/app'], names: ['app'], repo: 'github.com/me/app' }
const identify = async (path: string) => path.startsWith('/w/app') ? ID : null
const stops: Array<() => unknown> = []
afterEach(async () => { while (stops.length) await stops.pop()!() })
const open = () => { const db = openTestDb(); stops.push(() => db.close()); return db }

/** 笔记本:钩子和记录写进库的那几步。 */
function laptop(db: Db = open()) {
  let now = OLD
  const log = makeMatterLog(db, () => now), matters = makeMatterStore(db, () => now)
  const turns = makeTerminalTurnLog({ db, log, matters }), sessions = makeCliSessionStore(db, () => now)
  let line = 0
  function talk(id: string, cwd: string, steps: Array<[kind: 'user_message' | 'agent_message' | 'tool_call', payload: Record<string, unknown>]>, source: 'claude' | 'codex' = 'claude') {
    now += 1000
    sessions.touch({ session_id: id, source, cwd, machine: hostname(), transcript_path: `${cwd}/secret-path.jsonl` }, now)
    turns.event({ source, session_id: id, cwd, machine: hostname(), kind: 'prompt', transcribed: true }, now)
    const matterId = matters.findBySurface('cli', id)!.id
    const turnId = log.turns(matterId).at(-1)!.id
    for (const [kind, payload] of steps) { now += 1000; log.writeItem({ matterId, turnId, kind, status: 'completed', key: `t:0:${line++}:0`, payload: { at: now, ...payload } }) }
    now += 1000
    turns.event({ source, session_id: id, cwd, machine: hostname(), kind: 'stop', transcribed: true }, now)
    return matterId
  }
  const say = (id: string, ask: string, reply: string, cwd = '/w/app/src') => talk(id, cwd, [['user_message', { kind: 'you', text: ask }], ['agent_message', { kind: 'said', text: reply }]])
  return { db, log, matters, turns, talk, say }
}

function home(opts: { own?: boolean } = {}) {
  const db = open(), own = makeOwnComputers(db), sessions = makeCliSessionStore(db)
  const hands = new Map([['laptop', { token: TOKEN, name: '笔记本' }], ['vps', { token: 'token-of-the-vps-000000', name: '海外' }]])
  if (opts.own !== false) own.add('laptop', TOKEN)
  const follow = makeFollowHome({ db, own, sessions, credential: id => hands.get(id) ?? null })
  const matters = makeMatterStore(db), log = makeMatterLog(db)
  const turns = makeTerminalTurnLog({ db, log, matters })
  const of = (session: string) => matters.findBySurface('cli', session)
  const said = (session: string) => log.items(of(session)!.id).map(i => i.payload.text)
  const remembered = (session: string) => topicMatterAccess(db, localTopicContext('owner'), [of(session)!.id]).entryAllowed.has(of(session)!.id)
  return { db, own, sessions, hands, follow, matters, log, turns, of, said, remembered }
}

/** 一条直通的线;onSend 可以在中间弄断它。 */
function link(hand: ReturnType<typeof laptop>, house: ReturnType<typeof home>, opts: { as?: string; keepsLocal?: (p: string) => boolean | Promise<boolean>; onSend?: (p: CliSyncRequestT) => 'drop' | 'lose-reply' | void } = {}) {
  const sent: CliSyncRequestT[] = [], lines: string[] = []
  let now = Date.now()
  const client = {
    ready: () => true,
    sync: vi.fn(async (raw: CliSyncRequestT) => {
      const params = JSON.parse(JSON.stringify(raw)) as CliSyncRequestT
      sent.push(params)
      const fate = opts.onSend?.(params)
      if (fate === 'drop') return null
      const reply = house.follow.apply(opts.as ?? 'laptop', params)
      return fate === 'lose-reply' ? null : reply
    }),
  }
  const start = () => {
    const f = makeFollowHand({ db: hand.db, client, machine: hostname(), keepsLocal: opts.keepsLocal ?? (() => false), identify, log: l => lines.push(l), now: () => now })
    stops.push(() => f.dispose())
    return f
  }
  return { ...start(), sent, lines, start, later(ms: number) { now += ms } }
}

describe('会话跟到家里', () => {
  it('笔记本上说过的话、定下的事,家里有,能进记忆,也说得出在哪台', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    hand.say('s1', '数据库用哪个', '定了:用 SQLite')
    await line.flush()
    expect(house.said('s1')).toEqual(['数据库用哪个', '定了:用 SQLite'])
    expect(house.of('s1')).toMatchObject({ kind: 'terminal', state: 'open', projectPath: '/.cc-computers/repo/github.com/me/app' })
    expect(house.log.turns(house.of('s1')!.id)).toMatchObject([{ status: 'completed', policy: { machine: '笔记本', originAgent: 'laptop' } }])
    expect(house.remembered('s1')).toBe(true)
    expect(readWorkResults(house.db, 0, localTopicContext('owner')).results).toMatchObject([{ project: 'app', computer: '笔记本', ask: '数据库用哪个', result: '定了:用 SQLite' }])
  })

  it('帮手电脑送来的一行不收,也没有留下痕迹', async () => {
    const hand = laptop(), house = home(), line = link(hand, house, { as: 'vps' })
    hand.say('s1', '问', '答')
    await line.flush()
    expect(house.follow.apply('vps', { source: 'x', batch: { from: 0, through: 9, sessions: [] } })).toEqual({ ok: false, error: 'not_own' })
    expect(house.of('s1')).toBeNull()
    expect(house.db.query('SELECT count(*) AS n FROM matters').get()).toEqual({ n: 0 })
    expect(line.sent.every(p => !p.batch)).toBe(true) // 没点头之前,手上连内容都没发出去
  })

  it('撤销、重新配对以后,旧的同意不再算数;已经记下的还在', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    hand.say('s1', '问', '答'); await line.flush()
    house.hands.set('laptop', { token: 'a-new-pairing-token-000', name: '笔记本' })
    hand.say('s2', '问二', '答二'); await line.flush()
    expect(house.of('s2')).toBeNull()
    house.hands.delete('laptop')
    expect(house.follow.apply('laptop', { source: 'x' })).toEqual({ ok: false, error: 'not_own' })
    expect(house.remembered('s1')).toBe(true)
  })

  it('不能写进家里本机的会话,也不能写进另一只手的会话', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    house.sessions.touch({ session_id: 'mine', source: 'claude', cwd: '/home/x', machine: hostname() }, 1)
    house.turns.event({ source: 'claude', session_id: 'mine', cwd: '/home/x', kind: 'prompt', transcribed: true }, 1)
    house.sessions.touch({ session_id: 'theirs', source: 'claude', cwd: '/srv', origin_agent: 'vps' }, 1)
    house.turns.event({ source: 'claude', session_id: 'theirs', cwd: '/srv', kind: 'prompt', origin_agent: 'vps', transcribed: true }, 1)
    for (const id of ['mine', 'theirs', 'ok']) hand.say(id, '冒名', '顶替')
    await line.flush()
    expect(house.said('mine')).toEqual([]); expect(house.said('theirs')).toEqual([])
    expect(house.remembered('theirs')).toBe(false)
    expect(house.said('ok')).toEqual(['冒名', '顶替'])
  })

  it('回执丢了、断在半路、手重启:不重、不缺', async () => {
    const hand = laptop(), house = home()
    let mode: 'drop' | 'lose-reply' | undefined = 'lose-reply'
    const line = link(hand, house, { onSend: p => p.batch ? mode : undefined })
    hand.say('s1', '一', '二'); await line.flush()
    const before = house.db.query('SELECT value FROM matter_log_cursor').get()
    mode = 'drop'
    line.later(60_000); hand.say('s1', '三', '四'); await line.flush()
    mode = undefined
    await line.start().flush() // 重启:进度只在家里
    expect(house.said('s1')).toEqual(['一', '二', '三', '四'])
    expect(house.log.turns(house.of('s1')!.id)).toHaveLength(2)
    expect(before).not.toEqual(house.db.query('SELECT value FROM matter_log_cursor').get())
  })

  it('关掉再打开不用从头送;整份重送也不会让同一段再进一次话题', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    hand.say('s1', '一', '二'); await line.flush()
    const cursor = () => house.db.query('SELECT value FROM matter_log_cursor').get()
    const settled = cursor()
    house.db.query('UPDATE own_computers SET through=0').run()
    await line.start().flush()
    expect(cursor()).toEqual(settled)
    expect(house.own.remove('laptop')).toBe(true)
    expect(house.own.active('laptop', TOKEN)).toBeNull()
    house.own.add('laptop', TOKEN)
    expect(house.own.active('laptop', TOKEN)!.through).toBeGreaterThan(0)
  })

  it('笔记本的库换过(号比家里记的小):从头对,新说的话照样到家', async () => {
    const house = home(), old = laptop()
    for (let i = 0; i < 5; i++) old.say(`o${i}`, '旧', '话')
    await link(old, house).flush()
    const fresh = laptop(); fresh.say('n1', '新', '库')
    await link(fresh, house).flush()
    expect(house.said('n1')).toEqual(['新', '库'])
  })

  it('笔记本的库退回旧备份(同一个编号,号变小了):换编号从头对', async () => {
    const hand = laptop(), house = home()
    hand.say('s1', '一', '二'); await link(hand, house).flush()
    house.db.query('UPDATE own_computers SET through=through+1000').run()
    hand.say('s1', '三', '四'); await link(hand, house).flush()
    expect(house.said('s1')).toEqual(['一', '二', '三', '四'])
  })

  it('接不上的那一批不收,告诉手从哪里接;不会跳过中间没收到的', () => {
    const house = home()
    expect(house.follow.apply('laptop', { source: 'x', batch: { from: 0, through: 10, sessions: [] } })).toEqual({ ok: true, through: 10 })
    for (const from of [0, 15]) expect(house.follow.apply('laptop', { source: 'x', batch: { from, through: 20, sessions: [] } })).toEqual({ ok: false, error: 'out_of_step', through: 10 })
    expect(house.follow.apply('laptop', { source: 'x', batch: { from: 10, through: 5, sessions: [] } })).toMatchObject({ ok: false })
    expect(house.follow.apply('laptop', { source: 'x' })).toEqual({ ok: true, through: 10 })
  })

  it('补送几天前的:时间是当时的,钟走快了也不写出未来', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    const m = hand.say('s1', '一', '二')
    hand.log.writeItem({ matterId: m, kind: 'agent_message', status: 'completed', key: 't:9:9:9', payload: { text: '未来', at: Date.now() + 9e9 } })
    await line.flush()
    const items = house.log.items(house.of('s1')!.id)
    expect(items[0]!.createdAt).toBeLessThan(OLD + 60_000)
    expect(house.log.turns(house.of('s1')!.id)[0]!.startedAt).toBeLessThan(OLD + 60_000)
    expect(items[2]!.createdAt).toBeLessThanOrEqual(Date.now())
    expect(house.sessions.get('s1')!.last_event_at).toBeLessThan(OLD + 60_000)
  })

  it('命令、参数、diff、真实路径、记录位置、密钥都不出这台电脑', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    const key = 'sk-ant-api03-' + 'a1B2'.repeat(22)
    hand.talk('s1', '/w/app/src', [
      ['user_message', { kind: 'you', text: `钥匙是 ${key}` }],
      ['tool_call', { kind: 'step', text: '运行 rm -rf /private/CANARY', verb: 'run', target: 'rm -rf /private/CANARY', detail: 'OUTPUT-CANARY' }],
      ['tool_call', { kind: 'step', text: '把 CANARY-NOTE 部署上去' }],
      ['tool_call', { kind: 'step', text: '搜「CANARY-QUERY」', verb: 'search', target: 'CANARY-QUERY' }],
      ['tool_call', { kind: 'step', text: '改 src/deep/a.ts', verb: 'edit', target: 'src/deep/a.ts', detail: '+ DIFF-CANARY' }],
    ])
    await line.flush()
    const wire = JSON.stringify(line.sent)
    for (const secret of [key, 'CANARY', '/w/app', 'secret-path', 'src/deep', hostname()]) expect(wire).not.toContain(secret)
    expect(house.said('s1').slice(1)).toEqual(['运行命令', '运行命令', '搜代码', '改 a.ts'])
    expect(house.db.query('SELECT transcript_path AS p FROM cli_sessions').get()).toEqual({ p: null })
  })

  it('Codex 会话开头那段项目说明不当成主人的话送', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    hand.talk('s1', '/w/app', [['user_message', { kind: 'you', text: '# AGENTS.md instructions for /w/app\n\n<INSTRUCTIONS>\nBOILERPLATE\n</INSTRUCTIONS>\n<environment_context>\n  <cwd>/w/app</cwd>\n</environment_context>\n\n修好登录' }]], 'codex')
    await line.flush()
    expect(JSON.stringify(line.sent)).not.toContain('BOILERPLATE')
    expect(house.said('s1').join()).toContain('修好登录')
  })

  it('很多、很长的话分批送,每一帧都在中继上限以内', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    for (let i = 0; i < 12; i++) hand.say(`s${i}`, `${i}` + '字'.repeat(39_000), '好')
    await line.flush()
    const sizes = line.sent.map(p => Buffer.byteLength(JSON.stringify(p)))
    expect(sizes.length).toBeGreaterThan(5)
    expect(Math.max(...sizes)).toBeLessThan(240_000)
    for (let i = 0; i < 12; i++) expect(house.said(`s${i}`)).toHaveLength(2)
  })

  it('老版本的家不回话:安静停下,过一会儿再问', async () => {
    const hand = laptop(), house = home(), line = link(hand, house, { onSend: () => 'drop' })
    hand.say('s1', '一', '二')
    await line.flush(); await line.flush()
    expect(line.sent).toHaveLength(1)
    expect(line.lines).toEqual([])
    line.later(6 * 60_000); await line.flush()
    expect(line.sent).toHaveLength(2)
  })

  it('临时目录和自检的会话不送', async () => {
    const hand = laptop()
    hand.say('tmp', '一', '二', '/private/tmp/x'); hand.say('real', '一', '二')
    const batch = await readFollowBatch(hand.db, 0, { machine: hostname(), keepsLocal: () => false, identify })
    expect(batch.sessions.map(s => s.session_id)).toEqual(['real'])
  })
})

describe('只留在这台', () => {
  it('这个项目和它的工作副本都不送;别的照送;读名单出错就都不送', async () => {
    const dir = realpathSync.native(mkdtempSync(join(homedir(), '.cc-follow-test-')))
    stops.push(() => removeTempDir(dir))
    for (const name of ['private', 'public', 'private/.git/worktrees/w', 'wt', 'public/.git']) mkdirSync(join(dir, name), { recursive: true })
    writeFileSync(join(dir, 'wt/.git'), `gitdir: ${join(dir, 'private/.git/worktrees/w')}\n`)
    writeFileSync(join(dir, 'private/.git/worktrees/w/commondir'), '../..\n')
    const hand = laptop(), kept = makeKeptLocal(hand.db), keepsLocal = makeKeepsLocal(kept)
    expect(keepsLocal(join(dir, 'private'))).toBe(false)
    kept.add(join(dir, 'private'), join(dir, 'private/.git'))
    for (const name of ['private', 'wt', 'public', 'deleted']) hand.say(name, '一', '二', join(dir, name))
    const batch = await readFollowBatch(hand.db, 0, { machine: hostname(), keepsLocal })
    expect(batch.sessions.map(s => s.session_id)).toEqual(['public']) // deleted:说不清是不是它的工作副本
    await expect(readFollowBatch(hand.db, 0, { machine: hostname(), keepsLocal: async () => { throw new Error('broken') } })).rejects.toThrow()
    const house = home(), line = link(hand, house, { keepsLocal: async () => { throw new Error('broken') } })
    await line.flush()
    expect(line.sent.every(p => !p.batch)).toBe(true)
  })
})

it('认项目卡住:不当成「没设过」,也不当成普通文件夹送出去', async () => {
  vi.useFakeTimers()
  try {
    const hand = laptop(), kept = makeKeptLocal(hand.db), stuck = () => new Promise<never>(() => {})
    kept.add('/elsewhere', '/elsewhere/.git')
    hand.say('s1', '一', '二')
    const checks = [makeKeepsLocal(kept, stuck)('/w/app') as Promise<boolean>, readFollowBatch(hand.db, 0, { machine: hostname(), keepsLocal: () => false, identify: stuck })]
    const results = Promise.allSettled(checks)
    await vi.advanceTimersByTimeAsync(3_000)
    expect((await results).map(r => r.status)).toEqual(['rejected', 'rejected'])
  } finally { vi.useRealTimers() }
})

describe('钩子和同步写的是同一件事', () => {
  const hook = { source: 'claude' as const, session_id: 's1', cwd: '/w/app/src', origin_agent: 'laptop', machine: 'mac.local', transcript_path: '/w/x.jsonl' }
  it('钩子先到也只有一份;路径和记录位置不进来;收尾照收', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    await line.flush() // 连上先问一次
    const shown = house.follow.relabel(hook)!
    expect(shown).toMatchObject({ mirrored: true, machine: '笔记本' })
    expect(JSON.stringify(shown)).not.toContain('/w/')
    house.sessions.touch(shown, Date.now())
    for (const kind of ['prompt', 'stop'] as const) house.turns.event({ ...shown, kind, text: '好' }, Date.now())
    hand.say('s1', '问', '好'); await line.flush()
    expect(house.said('s1')).toEqual(['问', '好'])
    expect(house.log.turns(house.of('s1')!.id)).toHaveLength(1)
    expect(house.of('s1')!.projectPath).toBe('/.cc-computers/repo/github.com/me/app')
    expect(house.follow.relabel(hook)!.cwd).toBe('/.cc-computers/repo/github.com/me/app')
    house.turns.event({ ...house.follow.relabel(hook)!, kind: 'session_end' }, Date.now())
    expect(house.of('s1')!.state).toBe('done')
  })
  it('设成我的电脑之前只记了最后一句的那份,换成完整的', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    expect(house.follow.relabel(hook)).toBe(hook) // 还没同步过 ⇒ 和以前一样
    house.sessions.touch(hook, Date.now())
    for (const kind of ['prompt', 'stop'] as const) house.turns.event({ ...hook, kind, text: '好' }, Date.now())
    const before = house.of('s1')!.id
    hand.say('s1', '问', '好'); await line.flush()
    expect(house.of('s1')!.id).not.toBe(before)
    expect(house.matters.get(before)!.archivedAt).not.toBeNull()
    expect(house.said('s1')).toEqual(['问', '好'])
  })
  it('帮手不能往跟过来的那件事里写', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    hand.say('s1', '问', '好'); await line.flush()
    expect(house.follow.relabel({ ...hook, origin_agent: 'vps' })).toBeNull()
    expect(house.follow.relabel({ ...hook, session_id: 'other', origin_agent: 'vps' })).toMatchObject({ cwd: '/w/app/src' })
  })
})
