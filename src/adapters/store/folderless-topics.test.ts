import { describe, expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { makeMatterStore } from './matters-store'
import { makeFolderTopics } from './folder-topics'
import { listFolderlessTopics } from './folderless-topics'

const NOW = Date.parse('2026-12-21T12:00:00Z'), DAY = 24 * 3600_000
const iso = (t: number) => new Date(t).toISOString()

async function fixture() {
  const db = openTestDb(), threads = makeThreadsStore(db), matters = makeMatterStore(db)
  const topic = (title: string, isPrivate = false) => threads.create({ chatId: 'owner', title, summary: '', facets: [], tags: [], private: isPrivate, episodes: [] })
  let n = 0
  const entry = (threadId: string, line: string, at: number, status = 'live') => db.query(`INSERT INTO topic_entries(id, thread_id, kind, line, body, status, source, created_ts, updated_ts)
    VALUES (?, ?, 'fact', ?, '', ?, 'chat', ?, ?)`).run(`e${++n}`, threadId, line, status, iso(at), iso(at))
  const chat = (threadId: string, at: number) => {
    const m = matters.create({ kind: 'chat', title: '微信里那段', projectPath: null, ownerChatId: 'owner' })
    db.query('UPDATE matters SET updated_at = ? WHERE id = ?').run(at, m.id)
    db.query("INSERT INTO matter_topics(matter_id, thread_id, attached_ts) VALUES (?, ?, ?)").run(m.id, threadId, iso(at))
    return m.id
  }
  return { db, topic, entry, chat, folders: makeFolderTopics(db) }
}

describe('没有文件夹的话题', () => {
  it('公开、30 天内有新记忆 ⇒ 在;一句是最新那条没被取代的记忆', async () => {
    const f = await fixture()
    const id = await f.topic('NateGu 公司')
    f.entry(id, '旧的说法', NOW - 3 * DAY)
    f.entry(id, '被取代的', NOW - DAY, 'superseded')
    f.entry(id, '年底前报税', NOW - 2 * DAY)
    expect(listFolderlessTopics(f.db, 'owner', NOW)).toEqual([{ id, title: 'NateGu 公司', activeAt: NOW - 2 * DAY, line: '年底前报税', matterIds: [] }])
  })

  it('只有挂着的对话 30 天内动过 ⇒ 也在,带上那段对话', async () => {
    const f = await fixture()
    const id = await f.topic('搬家')
    const m = f.chat(id, NOW - 5 * DAY)
    expect(listFolderlessTopics(f.db, 'owner', NOW)).toEqual([{ id, title: '搬家', activeAt: NOW - 5 * DAY, line: null, matterIds: [m] }])
  })

  it('私人的、太旧的、挂着公开文件夹的、selftest、别人的 ⇒ 不在', async () => {
    const f = await fixture()
    const secret = await f.topic('个人关系', true), old = await f.topic('去年的事'), linked = await f.topic('wechat-cc'), scratch = await f.topic('selftest')
    for (const id of [secret, linked, scratch]) f.entry(id, '新的', NOW - DAY)
    f.entry(old, '很久以前', NOW - 31 * DAY)
    f.folders.link({ root: '/w/wechat-cc', topicId: linked, title: 'wechat-cc', private: false, how: 'auto', at: 1 })
    const db = f.db
    db.query(`INSERT INTO threads(id, chat_id, title, facets, created_ts, last_active) VALUES ('g1', 'guest', '别人的', '[]', ?, ?)`).run(iso(NOW), iso(NOW))
    f.entry('g1', '新的', NOW - DAY)
    expect(listFolderlessTopics(f.db, 'owner', NOW)).toEqual([])
  })

  it('最近动过的在前', async () => {
    const f = await fixture()
    const a = await f.topic('甲'), b = await f.topic('乙')
    f.entry(a, '一', NOW - 4 * DAY); f.entry(b, '二', NOW - DAY)
    expect(listFolderlessTopics(f.db, 'owner', NOW).map(t => t.title)).toEqual(['乙', '甲'])
  })

  it('归档了的对话不算动静,也不带出去', async () => {
    const f = await fixture()
    const id = await f.topic('搬家')
    const m = f.chat(id, NOW - DAY)
    f.db.query('UPDATE matters SET archived_at = ? WHERE id = ?').run(NOW - DAY, m)
    expect(listFolderlessTopics(f.db, 'owner', NOW)).toEqual([])
  })
})
