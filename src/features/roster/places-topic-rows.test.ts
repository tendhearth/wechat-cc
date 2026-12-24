// 没有文件夹的话题上正面(设计稿 2026-12-20 §5 末条)。
import { describe, expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { makePlacesStore } from '../../adapters/store/places-store'
import { makePlaceMerges } from '../../adapters/store/place-merges'
import { makeFolderTopics, topicRoot } from '../../adapters/store/folder-topics'
import type { FolderlessTopicT } from '../../adapters/store/folderless-topics'
import type { Matter } from '../../ports/matters'
import { makePlacesReader, placeKey } from './places-reader'

const DAY = 86_400_000, NOW = 100 * DAY
const m = (id: string, projectPath: string): Matter => ({ id, kind: 'task', title: `事 ${id}`, state: 'working', archivedAt: null, projectPath, ownerChatId: null, originMatterId: null, originMessageId: `msg-${id}`, createdAt: NOW - DAY, updatedAt: NOW - 60_000 } as Matter)

function setup(matters: Matter[] = []) {
  const db = openTestDb()
  const store = makePlacesStore(db), folderTopics = makeFolderTopics(db), merges = makePlaceMerges(db, placeKey)
  let folderless: FolderlessTopicT[] = []
  const reader = makePlacesReader({
    roster: { matters: { list: () => matters, get: id => matters.find(x => x.id === id) ?? null }, terminals: () => [], seen: () => null, now: () => NOW },
    store, merges, folderTopics, root: p => p ?? null, repoOf: () => null,
    folderless: () => folderless,
  })
  return { store, folderTopics, reader, set: (list: FolderlessTopicT[]) => { folderless = list } }
}
const COMPANY: FolderlessTopicT = { id: 'T1', title: 'NateGu 公司', activeAt: NOW - 2 * DAY, line: '年底前报税', matterIds: ['chat-1'] }
const KEY = placeKey(topicRoot('T1'))

describe('没有文件夹的话题上正面', () => {
  it('成一行:话题名、最近一条记忆、最近动静、挂着的对话,点开走话题详情', () => {
    const f = setup([m('a1', '/w/app')])
    f.set([COMPANY])
    const row = f.reader.read('operator').places.find(p => p.key === KEY)
    expect(row).toMatchObject({ name: 'NateGu 公司', line: '年底前报税', status: null, updatedAt: NOW - 2 * DAY, matterIds: ['chat-1'], opensTopic: 'T1', moving: false })
    expect(f.store.list().map(r => r.root)).toContain(topicRoot('T1'))
  })

  it('排在已有的行后面', () => {
    const f = setup([m('a1', '/w/app')])
    f.reader.read('operator')
    f.set([COMPANY])
    expect(f.reader.read('operator').places.map(p => p.name)).toEqual(['app', 'NateGu 公司'])
  })

  it('不再有动静(查询不再给它)⇒ 存着的行也不露', () => {
    const f = setup()
    f.set([COMPANY]); f.reader.read('operator')
    f.set([])
    const read = f.reader.read('operator')
    expect(read.places.map(p => p.key)).not.toContain(KEY)
    expect(read.hidden.map(p => p.key)).not.toContain(KEY)
  })

  it('后来挂上了文件夹 ⇒ 还是同一行,不再带 opensTopic', () => {
    const f = setup([m('a1', '/w/company')])
    f.set([COMPANY]); f.reader.read('operator')
    f.folderTopics.link({ root: '/w/company', topicId: 'T1', title: 'NateGu 公司', private: false, how: 'auto', at: 1 })
    f.set([])
    const row = f.reader.read('operator').places.find(p => p.key === KEY)!
    expect(row.name).toBe('NateGu 公司')
    expect(row.opensTopic).toBeUndefined()
    expect(row.matterIds).toEqual(['a1'])
  })

  it('主人收起 ⇒ 进「收起的」', () => {
    const f = setup()
    f.set([COMPANY]); f.reader.read('operator')
    f.store.setHidden(KEY, true)
    const read = f.reader.read('operator')
    expect(read.places.map(p => p.key)).not.toContain(KEY)
    expect(read.hidden).toEqual([{ key: KEY, name: 'NateGu 公司' }])
  })

  it('退下去的旧话题行占着的位置,新话题行不撞上', () => {
    const f = setup()
    f.set([COMPANY]); f.reader.read('operator')
    f.set([{ ...COMPANY, id: 'T2', title: '搬家' }]); f.reader.read('operator')
    const positions = f.store.list().map(r => r.position)
    expect(new Set(positions).size).toBe(positions.length)
  })
})
