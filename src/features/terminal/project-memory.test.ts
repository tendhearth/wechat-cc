import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDb } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { makeProjectMemory, makeProjectTopicResolver, projectIdentity, resolveProjectTopic, renderProjectMemory, pickHere, type ProjectIdentity } from './project-memory'
import type { MatchTopic } from '../../domain/topic-match'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { makeTerminalTurnLog } from '../../adapters/store/terminal-turns'
import { makeMatterLog } from '../../adapters/store/matter-log'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const temp = () => { const d = realpathSync.native(mkdtempSync(join(tmpdir(), 'cc-project-memory-'))); dirs.push(d); return d }
const repo: ProjectIdentity = { roots: ['/Users/u/Documents/tendhearth/wechat-cc', '/Users/u/Documents/tendhearth/wt-xxx'], names: ['wechat-cc'], key: '/Users/u/Documents/tendhearth/wechat-cc/.git' }
const topic = (id = 'cc', title = 'Tendhearth CC', aliases = ['wechat-cc']): MatchTopic => ({ id, title, aliases, tags: [], summary: 'PRIVATE SUMMARY', lastActive: '', entries: [{ id: 'e1', kind: 'progress', line: '待补会话入口', body: 'secret@example.invalid', due: null, updatedTs: '2026-11-08' }] })

describe('cwd → topic conservative evaluation table', () => {
  it.each([
    ['/Users/u/Documents/tendhearth/wechat-cc', repo, 'cc'],
    ['/Users/u/Documents/tendhearth/wt-xxx/src', repo, 'cc'],
    ['/Users/u/Documents/Project Nategu/check', { roots: ['/Users/u/Documents/Project Nategu/check'], names: ['check'], key: '/check/.git' }, null],
    ['/tmp', null, null],
  ])('%s maps only from project evidence', (cwd, identity, expected) => {
    expect(resolveProjectTopic(cwd, identity, [topic()], []).topicId).toBe(expected)
  })
  it('exact names only; conflicting history or aliases abstain', () => {
    expect(resolveProjectTopic(repo.roots[0]!, repo, [topic('near', 'wechat-cc-helper', [])], []).topicId).toBeNull()
    expect(resolveProjectTopic(repo.roots[0]!, repo, [topic(), topic('other')], []).reason).toBe('ambiguous')
    expect(resolveProjectTopic(repo.roots[0]!, repo, [topic(), topic('bx', 'bx', [])], [{ topicId: 'bx', cwd: repo.roots[1]! }]).reason).toBe('ambiguous')
  })
  it('history works without name match; path boundaries prevent sibling confusion', () => {
    expect(resolveProjectTopic(repo.roots[1]! + '/src', repo, [topic('history', 'CC 开发', [])], [{ topicId: 'history', cwd: repo.roots[0]! + '/src' }])).toMatchObject({ topicId: 'history', reason: 'history' })
    expect(resolveProjectTopic('/tmp/ab', null, [topic()], [{ topicId: 'cc', cwd: '/tmp/a' }]).topicId).toBeNull()
    expect(resolveProjectTopic('/project', null, [topic()], [{ topicId: 'cc', cwd: '/project' }]).topicId).toBe('cc')
    expect(resolveProjectTopic('/project/other', null, [topic()], [{ topicId: 'cc', cwd: '/project' }]).topicId).toBeNull()
  })
})

it('slow identity returns no context and logs timeout once', async () => {
  const db = openTestDb(), threads = makeThreadsStore(db), logs: string[] = []
  try {
    const id = await threads.create({ chatId: 'owner', title: 'wechat-cc', private: false, summary: '', facets: [], tags: [], episodes: [] })
    await threads.addEntry({ threadId: id, kind: 'progress', line: '尚未完成' })
    const get = makeProjectMemory({ db, config: () => ({ enabled: true, owner: 'owner' }), identity: () => new Promise(() => {}), timeoutMs: 20, log: l => logs.push(l) })
    expect(await get({ source: 'claude', session_id: 'slow', cwd: '/repo' })).toEqual({ context: '', reason: 'timeout' })
    expect(logs).toHaveLength(1); expect(logs[0]).toContain('chars=0 reason=timeout')
  } finally { db.close() }
})

