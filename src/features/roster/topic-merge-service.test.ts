// 话题当骨架 3b:同一仓库的两个话题自动合;拆开时文件夹跟着回去(设计稿 2026-12-20-topics-as-backbone-design.md §2、§4)。
import { describe, expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { topicMerges } from '../../lib/topic-merges'
import { makePlacesStore } from '../../adapters/store/places-store'
import { makePlaceMerges } from '../../adapters/store/place-merges'
import { makeFolderTopics, topicRoot } from '../../adapters/store/folder-topics'
import { placeKey } from './places-reader'
import { makeFolderTopicLinker } from './folder-topic-linker'
import { makeTopicRepoMerger, unmergeTopic } from './topic-merge-service'

const HERE = '/Users/me/code/lifelot'
const THERE = '/.cc-computers/at/hand/1in8b/abc'
type Id = { key: string; roots: string[]; names: string[]; repo?: string }

async function setup(opts: { repos?: Record<string, string | undefined>; privateB?: boolean } = {}) {
  const db = openTestDb()
  const threads = makeThreadsStore(db)
  // A:1in8b,条目多、动静早;B:lifelot,条目少、动静近
  const a = await threads.create({ chatId: 'owner', title: '1in8b', summary: '', facets: [], tags: [], private: false, episodes: [], lastActive: '2026-11-30T00:00:00Z' })
  const b = await threads.create({ chatId: 'owner', title: 'lifelot', summary: '', facets: [], tags: [], private: opts.privateB ?? false, episodes: [], lastActive: '2026-12-13T00:00:00Z' })
  for (const [i, t] of [a, a, a, b].entries()) db.query("INSERT INTO topic_entries(id,thread_id,kind,line,source,created_ts,updated_ts) VALUES(?,?,'fact','x','chat','2026-12-01','2026-12-01')").run(`e${i}`, t)
  const places = makePlacesStore(db), folderTopics = makeFolderTopics(db), merges = makePlaceMerges(db, placeKey)
  places.add([{ key: placeKey(THERE), root: THERE, name: '1in8b', position: 2, hidden: false }, { key: placeKey(HERE), root: HERE, name: 'lifelot', position: 3, hidden: false }], 1)
  folderTopics.link({ root: THERE, topicId: a, title: '1in8b', private: false, how: 'auto', at: 1 })
  folderTopics.link({ root: HERE, topicId: b, title: 'lifelot', private: !!opts.privateB, how: 'owner', at: 1 })
  merges.mergeInto(THERE, topicRoot(a), 'topic', 1)
  merges.mergeInto(HERE, topicRoot(b), 'topic', 1)
  const repos = opts.repos ?? { [THERE]: 'github.com/me/1in8b', [HERE]: 'github.com/me/1in8b' }
  const identify = async (p: string): Promise<Id | null> => ({ key: `path:${p}`, roots: [p], names: [], ...(repos[p] ? { repo: repos[p] } : {}) })
  const merger = () => makeTopicRepoMerger({ db, owner: () => 'owner', folderTopics, identify, now: () => 500 })
  const linker = () => makeFolderTopicLinker({ db, owner: () => 'owner', folderTopics, merges, roots: () => [THERE, HERE], identify, now: () => 600 })
  return { db, threads, a, b, places, folderTopics, merges, merger, linker }
}

describe('同一仓库的两个话题自动合', () => {
  it('留下条目多的,名字取最近有动静那边,旧名进别名;挂账跟到留下的话题', async () => {
    const f = await setup()
    expect(await f.merger().run()).toEqual({ merged: 1 })
    expect(await f.threads.get(f.b)).toBeNull()
    const kept = (await f.threads.get(f.a))!
    expect(kept.title).toBe('lifelot')
    expect(kept.aliases).toEqual(expect.arrayContaining(['1in8b']))
    expect(topicMerges(f.db).list('owner')).toMatchObject([{ fromId: f.b, intoId: f.a, how: 'auto', reason: 'same-repo:repo:github.com/me/1in8b' }])
    await f.linker().run()
    expect(f.folderTopics.list().map(l => [l.root, l.topicId])).toEqual([[HERE, f.a], [THERE, f.a]].sort())
    expect(f.places.list().map(r => r.root)).toEqual([topicRoot(f.a)])
  })

  it('拆开:两个话题、两行回来,文件夹挂回原来的话题;下一轮不再合', async () => {
    const f = await setup()
    await f.merger().run(); await f.linker().run()
    const [rec] = topicMerges(f.db).list('owner')
    const r = unmergeTopic({ db: f.db, owner: 'owner', id: rec!.id, now: 700, folderTopics: f.folderTopics, merges: f.merges })
    expect(r).toMatchObject({ ok: true, fromId: f.b, intoId: f.a })
    expect((await f.threads.get(f.a))!.title).toBe('1in8b')
    expect((await f.threads.get(f.b))!.title).toBe('lifelot')
    expect(Object.fromEntries(f.folderTopics.list().map(l => [l.root, [l.topicId, l.how]]))).toEqual({ [HERE]: [f.b, 'owner'], [THERE]: [f.a, 'auto'] })
    expect(f.folderTopics.refused(HERE, f.b)).toBe(false)
    expect(await f.merger().run()).toEqual({ merged: 0 })
    await f.linker().run()
    expect(f.places.list().map(r => r.root).sort()).toEqual([topicRoot(f.a), topicRoot(f.b)].sort())
  })

  it('私人话题不合', async () => {
    const f = await setup({ privateB: true })
    expect(await f.merger().run()).toEqual({ merged: 0 })
  })

  it('仓库不同、或认不出仓库,不合', async () => {
    expect(await (await setup({ repos: { [THERE]: 'github.com/me/1in8b', [HERE]: 'github.com/me/lifelot' } })).merger().run()).toEqual({ merged: 0 })
    expect(await (await setup({ repos: {} })).merger().run()).toEqual({ merged: 0 })
  })
})

it('C1 一个话题挂着两个仓库:前一组合掉它,后一组照样合,不出错', async () => {
  const db = openTestDb()
  const threads = makeThreadsStore(db)
  const mk = (title: string) => threads.create({ chatId: 'owner', title, summary: '', facets: [], tags: [], private: false, episodes: [] })
  const t1 = await mk('t1'), t2 = await mk('t2'), t3 = await mk('t3')
  for (const [i, t] of [t1, t1, t1, t3, t3].entries()) db.query("INSERT INTO topic_entries(id,thread_id,kind,line,source,created_ts,updated_ts) VALUES(?,?,'fact','x','chat','2026-12-01','2026-12-01')").run(`c${i}`, t)
  const folderTopics = makeFolderTopics(db)
  const link = (root: string, topicId: string) => folderTopics.link({ root, topicId, title: '', private: false, how: 'auto', at: 1 })
  link('/r1/x', t1); link('/r1/y', t2); link('/r2/y', t2); link('/r2/z', t3)
  const repo = (p: string) => p.startsWith('/r1/') ? 'h/o/r1' : 'h/o/r2'
  const merger = makeTopicRepoMerger({ db, owner: () => 'owner', folderTopics, identify: async p => ({ key: p, repo: repo(p) }), now: () => 1 })
  expect(await merger.run()).toEqual({ merged: 2 })
  expect((await threads.list('owner')).map(t => t.id)).toEqual([t1])
})
