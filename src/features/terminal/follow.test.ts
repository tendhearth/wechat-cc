import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, hostname, tmpdir as tmpdirOf } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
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
import { makeFollowHand, readFollowBatch, sendsStep } from './follow-hand'
import { makeFollowHome } from './follow-home'
import { withPicturePaths } from './said-pictures'
import { makePlacesStore } from '../../adapters/store/places-store'
import { makePlaceMerges } from '../../adapters/store/place-merges'
import { placeKey } from '../roster'
import { folderFacts, keepFolder, makeHoldOf, makeLookAt, type HoldOf, type LookAt } from './keeps-local'
import { feedActivity } from './cli-activity'
import { makeBrainForwarder } from './brain-forward'
import { makeAgyFollow } from './agy-follow'
import { openSqlite } from '../../lib/runtime/sqlite'

const OLD = Date.parse('2026-12-10T08:00:00Z')
const TOKEN = 'token-of-the-laptop-0000'
const ID = { key: '/w/app/.git', roots: ['/w/app'], names: ['app'], repo: 'github.com/me/app' }
const identify = async (path: string) => path.startsWith('/w/app') ? ID : path.startsWith('/w/other') ? { key: '/w/other/.git', roots: [], names: ['other'], repo: 'github.com/me/other' } : null
const look = makeLookAt(identify), free = () => null, HELD = { active: true, cursor: 0, at: 0 }
const stops: Array<() => unknown> = []
afterEach(async () => { while (stops.length) await stops.pop()!() })
const open = () => { const db = openTestDb(); stops.push(() => db.close()); return db }

