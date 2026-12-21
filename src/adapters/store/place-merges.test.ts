import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { migration as v132 } from '../../lib/db/migrations/v132'
import { makePlaceMerges } from './place-merges'
import { makePlacesStore } from './places-store'
import { makeFolderTopics, topicRoot } from './folder-topics'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const keyOf = (root: string) => `p:${sha(root).slice(0, 16)}`
const OLD = '/Users/me/Documents/ranu'
const REPO = '/.cc-computers/repo/github.com/me/ranu'
const AT = `/.cc-computers/at/mbp/${sha('/Users/me/Documents/z').slice(0, 12)}/z`
const nowhere = () => false

function setup() {
  const db = openTestDb()
  const places = makePlacesStore(db)
  const merges = makePlaceMerges(db, keyOf)
  const add = (root: string, position: number, extra: { hidden?: boolean } = {}) =>
    places.add([{ key: keyOf(root), root, name: root.split('/').pop()!, position, hidden: extra.hidden ?? false }], 1)
  return { db, places, merges, add }
}

describe('place-merges(v132):旧大脑留下的「地方」并进手送来的那一行', () => {
  it('有远端仓库的:旧路径 + /.git 的哈希对上指纹 ⇒ 合进已存的新行;位置取靠前的,看过取晚的,图钉跟过去', () => {
    const { db, places, merges, add } = setup()
    add(OLD, 2)
    add(REPO, 17, { hidden: false })
    places.markSeen(keyOf(OLD), 50)
    places.markSeen(keyOf(REPO), 40)
    db.query("INSERT INTO place_map_pins(place_key, item_id, branch, updated_ts) VALUES (?, 'm:1', 'open', 'x')").run(keyOf(OLD))
    merges.noteFingerprint(REPO, sha(`${OLD}/.git`).slice(0, 12), 'mbp', 10)

    const done = merges.adoptLegacy({ localExists: nowhere, now: 100 })

    expect(done.map(m => [m.fromRoot, m.intoRoot])).toEqual([[OLD, REPO]])
    expect(places.list().map(r => [r.root, r.position, r.seenAt])).toEqual([[REPO, 2, 50]])
    expect(db.query('SELECT place_key FROM place_map_pins').all()).toEqual([{ place_key: keyOf(REPO) }])
  })

  it('没有远端仓库的:新行还没存 ⇒ 旧行就地换成新路径,名字、位置、收起都留着', () => {
    const { places, merges, add } = setup()
    add('/Users/me/Documents/z', 4, { hidden: true })
    merges.noteFingerprint(AT, sha('/Users/me/Documents/z').slice(0, 12), 'mbp', 10)

    merges.adoptLegacy({ localExists: nowhere, now: 100 })

    expect(places.list().map(r => [r.key, r.root, r.name, r.position, r.hidden])).toEqual([[keyOf(AT), AT, 'z', 4, true]])
  })

  it('拿不准就不动:对上两个、一个都对不上、这台自己有这个文件夹', () => {
    const { places, merges, add } = setup()
    add(OLD, 0)
    add('/Users/me/Documents/melu', 1)
    add('/Users/home/Documents/rici', 2)
    const id = sha(`${OLD}/.git`).slice(0, 12)
    merges.noteFingerprint(REPO, id, 'mbp', 10)
    merges.noteFingerprint('/.cc-computers/at/us1/' + id + '/ranu', id, 'us1', 10)
    merges.noteFingerprint('/.cc-computers/repo/github.com/me/rici', sha('/Users/home/Documents/rici/.git').slice(0, 12), 'mbp', 10)

    const done = merges.adoptLegacy({ localExists: p => p.startsWith('/Users/home/'), now: 100 })

    expect(done).toEqual([])
    expect(places.list()).toHaveLength(3)
  })

  it('撤销:旧行放回、新行恢复原样;之后不再自动合这一对', () => {
    const { places, merges, add } = setup()
    add(OLD, 2)
    add(REPO, 17)
    merges.noteFingerprint(REPO, sha(`${OLD}/.git`).slice(0, 12), 'mbp', 10)
    const [m] = merges.adoptLegacy({ localExists: nowhere, now: 100 })

    expect(merges.undo(m!.id, 200)).toBe(true)
    expect(merges.undo(m!.id, 201)).toBe(false)
    expect(places.list().map(r => [r.root, r.position])).toEqual([[OLD, 2], [REPO, 17]])
    expect(merges.adoptLegacy({ localExists: nowhere, now: 300 })).toEqual([])
    expect(merges.list().map(x => x.undoneAt)).toEqual([200])
  })

  it('迁移把已经到家的无仓库项目的指纹补上(哈希就在虚拟路径里)', () => {
    const { db, places, merges, add } = setup()
    add('/Users/me/Documents/z', 0)
    add(AT, 9)
    v132(db)

    merges.adoptLegacy({ localExists: nowhere, now: 100 })

    expect(places.list().map(r => [r.root, r.position])).toEqual([[AT, 0]])
  })

  it('指纹只收 12 位十六进制、只收虚拟路径', () => {
    const { db, merges } = setup()
    merges.noteFingerprint(REPO, 'nothex', 'mbp', 1)
    merges.noteFingerprint('/Users/me/x', 'abcdefabcdef', 'mbp', 1)
    expect(db.query('SELECT COUNT(*) AS n FROM project_fingerprints').get()).toEqual({ n: 0 })
  })

  it('并进话题的那次撤销:文件夹行回来,挂账解除并拒绝', () => {
    const { db, places, merges, add } = setup()
    const topics = makeFolderTopics(db)
    add('/x', 3)
    topics.link({ root: '/x', topicId: 't1', title: 'x', private: false, how: 'auto', at: 1 })
    const m = merges.mergeInto('/x', topicRoot('t1'), 'topic', 10)
    expect(m).toMatchObject({ reason: 'topic', fromRoot: '/x', intoRoot: topicRoot('t1') })
    expect(places.list().map(r => r.root)).toEqual([topicRoot('t1')])
    expect(merges.mergeInto('/nope', topicRoot('t1'), 'topic', 11)).toBeNull()

    expect(merges.undo(m!.id, 20)).toBe(true)
    // 话题行里只剩它一个 ⇒ 撤销以后话题行也不留(不留空行)
    expect(places.list().map(r => r.root)).toEqual(['/x'])
    expect(topics.list()).toEqual([])
    expect(topics.refused('/x', 't1')).toBe(true)
  })

  it('active() 跟着链走;撤销后退一格', () => {
    const { places, merges, add } = setup()
    add('/a', 0)
    const ab = merges.mergeInto('/a', '/b', 'unlabeled', 1)!
    const bc = merges.mergeInto('/b', '/c', 'unlabeled', 2)!
    expect(ab.reason).toBe('unlabeled')
    expect(merges.active().get('/a')).toBe('/c')
    expect(merges.active().get('/b')).toBe('/c')
    merges.undo(bc.id, 3)
    expect(merges.active().get('/a')).toBe('/b')
    expect(merges.active().has('/b')).toBe(false)
    expect(places.list().length).toBeGreaterThan(0)
  })

  it('自动合的旧行记原因 legacy', () => {
    const { merges, add } = setup()
    add(OLD, 2)
    merges.noteFingerprint(REPO, sha(`${OLD}/.git`).slice(0, 12), 'mbp', 10)
    expect(merges.adoptLegacy({ localExists: nowhere, now: 100 }).map(m => m.reason)).toEqual(['legacy'])
  })

  it('/-/ 行并进同一台、同名、唯一的那一行;别的手也有同名的 ⇒ 仍然唯一(按手分)', () => {
    const { places, merges, add } = setup()
    const tagged = '/.cc-computers/at/mbp/aaaaaaaaaaaa/now-dint'
    add('/.cc-computers/at/mbp/-/now-dint', 21)
    add(tagged, 3)
    merges.noteFingerprint(tagged, 'aaaaaaaaaaaa', 'mbp', 1)
    merges.noteFingerprint('/.cc-computers/at/us1/bbbbbbbbbbbb/now-dint', 'bbbbbbbbbbbb', 'us1', 1)

    expect(merges.adoptUnlabeled(10).map(m => [m.reason, m.intoRoot])).toEqual([['unlabeled', tagged]])
    expect(places.list().map(r => [r.root, r.position])).toEqual([[tagged, 3]])
  })

  it('/-/ 行:同一台有两个同名的 ⇒ 不动', () => {
    const { places, merges, add } = setup()
    add('/.cc-computers/at/mbp/-/x', 0)
    merges.noteFingerprint('/.cc-computers/at/mbp/aaaaaaaaaaaa/x', 'aaaaaaaaaaaa', 'mbp', 1)
    merges.noteFingerprint('/.cc-computers/at/mbp/cccccccccccc/x', 'cccccccccccc', 'mbp', 1)
    expect(merges.adoptUnlabeled(10)).toEqual([])
    expect(places.list()).toHaveLength(1)
  })

  it('/-/ 合并撤销过 ⇒ 下一次不再自动合回', () => {
    const { places, merges, add } = setup()
    const tagged = '/.cc-computers/at/mbp/aaaaaaaaaaaa/x'
    add('/.cc-computers/at/mbp/-/x', 5)
    add(tagged, 3)
    merges.noteFingerprint(tagged, 'aaaaaaaaaaaa', 'mbp', 1)
    const [m] = merges.adoptUnlabeled(10)
    merges.undo(m!.id, 20)
    expect(merges.adoptUnlabeled(30)).toEqual([])
    expect(places.list()).toHaveLength(2)
  })
})

