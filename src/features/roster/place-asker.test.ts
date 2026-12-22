// 话题当骨架 3c:拿不准的归属问一下(设计稿 2026-12-20-topics-as-backbone-design.md §2「拿不准 ⇒ 问主人」)。
import { describe, expect, it } from 'vitest'
import { openTestDb, type Db } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { makeFolderTopics } from '../../adapters/store/folder-topics'
import { makePlaceQuestions } from '../../adapters/store/place-questions'
import { makePlaceAsker } from './place-asker'

const DAY = 86_400_000, NOW = 100 * DAY

async function setup(topics: Array<{ title: string; aliases?: string[]; summary?: string; private?: boolean; lastActive?: string }>, roots: string[]) {
  const db = openTestDb()
  const threads = makeThreadsStore(db)
  const ids: string[] = []
  for (const t of topics) ids.push(await threads.create({ chatId: 'owner', title: t.title, summary: t.summary ?? '', aliases: t.aliases ?? [], facets: [], tags: [], private: t.private ?? false, episodes: [], lastActive: t.lastActive ?? '2026-12-01T00:00:00Z' }))
  const folderTopics = makeFolderTopics(db), questions = makePlaceQuestions(db)
  const asker = () => makePlaceAsker({ db, owner: () => 'owner', folderTopics, questions, roots: () => roots, identify: async p => ({ key: p, roots: [p], names: [p.split('/').pop()!] }), now: () => NOW })
  return { db, threads, ids, folderTopics, questions, asker }
}
const busy = (db: Db, root: string, at: number) =>
  db.query("INSERT INTO matters (id, kind, title, state, project_path, created_at, updated_at) VALUES (?, 'task', 't', 'working', ?, 1, ?)").run(`m-${root}-${at}`, root, at)

describe('挂过去?', () => {
  it('名字对上两个话题 ⇒ 问最近有动静的那个', async () => {
    const f = await setup([{ title: 'ranu', lastActive: '2026-11-01T00:00:00Z' }, { title: '手帐', aliases: ['ranu'], lastActive: '2026-12-10T00:00:00Z' }], ['/w/ranu'])
    expect(await f.asker().run()).toEqual({ asked: 1 })
    expect(f.questions.open()).toMatchObject([{ root: '/w/ranu', kind: 'link', topicId: f.ids[1], proposedTitle: 'ranu' }])
  })

  it('话题别名包含文件夹名、或摘要里提到它 ⇒ 问', async () => {
    const f = await setup([{ title: '1in8b', summary: '后来改在 lifelot 里做' }], ['/w/lifelot'])
    await f.asker().run()
    expect(f.questions.open()).toMatchObject([{ root: '/w/lifelot', kind: 'link', topicId: f.ids[0] }])
    const g = await setup([{ title: 'compass', aliases: ['compass-web'] }], ['/w/compass-api'])
    await g.asker().run()
    expect(g.questions.open()).toMatchObject([{ root: '/w/compass-api', topicId: g.ids[0] }])   // 文件夹名里带着话题名
    const h = await setup([{ title: '排产', aliases: ['compass-planner'] }], ['/w/compass'])
    await h.asker().run()
    expect(h.questions.open()).toMatchObject([{ root: '/w/compass', topicId: h.ids[0] }])
  })

  it('什么都对不上 ⇒ 不问;私人话题 ⇒ 不问;拒绝过 / 答过不是 ⇒ 不问', async () => {
    expect(await (await setup([{ title: 'bx' }], ['/w/lifelot'])).asker().run()).toEqual({ asked: 0 })
    expect(await (await setup([{ title: '1in8b', summary: 'lifelot', private: true }], ['/w/lifelot'])).asker().run()).toEqual({ asked: 0 })
    const f = await setup([{ title: '1in8b', summary: 'lifelot' }], ['/w/lifelot'])
    f.folderTopics.refuse('/w/lifelot', f.ids[0]!, 1)
    expect(await f.asker().run()).toEqual({ asked: 0 })
    const g = await setup([{ title: '1in8b', summary: 'lifelot' }], ['/w/lifelot'])
    await g.asker().run()
    g.questions.answer(g.questions.open()[0]!.id, 'no', NOW)
    expect(await g.asker().run()).toEqual({ asked: 0 })
    expect(g.questions.open()).toEqual([])
  })

  it('已经挂上的文件夹不问', async () => {
    const f = await setup([{ title: '1in8b', summary: 'lifelot' }], ['/w/lifelot'])
    f.folderTopics.link({ root: '/w/lifelot', topicId: f.ids[0]!, title: '1in8b', private: false, how: 'owner', at: 1 })
    expect(await f.asker().run()).toEqual({ asked: 0 })
  })

  it('先不管:30 天内不再问,过了 30 天再问', async () => {
    const f = await setup([{ title: '1in8b', summary: 'lifelot' }], ['/w/lifelot'])
    await f.asker().run()
    f.questions.answer(f.questions.open()[0]!.id, 'later', NOW)
    expect(await f.asker().run()).toEqual({ asked: 0 })
    const later = makePlaceAsker({ db: f.db, owner: () => 'owner', folderTopics: f.folderTopics, questions: f.questions, roots: () => ['/w/lifelot'], identify: async p => ({ key: p, roots: [p], names: [p.split('/').pop()!] }), now: () => NOW + 31 * DAY })
    expect(await later.run()).toEqual({ asked: 1 })
  })
})