/** 笔记本:钩子和记录写进库的那几步。 */
function laptop(db: Db = open()) {
  let now = OLD
  const log = makeMatterLog(db, () => now), matters = makeMatterStore(db, () => now)
  const turns = makeTerminalTurnLog({ db, log, matters }), sessions = makeCliSessionStore(db, () => now)
  let line = 0
  function talk(id: string, cwd: string, steps: Array<[kind: 'user_message' | 'agent_message' | 'tool_call', payload: Record<string, unknown>]>, source: 'claude' | 'codex' | 'agy' = 'claude') {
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
  return { db, log, matters, turns, talk, say, jump() { now = Date.now() + 1 } }
}

function home(opts: { own?: boolean } = {}) {
  const db = open(), own = makeOwnComputers(db), sessions = makeCliSessionStore(db)
  const hands = new Map([['laptop', { token: TOKEN, name: '笔记本' }], ['vps', { token: 'token-of-the-vps-000000', name: '海外' }]])
  if (opts.own !== false) own.add('laptop', TOKEN)
  const follow = makeFollowHome({ db, own, sessions, credential: id => hands.get(id) ?? null, known: id => hands.has(id) })
  const matters = makeMatterStore(db), log = makeMatterLog(db)
  const turns = makeTerminalTurnLog({ db, log, matters })
  const of = (session: string) => matters.findBySurface('cli', session)
  const said = (session: string) => log.items(of(session)!.id).map(i => i.payload.text)
  const remembered = (session: string) => topicMatterAccess(db, localTopicContext('owner'), [of(session)!.id]).entryAllowed.has(of(session)!.id)
  return { db, own, sessions, hands, follow, matters, log, turns, of, said, remembered }
}

/** 一条直通的线;onSend 可以在中间弄断它。 */
function link(hand: ReturnType<typeof laptop>, house: ReturnType<typeof home>, opts: { as?: string; holdOf?: HoldOf; look?: LookAt; onSend?: (p: CliSyncRequestT) => 'drop' | 'lose-reply' | void } = {}) {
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
    const f = makeFollowHand({ db: hand.db, client, machine: hostname(), holdOf: opts.holdOf ?? free, look: opts.look ?? look, log: l => lines.push(l), now: () => now })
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

  it('旧大脑在笔记本上时存下的「地方」(本地路径),笔记本送来同一个仓库以后认得出是同一个、并成一行', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    const places = makePlacesStore(house.db)
    places.add([{ key: placeKey('/w/app'), root: '/w/app', name: 'app', position: 0, hidden: false }], 1)
    hand.say('s1', '数据库用哪个', '定了:用 SQLite')
    await line.flush()
    makePlaceMerges(house.db, placeKey).adoptLegacy({ localExists: () => false, now: 2 })
    expect(places.list().map(r => [r.root, r.position])).toEqual([['/.cc-computers/repo/github.com/me/app', 0]])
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
    expect(house.follow.apply('laptop', { source: 'x', batch: { from: 0, through: 10, sessions: [] } })).toMatchObject({ ok: true, through: 10 })
    for (const from of [0, 15]) expect(house.follow.apply('laptop', { source: 'x', batch: { from, through: 20, sessions: [] } })).toEqual({ ok: false, error: 'out_of_step', through: 10 })
    expect(house.follow.apply('laptop', { source: 'x', batch: { from: 10, through: 5, sessions: [] } })).toMatchObject({ ok: false })
    expect(house.follow.apply('laptop', { source: 'x' })).toMatchObject({ ok: true, through: 10 })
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

  it('从手机发来的图:话照样到家,图在笔记本哪个文件夹不说', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    const path = '/Users/me/.claude/channels/wechat/session-pictures/0b0b0b0b-0000-4000-8000-000000000000/0a0a0a0a-0000-4000-8000-000000000000.png'
    hand.talk('s1', '/w/app', [['user_message', { kind: 'you', text: withPicturePaths('看看哪里不对', [path]), images: 1 }], ['user_message', { kind: 'you', text: withPicturePaths('再看这张', [path]) }]])
    await line.flush()
    expect(house.said('s1')).toEqual(['看看哪里不对', '再看这张\n[图片 ×1]'])
    expect(JSON.stringify(line.sent)).not.toContain('session-pictures')
  })

  it('agy 的对话也跟到家里(source agy,主人说的那一句)', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    hand.talk('agy-1', '/w/app', [['user_message', { kind: 'you', text: '把登录页改一下' }]], 'agy')
    await line.flush()
    expect(line.sent.flatMap(p => p.batch?.sessions.map(x => x.source) ?? [])).toEqual(['agy'])
    expect(house.said('agy-1')).toEqual(['把登录页改一下'])
    expect(house.sessions.get('agy-1')).toMatchObject({ source: 'agy' })
  })

  it('agy-follow 读库记下的对话,原样跟到家里', async () => {
    const dir = mkdtempSync(join(tmpdirOf(), 'agy-follow-')); stops.push(() => removeTempDir(dir))
    const path = join(dir, 'conversation_summaries.db')
    const agy = openSqlite(path, { create: true, readwrite: true }); stops.push(() => agy.close())
    const at = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '000+00:00')
    agy.exec(`CREATE TABLE conversation_summaries (conversation_id text, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "", last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL, nesting_depth integer NOT NULL DEFAULT 0, killed numeric NOT NULL DEFAULT false, last_user_input_time datetime NOT NULL, PRIMARY KEY (conversation_id))`)
    agy.query('INSERT INTO conversation_summaries (conversation_id,title,preview,last_modified_time,workspace_uris,last_user_input_time) VALUES (?,?,?,?,?,?)')
      .run('agy-c1', '登录页', '把登录页改一下', at(Date.now() - 60_000), JSON.stringify([pathToFileURL(resolve('/w/app')).href]), at(Date.now() - 120_000))
    // Windows 上工作目录带盘符,认项目的替身只认 /w/app
    const posix = (p: string) => p.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')
    const hand = laptop(), house = home(), line = link(hand, house, { look: makeLookAt(p => identify(posix(p))) })
    makeAgyFollow({ path, log: hand.log, matters: hand.matters, sessions: makeCliSessionStore(hand.db), turns: hand.turns, machine: hostname() }).run()
    await line.flush()
    expect(house.said('agy-c1')).toEqual(['把登录页改一下'])
    expect(house.of('agy-c1')).toMatchObject({ kind: 'terminal', title: '登录页', projectPath: '/.cc-computers/repo/github.com/me/app' })
    expect(house.sessions.get('agy-c1')).toMatchObject({ source: 'agy' })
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
    const batch = await readFollowBatch(hand.db, 0, { machine: hostname(), holdOf: free, look })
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
    const hand = laptop(), kept = makeKeptLocal(hand.db), holdOf = makeHoldOf(kept, makeLookAt())
    expect(holdOf(join(dir, 'private'))).toBeNull()
    await keepFolder(kept, join(dir, 'private'))
    for (const name of ['private', 'wt', 'public', 'deleted']) hand.say(name, '一', '二', join(dir, name))
    const batch = await readFollowBatch(hand.db, 0, { machine: hostname(), holdOf, look })
    expect(batch.sessions.map(s => s.session_id)).toEqual(['public']) // deleted:说不清是不是它的工作副本
    await expect(readFollowBatch(hand.db, 0, { machine: hostname(), holdOf: async () => { throw new Error('broken') }, look })).rejects.toThrow()
    const house = home(), line = link(hand, house, { holdOf: async () => { throw new Error('broken') } })
    await line.flush()
    expect(line.sent.every(p => !p.batch)).toBe(true)
  })
})

