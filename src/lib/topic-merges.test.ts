// 话题当骨架 3b:每一次合并都有记录,能原样拆开(设计稿 2026-12-20-topics-as-backbone-design.md §4)。
import { describe, it, expect } from 'vitest'
import { openTestDb, type Db } from './db'
import { makeThreadsStore } from './threads-store'
import { topicMerges, undoTopicMerge, mergeRefused } from './topic-merges'

const OWNER = 'owner'

function setup() {
  const db = openTestDb()
  const s = makeThreadsStore(db)
  return { db, s }
}
const entry = (db: Db, id: string, thread: string, matter: string | null = null) =>
  db.query("INSERT INTO topic_entries(id,thread_id,kind,line,source,matter_id,created_ts,updated_ts) VALUES(?,?,'fact',?,'chat',?,'2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')").run(id, thread, `line ${id}`, matter)
const matter = (db: Db, id: string, path: string | null) =>
  db.query("INSERT INTO matters (id, kind, title, state, project_path, created_at, updated_at) VALUES (?, 'task', 't', 'working', ?, 1, 1)").run(id, path)
const attach = (db: Db, matterId: string, thread: string) =>
  db.query("INSERT INTO matter_topics(matter_id,thread_id,attached_ts) VALUES(?,?,'2026-12-01T00:00:00Z')").run(matterId, thread)
const threadOf = (db: Db, id: string) => db.query<{ thread_id: string }, [string]>('SELECT thread_id FROM topic_entries WHERE id=?').get(id)?.thread_id
const mattersOf = (db: Db, thread: string) => db.query<{ matter_id: string }, [string]>('SELECT matter_id FROM matter_topics WHERE thread_id=? ORDER BY matter_id').all(thread).map(r => r.matter_id)