describe('改名?', () => {
  it('话题下最近 30 天只有一个文件夹在动,名字和话题不同 ⇒ 问改叫它', async () => {
    const f = await setup([{ title: '1in8b' }], [])
    f.folderTopics.link({ root: '/w/1in8b', topicId: f.ids[0]!, title: '1in8b', private: false, how: 'auto', at: 1 })
    f.folderTopics.link({ root: '/w/lifelot', topicId: f.ids[0]!, title: '1in8b', private: false, how: 'owner', at: 1 })
    busy(f.db, '/w/1in8b', NOW - 60 * DAY); busy(f.db, '/w/lifelot', NOW - 2 * DAY)
    expect(await f.asker().run()).toEqual({ asked: 1 })
    expect(f.questions.open()).toMatchObject([{ root: '/w/lifelot', kind: 'rename', topicId: f.ids[0], proposedTitle: 'lifelot' }])
  })

  it('在动的文件夹名字就是话题名 / 别名,或两个都在动 ⇒ 不问', async () => {
    const f = await setup([{ title: '1in8b', aliases: ['lifelot'] }], [])
    f.folderTopics.link({ root: '/w/lifelot', topicId: f.ids[0]!, title: '1in8b', private: false, how: 'owner', at: 1 })
    busy(f.db, '/w/lifelot', NOW - DAY)
    expect(await f.asker().run()).toEqual({ asked: 0 })
    const g = await setup([{ title: '1in8b' }], [])
    for (const r of ['/w/a', '/w/b']) { g.folderTopics.link({ root: r, topicId: g.ids[0]!, title: '1in8b', private: false, how: 'owner', at: 1 }); busy(g.db, r, NOW - DAY) }
    expect(await g.asker().run()).toEqual({ asked: 0 })
  })
})

describe('改名记账', () => {
  it('update 改了标题、合并时改名 ⇒ topic_renames 各一条', async () => {
    const f = await setup([{ title: '1in8b' }, { title: 'x' }], [])
    await f.threads.update(f.ids[0]!, { title: 'lifelot' })
    await f.threads.update(f.ids[0]!, { summary: '不改名' })
    await f.threads.merge('owner', f.ids[1]!, f.ids[0]!, { title: 'x' })
    expect(f.db.query<{ old_title: string; new_title: string }, []>('SELECT old_title, new_title FROM topic_renames ORDER BY rowid').all())
      .toEqual([{ old_title: '1in8b', new_title: 'lifelot' }, { old_title: 'lifelot', new_title: 'x' }])
  })
})

describe('评审修正', () => {
  it('同名两个话题,对其中一个答过「不是」⇒ 问剩下那个(挂账那一趟看到两个同名不会自己挂)', async () => {
    const f = await setup([{ title: 'ranu', lastActive: '2026-11-01T00:00:00Z' }, { title: '手帐', aliases: ['ranu'], lastActive: '2026-12-10T00:00:00Z' }], ['/w/ranu'])
    f.folderTopics.refuse('/w/ranu', f.ids[1]!, 1)
    await f.asker().run()
    expect(f.questions.open()).toMatchObject([{ root: '/w/ranu', topicId: f.ids[0] }])
  })

  it('建议的名字保留文件夹原来的大小写', async () => {
    const f = await setup([{ title: '1in8b', summary: '后来改在 LifeLot 里做' }], ['/w/LifeLot'])
    await f.asker().run()
    expect(f.questions.open()).toMatchObject([{ root: '/w/LifeLot', proposedTitle: 'LifeLot' }])
  })
})