it('real terminal provenance survives session pruning and consolidation; marked-wrong source loses mapping', async () => {
  const db = openTestDb(), threads = makeThreadsStore(db), matters = makeMatterStore(db)
  try {
    const turns = makeTerminalTurnLog({ db, matters, log: makeMatterLog(db) })
    turns.event({ source: 'claude', kind: 'prompt', session_id: 'history-session', cwd: repo.roots[0]! }, 1000)
    const matterId = matters.findBySurface('cli', 'history-session')!.id
    expect(matters.get(matterId)?.ownerChatId).toBeNull() // actual terminal matters are not chat-bound
    const id = await threads.create({ chatId: 'owner', title: 'CC 开发', aliases: [], summary: '', private: false, facets: [], tags: [], episodes: [] })
    const source = await threads.addEntry({ threadId: id, kind: 'progress', line: '历史来源', source: 'work', matterId })
    const replacement = await threads.addEntry({ threadId: id, kind: 'progress', line: '整理后的进展' })
    await threads.updateEntry(source, { status: 'superseded', supersededBy: replacement })
    db.query('DELETE FROM cli_sessions WHERE session_id=?').run('history-session')
    const get = makeProjectMemory({ db, config: () => ({ enabled: true, owner: 'owner' }), identity: async () => repo, log: () => {} })
    const req = { source: 'codex' as const, session_id: 'new-session', cwd: repo.roots[1]! + '/src' }
    expect(await get(req)).toMatchObject({ reason: 'history', context: expect.stringContaining('整理后的进展') })
    await threads.addEntry({ threadId: id, kind: 'fact', line: '这个话题的另一条事实' })
    await threads.updateEntry(replacement, { status: 'superseded' }) // existing mark-wrong path
    expect(await get(req)).toMatchObject({ reason: 'no_match', context: '' })
    await threads.updateEntry(replacement, { status: 'live' })
    await threads.updateEntry(source, { supersededBy: null })
    expect(await get(req)).toMatchObject({ reason: 'no_match', context: '' })
  } finally { db.close() }
})

it('一件事记了很多条、聊了很多轮 ⇒ 去过的文件夹只查一遍,不在每条记忆上重复', async () => {
  const db = openTestDb(), threads = makeThreadsStore(db), matters = makeMatterStore(db)
  try {
    const turns = makeTerminalTurnLog({ db, matters, log: makeMatterLog(db) })
    for (let i = 0; i < 60; i++) turns.event({ source: 'claude', kind: 'prompt', session_id: 'long', cwd: repo.roots[i % 2]! }, 1000 + i)
    const matterId = matters.findBySurface('cli', 'long')!.id
    const id = await threads.create({ chatId: 'owner', title: 'CC 开发', aliases: [], summary: '', private: false, facets: [], tags: [], episodes: [] })
    for (let i = 0; i < 60; i++) await threads.addEntry({ threadId: id, kind: 'progress', line: `第 ${i} 条`, source: 'work', matterId })
    let read = 0
    const counting = new Proxy(db, { get(target, key) {
      const value = Reflect.get(target, key)
      if (key !== 'query') return typeof value === 'function' ? value.bind(target) : value
      return (sql: string) => { const q = target.query(sql); return { get: q.get.bind(q), run: q.run.bind(q), all: (...args: never[]) => { const rows = q.all(...args); if (sql.includes('turnPaths')) read += JSON.stringify(rows).length; return rows } } }
    } })
    const resolve = makeProjectTopicResolver(counting, 'owner', [topic(id, 'CC 开发', [])], async () => repo)
    expect(await resolve(repo.roots[1]! + '/src')).toEqual({ topicId: id, reason: 'history' })
    expect(read).toBeGreaterThan(0)
    expect(read).toBeLessThan(2_000)
  } finally { db.close() }
})