describe('认项目', () => {
  it('磁盘一时没回话:这一趟不送;一直不回话:只搁置认不出的,不堵住别的', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const hand = laptop(), house = home()
      const rawLook = makeLookAt(async p => p.startsWith('/w/stuck') ? new Promise<never>(() => {}) : identify(p))
      let reading = 0
      const stuckLook: LookAt = async p => { if (p.startsWith('/w/stuck')) return rawLook(p); reading++; try { return await rawLook(p) } finally { reading-- } }
      const line = link(hand, house, { look: stuckLook })
      hand.say('s1', '一', '二', '/w/stuck'); hand.say('s2', '三', '四')
      // 磁盘是真的,钟是假的:读得完的都读完了才拨钟,不然机器一慢,正常的项目也会算成超时
      const wait = async <T>(work: Promise<T>) => { let done = false; void work.then(() => { done = true }, () => { done = true }); while (!done) { for (let i = 0; i < 20 || reading; i++) await new Promise(r => setImmediate(r)); await vi.advanceTimersByTimeAsync(100) } return work }
      const go = async () => { await wait(line.flush()); line.later(31_000) }
      await go(); await go()
      expect(house.of('s2')).toBeNull()
      await go()
      expect(house.said('s2')).toEqual(['三', '四'])
      expect(house.of('s1')!.projectPath).toMatch(/^\/\.cc-computers\/at\/laptop\/\w+\/stuck$/)
      // 有「只留在这台」的名单时,一直认不出 ⇒ 当它在名单里
      const kept = makeKeptLocal(hand.db)
      kept.add('/elsewhere', { key: '/elsewhere/.git', repo: null, own: [] })
      expect(await wait(Promise.resolve(makeHoldOf(kept, stuckLook)('/w/stuck')))).toMatchObject({ active: true })
      const never = makeHoldOf(kept, makeLookAt(() => new Promise<never>(() => {})))
      for (const want of ['rejected', 'rejected', 'fulfilled']) {
        expect((await wait(Promise.allSettled([never('/w/x')])))[0]).toMatchObject(want === 'fulfilled' ? { status: want, value: { active: true } } : { status: want })
      }
    } finally { vi.useRealTimers() }
  })

  it('文件夹名特别长也送得过去,不会把后面的堵住', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    hand.say('long', '一', '二', '/w/' + '长'.repeat(240)); hand.say('s2', '三', '四'); await line.flush()
    expect(house.said('long')).toEqual(['一', '二']); expect(house.said('s2')).toEqual(['三', '四'])
  })
})

