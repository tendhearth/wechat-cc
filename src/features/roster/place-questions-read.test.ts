// 话题当骨架 3c:问题挂到正面那一行上、回答接口、「原来叫」灰字(设计稿 2026-12-20-topics-as-backbone-design.md §3、§5)。
import { describe, expect, it, vi } from 'vitest'
import { onWriteHint } from '../../lib/write-hints'
import { openTestDb } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { makePlacesStore } from '../../adapters/store/places-store'
import { makePlaceMerges } from '../../adapters/store/place-merges'
import { makeFolderTopics, topicRoot } from '../../adapters/store/folder-topics'
import { makePlaceQuestions } from '../../adapters/store/place-questions'
import type { Matter } from '../../ports/matters'
import type { InternalApiDeps } from '../../daemon/internal-api/types'
import { makePlacesReader, placeKey } from './places-reader'
import { placesRoutes } from './places-routes'

const DAY = 86_400_000, NOW = 100 * DAY
const m = (id: string, projectPath: string, updatedAt = NOW - 60_000): Matter => ({ id, kind: 'task', title: `事 ${id}`, state: 'working', archivedAt: null, projectPath, ownerChatId: null, originMatterId: null, originMessageId: `msg-${id}`, createdAt: 1, updatedAt })

async function setup(matters: Matter[]) {
  const db = openTestDb()
  const threads = makeThreadsStore(db)
  const t1 = await threads.create({ chatId: 'owner', title: '1in8b', summary: '', facets: [], tags: [], private: false, episodes: [] })
  const secret = await threads.create({ chatId: 'owner', title: '私事', summary: '', facets: [], tags: [], private: true, episodes: [] })
  const store = makePlacesStore(db), folderTopics = makeFolderTopics(db), merges = makePlaceMerges(db, placeKey), questions = makePlaceQuestions(db)
  const reader = makePlacesReader({
    roster: { matters: { list: () => matters, get: id => matters.find(x => x.id === id) ?? null }, terminals: () => [], seen: () => null, now: () => NOW },
    store, merges, folderTopics, root: p => p ?? null, repoOf: () => null,
    asks: { db, owner: () => 'owner', questions, now: () => NOW },
  })
  return { db, threads, t1, secret, store, folderTopics, merges, questions, reader }
}
const row = (r: Awaited<ReturnType<typeof setup>>['reader'], key: string) => r.read('operator').places.find(p => p.key === key)
const call = (reader: unknown, body: unknown, origin = 'operator') =>
  placesRoutes({ places: reader } as InternalApiDeps)['POST /v1/places/answer']!(new URLSearchParams(), body, { tier: 'admin', origin } as never, { signal: new AbortController().signal, onSent: () => {}, headers: new Headers() } as never)

describe('问题挂到行上', () => {
  it('挂过去?:那个文件夹那一行带问题,两种「是」、不是、先不管', async () => {
    const f = await setup([m('a1', '/w/lifelot')])
    f.questions.ask({ root: '/w/lifelot', kind: 'link', topicId: f.t1, proposedTitle: 'lifelot' }, 1)
    const q = row(f.reader, placeKey('/w/lifelot'))!.question!
    expect(q.text).toBe('这是 1in8b 吗?')
    expect(q.choices).toEqual([
      { answer: 'yes_rename', label: '是,以后叫 lifelot' }, { answer: 'yes', label: '是,还叫 1in8b' },
      { answer: 'no', label: '不是' }, { answer: 'later', label: '先不管' }])
  })

  it('一次只问一件:几行都有问题时只挂在最近有动静的那一行', async () => {
    const f = await setup([m('a1', '/w/old', NOW - 5 * DAY), m('a2', '/w/new', NOW - DAY)])
    for (const root of ['/w/old', '/w/new']) f.questions.ask({ root, kind: 'link', topicId: f.t1, proposedTitle: root.slice(3) }, 1)
    const rows = f.reader.read('operator').places
    expect(rows.filter(p => p.question).map(p => p.key)).toEqual([placeKey('/w/new')])
  })

  it('话题成了私人 / 文件夹已经挂上 ⇒ 问题悄悄撤掉', async () => {
    const f = await setup([m('a1', '/w/lifelot'), m('a2', '/w/x')])
    f.questions.ask({ root: '/w/x', kind: 'link', topicId: f.secret, proposedTitle: 'x' }, 1)
    f.questions.ask({ root: '/w/lifelot', kind: 'link', topicId: f.t1, proposedTitle: 'lifelot' }, 1)
    f.folderTopics.link({ root: '/w/lifelot', topicId: f.t1, title: '1in8b', private: false, how: 'owner', at: 1 })
    expect(f.reader.read('operator').places.some(p => p.question)).toBe(false)
    expect(f.questions.open()).toEqual([])
  })

  it('改名?:挂在话题那一行上', async () => {
    const f = await setup([m('a1', '/w/lifelot')])
    f.folderTopics.link({ root: '/w/lifelot', topicId: f.t1, title: '1in8b', private: false, how: 'owner', at: 1 })
    f.questions.ask({ root: '/w/lifelot', kind: 'rename', topicId: f.t1, proposedTitle: 'lifelot' }, 1)
    const q = row(f.reader, placeKey(topicRoot(f.t1)))!.question!
    expect(q).toMatchObject({ text: '改叫 lifelot 吗?', choices: [{ answer: 'yes', label: '改' }, { answer: 'no', label: '不改' }, { answer: 'later', label: '先不管' }] })
  })
})