it('几个话题都沾这个项目 ⇒ 只带出处全在这里的;跨项目的、说不清出处的、别的项目的都不带', async () => {
  const other: ProjectIdentity = { key: '/other/.git', roots: ['/other'], names: ['other'] }
  const db = openTestDb(), threads = makeThreadsStore(db), matters = makeMatterStore(db), logs: string[] = []
  try {
    const turns = makeTerminalTurnLog({ db, matters, log: makeMatterLog(db) })
    const matter = (session: string, cwd: string) => { turns.event({ source: 'claude', kind: 'prompt', session_id: session, cwd }, 1000); return matters.findBySurface('cli', session)!.id }
    const here = matter('here', repo.roots[0]!), there = matter('there', '/other')
    const thread = (title: string) => threads.create({ chatId: 'owner', title, private: false, summary: '', facets: [], tags: [], episodes: [] })
    const a = await thread('审批'), b = await thread('手机'), work = (threadId: string, line: string, matterId: string) => threads.addEntry({ threadId, kind: 'decision', line, source: 'work', matterId })
    for (const id of [a, b]) for (const n of [1, 2]) await work(id, `这里的决定${n}`, here)
    await work(a, '别的项目的决定', there)
    await threads.addEntry({ threadId: a, kind: 'decision', line: '聊天里说的,不知道是哪个项目' })
    const mixed = await threads.addEntry({ threadId: b, kind: 'decision', line: '两个项目合出来的' })
    for (const m of [here, there]) await threads.updateEntry(await work(b, `合并前 ${m}`, m), { status: 'superseded', supersededBy: mixed })
    const get = makeProjectMemory({ db, config: () => ({ enabled: true, owner: 'owner' }), identity: async p => p.startsWith('/other') ? other : repo, log: l => logs.push(l) })
    const r = await get({ source: 'claude', session_id: 'new', cwd: repo.roots[1]! + '/src' })
    expect(r.reason).toBe('here')
    expect(r.context.match(/这里的决定/g)).toHaveLength(4)
    expect(r.context).toContain('话题「审批」'); expect(r.context).toContain('话题「手机」')
    expect(r.context).not.toMatch(/别的项目|不知道是哪个|合出来|合并前/)
    expect([...r.context].length).toBeLessThanOrEqual(1200)
    expect(logs[0]).toContain('reason=here')
    // 标成不对的 ⇒ 不再带
    db.query("UPDATE topic_entries SET status='superseded' WHERE line LIKE '这里的决定%'").run()
    expect((await get({ source: 'claude', session_id: 'again', cwd: repo.roots[0]! })).context).not.toContain('这里的决定')
  } finally { db.close() }
})

it('旧的不带;没有一个话题占到四成的杂事文件夹,什么都不带', () => {
  const now = Date.parse('2026-12-29T00:00:00Z')
  const t = (id: string, n: number, updatedTs = '2026-12-25T00:00:00Z') => ({ ...topic(id, id, []), entries: Array.from({ length: n }, (_, i) => ({ id: `${id}${i}`, kind: 'decision' as const, line: `${id} ${i}`, body: '', due: null, updatedTs })) })
  expect(pickHere([t('a', 6), t('b', 5), t('c', 1)], now).map(x => [x.id, x.entries.length])).toEqual([['a', 4], ['b', 4]])
  expect(pickHere([t('a', 7), t('b', 4), t('c', 3), t('d', 3), t('e', 3), t('f', 1)], now)).toEqual([])
  expect(pickHere([t('a', 9, '2026-12-01T00:00:00Z'), t('b', 1)], now)).toEqual([])
})

it('history from an independent nested git repository does not map its parent repository', async () => {
  const d = temp(), outer = join(d, 'outer'), nested = join(outer, 'nested')
  mkdirSync(join(outer, '.git'), { recursive: true }); mkdirSync(join(nested, '.git'), { recursive: true })
  const db = openTestDb(), threads = makeThreadsStore(db), matters = makeMatterStore(db)
  try {
    const turns = makeTerminalTurnLog({ db, matters, log: makeMatterLog(db) })
    turns.event({ source: 'claude', kind: 'prompt', session_id: 'nested-session', cwd: nested }, 1000)
    const m = matters.findBySurface('cli', 'nested-session')!
    const id = await threads.create({ chatId: 'owner', title: '嵌套项目', private: false, summary: '', facets: [], tags: [], episodes: [] })
    await threads.addEntry({ threadId: id, kind: 'progress', line: '子项目的事', source: 'work', matterId: m.id })
    const get = makeProjectMemory({ db, config: () => ({ enabled: true, owner: 'owner' }), log: () => {} })
    expect(await get({ source: 'claude', session_id: 'outer-session', cwd: outer })).toEqual({ context: '', reason: 'no_match' })
  } finally { db.close() }
})

