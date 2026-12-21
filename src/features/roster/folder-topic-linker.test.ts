import { describe, expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { makePlacesStore } from '../../adapters/store/places-store'
import { makePlaceMerges } from '../../adapters/store/place-merges'
import { makeFolderTopics, topicRoot } from '../../adapters/store/folder-topics'
import { virtualIdentity } from '../../domain/remote-project'
import { placeKey } from './places-reader'
import { linkerRoots, makeFolderTopicLinker } from './folder-topic-linker'

const RANU = '/.cc-computers/repo/github.com/me/ranu'

async function setup(topics: Array<{ title: string; aliases?: string[]; private?: boolean }>, roots = [RANU]) {
  const db = openTestDb()
  const threads = makeThreadsStore(db)
  const ids: string[] = []
  for (const t of topics) ids.push(await threads.create({ chatId: 'owner', title: t.title, summary: '', facets: [], tags: [], private: t.private ?? false, episodes: [] }))
  for (const [i, t] of topics.entries()) if (t.aliases) await threads.update(ids[i]!, { aliases: t.aliases })
  const places = makePlacesStore(db), folderTopics = makeFolderTopics(db), merges = makePlaceMerges(db, placeKey)
  roots.forEach((root, i) => places.add([{ key: placeKey(root), root, name: root.split('/').pop()!, position: i + 2, hidden: false }], 1))
  let identify = async (p: string) => virtualIdentity(p)
  const linker = () => makeFolderTopicLinker({ db, owner: () => 'owner', folderTopics, merges, roots: () => roots, identify: p => identify(p), now: () => 100 })
  return { db, threads, ids, places, folderTopics, merges, linker, setIdentify: (f: typeof identify) => { identify = f } }
}

describe('挂账:能确定的文件夹挂到话题上', () => {
  it('名字唯一对上 ⇒ 挂上,并把已存的文件夹行并进话题行(位置不变)', async () => {
    const f = await setup([{ title: 'ranu' }])
    expect(await f.linker().run()).toEqual({ linked: 1, merged: 1 })
    expect(f.places.list().map(r => [r.root, r.position])).toEqual([[topicRoot(f.ids[0]!), 2]])
    expect(f.folderTopics.list()).toMatchObject([{ root: RANU, topicId: f.ids[0], title: 'ranu', how: 'auto' }])
  })

  it('两个话题都对得上 ⇒ 不挂', async () => {
    const f = await setup([{ title: 'ranu' }, { title: '手帐', aliases: ['ranu'] }])
    expect(await f.linker().run()).toEqual({ linked: 0, merged: 0 })
  })

  it('私人话题不挂', async () => {
    const f = await setup([{ title: 'ranu', private: true }])
    expect(await f.linker().run()).toEqual({ linked: 0, merged: 0 })
  })

  it('改名跟着走', async () => {
    const f = await setup([{ title: 'ranu' }])
    await f.linker().run()
    await f.threads.update(f.ids[0]!, { title: '随身手帐' })
    await f.linker().run()
    expect(f.folderTopics.list()[0]!.title).toBe('随身手帐')
  })

  it('话题被合掉 ⇒ 改挂存活的那个', async () => {
    const f = await setup([{ title: 'ranu' }, { title: '手帐' }])
    await f.linker().run()
    expect(await f.threads.merge('owner', f.ids[0]!, f.ids[1]!)).toBe(true)
    await f.linker().run()
    expect(f.folderTopics.list()[0]!.topicId).toBe(f.ids[1])
  })

  it('话题后来设成私人 ⇒ 解开,文件夹行回来', async () => {
    const f = await setup([{ title: 'ranu' }])
    await f.linker().run()
    await f.threads.update(f.ids[0]!, { private: true })
    await f.linker().run()
    expect(f.folderTopics.list()).toEqual([])
    expect(f.places.list().map(r => r.root)).toEqual([RANU])
  })

  it('主人撤销过 ⇒ 不再挂', async () => {
    const f = await setup([{ title: 'ranu' }])
    await f.linker().run()
    const [m] = f.merges.list()
    f.merges.undo(m!.id, 200)
    expect(await f.linker().run()).toEqual({ linked: 0, merged: 0 })
    expect(f.places.list().map(r => r.root)).toEqual([RANU])
  })

  it('写的时候中途抛错 ⇒ 什么都不写(账和地方都回到原样)', async () => {
    const f = await setup([{ title: 'ranu' }])
    const broken = { ...f.merges, mergeInto: () => { throw new Error('disk') } }
    const logs: string[] = []
    const linker = makeFolderTopicLinker({ db: f.db, owner: () => 'owner', folderTopics: f.folderTopics, merges: broken, roots: () => [RANU],
      identify: async p => virtualIdentity(p), now: () => 100, log: l => logs.push(l) })
    expect(await linker.run()).toEqual({ linked: 0, merged: 0 })
    expect(f.folderTopics.list()).toEqual([])
    expect(f.places.list().map(r => r.root)).toEqual([RANU])
    expect(logs).toEqual(['folder-topic link failed: disk'])
  })

  it('名字对不上就不挂(哪怕在那个文件夹里聊过这个话题:历史不算确定)', async () => {
    const f = await setup([{ title: '随身手帐' }])
    expect(await f.linker().run()).toEqual({ linked: 0, merged: 0 })
  })

  it('本机路径(大脑上已经不存在)按文件夹名认', async () => {
    const local = '/Users/someone/Documents/ranu'
    const f = await setup([{ title: 'ranu' }], [local])
    const linker = makeFolderTopicLinker({ db: f.db, owner: () => 'owner', folderTopics: f.folderTopics, merges: f.merges,
      roots: () => [local], identify: async () => null, now: () => 100 })
    expect(await linker.run()).toEqual({ linked: 1, merged: 1 })
  })

  it('已经并过的旧本机路径按并进去的那个根认(同名不再算两个项目);只挂存活的那个根', async () => {
    const local = '/Users/someone/Documents/ranu'
    const f = await setup([{ title: 'ranu' }], [RANU, local])
    f.merges.mergeInto(local, RANU, 'unlabeled', 1)
    const linker = makeFolderTopicLinker({ db: f.db, owner: () => 'owner', folderTopics: f.folderTopics, merges: f.merges,
      roots: () => [RANU, local], identify: async p => virtualIdentity(p), now: () => 100 })
    expect(await linker.run()).toEqual({ linked: 1, merged: 1 })
    expect(f.folderTopics.list().map(l => l.root)).toEqual([RANU])
  })

  it('「地方」里没存过的文件夹(会话都结束了的那种)也挂上;places unlink 以后不再挂', async () => {
    const f = await setup([{ title: 'ranu' }], [])
    const linker = makeFolderTopicLinker({ db: f.db, owner: () => 'owner', folderTopics: f.folderTopics, merges: f.merges,
      roots: () => [RANU], now: () => 100 })
    expect(await linker.run()).toEqual({ linked: 1, merged: 0 })
    expect(f.folderTopics.list().map(l => l.root)).toEqual([RANU])
    expect(f.merges.unlinkFolder(RANU, 200)).toBe(true)
    expect(await linker.run()).toEqual({ linked: 0, merged: 0 })
    expect(f.folderTopics.list()).toEqual([])
    expect(f.merges.unlinkFolder(RANU, 300)).toBe(false)
  })

  it('places unlink 一个已经并进话题行的文件夹 ⇒ 文件夹行回来,话题行空了就没了', async () => {
    const f = await setup([{ title: 'ranu' }])
    await f.linker().run()
    expect(f.merges.unlinkFolder(RANU, 200)).toBe(true)
    expect(f.places.list().map(r => r.root)).toEqual([RANU])
    expect(await f.linker().run()).toEqual({ linked: 0, merged: 0 })
  })

  it('话题合掉以后:旧话题行并进存活的那行,会话跟过去;存活的再设私人 ⇒ 两个文件夹都回来', async () => {
    const SHOU = '/w/手帐'
    const f = await setup([{ title: 'ranu' }, { title: '手帐' }], [RANU, SHOU])
    await f.linker().run()
    expect(await f.threads.merge('owner', f.ids[0]!, f.ids[1]!)).toBe(true)
    await f.linker().run()
    expect(f.places.list().map(r => r.root)).toEqual([topicRoot(f.ids[1]!)])
    expect(f.merges.active().get(RANU)).toBe(topicRoot(f.ids[1]!))
    await f.threads.update(f.ids[1]!, { private: true })
    await f.linker().run()
    expect(f.places.list().map(r => r.root).sort()).toEqual([RANU, SHOU].sort())
    expect(f.folderTopics.list()).toEqual([])
  })

  it('挂账看的文件夹:地方里存着的、指纹、事项里手送来的虚拟根(不含 /-/ 和话题根)', async () => {
    const f = await setup([], ['/w/local'])
    f.db.query("INSERT INTO project_fingerprints (folder_id, root, hand_id, seen_at) VALUES ('aaaaaaaaaaaa', '/.cc-computers/at/mbp/aaaaaaaaaaaa/z', 'mbp', 1)").run()
    for (const [id, path] of [['m1', RANU], ['m2', '/.cc-computers/at/mbp/-/xgz'], ['m3', '/Users/x/elsewhere']] as const)
      f.db.query("INSERT INTO matters (id, kind, title, state, project_path, created_at, updated_at) VALUES (?, 'task', 't', 'working', ?, 1, 1)").run(id, path)
    expect(linkerRoots(f.db).sort()).toEqual(['/.cc-computers/at/mbp/aaaaaaaaaaaa/z', RANU, '/w/local'].sort())
  })
})