describe('回答', () => {
  it('是,以后叫 X:挂上、那一行马上并进话题行、话题改名、旧名进别名、下面灰字「原来叫」', async () => {
    const f = await setup([m('a1', '/w/lifelot')])
    f.reader.read('operator')   // 存下文件夹那一行
    f.questions.ask({ root: '/w/lifelot', kind: 'link', topicId: f.t1, proposedTitle: 'lifelot' }, 1)
    const id = f.questions.open()[0]!.id
    expect(await call(f.reader, { id, answer: 'yes_rename' })).toEqual({ status: 200, body: { ok: true } })
    const t = (await f.threads.get(f.t1))!
    expect(t.title).toBe('lifelot'); expect(t.aliases).toContain('1in8b')
    expect(f.folderTopics.list()).toMatchObject([{ root: '/w/lifelot', topicId: f.t1, how: 'owner' }])
    const rows = f.reader.read('operator').places
    expect(rows.map(p => [p.key, p.name, p.formerly])).toEqual([[placeKey(topicRoot(f.t1)), 'lifelot', '1in8b']])
    expect(rows[0]!.question).toBeUndefined()
  })

  it('是,还叫原名:挂上不改名;不是:记下不再挂;先不管:收起', async () => {
    const f = await setup([m('a1', '/w/lifelot')])
    f.questions.ask({ root: '/w/lifelot', kind: 'link', topicId: f.t1, proposedTitle: 'lifelot' }, 1)
    expect((await call(f.reader, { id: f.questions.open()[0]!.id, answer: 'yes' })).status).toBe(200)
    expect((await f.threads.get(f.t1))!.title).toBe('1in8b')

    const g = await setup([m('a1', '/w/lifelot')])
    g.questions.ask({ root: '/w/lifelot', kind: 'link', topicId: g.t1, proposedTitle: 'lifelot' }, 1)
    const gid = g.questions.open()[0]!.id
    expect((await call(g.reader, { id: gid, answer: 'no' })).status).toBe(200)
    expect(g.folderTopics.refused('/w/lifelot', g.t1)).toBe(true)
    expect(g.questions.get(gid)!.state).toBe('no')

    const h = await setup([m('a1', '/w/lifelot')])
    h.questions.ask({ root: '/w/lifelot', kind: 'link', topicId: h.t1, proposedTitle: 'lifelot' }, 1)
    const hid = h.questions.open()[0]!.id
    expect((await call(h.reader, { id: hid, answer: 'later' })).status).toBe(200)
    expect(h.questions.get(hid)!.state).toBe('later')
    expect(h.folderTopics.list()).toEqual([])
  })

  it('改名答「改」⇒ 改名;答过的再答 404;不认识的答案 400;link 端 403;手机能答', async () => {
    const f = await setup([m('a1', '/w/lifelot')])
    f.folderTopics.link({ root: '/w/lifelot', topicId: f.t1, title: '1in8b', private: false, how: 'owner', at: 1 })   // 改名只问挂着的文件夹
    f.questions.ask({ root: '/w/lifelot', kind: 'rename', topicId: f.t1, proposedTitle: 'lifelot' }, 1)
    const id = f.questions.open()[0]!.id
    expect((await call(f.reader, { id, answer: 'yes' }, 'link')).status).toBe(403)
    expect((await call(f.reader, { id, answer: 'maybe' })).status).toBe(400)
    expect((await call(f.reader, { id, answer: 'yes' }, 'device')).status).toBe(200)
    expect((await f.threads.get(f.t1))!.title).toBe('lifelot')
    expect((await call(f.reader, { id, answer: 'yes' })).status).toBe(404)
  })

  it('「原来叫」只在名字还是那次改的结果时显示,超过 30 天不显示', async () => {
    const f = await setup([m('a1', '/w/lifelot')])
    f.folderTopics.link({ root: '/w/lifelot', topicId: f.t1, title: '1in8b', private: false, how: 'owner', at: 1 })
    f.db.query("INSERT INTO topic_renames(topic_id, old_title, new_title, at) VALUES (?, 'old', '1in8b', ?)").run(f.t1, NOW - 31 * DAY)
    expect(row(f.reader, placeKey(topicRoot(f.t1)))!.formerly).toBeUndefined()
    f.db.query("INSERT INTO topic_renames(topic_id, old_title, new_title, at) VALUES (?, '1in8b', 'zzz', ?)").run(f.t1, NOW - DAY)
    expect(row(f.reader, placeKey(topicRoot(f.t1)))!.formerly).toBeUndefined()
  })
})

