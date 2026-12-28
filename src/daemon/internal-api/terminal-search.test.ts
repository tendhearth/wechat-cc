import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { makeCliSessionStore } from '../../adapters/store/cli-session-store'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { makeThreadsStore } from '../../lib/threads-store'
import { openTestDb } from '../../lib/db'
import { removeTempDir } from '../../lib/test-temp'
import { makeProjectRoot } from '../../features/roster/project-root'
import { findSessions, searchTerminalSpeech } from '../../features/roster/terminal-search'
import { createInternalApi } from './index'
import type { TerminalSearchHitT } from '@wechat-cc/protocol/desktop-api'

const owner = 'owner'
let db: ReturnType<typeof openTestDb>
let dir: string
let cursor: number
beforeEach(() => {
  db = openTestDb()
  dir = mkdtempSync(join(tmpdir(), 'terminal-search-test-'))
  cursor = 0
})
afterEach(() => { db.close(); removeTempDir(dir) })

function session(id: string, options: { owner?: string; cwd?: string; title?: string; machine?: string; origin?: string } = {}) {
  const cwd = options.cwd ?? process.cwd()
  const matters = makeMatterStore(db)
  const matter = matters.create({ kind: 'terminal', title: options.title ?? '花园', origin: 'cli', projectPath: cwd, ownerChatId: options.owner ?? null })
  matters.bind(matter.id, 'cli', id)
  makeCliSessionStore(db).touch({ session_id: id, source: 'codex', cwd, machine: options.machine ?? hostname(), origin_agent: options.origin }, Date.now())
  return matter.id
}

function add(matter: string, text: string, full?: string, kind = 'agent_message') {
  cursor++
  db.query("INSERT INTO matter_items(matter_id,seq,kind,status,payload_json,created_at,updated_at,cursor) VALUES (?,?,?,'completed',?,?,?,?)")
    .run(matter, cursor, kind, JSON.stringify({ text, full }), cursor, cursor, cursor)
}

it('只给 operator，范围、全文、子串、中文、表情和日志', async () => {
  const local = session('local')
  add(local, '缩写', '👨‍👩‍👧‍👦'.repeat(45) + '前缀X花园.[a]😀尾巴' + '😀'.repeat(45), 'user_message')
  add(local, '下一句 x花园.[A]')
  add(local, '最新一句 X花园.[a]')
  add(local, '工具里的 x花园.[a]', undefined, 'tool_call')
  for (const [id, options] of [
    ['other-owner', { owner: 'other' }],
    ['other-machine', { machine: 'remote-pc.example' }],
    ['forwarded', { origin: 'remote' }],
    ['temp', { cwd: '/tmp/transient-project' }],
    ['selftest', { title: 'selftest chat' }],
    ['gone', {}],
  ] as const) add(session(id, options), 'x花园.[a]')

  db.query('DELETE FROM cli_sessions WHERE session_id=?').run('gone')
  db.query("UPDATE matters SET state='done' WHERE id=?").run(local)

  const logs: unknown[] = []
  const api = createInternalApi({ stateDir: dir, daemonPid: 1, db, resolveAdminChatId: () => owner, log: (...args) => logs.push(args) })
  try {
    const running = await api.start()
    const operator = readFileSync(running.operatorTokenFilePath, 'utf8').trim()
    const trusted = readFileSync(running.tokenFilePath, 'utf8').trim()
    const path = '/v1/terminal/search?q=' + encodeURIComponent('  x花园.[a]  ')
    const request = (token: string, endpoint = path) => fetch(`http://127.0.0.1:${running.port}${endpoint}`, { headers: { Authorization: `Bearer ${token}` } })
    const denied = await request('wrong')
    expect(denied.status).toBe(401)
    expect((await request(trusted)).status).toBe(403)
    const invalid = await request(operator, path + '&limit=0')
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({ error: 'invalid_request' })
    expect((await request(operator, '/v1/terminal/search?q=' + 'x'.repeat(201))).status).toBe(400)
    const response = await request(operator)
    expect(response.status).toBe(200)
    const { hits } = await response.json() as { hits: TerminalSearchHitT[] }
    expect(hits.map(hit => [hit.sessionId, hit.who])).toEqual([['local', 'said'], ['local', 'said'], ['local', 'you']])
    const hit = hits[2]!
    expect(hit.snippet.startsWith('…👨‍👩‍👧‍👦')).toBe(true)
    expect(hit.snippet.endsWith('😀…')).toBe(true)
    expect(hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength)).toBe('X花园.[a]')
    expect(JSON.stringify(logs).includes('花园') || JSON.stringify(logs).includes('%E8%8A%B1')).toBe(false)
    expect(logs).toContainEqual(['TERMINAL_SEARCH', 'terminal search', { length: 7, hitCount: 3, elapsedMs: expect.any(Number) }])
    add(local, '第 4 句 x花园.[a]')
    expect((await (await request(operator)).json() as { hits: TerminalSearchHitT[] }).hits.map(hit => hit.at)).toEqual([11, 3, 2])

    db.transaction(() => {
      for (let n = 0; n < 55; n++) add(session(`extra-${n}`, { owner }), 'x花园.[a]')
    })()
    expect((await (await request(operator)).json() as { hits: TerminalSearchHitT[] }).hits).toHaveLength(20)
    expect((await (await request(operator, path + '&limit=1000')).json() as { hits: TerminalSearchHitT[] }).hits).toHaveLength(50)
  } finally { await api.stop() }
})