it.each(['prompt', 'stop'] as const)('pruned remote sessions with the same absolute path never become local provenance: %s', async kind => {
  const db = openTestDb(), threads = makeThreadsStore(db), matters = makeMatterStore(db)
  try {
    const turns = makeTerminalTurnLog({ db, matters, log: makeMatterLog(db) })
    turns.event({ source: 'codex', kind, session_id: 'remote-session', cwd: repo.roots[0]!, origin_agent: 'remote-agent', machine: 'other-machine' }, 1000)
    const m = matters.findBySurface('cli', 'remote-session')!
    const id = await threads.create({ chatId: 'owner', title: '远端项目', private: false, summary: '', facets: [], tags: [], episodes: [] })
    await threads.addEntry({ threadId: id, kind: 'progress', line: '远端的事情', source: 'work', matterId: m.id })
    db.query('DELETE FROM cli_sessions WHERE session_id=?').run('remote-session')
    const get = makeProjectMemory({ db, config: () => ({ enabled: true, owner: 'owner' }), identity: async () => repo, log: () => {} })
    expect(await get({ source: 'codex', session_id: 'local-session', cwd: repo.roots[0]! })).toEqual({ context: '', reason: 'no_match' })
  } finally { db.close() }
})

it.each(['missing', 'cycle', 'cross-topic'] as const)('invalid replacement chain cannot establish a project mapping: %s', async shape => {
  const db = openTestDb(), threads = makeThreadsStore(db), matters = makeMatterStore(db)
  try {
    const turns = makeTerminalTurnLog({ db, matters, log: makeMatterLog(db) })
    turns.event({ source: 'claude', kind: 'prompt', session_id: 'history', cwd: repo.roots[0]! }, 1000)
    const thread = (title: string) => threads.create({ chatId: 'owner', title, private: false, summary: '', facets: [], tags: [], episodes: [] })
    const id = await thread('无名称命中')
    const source = await threads.addEntry({ threadId: id, kind: 'progress', line: '旧来源', source: 'work', matterId: matters.findBySurface('cli', 'history')!.id })
    await threads.addEntry({ threadId: id, kind: 'fact', line: '仍有效但无项目来源' })
    const replacement = shape === 'missing' ? 'missing-entry' : await threads.addEntry({ threadId: shape === 'cross-topic' ? await thread('其他话题') : id, kind: 'progress', line: '替代条目' })
    await threads.updateEntry(source, { status: 'superseded', supersededBy: replacement })
    if (shape === 'cycle') await threads.updateEntry(replacement, { status: 'superseded', supersededBy: source })
    const get = makeProjectMemory({ db, config: () => ({ enabled: true, owner: 'owner' }), identity: async () => repo, log: () => {} })
    expect(await get({ source: 'claude', session_id: 'new', cwd: repo.roots[0]! })).toEqual({ context: '', reason: 'no_match' })
  } finally { db.close() }
})

