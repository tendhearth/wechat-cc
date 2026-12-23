import { describe, expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { makeFolderTopics, topicRoot } from '../../adapters/store/folder-topics'
import { makePlaceMerges } from '../../adapters/store/place-merges'
import { placeKey } from '../roster'
import { bubbleRoutes } from './bubble-routes'
import { TopicDetailResponse } from '../../../packages/protocol/src/topic-bubbles'

const operator = { tier: 'admin', origin: 'operator' } as const
const ROOT = '/.cc-computers/repo/github.com/me/app'

async function fixture() {
  const db = openTestDb(), threads = makeThreadsStore(db), folders = makeFolderTopics(db), merges = makePlaceMerges(db, placeKey)
  const topic = (title: string, isPrivate = false) => threads.create({ chatId: 'owner', title, summary: '', facets: [], tags: [], private: isPrivate, episodes: [] })
  const routes = bubbleRoutes({ db, ownerChatId: () => 'owner' })
  const call = async (key: string, body: unknown = null, query = '') => routes[key]!(new URLSearchParams(query), body, operator as never)
  const detail = async (id: string) => TopicDetailResponse.parse((await call('GET /v1/memory/topics/detail', null, `id=${id}`)).body)
  const link = (root: string, topicId: string, title: string) => {
    db.query('INSERT OR IGNORE INTO places(key, root, name, position, hidden, created_at) VALUES (?, ?, ?, 0, 0, 1)').run(placeKey(root), root, root.split('/').pop()!)
    folders.link({ root, topicId, title, private: false, how: 'auto', at: 1 })
    merges.mergeInto(root, topicRoot(topicId), 'topic', 1)
  }
  return { db, threads, folders, merges, topic, call, detail, link }
}

describe('话题详情里改错', () => {
  it('详情带「合并过的」和挂着的文件夹', async () => {
    const f = await fixture()
    const keep = await f.topic('登录页'), gone = await f.topic('登录改版')
    f.link(ROOT, keep, '登录页')
    await f.threads.merge('owner', gone, keep, { how: 'auto', reason: 'same-repo:x', now: 5 })
    const d = await f.detail(keep)
    expect(d.merges).toEqual([expect.objectContaining({ title: '登录改版', how: 'auto', at: 5 })])
    expect(d.folders).toEqual([{ root: ROOT, name: 'app' }])
  })

  it('拆开 ⇒ 被并的话题回来,「合并过的」少一条', async () => {
    const f = await fixture()
    const keep = await f.topic('登录页'), gone = await f.topic('登录改版')
    await f.threads.merge('owner', gone, keep, { how: 'auto', reason: 'x', now: 5 })
    const id = (await f.detail(keep)).merges![0]!.id
    expect((await f.call('POST /v1/memory/topics/unmerge', { id })).status).toBe(200)
    expect(await f.threads.get(gone)).toMatchObject({ title: '登录改版' })
    expect((await f.detail(keep)).merges).toEqual([])
  })

  it('拆不开说清楚原因;不认识的号 404', async () => {
    const f = await fixture()
    const a = await f.topic('甲'), b = await f.topic('乙'), c = await f.topic('丙')
    await f.threads.merge('owner', a, b, { how: 'auto', reason: 'x', now: 5 })
    const first = (await f.detail(b)).merges!.find(m => m.title === '甲')!.id
    await f.threads.merge('owner', c, b, { how: 'owner', reason: '', now: 6 })
    expect(await f.call('POST /v1/memory/topics/unmerge', { id: first })).toMatchObject({ status: 409, body: { error: 'later_merge' } })
    expect((await f.call('POST /v1/memory/topics/unmerge', { id: 999 })).status).toBe(404)
  })

  it('挪文件夹 ⇒ 改挂新话题,旧那对记成不再挂,「地方」那一行跟过去', async () => {
    const f = await fixture()
    const from = await f.topic('登录页'), to = await f.topic('账号上线')
    f.link(ROOT, from, '登录页')
    expect((await f.call('POST /v1/memory/topics/folder/move', { id: from, root: ROOT, to })).status).toBe(200)
    expect(f.folders.list()).toEqual([expect.objectContaining({ root: ROOT, topicId: to, title: '账号上线', how: 'owner' })])
    expect(f.folders.refused(ROOT, from)).toBe(true)
    expect(f.merges.active().get(ROOT)).toBe(topicRoot(to))
    expect((await f.detail(from)).folders).toEqual([])
    expect((await f.detail(to)).folders).toEqual([{ root: ROOT, name: 'app' }])
  })

  it('挪到自己 400;文件夹不挂在这个话题上 404;别人的话题 404', async () => {
    const f = await fixture()
    const from = await f.topic('登录页'), to = await f.topic('账号上线')
    const other = await f.threads.create({ chatId: 'guest', title: '别人的', summary: '', facets: [], tags: [], private: false, episodes: [] })
    f.link(ROOT, from, '登录页')
    expect((await f.call('POST /v1/memory/topics/folder/move', { id: from, root: ROOT, to: from })).status).toBe(400)
    expect((await f.call('POST /v1/memory/topics/folder/move', { id: to, root: ROOT, to: from })).status).toBe(404)
    expect((await f.call('POST /v1/memory/topics/folder/move', { id: from, root: ROOT, to: other })).status).toBe(404)
    expect(f.folders.list()[0]).toMatchObject({ topicId: from })
  })

  it('挪到私人话题 ⇒ 409 private_topic,原样不动(挂账会把挂在私人话题上的文件夹摘掉,挪过去也留不住)', async () => {
    const f = await fixture()
    const from = await f.topic('登录页'), secret = await f.topic('日记', true)
    f.link(ROOT, from, '登录页')
    expect(await f.call('POST /v1/memory/topics/folder/move', { id: from, root: ROOT, to: secret })).toMatchObject({ status: 409, body: { error: 'private_topic' } })
    expect(f.folders.list()[0]).toMatchObject({ topicId: from })
    expect(f.folders.refused(ROOT, from)).toBe(false)
  })
})