it('文件夹删掉了的会话照样搜得到:工作副本认回它的项目,临时目录仍然不算', () => {
  add(session('copy', { cwd: join(process.cwd(), '.claude', 'worktrees', 'long-gone') }), 'needle')
  add(session('moved', { cwd: join(process.cwd(), 'no-such-parent', 'old-app') }), 'needle')
  add(session('temp', { cwd: '/tmp/gone-project' }), 'needle')
  const hits = searchTerminalSpeech(db, owner, hostname(), 'needle', 10)
  expect(hits.map(h => h.sessionId).sort()).toEqual(['copy', 'moved'])
  expect(hits.find(h => h.sessionId === 'copy')!.project).toBe(basename(makeProjectRoot()(process.cwd())!))
})

it('没有微信管理员时只搜索无主的本机会话', async () => {
  add(session('local'), 'shared needle')
  add(session('owned', { owner }), 'shared needle')

  const api = createInternalApi({ stateDir: dir, daemonPid: 1, db })
  try {
    const running = await api.start()
    const token = readFileSync(running.operatorTokenFilePath, 'utf8').trim()
    const response = await fetch(`http://127.0.0.1:${running.port}/v1/terminal/search?q=needle`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(response.status).toBe(200)
    const { hits } = await response.json() as { hits: TerminalSearchHitT[] }
    expect(hits.map(hit => hit.sessionId)).toEqual(['local'])
  } finally { await api.stop() }
})

it('多早说的都找得到(隔着两万步、中间全是步骤也一样)，且命中足够即停止', () => {
  const local = session('local')
  db.transaction(() => {
    add(local, 'boundary')
    for (let n = 0; n < 20_000; n++) add(local, '活动记录'.repeat(250), undefined, n % 2 ? 'tool_call' : 'agent_message')
  })()
  const start = performance.now()
  const hits = searchTerminalSpeech(db, owner, hostname(), 'boundary', 20)
  console.info(`terminal search, 20,000 steps: ${(performance.now() - start).toFixed(1)}ms`)
  expect(hits.map(hit => hit.at)).toEqual([1])
  let projectLookups = 0
  const newer = session('another')
  add(newer, 'boundary')
  expect(searchTerminalSpeech(db, owner, hostname(), 'boundary', 1, path => { projectLookups++; return path ?? null }).map(hit => hit.sessionId)).toEqual(['another'])
  expect(projectLookups).toBe(1)
})

it('在哪聊的:对上的词多、词少见的会话在前;说得出哪台电脑、开头那句和原话', () => {
  const cwd = '/.cc-computers/repo/github.com/me/garden'
  const right = session('right', { cwd, origin: 'laptop', machine: '笔记本' }), common = session('common'), other = session('other')
  db.query('INSERT INTO followed_matters VALUES(?,?,?)').run(right, 'laptop', '笔记本')
  add(right, '两个手机能做什么？', undefined, 'user_message')
  add(right, '好的。社交账号先放在 homebot 的虚拟机里')
  add(right, '那就每 72 小时巡检一次社交账号', undefined, 'user_message')
  add(common, '社交账号'); add(common, '社交账号'); add(other, '无关的话')
  const found = findSessions(db, owner, hostname(), '社交账号 巡检 虚拟机', 5)
  expect(found.map(s => s.sessionId)).toEqual(['right', 'common'])
  expect(found[0]).toMatchObject({ opening: '两个手机能做什么？', project: 'garden', computer: '笔记本', app: 'codex', notes: 0 })
  expect(found[0]!.said[0]).toMatchObject({ who: 'you', text: expect.stringContaining('72 小时巡检') })
})

it('在哪聊的:记忆自己带着出处,原话一个词都对不上也找得到;临时目录和别人的会话不给', () => {
  const source = session('source'), scratch = session('scratch', { cwd: '/private/tmp/x' }), theirs = session('theirs', { owner: 'someone' })
  add(source, '原话换了说法', undefined, 'user_message')
  for (const id of [scratch, theirs]) add(id, '暗号')
  const found = findSessions(db, owner, hostname(), '暗号', 5, new Map([[source, 16], [scratch, 3]]))
  expect(found).toMatchObject([{ sessionId: 'source', opening: '原话换了说法', notes: 16, said: [] }])
})

it('在哪聊的:引号、反斜杠、百分号按原样找;密钥不带出来', () => {
  const s = session('quoted')
  add(s, 'say "hi" to C:\\dir 100%', undefined, 'user_message')
  add(s, '钥匙 sk-ant-api03-' + 'a'.repeat(60))
  expect(findSessions(db, owner, hostname(), '"hi"', 5)).toHaveLength(1)
  expect(findSessions(db, owner, hostname(), 'c:\\dir', 5)).toHaveLength(1)
  expect(findSessions(db, owner, hostname(), '10%', 5)).toHaveLength(0)
  expect(JSON.stringify(findSessions(db, owner, hostname(), '钥匙', 5))).not.toContain('a'.repeat(30))
})

it('主人自己另一台电脑上跟过来的话搜得到;没跟过来的那边照旧搜不到', () => {
  const cwd = '/.cc-computers/repo/github.com/me/garden'
  const mine = session('laptop', { cwd, origin: 'laptop', machine: '笔记本' }), helper = session('vps', { cwd, origin: 'vps', machine: '海外' })
  add(mine, '种西瓜'); add(helper, '种西瓜')
  db.query('INSERT INTO followed_matters VALUES(?,?,?)').run(mine, 'laptop', '笔记本')
  expect(searchTerminalSpeech(db, owner, hostname(), '西瓜', 20)).toMatchObject([{ sessionId: 'laptop', project: 'garden' }])
})

it('回到一条会话:小结和定下来的事,别人的、作废的不给;会话令牌不能看', async () => {
  const mine = session('mine'), other = session('other'), threads = makeThreadsStore(db)
  const topic = await threads.create({ chatId: owner, title: '花园', summary: '', facets: ['task'], tags: [], private: false, episodes: [] })
  const theirs = await threads.create({ chatId: 'guest', title: '花园', summary: '', facets: ['task'], tags: [], private: false, episodes: [] })
  const note = (threadId: string, kind: 'decision' | 'progress', line: string, matterId = mine) => threads.addEntry({ threadId, kind, line, source: 'work', matterId })
  await note(topic, 'decision', '种番茄')
  await threads.updateEntry(await note(topic, 'decision', '种玫瑰'), { status: 'superseded' })
  await note(topic, 'progress', '翻了土')
  await note(topic, 'decision', '别的会话定的', other)
  await note(theirs, 'decision', '别人定的')
  const places = { openRecap: (id: string) => id === 'mine' ? { recap: { text: '停在选种子。', source: 'cc', at: 2, awayFrom: 1 }, writing: false } : { writing: true } }
  const api = createInternalApi({ stateDir: dir, daemonPid: 1, db, resolveAdminChatId: () => owner, places: places as never, log: () => {} })
  try {
    const running = await api.start()
    const get = (file: string, id: string) => fetch(`http://127.0.0.1:${running.port}/v1/cli/return?session_id=${id}`, { headers: { Authorization: `Bearer ${readFileSync(file, 'utf8').trim()}` } })
    expect(await (await get(running.operatorTokenFilePath, 'mine')).json()).toEqual({ ok: true, writing: false, recap: { text: '停在选种子。', source: 'cc', at: 2, awayFrom: 1 }, decided: ['种番茄'] })
    expect(await (await get(running.operatorTokenFilePath, 'missing')).json()).toEqual({ ok: true, writing: true, decided: [] })
    expect((await get(running.operatorTokenFilePath, '')).status).toBe(400)
    expect((await get(running.tokenFilePath, 'mine')).status).toBe(403)
  } finally { await api.stop() }
})