it('resolves actual linked worktree, nested cwd, canonical main root and remote basename', async () => {
  const d = temp(), main = join(d, 'local-name'), wt = join(d, 'wt-unrelated')
  mkdirSync(join(main, '.git', 'worktrees', 'w'), { recursive: true }); mkdirSync(join(wt, 'src'), { recursive: true })
  writeFileSync(join(main, '.git', 'config'), '[remote "origin"]\n url = git@github.com:owner/wechat-cc.git\n')
  writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'w')}\n`)
  writeFileSync(join(main, '.git', 'worktrees', 'w', 'commondir'), '../..\n')
  writeFileSync(join(main, '.git', 'worktrees', 'w', 'gitdir'), `${join(wt, '.git')}\n`)
  const identity = await projectIdentity(join(wt, 'src'))
  expect(identity?.names).toEqual(expect.arrayContaining(['local-name', 'wechat-cc']))
  expect(identity?.names).not.toContain('wt-unrelated')
  expect(identity?.roots).toEqual(expect.arrayContaining([main, wt]))
  expect(await projectIdentity(join(d, 'unrelated'))).toBeNull()
})

it('renders only index lines, prioritizes unfinished work and stays within 1200 codepoints', () => {
  const t = topic()
  t.entries = [
    ...Array.from({ length: 8 }, (_, i) => ({ ...t.entries[0]!, id: `f${i}`, kind: 'fact' as const, line: '普通事实'.repeat(80), updatedTs: '2026-11-09' })),
    { ...t.entries[0]!, id: 'promise', kind: 'commitment', line: '答应补验收', updatedTs: '2020-01-01' },
    { ...t.entries[0]!, id: 'progress', line: '尚未完成设置入口', updatedTs: '2020-01-01' },
  ]
  const out = renderProjectMemory(t)
  expect(out.startsWith('CC 记下的这个项目的近况,可能过时,以仓库为准')).toBe(true)
  expect(out).toContain('答应补验收'); expect(out).toContain('尚未完成设置入口')
  expect(out).not.toContain('secret@example.invalid'); expect(out).not.toContain('PRIVATE SUMMARY')
  expect([...out].length).toBeLessThanOrEqual(1200)
  expect(out.indexOf('答应补验收')).toBeLessThan(out.indexOf('普通事实'))
})

it('daemon filters private/done/foreign/wrong entries and observes switch immediately', async () => {
  const db = openTestDb(), threads = makeThreadsStore(db), logs: string[] = []
  try {
    const id = await threads.create({ chatId: 'owner', title: 'wechat-cc', summary: 'secret summary', private: false, facets: [], tags: [], episodes: [] })
    const entry = await threads.addEntry({ threadId: id, kind: 'commitment', line: '补验收', body: 'secret body' })
    const foreign = await threads.create({ chatId: 'other', title: 'wechat-cc', summary: '', private: false, facets: [], tags: [], episodes: [] })
    await threads.addEntry({ threadId: foreign, kind: 'progress', line: '别人的事' })
    let enabled = true
    const get = makeProjectMemory({ db, config: () => ({ enabled, owner: 'owner' }), identity: async () => repo, log: line => logs.push(line) })
    const req = { source: 'claude' as const, session_id: 'session-1', cwd: repo.roots[0]! }
    expect((await get(req)).context).toContain('补验收')
    await threads.updateEntry(entry, { status: 'superseded' })
    expect((await get(req)).context).toBe('')
    await threads.addEntry({ threadId: id, kind: 'progress', line: '有效进展' })
    await threads.update(id, { private: true }); expect((await get(req)).context).toBe('')
    await threads.update(id, { private: false, status: 'done' }); expect((await get(req)).context).toBe('')
    await threads.update(id, { status: 'active' }); enabled = false
    expect(await get(req)).toMatchObject({ context: '', reason: 'disabled' })
    expect(logs.every(l => l.includes('session="session-1"') && /chars=\d+/.test(l) && l.includes('reason='))).toBe(true)
    expect(logs.join('\n')).not.toContain('secret')
  } finally { db.close() }
})


it('independent repositories with identical basenames and different full origins abstain',async()=>{
 const d=temp(),a=join(d,'customer-one','app'),b=join(d,'customer-two','app'),db=openTestDb()
 try{
  for(const [path,namespace] of [[a,'customer-one'],[b,'customer-two']]){
   mkdirSync(join(path!,'.git'),{recursive:true})
   writeFileSync(join(path!,'.git','config'),`[remote "origin"]\n url = git@github.com:${namespace}/app.git\n`)
  }
  const threads=makeThreadsStore(db),matters=makeMatterStore(db),log=makeMatterLog(db),turns=makeTerminalTurnLog({db,matters,log})
  const id=await threads.create({chatId:'owner',title:'app',private:false,summary:'',facets:[],tags:[],episodes:[]})
  await threads.addEntry({threadId:id,kind:'fact',line:'唯一同名话题'})
  turns.event({session_id:'one',source:'claude',cwd:a,kind:'prompt'},Date.now())
  turns.event({session_id:'two',source:'claude',cwd:b,kind:'prompt'},Date.now())
  expect((await projectIdentity(a))!.key).not.toBe((await projectIdentity(b))!.key)
  const get=makeProjectMemory({db,config:()=>({enabled:true,owner:'owner'}),log:()=>{}})
  for(const cwd of [a,b])expect(await get({source:'claude',session_id:'new',cwd})).toEqual({context:'',reason:'no_match'})
 }finally{db.close()}
})


it.each(['remote','subagent','mixed-ancestor','revoke-await','reuse'] as const)('project mapping authorizes its complete evidence chain: %s',async shape=>{
  const db=openTestDb(),threads=makeThreadsStore(db),matters=makeMatterStore(db),log=makeMatterLog(db)
  try {
    const id=await threads.create({chatId:'owner',title:'个人账务',summary:'',aliases:[],facets:[],tags:[],private:false,episodes:[]})
    await threads.addEntry({threadId:id,kind:'fact',line:'SAFE_CHAT_CANARY'})
    const task=matters.create({kind:'task',title:'任务',ownerChatId:'owner',projectPath:repo.roots[0]!})
    const turn=log.startTurn({matterId:task.id,executor:'codex',policy:{cwd:repo.roots[0],...(shape==='remote'?{machine:'remote-host'}:shape==='subagent'?{originAgent:'child-agent'}:{})}})
    const root=await threads.addEntry({threadId:id,kind:'conclusion',line:'关联证据',source:'work',matterId:task.id})
    if(shape==='mixed-ancestor'){
      const remote=matters.create({kind:'task',title:'远端',ownerChatId:'owner',projectPath:repo.roots[0]!})
      log.startTurn({matterId:remote.id,executor:'codex',policy:{machine:'remote-host',cwd:repo.roots[0]}})
      const original=await threads.addEntry({threadId:id,kind:'conclusion',line:'受限祖先',source:'work',matterId:remote.id})
      await threads.updateEntry(original,{status:'superseded',supersededBy:root})
    }
    const identify=async()=>{if(shape==='revoke-await')db.query('UPDATE matters SET owner_chat_id=? WHERE id=?').run('visitor',task.id);return repo}
    const request={source:'codex' as const,session_id:'local',cwd:repo.roots[0]!}
    if(shape==='reuse'){
      const resolve=makeProjectTopicResolver(db,'owner',[topic(id,'个人账务',[])],identify)
      expect(await resolve(request.cwd)).toMatchObject({topicId:id,reason:'history'})
      db.query('UPDATE matters SET owner_chat_id=? WHERE id=?').run('visitor',task.id)
      expect(await resolve(request.cwd)).toEqual({topicId:null,reason:'no_match'})
    }
    const memory=makeProjectMemory({db,config:()=>({enabled:true,owner:'owner'}),identity:identify,log:()=>{}})
    expect(await memory(request)).toEqual({context:'',reason:'no_match'})
    expect(log.turns(task.id)[0]!.id).toBe(turn.id)
  } finally {db.close()}
})

it('owner terminal history still maps after local hostname collision drift', async () => {
  const db = openTestDb(), threads = makeThreadsStore(db), matters = makeMatterStore(db)
  try {
    const { hostname } = await import('node:os')
    const machine = hostname().replace(/\.local$/i, '').replace(/-\d+$/, '').toUpperCase() + '-2.local'
    const turns = makeTerminalTurnLog({ db, matters, log: makeMatterLog(db) })
    turns.event({ source: 'claude', session_id: 'rename-history', cwd: repo.roots[0]!, machine, kind: 'prompt' }, 1000)
    const matter = matters.findBySurface('cli', 'rename-history')!
    const id = await threads.create({ chatId: 'owner', title: '主人项目', aliases: [], summary: '', facets: [], tags: [], private: false, episodes: [] })
    await threads.addEntry({ threadId: id, kind: 'conclusion', line: '主人记得的历史配置', source: 'work', matterId: matter.id })
    const get = makeProjectMemory({ db, config: () => ({ enabled: true, owner: 'owner' }), identity: async () => repo, log: () => {} })
    expect(await get({ source: 'codex', session_id: 'current', cwd: repo.roots[1]! })).toMatchObject({ reason: 'history', context: expect.stringContaining('主人记得的历史配置') })
  } finally { db.close() }
})

it('owner maps topic names and recalls chat despite a deleted-matter work entry', async () => {
  const db = openTestDb(), threads = makeThreadsStore(db)
  try {
    const id = await threads.create({ chatId: 'owner', title: '主人项目', aliases: ['wechat-cc'], summary: '项目约定', facets: [], tags: [], private: false, episodes: [] })
    await threads.addEntry({ threadId: id, kind: 'conclusion', line: '旧工作结论', source: 'work', matterId: 'deleted-matter' })
    await threads.addEntry({ threadId: id, kind: 'decision', line: '主人决定保留离线模式' })
    const get = makeProjectMemory({ db, config: () => ({ enabled: true, owner: 'owner' }), identity: async () => repo, log: () => {} })
    expect(await get({ source: 'codex', session_id: 'owner-project', cwd: repo.roots[0]! })).toMatchObject({ reason: 'name', context: expect.stringContaining('主人决定保留离线模式') })
  } finally { db.close() }
})

describe('同一个仓库在两台电脑上', () => {
  const laptop = '/.cc-computers/repo/github.com/me/garden'
  async function fixture() {
    const d = mkdtempSync(join(homedir(), '.cc-project-memory-')); dirs.push(d)
    const clone = (name: string, url: string) => {
      mkdirSync(join(d, name, '.git'), { recursive: true })
      writeFileSync(join(d, name, '.git', 'config'), `[remote "origin"]\n url = ${url}\n`)
      return realpathSync.native(join(d, name))
    }
    const db = openTestDb(), threads = makeThreadsStore(db), matters = makeMatterStore(db), log = makeMatterLog(db)
    const id = await threads.create({ chatId: 'owner', title: '种花的事', private: false, summary: '', facets: [], tags: [], episodes: [] })
    const work = async (cwd: string, hand?: string) => {
      const m = matters.create({ kind: 'terminal', title: 'x', projectPath: cwd, origin: 'cli' })
      matters.bind(m.id, 'cli', m.id)
      if (hand) db.query('INSERT INTO followed_matters VALUES(?,?,?)').run(m.id, hand, '笔记本')
      log.startTurn({ matterId: m.id, executor: 'claude', policy: { cwd, ...(hand ? { originAgent: hand, machine: '笔记本' } : {}) } })
      await threads.addEntry({ threadId: id, kind: 'decision', line: '定了', source: 'work', matterId: m.id })
    }
    const resolver = () => makeProjectTopicResolver(db, 'owner', [{ ...topic(id, '种花的事', []), entries: [] }])
    return { db, clone, id, work, resolver }
  }
  it('笔记本上的事认得出家里的克隆,反过来也一样;别的仓库不认', async () => {
    const f = await fixture()
    try {
      const here = f.clone('local-name', 'git@github.com:Me/Garden.git'), other = f.clone('other', 'git@github.com:you/garden.git')
      await f.work(laptop, 'laptop')
      expect(await f.resolver()(here)).toMatchObject({ topicId: f.id, reason: 'history' })
      expect(await f.resolver()(other)).toMatchObject({ topicId: null })
    } finally { f.db.close() }
    const g = await fixture()
    try {
      await g.work(g.clone('local-name', 'https://github.com/me/garden'))
      expect(await g.resolver()(laptop)).toMatchObject({ topicId: g.id, reason: 'history' })
      expect(await g.resolver()('/.cc-computers/repo/github.com/you/garden')).toMatchObject({ topicId: null })
    } finally { g.db.close() }
  })
  it('.git/config 记了几百个分支、超过 64 KB:远端仓库照样认得出;地址被截断的不认', async () => {
    const d = temp(), branches = Array.from({ length: 1200 }, (_, i) => `[branch "feat/b-${i}"]\n\tremote = origin\n\tmerge = refs/heads/feat/b-${i}\n`).join('')
    const make = (name: string, config: string) => { mkdirSync(join(d, name, '.git'), { recursive: true }); writeFileSync(join(d, name, '.git', 'config'), config); return join(d, name) }
    const big = make('big', `[core]\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/Me/Garden.git\n${branches}`)
    expect((await projectIdentity(big))).toMatchObject({ repo: 'github.com/me/garden' })
    // origin 那一行正好跨过 64 KB:读到的半截地址不能当真
    const pad = '#'.repeat(65536 - '[remote "origin"]\n\turl = https://github.com/me/'.length - 1) + '\n'
    const cut = make('cut', `${pad}[remote "origin"]\n\turl = https://github.com/me/garden-and-more.git\n${branches}`)
    expect((await projectIdentity(cut))?.repo).toBeUndefined()
  })

  it('不是同步写进来的那台的事,不能当证据', async () => {
    const f = await fixture()
    try {
      const here = f.clone('local-name', 'git@github.com:me/garden.git')
      await f.work(laptop, 'laptop')
      f.db.query('DELETE FROM followed_matters').run()
      expect(await f.resolver()(here)).toMatchObject({ topicId: null })
      f.db.query("INSERT INTO followed_matters SELECT id,'someone-else','x' FROM matters").run()
      expect(await f.resolver()(here)).toMatchObject({ topicId: null })
    } finally { f.db.close() }
  })
})