describe('话题合并有记录、能拆开', () => {
  it('拆开后被合的话题整个回来,留下的那个回到合并前', async () => {
    const { db, s } = setup()
    const a = await s.create({ chatId: OWNER, title: '1in8b', summary: '老的', aliases: ['一八'], facets: ['task'], tags: ['web'], private: false, episodes: [{ from_ts: 'a1', to_ts: 'a2' }] })
    const b = await s.create({ chatId: OWNER, title: 'lifelot', summary: '新的', aliases: ['ll'], facets: ['knowledge'], tags: ['app'], private: false, episodes: [{ from_ts: 'b1', to_ts: 'b2' }] })
    const old = await s.create({ chatId: OWNER, title: '更早的名字', summary: '', facets: ['task'], tags: [], private: false, episodes: [] })
    expect(await s.merge(OWNER, old, a)).toBe(true)   // 别名链:old → a
    matter(db, 'm1', '/repo/1in8b'); matter(db, 'm2', null)
    entry(db, 'e1', a, 'm1'); entry(db, 'e2', b)
    attach(db, 'm1', a); attach(db, 'm2', b)
    db.query("INSERT INTO topic_bubbles(thread_id,state) VALUES(?, 'open')").run(a)
    db.query("INSERT INTO topic_recall_refs(chat_id,request_id,thread_id,entry_ids,message_ids,created_at) VALUES(?,?,?,?,?,?)").run(OWNER, 'r1', a, '["e1"]', '[]', '2026-12-01')
    db.query("INSERT INTO folder_topics(root,topic_id,topic_title,topic_private,how,at) VALUES('/repo/1in8b',?, '1in8b',0,'auto',1)").run(a)

    expect(await s.merge(OWNER, a, b, { how: 'auto', reason: 'same-repo:x', title: '1in8b', now: 1000 })).toBe(true)
    expect(await s.get(a)).toBeNull()
    expect((await s.get(b))!.title).toBe('1in8b')
    const [rec] = topicMerges(db).list(OWNER).filter(m => m.fromId === a)
    expect(rec).toMatchObject({ fromId: a, intoId: b, fromTitle: '1in8b', intoTitle: 'lifelot', how: 'auto', reason: 'same-repo:x', mergedAt: 1000, undoneAt: null, roots: ['/repo/1in8b'] })

    const r = undoTopicMerge(db, OWNER, rec!.id, 2000)
    expect(r).toEqual({ ok: true, fromId: a, intoId: b, roots: ['/repo/1in8b'] })
    expect(await s.get(a)).toMatchObject({ title: '1in8b', summary: '老的', aliases: expect.arrayContaining(['一八', '更早的名字']), tags: ['web'], facets: ['task'], private: false })
    const back = (await s.get(b))!
    expect(back.title).toBe('lifelot')
    expect([...back.aliases].sort()).toEqual(['ll'])
    expect(back.tags).toEqual(['app'])
    expect(back.facets).toEqual(['knowledge'])
    expect(back.episodes).toEqual([{ from_ts: 'b1', to_ts: 'b2' }])
    expect(threadOf(db, 'e1')).toBe(a); expect(threadOf(db, 'e2')).toBe(b)
    expect(mattersOf(db, a)).toEqual(['m1']); expect(mattersOf(db, b)).toEqual(['m2'])
    expect(db.query<{ state: string }, [string]>('SELECT state FROM topic_bubbles WHERE thread_id=?').get(a)?.state).toBe('open')
    expect(db.query('SELECT 1 FROM topic_bubbles WHERE thread_id=?').get(b)).toBeNull()
    expect(db.query<{ thread_id: string }, [string]>('SELECT thread_id FROM topic_recall_refs WHERE request_id=? ORDER BY thread_id').all('r1').map(x => x.thread_id)).toEqual([a])
    expect(db.query<{ surviving_id: string }, [string]>('SELECT surviving_id FROM topic_merge_aliases WHERE old_id=?').get(old)?.surviving_id).toBe(a)
    expect(db.query('SELECT 1 FROM topic_merge_aliases WHERE old_id=?').get(a)).toBeNull()
    expect(topicMerges(db).list(OWNER).find(m => m.id === rec!.id)?.undoneAt).toBe(2000)
    expect(mergeRefused(db, OWNER, b, a)).toBe(true)
    expect(undoTopicMerge(db, OWNER, rec!.id, 3000)).toEqual({ ok: false, why: 'undone' })
  })

  it('合并之后才有的:有文件夹的回到被合的话题,没文件夹的留下', async () => {
    const { db, s } = setup()
    const a = await s.create({ chatId: OWNER, title: 'a', summary: '', facets: ['task'], tags: [], private: false, episodes: [] })
    const b = await s.create({ chatId: OWNER, title: 'b', summary: '', facets: ['task'], tags: [], private: false, episodes: [] })
    db.query("INSERT INTO folder_topics(root,topic_id,topic_title,topic_private,how,at) VALUES('/repo/a',?, 'a',0,'auto',1)").run(a)
    await s.merge(OWNER, a, b)
    matter(db, 'mf', '/repo/a'); matter(db, 'mn', null)
    entry(db, 'late-folder', b, 'mf'); entry(db, 'late-chat', b, 'mn')
    attach(db, 'mf', b); attach(db, 'mn', b)
    const [rec] = topicMerges(db).list(OWNER)
    expect(undoTopicMerge(db, OWNER, rec!.id, 5).ok).toBe(true)
    expect(threadOf(db, 'late-folder')).toBe(a)
    expect(threadOf(db, 'late-chat')).toBe(b)
    expect(mattersOf(db, a)).toEqual(['mf'])
    expect(mattersOf(db, b)).toEqual(['mn'])
  })

  it('私人:公开的吃进私人的变私人;拆开后只在合并后没有新条目时才回到公开', async () => {
    const { db, s } = setup()
    const mk = async (title: string, priv: boolean) => s.create({ chatId: OWNER, title, summary: '', facets: ['life'], tags: [], private: priv, episodes: [] })
    const p1 = await mk('私', true), q1 = await mk('公', false)
    await s.merge(OWNER, p1, q1)
    expect((await s.get(q1))!.private).toBe(true)
    expect(undoTopicMerge(db, OWNER, topicMerges(db).list(OWNER)[0]!.id, 1).ok).toBe(true)
    expect((await s.get(q1))!.private).toBe(false)
    expect((await s.get(p1))!.private).toBe(true)

    const p2 = await mk('私2', true), q2 = await mk('公2', false)
    await s.merge(OWNER, p2, q2)
    entry(db, 'after', q2)
    const rec = topicMerges(db).list(OWNER).find(m => m.fromId === p2)!
    expect(undoTopicMerge(db, OWNER, rec.id, 2).ok).toBe(true)
    expect((await s.get(q2))!.private).toBe(true)
  })

  it('链式:A 并进 B、B 再并进 C,先拆 A 不行;先拆 B→C 再拆 A→B 可以', async () => {
    const { db, s } = setup()
    const mk = async (title: string) => s.create({ chatId: OWNER, title, summary: '', facets: ['task'], tags: [], private: false, episodes: [] })
    const a = await mk('A'), b = await mk('B'), c = await mk('C')
    entry(db, 'ea', a)
    await s.merge(OWNER, a, b); await s.merge(OWNER, b, c)
    const ab = topicMerges(db).list(OWNER).find(m => m.fromId === a)!
    const bc = topicMerges(db).list(OWNER).find(m => m.fromId === b)!
    expect(undoTopicMerge(db, OWNER, ab.id, 1)).toEqual({ ok: false, why: 'into_gone' })
    expect(undoTopicMerge(db, OWNER, bc.id, 2).ok).toBe(true)
    expect(threadOf(db, 'ea')).toBe(b)
    expect(undoTopicMerge(db, OWNER, ab.id, 3).ok).toBe(true)
    expect(threadOf(db, 'ea')).toBe(a)
    expect(await s.get(c)).not.toBeNull()
  })

  it('别人的合并记录拆不了', async () => {
    const { db, s } = setup()
    const a = await s.create({ chatId: OWNER, title: 'a', summary: '', facets: ['task'], tags: [], private: false, episodes: [] })
    const b = await s.create({ chatId: OWNER, title: 'b', summary: '', facets: ['task'], tags: [], private: false, episodes: [] })
    await s.merge(OWNER, a, b)
    const [rec] = topicMerges(db).list(OWNER)
    expect(undoTopicMerge(db, 'someone-else', rec!.id, 1)).toEqual({ ok: false, why: 'not_found' })
    expect(topicMerges(db).list('someone-else')).toEqual([])
  })
})