describe('评审找出来的(2026-12-17)', () => {
  const real = () => { const dir = realpathSync.native(mkdtempSync(join(homedir(), '.cc-follow-test-'))); stops.push(() => removeTempDir(dir)); return dir }

  it('模型给命令写的说明,不管怎么开头都不送', async () => {
    const hand = laptop(), house = home(), line = link(hand, house), steps: Array<Record<string, unknown>> = []
    const jsonl = ['用 ssh 登录 prod-db-7', '读 客户张三的合同', '改 hosts 指向 10.1.2.3', '写 CANARY'].map((description, i) => JSON.stringify({ type: 'assistant', timestamp: `2026-12-10T01:00:0${i}Z`, message: { content: [{ type: 'tool_use', id: `x${i}`, name: 'Bash', input: { command: 'CMD', description } }] } })).join('\n')
    feedActivity(jsonl, 'claude', { last: () => null, push: (it: object) => { steps.push({ ...it }); return 1 }, update() {}, claim() {}, take: () => null } as never)
    expect(steps).toHaveLength(4)
    hand.talk('s1', '/w/app', steps.map(s => ['tool_call', s]))
    await line.flush()
    expect(house.said('s1')).toEqual(Array(4).fill('运行命令'))
    for (const leak of ['prod-db-7', '张三', '10.1.2.3', 'CANARY', 'CMD']) expect(JSON.stringify(line.sent)).not.toContain(leak)
  })

  it('人在座时权限提示一个字不出去;不在时送出的话先打码,也不说记录文件在哪', async () => {
    const event = vi.fn(async () => 'scheduled' as const)
    const fwd = makeBrainForwarder({ relay: { ready: () => true, event, permission: vi.fn() } as never, projectName: () => 'app', log: () => {} })
    const base = { source: 'claude' as const, session_id: 's1', cwd: '/w/app', transcript_path: '/w/secret-path.jsonl', machine: 'mac' }
    expect(await fwd.event({ ...base, kind: 'permission', text: 'Bash: mysql -pHUNTER2', idle_s: 1 })).toBe('noop')
    expect(event).not.toHaveBeenCalled()
    const key = 'sk-ant-api03-' + 'a1B2'.repeat(22)
    await fwd.event({ ...base, kind: 'stop', text: `钥匙 ${key}`, idle_s: 900 })
    expect(event).toHaveBeenCalledOnce()
    await fwd.event({ ...base, kind: 'permission', text: 'Bash: rm CANARY' }) // 说不清人在不在
    expect(event).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Bash' }))
    expect(JSON.stringify(event.mock.calls)).not.toContain(key)
    expect(JSON.stringify(event.mock.calls)).not.toContain('secret-path')
  })

  it('中途去过临时目录的会话,话照样送,算在原来的项目里', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    hand.say('s1', '一', '二'); hand.say('s1', '三', '定了:SQLite', '/private/tmp/x'); await line.flush()
    expect(house.said('s1')).toEqual(['一', '二', '三', '定了:SQLite'])
    expect(house.remembered('s1')).toBe(true)
  })

  function midTurn(hand: ReturnType<typeof laptop>, id: string) {
    const at = Date.now()
    hand.turns.event({ source: 'claude', session_id: id, cwd: '/w/app', machine: hostname(), kind: 'prompt', transcribed: true }, at)
    hand.log.writeItem({ matterId: hand.matters.findBySurface('cli', id)!.id, kind: 'user_message', status: 'completed', key: 't:9:1:0', payload: { text: '开始', at } })
  }
  const finish = (hand: ReturnType<typeof laptop>, id: string) => {
    hand.log.writeItem({ matterId: hand.matters.findBySurface('cli', id)!.id, kind: 'agent_message', status: 'completed', key: 't:9:2:0', payload: { text: '私密', at: Date.now() } })
    hand.turns.event({ source: 'claude', session_id: id, cwd: '/w/app', machine: hostname(), kind: 'stop', transcribed: true }, Date.now())
  }

  it('做到一半设成只留在这台:家里不再显示在做;没送过的会话连会话号都不说', async () => {
    const hand = laptop(), house = home(); let held: typeof HELD | null = null
    const line = link(hand, house, { holdOf: () => held })
    midTurn(hand, 's1'); await line.flush()
    expect(house.of('s1')!.state).toBe('working')
    held = HELD
    finish(hand, 's1'); hand.say('never-sent', '一', '二'); await line.flush()
    expect(house.of('s1')!.state).toBe('open')
    expect(house.said('s1')).toEqual(['开始'])
    expect(JSON.stringify(line.sent)).not.toContain('never-sent')
  })

  it('做到一半关了「我的电脑」:家里不再显示在做,之后的话不收', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    midTurn(hand, 's1'); midTurn(hand, 's2'); await line.flush()
    house.own.remove('laptop')
    const shown = house.follow.relabel({ source: 'claude', session_id: 's1', cwd: '/w/app', origin_agent: 'laptop' })!
    house.turns.event({ ...shown, kind: 'stop', text: '私密' }, Date.now())
    for (const id of ['s1', 's2']) { expect(house.of(id)!.state).toBe('open'); expect(house.said(id)).toEqual(['开始']) }
  })

  it('关着期间说的话,取消以后也不补送;之后说的照送', async () => {
    const dir = real(), hand = laptop(), house = home(), kept = makeKeptLocal(hand.db)
    const holdOf = makeHoldOf(kept, makeLookAt())
    await keepFolder(kept, dir)
    hand.say('s1', '私密', '私密', dir); await link(hand, house, { holdOf }).flush()
    expect(kept.release(await folderFacts(dir))).toEqual({ released: [dir], still: [] })
    expect(kept.list()).toEqual([])
    hand.jump(); hand.say('s1', '以后', '照常', dir); await link(hand, house, { holdOf }).flush()
    expect(house.said('s1')).toEqual(['以后', '照常'])
  })

  it('贴的图:没设过的、取消以后才贴的给取;关着期间贴的、说不清什么时候贴的不给', async () => {
    const hand = laptop(), you = (id: string, more: object) => hand.talk(id, '/w/app', [['user_message', { kind: 'you', text: '看图', images: 1, ...more }]])
    const ask = (id: string, hold: { active: boolean; cursor: number; at: number } | null, key?: string) => {
      const k = key ?? hand.db.query<{ k: string }, [string]>('SELECT item_key AS k FROM matter_items WHERE matter_id=? ORDER BY seq LIMIT 1').get(hand.matters.findBySurface('cli', id)!.id)!.k
      return sendsStep(hand.db, id, k, { machine: hostname(), holdOf: () => hold, look, kept: () => '' })
    }
    you('dated', {}); you('undated', { at: null }); you('plain', { images: undefined })
    const top = hand.db.query<{ value: number }, []>('SELECT value FROM matter_log_cursor').get()!.value
    expect(await Promise.all([ask('dated', null), ask('undated', null), ask('plain', null), ask('dated', null, 't:9:9:0')])).toEqual([true, true, false, false])
    const before = { active: false, cursor: 0, at: OLD - 1 }, after = { active: false, cursor: top, at: OLD + 3_600_000 }
    expect(await Promise.all([ask('dated', before), ask('undated', before), ask('dated', after), ask('dated', HELD)])).toEqual([true, false, false, false])
    // 名单已经看过、还在认项目的时候,主人把它设成只留在这台
    let list = '', known = () => {}
    const slow = new Promise<void>(r => { known = r }), key = hand.db.query<{ k: string }, [string]>('SELECT item_key AS k FROM matter_items WHERE matter_id=? ORDER BY seq LIMIT 1').get(hand.matters.findBySurface('cli', 'dated')!.id)!.k
    const asking = sendsStep(hand.db, 'dated', key, { machine: hostname(), holdOf: free, look: async p => { await slow; return look(p) }, kept: () => list })
    await new Promise(r => setImmediate(r)); list = '/w/app'; known()
    expect(await asking).toBe(false)
  })
  it('只取消点名的那一个:在里面的子文件夹取消不了上级,也放不开旁边的', async () => {
    const dir = real(), kept = makeKeptLocal(open())
    mkdirSync(join(dir, 'blog/.git'), { recursive: true }); mkdirSync(join(dir, 'diary'))
    await keepFolder(kept, dir); await keepFolder(kept, join(dir, 'blog'))
    expect(kept.release(await folderFacts(join(dir, 'diary')))).toEqual({ released: [], still: [dir] })
    expect(kept.release(await folderFacts(join(dir, 'blog')))).toEqual({ released: [join(dir, 'blog')], still: [dir] })
    expect((await makeHoldOf(kept, makeLookAt())(join(dir, 'diary')))?.active).toBe(true)
  })

  it('做到一半取消:这一轮后来才读进库的话也不送;家里原来显示在做的那一轮收掉', async () => {
    const dir = real(), hand = laptop(), house = home(), kept = makeKeptLocal(hand.db), holdOf = makeHoldOf(kept, makeLookAt())
    const at = Date.now() - 60_000, id = () => hand.matters.findBySurface('cli', 's1')!.id
    const ev = (kind: 'prompt' | 'stop', t: number) => hand.turns.event({ source: 'claude', session_id: 's1', cwd: dir, machine: hostname(), kind, transcribed: true }, t)
    const step = (n: number, text: string, t: number) => hand.log.writeItem({ matterId: id(), turnId: hand.log.turns(id()).at(-1)!.id, kind: 'agent_message', status: 'completed', key: `t:8:${n}:0`, payload: { text, at: t } })
    ev('prompt', at); step(1, '公开', at); await link(hand, house, { holdOf }).flush()
    expect(house.of('s1')!.state).toBe('working')
    await keepFolder(kept, dir)
    kept.release(await folderFacts(dir))
    step(2, '私密问', at + 1); step(3, '私密答', Date.now() + 5_000); ev('stop', Date.now())
    const line = link(hand, house, { holdOf }); await line.flush()
    expect(JSON.stringify(line.sent)).not.toContain('私密')
    expect(house.said('s1')).toEqual(['公开'])
    expect(house.of('s1')!.state).toBe('open')
    expect(house.log.turns(house.of('s1')!.id)).toMatchObject([{ status: 'completed' }])
  })

  it('临时目录里的工作副本属于只留在这台的项目:整条不送', async () => {
    const hand = laptop(), house = home(), line = link(hand, house, { holdOf: p => p.startsWith('/private/tmp/') ? HELD : null })
    hand.say('s1', '一', '二'); hand.say('s1', '私密', '私密', '/private/tmp/secret-wt'); await line.flush()
    expect(house.of('s1')).toBeNull()
  })

  it('去过的临时目录删了、又有不相干的名单:只扣那一轮,别的照送', async () => {
    const dir = real(), hand = laptop(), house = home(), kept = makeKeptLocal(hand.db), seen = makeLookAt()
    for (const n of ['secret', 'open/.git']) mkdirSync(join(dir, n), { recursive: true })
    await keepFolder(kept, join(dir, 'secret'))
    const open_ = join(dir, 'open')
    hand.say('s1', '一', '二', open_); hand.say('s1', '临时', '临时', '/private/tmp/cc-follow-gone'); hand.say('s1', '三', '重要结论', open_)
    await link(hand, house, { holdOf: makeHoldOf(kept, seen), look: seen }).flush()
    expect(house.said('s1')).toEqual(['一', '二', '三', '重要结论'])
  })

  it('打断以后取消,再问新的(并进了旧的那一轮):新问题照送,之前的不送', async () => {
    const dir = real(), hand = laptop(), house = home(), kept = makeKeptLocal(hand.db)
    await keepFolder(kept, dir)
    const ev = (kind: 'prompt' | 'stop', t: number) => hand.turns.event({ source: 'claude', session_id: 's1', cwd: dir, machine: hostname(), kind, transcribed: true }, t)
    ev('prompt', Date.now() - 60_000)
    const m = hand.matters.findBySurface('cli', 's1')!.id, turnId = hand.log.turns(m)[0]!.id
    const step = (n: number, kind: 'user_message' | 'agent_message', text: string, at: number) => hand.log.writeItem({ matterId: m, turnId, kind, status: 'completed', key: `t:8:${n}:0`, payload: { text, at } })
    kept.release(await folderFacts(dir))
    const t = Date.now()
    step(1, 'user_message', '私密问', t - 50_000); step(2, 'agent_message', '私密答', t + 1_000)
    step(3, 'user_message', '新问题', t + 2_000); step(4, 'agent_message', '新决定', t + 3_000); ev('stop', t + 4_000)
    await link(hand, house, { holdOf: makeHoldOf(kept, makeLookAt()) }).flush()
    expect(house.said('s1')).toEqual(['新问题', '新决定'])
  })

  it('做完就删掉的工作副本:删之前认出过的,最后的话照样送', async () => {
    const dir = real(), hand = laptop(), house = home(), kept = makeKeptLocal(hand.db), seen = makeLookAt()
    for (const n of ['secret/.git', 'wt/.git']) mkdirSync(join(dir, n), { recursive: true })
    await keepFolder(kept, join(dir, 'secret'))
    const line = link(hand, house, { holdOf: makeHoldOf(kept, seen), look: seen })
    hand.say('s1', '一', '二', join(dir, 'wt')); await line.flush()
    renameSync(join(dir, 'wt'), join(dir, 'secret/moved'))
    hand.say('s1', '三', '已合入', join(dir, 'wt')); await line.flush()
    expect(house.said('s1')).toEqual(['一', '二', '三', '已合入'])
  })

  it('关了开关以后又批过一张卡:不会一直停在在做', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    hand.say('s1', '一', '二'); await line.flush(); house.own.remove('laptop')
    house.turns.permissionAsked({ source: 'claude', session_id: 's1', cwd: '/x', tool_name: 'Bash' }, Date.now())
    house.follow.apply('laptop', { source: 'x' })
    expect(house.of('s1')!.state).toBe('waiting') // 刚开的卡还等着批
    house.turns.permissionSettled('s1', 'allow'); house.follow.apply('laptop', { source: 'x' })
    expect(house.of('s1')!.state).toBe('open')
  })

  it('改名、挪走、第二份克隆、符号链接:还是只留在这台', async () => {
    const dir = real(), kept = makeKeptLocal(open()), until = async (name: string) => !!(await makeHoldOf(kept, makeLookAt())(join(dir, name)))?.active
    const clone = (name: string, url?: string) => { mkdirSync(join(dir, name, '.git/worktrees/w'), { recursive: true }); if (url) writeFileSync(join(dir, name, '.git/config'), `[remote "origin"]\n url = ${url}\n`) }
    clone('a', 'git@github.com:me/a.git'); clone('a2', 'https://github.com/me/a'); clone('b'); clone('free')
    mkdirSync(join(dir, 'plain/sub'), { recursive: true }); symlinkSync(join(dir, 'plain'), join(dir, 'alias'))
    mkdirSync(join(dir, 'wt')); writeFileSync(join(dir, 'wt/.git'), `gitdir: ${join(dir, 'b/.git/worktrees/w')}\n`); writeFileSync(join(dir, 'b/.git/worktrees/w/commondir'), '../..\n')
    for (const name of ['a', 'b', 'plain']) await keepFolder(kept, join(dir, name))
    expect(await Promise.all(['a2', 'alias/sub', 'wt', 'free'].map(until))).toEqual([true, true, true, false])
    renameSync(join(dir, 'b'), join(dir, 'b-renamed')); renameSync(join(dir, 'plain'), join(dir, 'plain-renamed'))
    expect(await Promise.all(['b-renamed', 'wt', 'plain-renamed/sub', 'free'].map(until))).toEqual([true, true, true, false])
  })

  it('换了名字重新配对:老会话接着写同一件事,还进得了记忆;那台还接着时不能接管', async () => {
    const hand = laptop(), house = home()
    hand.say('s1', '一', '二'); await link(hand, house).flush()
    house.hands.set('mbp', { token: 'another-token-00000', name: '新笔记本' }); house.own.add('mbp', 'another-token-00000')
    hand.say('s1', '三', '四')
    const early = link(hand, house, { as: 'mbp' }); await early.flush()
    expect(house.said('s1')).toEqual(['一', '二'])
    expect(early.lines.join()).toContain('没收')
    house.hands.delete('laptop'); house.db.query("UPDATE own_computers SET through=0 WHERE hand_id='mbp'").run()
    await link(hand, house, { as: 'mbp' }).flush()
    expect(house.said('s1')).toEqual(['一', '二', '三', '四'])
    expect(house.remembered('s1')).toBe(true)
    expect(house.sessions.get('s1')).toMatchObject({ origin_agent: 'mbp', machine: '新笔记本' })
  })

  it('库退回旧备份以后又说了很多(号已经超过家里记的):也认得出,不漏', async () => {
    const hand = laptop(), house = home()
    hand.say('s1', '一', '二'); await link(hand, house).flush()
    const old = hand.db.query<{ token: string; marks: string }, []>('SELECT token, marks FROM follow_source').get()!
    hand.say('s1', '三', '四'); await link(hand, house).flush()
    // 另一份从备份恢复的库:同一个编号,只记得退回之前送的那批
    const back = laptop()
    back.db.query('INSERT INTO follow_source(id,token,marks) VALUES(1,?,?)').run(old.token, old.marks)
    for (let i = 0; i < 4; i++) back.say(`n${i}`, '新说的', `决定 ${i}`)
    await link(back, house).flush()
    for (let i = 0; i < 4; i++) expect(house.said(`n${i}`)).toEqual(['新说的', `决定 ${i}`])
  })

  it('中途换了项目:每一轮算在它自己的项目里', async () => {
    const hand = laptop(), house = home(), line = link(hand, house)
    hand.say('s1', 'app 的事', '定了 A'); hand.say('s1', 'other 的事', '定了 B', '/w/other'); await line.flush()
    const at = (name: string) => `/.cc-computers/repo/github.com/me/${name}`
    expect(house.log.turns(house.of('s1')!.id).map(t => t.policy?.['cwd'])).toEqual([at('app'), at('other')])
    expect(house.of('s1')!.projectPath).toBe(at('app'))
    expect(house.sessions.get('s1')!.cwd).toBe(at('other'))
  })

  it('家里重启后第一个新会话,钩子先到:路径照样不进来', async () => {
    const hand = laptop(), house = home()
    await link(hand, house).flush()
    const again = makeFollowHome({ db: house.db, own: house.own, sessions: house.sessions, credential: id => house.hands.get(id) ?? null, known: id => house.hands.has(id) })
    expect(JSON.stringify(again.relabel({ source: 'claude', session_id: 'new', cwd: '/w/app', origin_agent: 'laptop', transcript_path: '/w/x.jsonl' }))).not.toContain('"/w/')
  })

  it('批准卡比那一轮先到:那一轮做完就收掉,不一直「等你」;下一轮的卡不动', async () => {
    const hand = laptop(), house = home(), line = link(hand, house); await line.flush()
    const ask = (at: number) => { const shown = house.follow.relabel({ source: 'claude', session_id: 's1', cwd: '/w/app', origin_agent: 'laptop' })!; house.sessions.touch(shown, at); house.turns.permissionAsked({ ...shown, tool_name: 'Bash' }, at) }
    ask(OLD); house.db.query("UPDATE matter_items SET created_at=? WHERE kind='permission'").run(OLD)
    expect(house.of('s1')!.state).toBe('waiting')
    hand.say('s1', '一', '二'); await line.flush()
    expect(house.of('s1')!.state).toBe('open')
    ask(Date.now()); hand.say('s1', '三', '四'); await line.flush()
    expect(house.of('s1')!.state).toBe('waiting')
  })

  it('登记清掉以后,帮手不能往家里本机的老会话里写', () => {
    const house = home()
    house.turns.event({ source: 'claude', session_id: 'mine', cwd: '/home/x', kind: 'prompt' }, 1)
    house.turns.event({ source: 'claude', session_id: 'theirs', cwd: '/srv', kind: 'prompt', origin_agent: 'vps' }, 1)
    house.turns.ensure({ source: 'claude', session_id: 'quiet', cwd: '/home/x' })
    expect(['mine', 'theirs', 'brand-new', 'quiet'].map(id => house.follow.ownsUnregistered('vps', id))).toEqual([false, true, true, false])
  })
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
