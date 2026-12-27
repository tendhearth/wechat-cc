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

it('对话读真实话题：列出仍有效的决定和待办，不暴露私人、已撤销或另一个人的内容，不写已读', async () => {
  const { makeThreadsStore } = await import('../../lib/threads-store')
  const { makeProjectTopicResolver } = await import('../terminal/project-memory')
  const db = openTestDb(), store = makePlacesStore(db), threads = makeThreadsStore(db), folderTopics = makeFolderTopics(db)
  const rows = [m('check', '/w/login')]
  const reader = makePlacesReader({
    roster: { matters: { list: () => rows }, terminals: () => [], seen: () => null, now: () => NOW },
    store, folderTopics, root: p => p ?? null, repoOf: () => null,
    mapTopics: { db, owner: () => 'owner', makeResolver: (d, o, topics, roots) => makeProjectTopicResolver(d, o, topics, undefined, roots) },
  })
  for (const [chatId, title, priv] of [['owner', '登录', false], ['owner', '私事', true], ['other', '另一个人', false]] as const) {
    const threadId = await threads.create({ chatId, title, summary: '', facets: [], tags: [], private: priv, episodes: [] })
    folderTopics.link({ root: '/w/login', topicId: threadId, title, private: false, how: 'owner', at: 1 })
    await threads.addEntry({ threadId, kind: 'decision', line: '先支持手机号', source: 'chat', ts: '2026-12-20T10:00:00Z' })
    await threads.addEntry({ threadId, kind: 'commitment', line: '补测弱网', source: 'chat' })
    const old = await threads.addEntry({ threadId, kind: 'decision', line: '已经撤下的决定', source: 'chat' })
    await threads.updateEntry(old, { status: 'superseded' })
    const matches = reader.forConversation!(title)
    if (!priv && chatId === 'owner') {
      expect(matches).toMatchObject([{ place: { name: '登录', progress: { target: { id: 'check' } } }, decision: '先支持手机号', commitment: '补测弱网' }])
      expect(JSON.stringify(matches)).not.toContain('已经撤下')
    } else expect(matches).toEqual([])
  }
  expect(store.list()).toEqual([])
})

it('无文件夹话题重读有效来源，不能把过时的一句话转发给对话', async () => {
  const { makeThreadsStore } = await import('../../lib/threads-store')
  const { makeProjectTopicResolver } = await import('../terminal/project-memory')
  const db = openTestDb(), threads = makeThreadsStore(db)
  const threadId = await threads.create({ chatId: 'owner', title: COMPANY.title, summary: '', facets: [], tags: [], private: false, episodes: [] })
  const reader = makePlacesReader({
    roster: { matters: { list: () => [] }, terminals: () => [], seen: () => null, now: () => NOW },
    store: makePlacesStore(db), folderTopics: makeFolderTopics(db), root: p => p ?? null, repoOf: () => null,
    folderless: () => [{ ...COMPANY, id: threadId, line: '过时的一句话' }],
    mapTopics: { db, owner: () => 'owner', makeResolver: (d, o, topics, roots) => makeProjectTopicResolver(d, o, topics, undefined, roots) },
  })
  const entry = await threads.addEntry({ threadId, kind: 'decision', line: '按季度整理', source: 'chat' })
  expect(reader.forConversation!(COMPANY.title)[0]?.place.line).toBe('按季度整理')
  for (const scope of ['operator', 'device'] as const) {
    const p = reader.read(scope).places[0]!
    expect(p).toMatchObject({ opensTopic: threadId, line: '按季度整理',
      progress: { state: 'decision', target: { kind: 'topic', id: threadId }, blocked: 0 } })
    expect(p.progress?.next).toContain('决定')
  }
  await threads.updateEntry(entry, { status: 'superseded' })
  expect(reader.forConversation!(COMPANY.title)[0]?.place.line).toBeNull()
  expect(reader.read('device').places[0]!.line).toBeNull()
  const todo = await threads.addEntry({ threadId, kind: 'commitment', line: '准备汇总表', source: 'chat' })
  expect(reader.read('device').places[0]).toMatchObject({ line: '准备汇总表', progress: { state: 'commitment' } })
  await threads.updateEntry(todo, { status: 'done' })
  expect(reader.read('device').places[0]!.progress).toBeUndefined()
})