describe('评审修正', () => {
  it('回答时再核一遍:文件夹已挂到别处 ⇒ 404、问题撤掉、不动它的挂账', async () => {
    const f = await setup([m('a1', '/w/lifelot')])
    const other = await f.threads.create({ chatId: 'owner', title: '别的', summary: '', facets: [], tags: [], private: false, episodes: [] })
    f.questions.ask({ root: '/w/lifelot', kind: 'link', topicId: f.t1, proposedTitle: 'lifelot' }, 1)
    const id = f.questions.open()[0]!.id
    f.folderTopics.link({ root: '/w/lifelot', topicId: other, title: '别的', private: false, how: 'auto', at: 1 })
    expect((await call(f.reader, { id, answer: 'yes_rename' })).status).toBe(404)
    expect((await f.threads.get(f.t1))!.title).toBe('1in8b')
    expect(f.folderTopics.list()).toMatchObject([{ root: '/w/lifelot', topicId: other }])
    expect(f.questions.get(id)).toBeNull()
  })

  it('回答时再核一遍:改名问题的文件夹已经不挂在这个话题上 ⇒ 404、不改名', async () => {
    const f = await setup([m('a1', '/w/lifelot')])
    f.questions.ask({ root: '/w/lifelot', kind: 'rename', topicId: f.t1, proposedTitle: 'lifelot' }, 1)
    expect((await call(f.reader, { id: f.questions.open()[0]!.id, answer: 'yes' })).status).toBe(404)
    expect((await f.threads.get(f.t1))!.title).toBe('1in8b')
  })

  it('话题做完了 ⇒ 不问,答了 404', async () => {
    const f = await setup([m('a1', '/w/lifelot')])
    f.questions.ask({ root: '/w/lifelot', kind: 'link', topicId: f.t1, proposedTitle: 'lifelot' }, 1)
    const id = f.questions.open()[0]!.id
    await f.threads.update(f.t1, { status: 'done' })
    expect((await call(f.reader, { id, answer: 'yes' })).status).toBe(404)
    expect(f.folderTopics.list()).toEqual([])
  })

  it('名字一样只给「是」;改名问题答 yes_rename ⇒ 404', async () => {
    const f = await setup([m('a1', '/w/1in8b')])
    f.questions.ask({ root: '/w/1in8b', kind: 'link', topicId: f.t1, proposedTitle: '1in8b' }, 1)
    expect(row(f.reader, placeKey('/w/1in8b'))!.question!.choices.map(c => c.answer)).toEqual(['yes', 'no', 'later'])
    const g = await setup([m('a1', '/w/lifelot')])
    g.folderTopics.link({ root: '/w/lifelot', topicId: g.t1, title: '1in8b', private: false, how: 'owner', at: 1 })
    g.questions.ask({ root: '/w/lifelot', kind: 'rename', topicId: g.t1, proposedTitle: 'lifelot' }, 1)
    expect((await call(g.reader, { id: g.questions.open()[0]!.id, answer: 'yes_rename' })).status).toBe(404)
  })

  it('答「是,以后叫 X」⇒ 话题列表收到改动提示', async () => {
    const f = await setup([m('a1', '/w/lifelot')])
    const hints: unknown[] = []
    onWriteHint(f.db, h => hints.push(h))
    f.questions.ask({ root: '/w/lifelot', kind: 'link', topicId: f.t1, proposedTitle: 'lifelot' }, 1)
    await call(f.reader, { id: f.questions.open()[0]!.id, answer: 'yes_rename' })
    await vi.waitFor(() => expect(hints).toContainEqual(expect.objectContaining({ kind: 'topics', chatId: 'owner' })))
  })

  it('合并带新名字时,改名流水用合并给的时间;私人话题改名不记流水', async () => {
    const f = await setup([])
    const b = await f.threads.create({ chatId: 'owner', title: 'b', summary: '', facets: [], tags: [], private: false, episodes: [] })
    await f.threads.merge('owner', b, f.t1, { how: 'owner', title: 'lifelot', now: 12345 })
    expect(f.db.query<{ at: number }, [string]>('SELECT at FROM topic_renames WHERE topic_id = ?').all(f.t1)).toEqual([{ at: 12345 }])
    await f.threads.update(f.secret, { title: '不该留下' })
    expect(f.db.query('SELECT * FROM topic_renames WHERE topic_id = ?').all(f.secret)).toEqual([])
  })

  it('删掉话题 ⇒ 它的问题和改名流水一起没了', async () => {
    const f = await setup([m('a1', '/w/lifelot')])
    f.questions.ask({ root: '/w/lifelot', kind: 'link', topicId: f.t1, proposedTitle: 'lifelot' }, 1)
    await f.threads.update(f.t1, { title: 'x' })
    f.db.query('DELETE FROM threads WHERE id = ?').run(f.t1)
    expect(f.db.query('SELECT COUNT(*) AS n FROM place_questions').get()).toEqual({ n: 0 })
    expect(f.db.query('SELECT COUNT(*) AS n FROM topic_renames').get()).toEqual({ n: 0 })
  })
})