describe('评审修正(2026-12-21)', () => {
  const mk = (s: ReturnType<typeof makeThreadsStore>, title: string, priv = false) => s.create({ chatId: OWNER, title, summary: `${title} 摘要`, facets: ['task'], tags: [], private: priv, episodes: [] })

  it('C2 合并期间摘要改过 ⇒ 拆开后仍私人', async () => {
    const { db, s } = setup()
    const p = await mk(s, '私', true), q = await mk(s, '公')
    await s.merge(OWNER, p, q)
    await s.update(q, { summary: '写进了私事的新摘要' })
    expect(undoTopicMerge(db, OWNER, topicMerges(db).list(OWNER)[0]!.id, 1).ok).toBe(true)
    expect((await s.get(q))!.private).toBe(true)
  })

  it('I3 链式合并中间没跑挂账:后一次的记录也带上前一次被合话题的文件夹', async () => {
    const { db, s } = setup()
    const a = await mk(s, 'A'), b = await mk(s, 'B'), c = await mk(s, 'C')
    db.query("INSERT INTO folder_topics(root,topic_id,topic_title,topic_private,how,at) VALUES('/repo/a',?, 'A',0,'auto',1)").run(a)
    await s.merge(OWNER, a, b); await s.merge(OWNER, b, c)
    expect(topicMerges(db).list(OWNER).find(m => m.fromId === b)!.roots).toEqual(['/repo/a'])
  })

  it('I4 合并时两边都没有气泡,合并后留下的话题自己起的气泡拆开时不删', async () => {
    const { db, s } = setup()
    const a = await mk(s, 'a'), b = await mk(s, 'b')
    await s.merge(OWNER, a, b)
    db.query("INSERT INTO topic_bubbles(thread_id,state) VALUES(?, 'open')").run(b)
    expect(undoTopicMerge(db, OWNER, topicMerges(db).list(OWNER)[0]!.id, 1).ok).toBe(true)
    expect(db.query<{ state: string }, [string]>('SELECT state FROM topic_bubbles WHERE thread_id=?').get(b)?.state).toBe('open')
  })

  it('I6 自动合遇到私人话题(哪一边都算)⇒ 不合', async () => {
    const { s } = setup()
    const a = await mk(s, 'a', true), b = await mk(s, 'b')
    expect(await s.merge(OWNER, a, b, { how: 'auto' })).toBe(false)
    expect(await s.merge(OWNER, b, a, { how: 'auto' })).toBe(false)
    expect(await s.get(a)).not.toBeNull()
  })

  it('I7 同一个话题吃进过两个:先拆晚的那次,早的那次要等晚的拆了才能拆', async () => {
    const { db, s } = setup()
    const a = await mk(s, 'A'), b = await mk(s, 'B'), c = await mk(s, 'C')
    await s.merge(OWNER, a, c); await s.merge(OWNER, b, c)
    const ac = topicMerges(db).list(OWNER).find(m => m.fromId === a)!, bc = topicMerges(db).list(OWNER).find(m => m.fromId === b)!
    expect(undoTopicMerge(db, OWNER, ac.id, 1)).toEqual({ ok: false, why: 'later_merge' })
    expect(undoTopicMerge(db, OWNER, bc.id, 2).ok).toBe(true)
    expect(undoTopicMerge(db, OWNER, ac.id, 3).ok).toBe(true)
  })
})
