// agy 跟随(计划 2026-12-21-agy-follow.md):手那台读 agy 的对话库,记成和 Claude / Codex 一样的终端事。
import { afterEach, describe, expect, it } from 'vitest'
import { openSqlite } from '../../lib/runtime/sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openTestDb } from '../../lib/db'
import { removeTempDir } from '../../lib/test-temp'
import { onWriteHint } from '../../lib/write-hints'
import { makeCliSessionStore } from '../../adapters/store/cli-session-store'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { makeTerminalTurnLog } from '../../adapters/store/terminal-turns'
import { makeAgyFollow, readAgyConversations } from './agy-follow'

const DAY = 86_400_000
const NOW = Date.parse('2026-12-21T12:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '000+00:00')
const NEVER = '0001-01-01 00:00:00+00:00'
/** 这台系统上的写法:Windows 的 file:// 要带盘符(agy 在那边就是这么存的),不带的读不出来。 */
const uri = (p: string) => pathToFileURL(resolve(p)).href
const APP = resolve('/Users/x/app')
const SYSTEM_TEMP = process.platform === 'win32' ? tmpdir() : '/private/var/folders/ab/T'
const dirs: string[] = [], closers: Array<() => void> = []
afterEach(() => { while (closers.length) closers.pop()!(); while (dirs.length) removeTempDir(dirs.pop()!) })

type Row = { id: string; title?: string; preview?: string; ws?: string[]; modified?: number; input?: number | 'never'; depth?: number; killed?: boolean }
function agyDb(rows: Row[]) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-')); dirs.push(dir)
  const path = join(dir, 'conversation_summaries.db')
  const db = openSqlite(path, { create: true, readwrite: true })
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "", step_count integer NOT NULL DEFAULT 0,
    last_modified_time datetime NOT NULL, workspace_uris text NOT NULL, status text NOT NULL DEFAULT "", nesting_depth integer NOT NULL DEFAULT 0, killed numeric NOT NULL DEFAULT false,
    last_user_input_time datetime NOT NULL, PRIMARY KEY (conversation_id))`)
  const put = (r: Row) => db.query(`INSERT OR REPLACE INTO conversation_summaries (conversation_id,title,preview,last_modified_time,workspace_uris,nesting_depth,killed,last_user_input_time) VALUES (?,?,?,?,?,?,?,?)`)
    .run(r.id, r.title ?? '', r.preview ?? '', iso(r.modified ?? NOW - 60_000), JSON.stringify(r.ws ?? [uri('/Users/x/app')]), r.depth ?? 0, r.killed ? 1 : 0, r.input === 'never' ? NEVER : iso(r.input ?? NOW - 120_000))
  db.exec('BEGIN'); for (const r of rows) put(r); db.exec('COMMIT')
  closers.push(() => db.close())
  return { path, put }
}

function hand(path: string) {
  const db = openTestDb()
  const log = makeMatterLog(db, () => NOW), matters = makeMatterStore(db, () => NOW)
  const sessions = makeCliSessionStore(db, () => NOW), turns = makeTerminalTurnLog({ db, log, matters })
  const follow = makeAgyFollow({ path, log, matters, sessions, turns, machine: 'mbp', now: () => NOW })
  const cursor = () => db.query<{ value: number }, []>('SELECT value FROM matter_log_cursor WHERE id=1').get()?.value ?? 0
  return { db, log, matters, sessions, follow, cursor }
}

describe('读 agy 的对话库', () => {
  it('只读有真实工作目录、30 天内动过、不是子对话、没被掐掉的;file:// 路径解码', () => {
    const a = agyDb([
      { id: 'real', title: '登录页', preview: '把登录页改一下', ws: [uri('/Users/x/项目')] },
      { id: 'tmp', ws: [uri(join(SYSTEM_TEMP, 'agy-1'))] },
      { id: 'tmp2', ws: [uri('/tmp/x')] },
      { id: 'none', ws: [] },
      { id: 'old', modified: NOW - 31 * DAY },
      { id: 'child', depth: 1 },
      { id: 'killed', killed: true },
    ])
    expect(readAgyConversations(a.path, NOW)).toEqual([
      { id: 'real', title: '登录页', preview: '把登录页改一下', cwd: resolve('/Users/x/项目'), modifiedAt: NOW - 60_000, inputAt: NOW - 120_000 },
    ])
  })

  it('库不在 / 表不对 ⇒ 空', () => {
    expect(readAgyConversations('/nope/conversation_summaries.db', NOW)).toEqual([])
    const dir = mkdtempSync(join(tmpdir(), 'agy-')); dirs.push(dir)
    const path = join(dir, 'conversation_summaries.db'); openSqlite(path, { create: true, readwrite: true }).close()
    expect(readAgyConversations(path, NOW)).toEqual([])
  })

  it('从没输入过(0001 年)⇒ inputAt 为 null', () => {
    const a = agyDb([{ id: 'c', input: 'never' }])
    expect(readAgyConversations(a.path, NOW)).toMatchObject([{ id: 'c', inputAt: null }])
  })
})

describe('记成终端事', () => {
  it('第一次:一行会话(source agy、没有记录路径)、一件事(标题是 agy 的标题)、一轮、一句主人说的', () => {
    const a = agyDb([{ id: 'c1', title: '登录页', preview: '把登录页改一下' }])
    const h = hand(a.path)
    expect(h.follow.run()).toEqual({ recorded: 1 })
    expect(h.sessions.get('c1')).toMatchObject({ source: 'agy', cwd: APP, machine: 'mbp', transcript_path: null })
    const m = h.matters.findBySurface('cli', 'c1')!
    expect(m).toMatchObject({ kind: 'terminal', title: '登录页', projectPath: APP })
    expect(h.log.turns(m.id)).toMatchObject([{ executor: 'agy', status: 'completed' }])
    expect(h.log.items(m.id)).toMatchObject([{ kind: 'user_message', key: `t:agy:c1:${NOW - 120_000}`, payload: { kind: 'you', text: '把登录页改一下', at: NOW - 120_000 } }])
  })

  it('没变 ⇒ 什么都不写;只改了标题 ⇒ 改名不开轮;又说了一句 ⇒ 第二轮', async () => {
    const a = agyDb([{ id: 'c1', title: '登录页', preview: '一' }])
    const h = hand(a.path)
    h.follow.run()
    await new Promise(r => setTimeout(r, 20))
    const before = h.cursor(), hints: unknown[] = []
    const off = onWriteHint(h.db, x => hints.push(x))
    expect(h.follow.run()).toEqual({ recorded: 0 })
    await new Promise(r => setTimeout(r, 20))
    off()
    expect(h.cursor()).toBe(before)
    expect(hints).toEqual([])   // 每分钟一趟:没变就别让名单、手机跟着刷
    a.put({ id: 'c1', title: '登录和注册', preview: '一', modified: NOW - 30_000 })
    expect(h.follow.run()).toEqual({ recorded: 0 })
    const m = h.matters.findBySurface('cli', 'c1')!
    expect(h.matters.get(m.id)!.title).toBe('登录和注册')
    expect(h.log.turns(m.id)).toHaveLength(1)
    a.put({ id: 'c1', title: '登录和注册', preview: '二', modified: NOW - 10_000, input: NOW - 20_000 })
    expect(h.follow.run()).toEqual({ recorded: 1 })
    expect(h.log.items(m.id).map(i => i.payload.text)).toEqual(['一', '二'])
  })

  it('从没输入过 ⇒ 会话和事照建,不开轮', () => {
    const a = agyDb([{ id: 'c1', title: '空的', input: 'never' }])
    const h = hand(a.path)
    expect(h.follow.run()).toEqual({ recorded: 0 })
    expect(h.sessions.get('c1')).toMatchObject({ source: 'agy' })
    expect(h.log.turns(h.matters.findBySurface('cli', 'c1')!.id)).toEqual([])
  })

  it('agy 没装(库不在)⇒ 不做事', () => {
    const h = hand('/nope/conversation_summaries.db')
    expect(h.follow.run()).toEqual({ recorded: 0 })
  })
})

describe('评审修正', () => {
  it('最近一千多条临时目录的对话挤不掉更早的真实对话', () => {
    const rows: Row[] = Array.from({ length: 1100 }, (_, i) => ({ id: `tmp-${i}`, ws: [uri(join(SYSTEM_TEMP, `agy-${i}`))], modified: NOW - 1000 - i }))
    const a = agyDb([...rows, { id: 'real', ws: [uri('/Users/x/app')], modified: NOW - DAY }])
    expect(readAgyConversations(a.path, NOW).map(c => c.id)).toEqual(['real'])
  })

  it('工作目录里第一个是临时目录 ⇒ 用后面那个真实的;Windows 风格的尾斜杠去掉', () => {
    const a = agyDb([{ id: 'multi', ws: [uri('/tmp/scratch'), `${uri('/Users/x/app')}/`] }])
    expect(readAgyConversations(a.path, NOW)).toMatchObject([{ id: 'multi', cwd: APP }])
  })

  it('工作目录在某个 .app 包里(CC 自己起的 agy)⇒ 不算,地方里不会多出一行「MacOS」', () => {
    const a = agyDb([{ id: 'bundle', ws: [uri('/Applications/Tendhearth CC.app/Contents/MacOS')] }, { id: 'real', ws: [uri('/Users/x/app')] }])
    expect(readAgyConversations(a.path, NOW).map(c => c.id)).toEqual(['real'])
  })

  it('那一句是空的(只发了图片)⇒ 记一轮,下一分钟 agy 回了话也不再开轮', () => {
    const a = agyDb([{ id: 'c1', preview: '' }])
    const h = hand(a.path)
    expect(h.follow.run()).toEqual({ recorded: 1 })
    a.put({ id: 'c1', preview: '', modified: NOW - 5_000 })
    expect(h.follow.run()).toEqual({ recorded: 0 })
    expect(h.log.turns(h.matters.findBySurface('cli', 'c1')!.id)).toHaveLength(1)
  })

  it('说话的时间比「最后改动」还晚(agy 先记了输入)⇒ 照样记上,不因为水位线跳过', () => {
    const a = agyDb([{ id: 'c1', preview: '一', modified: NOW - 60_000, input: NOW - 120_000 }])
    const h = hand(a.path)
    h.follow.run()
    a.put({ id: 'c1', preview: '二', modified: NOW - 60_000, input: NOW - 30_000 })
    expect(h.follow.run()).toEqual({ recorded: 1 })
  })

  it('号撞上别的来源的会话 ⇒ 不碰它', () => {
    const a = agyDb([{ id: 'same', preview: '一' }])
    const h = hand(a.path)
    h.sessions.touch({ session_id: 'same', source: 'claude', cwd: '/w/c' }, NOW - 999_999)
    expect(h.follow.run()).toEqual({ recorded: 0 })
    expect(h.sessions.get('same')).toMatchObject({ source: 'claude', cwd: '/w/c' })
  })
})
