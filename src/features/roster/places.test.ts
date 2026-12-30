import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDb } from '../../lib/db'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { makeFirstTerminalMessageReader } from '../../adapters/store/terminal-steps'
import { makePlacesStore } from '../../adapters/store/places-store'
import { makePlaceMerges, noteProjectFingerprint } from '../../adapters/store/place-merges'
import { makeFolderTopics, topicRoot } from '../../adapters/store/folder-topics'
import { createHash } from 'node:crypto'
import type { CliSessionView } from '../../ports/cli-session'
import type { Matter } from '../../ports/matters'
import type { InternalApiDeps } from '../../daemon/internal-api/types'
import { createInternalApi } from '../../daemon/internal-api'
import { framedTooLargeFor, PHONE_FRAME_BUDGET_BYTES } from '../../domain/matters/phone-scope'
import { makePlacesReader, placeKey, PLACES_WINDOW_MS } from './places-reader'
import { placesRoutes } from './places-routes'
import { makeRosterReader } from './reader'
import { rosterRoutes } from './routes'
import { ASK_OPINION_DELAY_MS, makeAskOpinion } from '../workbench/ask-opinion'
import { PlacesResponse, type PermissionDisplay } from '@wechat-cc/protocol'

const DAY = 24 * 3_600_000
const NOW = 100 * DAY
const m = (id: string, extra: Partial<Matter> = {}): Matter => ({ id, kind: 'task', title: `事 ${id}`, state: 'working', archivedAt: null, projectPath: '/w/rici', ownerChatId: null, originMatterId: null, originMessageId: `msg-${id}`, createdAt: 1, updatedAt: NOW - 60_000, ...extra })

function setup(rows: Matter[], terminals: any[] = [], now: () => number = () => NOW, extra: Partial<Parameters<typeof makePlacesReader>[0]> = {}) {
  const db = openTestDb()
  const store = makePlacesStore(db)
  const list = (f: { kind?: string; state?: string; since?: number } = {}) =>
    rows.filter(r => (!f.kind || r.kind === f.kind) && (!f.state || r.state === f.state) && (f.since === undefined || r.updatedAt >= f.since))
  const reader = makePlacesReader({
    roster: { matters: { list, get: id => rows.find(r => r.id === id) ?? null }, terminals: () => terminals, seen: () => null, now },
    store,
    ...extra,
    root: p => (p ? (p.startsWith('/private/tmp/claude-') ? `claude-scratch:${p.split('/')[4]}` : p.replace(/\/\.claude\/worktrees\/[^/]+.*$/, '')) : null),
  })
  return { reader, store }
}
const call = (deps: Partial<InternalApiDeps>, key: string, body: unknown, origin: 'operator' | 'device' | 'link' = 'operator', headers = new Headers()) =>
  placesRoutes(deps as InternalApiDeps)[key]!(new URLSearchParams(), body, { tier: 'admin', origin }, { signal: new AbortController().signal, onSent: () => {}, headers })

describe('地方:读', () => {
  it('同一项目的事并成一行;工作区认回主仓库;第一次见到的存进顺序表', () => {
    const { reader, store } = setup([m('aaaa0001'), m('aaaa0002', { projectPath: '/w/rici/.claude/worktrees/x' }), m('aaaa0003', { projectPath: '/w/melu', updatedAt: NOW })])
    const out = reader.read('operator')
    expect(out.places.map(p => [p.name, p.matterIds.length])).toEqual([['melu', 1], ['rici', 2]])
    expect(out.places[1]!.messageIds.sort()).toEqual(['msg-aaaa0001', 'msg-aaaa0002'])
    expect(store.list().map(r => r.name)).toEqual(['melu', 'rici'])
    expect(out.version).toMatch(/^[a-f0-9]{16}$/)
  })

  it('笔记本上的同一个仓库并进家里那一行;家里没有的自己一行,只露出名字', () => {
    const there = (id: string, repo: string) => ({ session_id: id, code: id, source: 'claude', status: 'running', project: `/.cc-computers/repo/github.com/me/${repo}`,
      last_summary: '在写', last_event_at: NOW, pending: null, machine: '笔记本', origin_agent: 'laptop' })
    const { reader } = setup([m('aaaa0001')], [there('s-rici', 'rici'), there('s-melon', 'melon')], undefined, { repoOf: r => r === '/w/rici' ? 'github.com/me/rici' : null })
    expect(Object.fromEntries(reader.read('operator').places.map(p => [p.name, [...p.matterIds, ...p.sessionIds]]))).toEqual({ rici: ['aaaa0001', 's-rici'], melon: ['s-melon'] })
  })

  it('往回看 30 天:3 天前做完的还在那一行上,40 天前的不读', () => {
    const { reader } = setup([m('bbbb0001', { state: 'done', updatedAt: NOW - 3 * DAY }), m('bbbb0002', { state: 'done', projectPath: '/w/old', updatedAt: NOW - 40 * DAY })])
    expect(reader.read('operator').places.map(p => [p.name, p.status, p.line])).toEqual([['rici', 'done', '事 bbbb0001']])
    expect(PLACES_WINDOW_MS).toBe(30 * DAY)
  })

  it('挂着会话的终端事:用会话的 cwd 认项目', () => {
    const term = { session_id: 'sess-1', code: 'sess', source: 'claude', status: 'running', project: '/w/bx/sub', matter_id: 'cccc0001', last_summary: '在跑测试', last_event_at: NOW, pending: null }
    const { reader } = setup([m('cccc0001', { kind: 'terminal', projectPath: null })], [term])
    expect(reader.read('operator').places.map(p => [p.name, p.line, p.sessionIds])).toEqual([['sub', '在跑测试', ['sess-1']]])
  })

  it('终端纸片给摘要加上执行者想做的事', () => {
    const term = { session_id: 'sess-1', code: 'sess', source: 'codex', status: 'waiting', project: '/w/backup',
      last_summary: '上一条进度', last_event_at: NOW, pending: { tool: 'Read', summary: '读备份目录？', since: NOW } }
    const { reader } = setup([], [term])
    expect(reader.read('operator').places[0]?.waiting).toMatchObject({
      kind: 'terminal', summary: '想看一个文件：读备份目录？', tool: 'Read',
    })
  })

  it('preserves the active terminal request identity for desktop navigation', () => {
    const term = { session_id: 'sess-1', code: 'sess', source: 'codex', status: 'waiting', project: '/w/backup',
      last_event_at: NOW, pending: { tool: 'Read', summary: '读备份目录？', since: NOW, ask: 'card1' } }
    let hash: string | null = 'active1'
    const terminalRequestId = vi.fn(id => id === 'sess-1' ? hash : null)
    const { reader } = setup([], [term], () => NOW, { terminalRequestId })
    const before = reader.read('operator')
    expect(before.places[0]?.waiting).toMatchObject({ sessionId: 'sess-1', requestId: 'active1' })
    expect(reader.read('device').places[0]?.waiting?.requestId).toBeUndefined()
    expect(terminalRequestId).toHaveBeenCalledExactlyOnceWith('sess-1', 'card1')
    hash = 'active2'
    const after = reader.read('operator')
    expect(after.places[0]?.waiting?.requestId).toBe('active2')
    expect(after.version).not.toBe(before.version)
    hash = null
    expect(reader.read('operator').places[0]?.waiting?.requestId).toBeUndefined()
  })

  it.each(['operator', 'device'] as const)('等待中的终端名单行和纸片都显示当前请求 (%s)', scope => {
    const term = { session_id: 'sess-1', code: 'sess', source: 'codex', status: 'waiting', project: '/w/backup',
      last_summary: '上一条进度', last_event_at: NOW, pending: { tool: 'Read', summary: '读备份目录？', since: NOW } }
    const { reader } = setup([], [term])
    const title = '想看一个文件：读备份目录？'
    expect(reader.read(scope).places[0]).toMatchObject({ line: title, waiting: { summary: title } })
  })

  it('旧大脑留下的那行(本地路径,空的)并进手送来的那行:只剩一行,在主人原来排的位置,里面是那台的会话', () => {
    const db = openTestDb()
    const store = makePlacesStore(db)
    const merges = makePlaceMerges(db, placeKey)
    const old = '/Users/me/Documents/ranu', repo = '/.cc-computers/repo/github.com/me/ranu'
    store.add([{ key: placeKey('/w/melu'), root: '/w/melu', name: 'melu', position: 0, hidden: false },
      { key: placeKey(old), root: old, name: 'ranu', position: 1, hidden: false }], 1)
    noteProjectFingerprint(db, repo, createHash('sha256').update(`${old}/.git`).digest('hex').slice(0, 12), 'mbp', 1)
    const merged = vi.fn()
    const reader = makePlacesReader({
      roster: { matters: { list: () => [m('aaaa0001', { projectPath: '/w/melu' })], get: () => null }, seen: () => null, now: () => NOW,
        terminals: () => [{ session_id: 's-ranu', code: 's-ranu', source: 'codex', status: 'running', project: repo, last_summary: '在写',
          last_event_at: NOW, pending: null, machine: '笔记本', origin_agent: 'mbp', stale: false, cwd: repo, last_prompt_at: NOW, created_at: NOW }] },
      store, merges, localExists: () => false, onMerged: merged, root: p => p ?? null, repoOf: () => null,
    })
    const out = reader.read('operator')
    expect(out.places.map(p => [p.name, [...p.matterIds, ...p.sessionIds]])).toEqual([['melu', ['aaaa0001']], ['ranu', ['s-ranu']]])
    expect(store.list().map(r => r.root)).toEqual(['/w/melu', repo])
    expect(merged).toHaveBeenCalledTimes(1)
    reader.read('operator')
    expect(merged).toHaveBeenCalledTimes(1)
  })

  it('合并以后才来的会话也进同一行(/-/ 的事项还挂在旧根上)', () => {
    const db = openTestDb()
    const store = makePlacesStore(db)
    const merges = makePlaceMerges(db, placeKey)
    const bare = '/.cc-computers/at/mbp/-/x', tagged = '/.cc-computers/at/mbp/aaaaaaaaaaaa/x'
    store.add([{ key: placeKey(bare), root: bare, name: 'x', position: 0, hidden: false }], 1)
    noteProjectFingerprint(db, tagged, 'aaaaaaaaaaaa', 'mbp', 1)
    const reader = makePlacesReader({
      roster: { matters: { list: () => [m('aaaa0001', { projectPath: bare }), m('aaaa0002', { projectPath: tagged })], get: () => null },
        terminals: () => [], seen: () => null, now: () => NOW },
      store, merges, localExists: () => false, root: p => p ?? null, repoOf: () => null,
    })
    const out = reader.read('operator')
    expect(out.places.map(p => [p.name, [...p.matterIds].sort()])).toEqual([['x', ['aaaa0001', 'aaaa0002']]])
  })

  it('同一话题的两个文件夹并成一行,名字是话题名;私人话题的文件夹各回各的行;没挂账的照旧', () => {
    for (const isPrivate of [false, true]) {
      const db = openTestDb()
      const store = makePlacesStore(db), folderTopics = makeFolderTopics(db)
      const lifelot = '/.cc-computers/at/mbp/aaaaaaaaaaaa/lifelot'
      for (const root of ['/w/1in8b', lifelot]) folderTopics.link({ root, topicId: 't1', title: 'lifelot', private: isPrivate, how: 'auto', at: 1 })
      const reader = makePlacesReader({
        roster: { matters: { list: () => [m('aaaa0001', { projectPath: '/w/1in8b' }), m('aaaa0002', { projectPath: lifelot }), m('aaaa0003', { projectPath: '/w/melu' })], get: () => null },
          terminals: () => [], seen: () => null, now: () => NOW },
        store, folderTopics, root: p => p ?? null, repoOf: () => null,
      })
      const rows = reader.read('operator').places.map(p => [p.name, [...p.matterIds].sort(), p.key])
      if (!isPrivate) expect(rows).toEqual(expect.arrayContaining([['lifelot', ['aaaa0001', 'aaaa0002'], placeKey(topicRoot('t1'))], ['melu', ['aaaa0003'], placeKey('/w/melu')]]))
      else expect(rows.map(r => r[0]).sort()).toEqual(['1in8b', 'lifelot', 'melu'].sort())
      if (!isPrivate) expect(rows).toHaveLength(2)
      else expect(rows.some(r => r[2] === placeKey(topicRoot('t1')))).toBe(false)
    }
  })

  it('存着的话题行(由文件夹行改成的)名字也用话题名', () => {
    const db = openTestDb()
    const store = makePlacesStore(db), folderTopics = makeFolderTopics(db)
    store.add([{ key: placeKey(topicRoot('t1')), root: topicRoot('t1'), name: 'ranu', position: 0, hidden: false }], 1)
    folderTopics.link({ root: '/w/ranu', topicId: 't1', title: '随身手帐', private: false, how: 'auto', at: 1 })
    const reader = makePlacesReader({
      roster: { matters: { list: () => [m('aaaa0001', { projectPath: '/w/ranu' })], get: () => null }, terminals: () => [], seen: () => null, now: () => NOW },
      store, folderTopics, root: p => p ?? null, repoOf: () => null,
    })
    expect(reader.read('operator').places.map(p => p.name)).toEqual(['随身手帐'])
  })

  it('存着的话题行,话题已经没有公开挂账(比如设成私人)⇒ 不上正面,不露话题名', () => {
    const db = openTestDb()
    const store = makePlacesStore(db), folderTopics = makeFolderTopics(db)
    store.add([{ key: placeKey(topicRoot('t1')), root: topicRoot('t1'), name: '个人关系', position: 0, hidden: false }], 1)
    folderTopics.link({ root: '/w/x', topicId: 't1', title: '个人关系', private: true, how: 'auto', at: 1 })
    const reader = makePlacesReader({
      roster: { matters: { list: () => [m('aaaa0001', { projectPath: '/w/x' })], get: () => null }, terminals: () => [], seen: () => null, now: () => NOW },
      store, folderTopics, root: p => p ?? null, repoOf: () => null,
    })
    expect(reader.read('operator').places.map(p => p.name)).toEqual(['x'])
  })

  it('挂进话题以后,Claude 临时目录里的会话还对得回来', () => {
    const db = openTestDb()
    const store = makePlacesStore(db), folderTopics = makeFolderTopics(db), merges = makePlaceMerges(db, placeKey)
    store.add([{ key: placeKey('/w/1in8b'), root: '/w/1in8b', name: '1in8b', position: 0, hidden: false }], 1)
    folderTopics.link({ root: '/w/1in8b', topicId: 't1', title: 'lifelot', private: false, how: 'auto', at: 1 })
    merges.mergeInto('/w/1in8b', topicRoot('t1'), 'topic', 2)
    const term = { session_id: 's1', code: 's1', source: 'claude', status: 'running', project: '/private/tmp/claude-501/-w-1in8b/sess/scratchpad', last_summary: '在查', last_event_at: NOW, pending: null }
    const reader = makePlacesReader({
      roster: { matters: { list: () => [], get: () => null }, terminals: () => [term] as never, seen: () => null, now: () => NOW },
      store, merges, folderTopics, localExists: () => true, repoOf: () => null,
      root: p => (p ? (p.startsWith('/private/tmp/claude-') ? `claude-scratch:${p.split('/')[4]}` : p) : null),
    })
    expect(reader.read('operator').places.map(p => [p.name, p.sessionIds])).toEqual([['lifelot', ['s1']]])
  })

  it('没存过的 /-/ 会话(都结束了的那种)读的时候也归到同一台、同名、唯一的那一行', () => {
    const db = openTestDb()
    const store = makePlacesStore(db), merges = makePlaceMerges(db, placeKey)
    const tagged = '/.cc-computers/at/mbp/aaaaaaaaaaaa/xgz'
    store.add([{ key: placeKey(tagged), root: tagged, name: 'xgz', position: 0, hidden: false }], 1)
    noteProjectFingerprint(db, tagged, 'aaaaaaaaaaaa', 'mbp', 1)
    const reader = makePlacesReader({
      roster: { matters: { list: () => [m('aaaa0001', { projectPath: tagged }), m('aaaa0002', { projectPath: '/.cc-computers/at/mbp/-/xgz' })], get: () => null },
        terminals: () => [], seen: () => null, now: () => NOW },
      store, merges, localExists: () => false, root: p => p ?? null, repoOf: () => null,
    })
    expect(reader.read('operator').places.map(p => [p.name, [...p.matterIds].sort()])).toEqual([['xgz', ['aaaa0001', 'aaaa0002']]])
  })

  it('Claude Code 临时目录里的会话:对回编码相同的已知项目;对不上的不成行', () => {
    const term = (id: string, project: string) => ({ session_id: id, code: id, source: 'claude', status: 'running', project, last_summary: '在查', last_event_at: NOW, pending: null })
    const { reader } = setup([m('gggg0001', { projectPath: '/w/1in8b' })], [
      term('s1', '/private/tmp/claude-501/-w-1in8b/sess/scratchpad/oce'),
      term('s2', '/private/tmp/claude-501/-w-unknown/sess/scratchpad'),
    ])
    const out = reader.read('operator').places
    expect(out.map(p => [p.name, p.sessionIds])).toEqual([['1in8b', ['s1']]])
  })

  it('主人挪过的顺序保持;状态变了也不重排', () => {
    const { reader } = setup([m('dddd0001'), m('dddd0002', { projectPath: '/w/melu', updatedAt: NOW })])
    reader.read('operator')
    expect(reader.move(placeKey('/w/rici'), 0)).toBe(true)
    expect(reader.read('operator').places.map(p => p.name)).toEqual(['rici', 'melu'])
  })
})

describe('地方:坐回来', () => {
  it('看过这一行以后:没再动 ⇒ 不加粗;之后动了两件 ⇒ 那一句是最近那件、另一件记作 alsoChanged', () => {
    let clock = NOW
    const rows = [
      m('hhhh0001', { state: 'done', updatedAt: NOW - 3 * DAY }),
      m('hhhh0002', { state: 'working', updatedAt: NOW - DAY }),
    ]
    const { reader } = setup(rows, [], () => clock)
    reader.read('operator')
    const key = placeKey('/w/rici')
    expect(reader.read('operator').places[0]!.alsoChanged).toBe(0)
    expect(reader.seen(key)).toBe(true)
    expect(reader.read('operator').places[0]).toMatchObject({ line: '事 hhhh0002', alsoChanged: 0, unseen: false })
    clock = NOW + DAY
    rows[0] = { ...rows[0]!, title: '收藏做好了', updatedAt: NOW + 2 * 3_600_000 }
    rows.push(m('hhhh0003', { title: '图标换好了', state: 'done', updatedAt: NOW + 3_600_000 }))
    expect(reader.read('operator').places[0]).toMatchObject({ line: '收藏做好了', alsoChanged: 1 })
    expect(reader.seen('p:0000000000000000')).toBe(false)
  })
})

describe('地方:路由', () => {
  it('看过:operator / device 都能写;link 403;body 不对 400;没有这个 key 404', async () => {
    const { reader } = setup([m('iiii0001')])
    reader.read('operator')
    const key = placeKey('/w/rici')
    expect(await call({ places: reader }, 'POST /v1/places/seen', { key })).toEqual({ status: 200, body: { ok: true } })
    expect(await call({ places: reader }, 'POST /v1/places/seen', { key }, 'device')).toEqual({ status: 200, body: { ok: true } })
    expect((await call({ places: reader }, 'POST /v1/places/seen', { key }, 'link')).status).toBe(403)
    expect((await call({ places: reader }, 'POST /v1/places/seen', { key, at: 1 })).status).toBe(400)
    expect((await call({ places: reader }, 'POST /v1/places/seen', { key: 'p:0000000000000000' })).status).toBe(404)
  })

  it('GET:operator / device 能读,link 403;If-None-Match 命中 304', async () => {
    const { reader } = setup([m('eeee0001')])
    const ok = await call({ places: reader }, 'GET /v1/places', null)
    expect(ok.status).toBe(200)
    expect((await call({ places: reader }, 'GET /v1/places', null, 'device')).status).toBe(200)
    expect(await call({ places: reader }, 'GET /v1/places', null, 'link')).toEqual({ status: 403, body: { error: 'forbidden' } })
    const v = (ok.body as { version: string }).version
    expect((await call({ places: reader }, 'GET /v1/places', null, 'operator', new Headers({ 'If-None-Match': v }))).status).toBe(304)
  })

  it('没接上 / 读出错 ⇒ 503,不漏错误内容', async () => {
    expect(await call({}, 'GET /v1/places', null)).toEqual({ status: 503, body: { error: 'unavailable' } })
    expect(await call({ places: { ...setup([]).reader, read: () => { throw Error('secret') } } }, 'GET /v1/places', null)).toEqual({ status: 503, body: { error: 'unavailable' } })
  })

  it('挪 / 收起:只给 operator;body 不对 400;没有这个 key 404', async () => {
    const { reader } = setup([m('ffff0001')])
    reader.read('operator')
    const key = placeKey('/w/rici')
    expect(await call({ places: reader }, 'POST /v1/places/move', { key, to: 0 })).toEqual({ status: 200, body: { ok: true } })
    expect(await call({ places: reader }, 'POST /v1/places/hide', { key, hidden: true })).toEqual({ status: 200, body: { ok: true } })
    expect(reader.read('operator').places).toEqual([])
    expect((await call({ places: reader }, 'POST /v1/places/move', { key, to: 0 }, 'device')).status).toBe(403)
    expect((await call({ places: reader }, 'POST /v1/places/move', { key, to: -1 })).status).toBe(400)
    expect((await call({ places: reader }, 'POST /v1/places/hide', { key, hidden: true, extra: 1 })).status).toBe(400)
    expect((await call({ places: reader }, 'POST /v1/places/hide', { key: 'p:0000000000000000', hidden: true })).status).toBe(404)
  })
})

it.each(['slow', 'error'] as const)('GET places 不等待意见模型 (%s)', async mode => {
  vi.useFakeTimers()
  try {
    const id = 'aaaa0001'
    const rows = [m(id)]
    let permissions = [{ id: 'req-1', tool: 'Bash', description: '查看变更', createdAt: NOW }]
    let complete!: (raw: string) => void
    let fail!: (error: Error) => void
    const model = vi.fn(() => new Promise<string>((resolve, reject) => { complete = resolve; fail = reject }))
    const opinion = makeAskOpinion({ evaluator: () => model })
    const { reader } = setup(rows, [], () => NOW, {
      opinion: opinion.get,
      roster: {
        matters: { list: () => rows }, terminals: () => [], seen: () => null, now: () => NOW,
        workbench: {
          list: () => ({ tasks: [{ id, status: 'running' }] }),
          attention: () => ({ tasks: permissions.length ? [{ id }] : [] }),
          detail: () => ({ permissions, questions: [] }),
        },
      },
    })
    opinion.schedule('req-1', () => ({ kind: 'permission', project: '/w/rici', title: '整理菜谱', preview: { command: 'git status' } }))
    await vi.advanceTimersByTimeAsync(ASK_OPINION_DELAY_MS)
    expect(model).toHaveBeenCalledTimes(1)
    const read = () => call({ places: reader }, 'GET /v1/places', null)
    const first = await read()
    const { places, version } = PlacesResponse.parse(first.body)
    expect(first.status).toBe(200)
    expect(places[0]?.waiting).toMatchObject({ requestId: 'req-1', summary: '想运行 查看变更' })
    expect(places[0]?.waiting).not.toHaveProperty('ccOpinion')
    expect(places[0]?.waiting).not.toHaveProperty('questionReason')
    if (mode === 'error') {
      fail(new Error('synthetic failure'))
      await vi.advanceTimersByTimeAsync(0)
      expect((await read()).body).toEqual(first.body)
      return
    }
    complete(JSON.stringify({ say: true, opinion: '允许。只查看本地改动。', reason: '执行者需要读取权限' }))
    await vi.advanceTimersByTimeAsync(0)
    const after = PlacesResponse.parse((await call({ places: reader }, 'GET /v1/places', null, 'operator', new Headers({ 'If-None-Match': version }))).body)
    expect(after.version).not.toBe(version)
    expect(after.places[0]?.waiting).toMatchObject({ ccOpinion: '允许。只查看本地改动。', questionReason: '执行者需要读取权限' })
    permissions = []
    opinion.clear('req-1')
    expect(PlacesResponse.parse((await read()).body).places[0]?.waiting).toBeNull()
    expect(opinion.get('req-1')).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

it('交办使用「现在」的可见性，收起的地方有事等主人时仍能选', () => {
  const terminal = { session_id: 'waiting-session', code: 'waiting', source: 'claude', status: 'waiting', project: '/w/rici', last_event_at: NOW, pending: { since: NOW } }
  const { reader, store } = setup([m('bbbbbbbb', { projectPath: '/w/melu' })], [terminal])
  reader.read('operator')
  expect(reader.hide(placeKey('/w/rici'), true)).toBe(true)
  expect(reader.hide(placeKey('/w/melu'), true)).toBe(true)
  const visible = reader.read('operator').places
  expect(visible.map(place => place.name)).toEqual(['rici'])
  expect(reader.planPlaces()).toMatchObject([{ key: visible[0]!.key, root: '/w/rici', name: 'rici' }])
  terminal.status = 'running'
  expect(reader.read('operator').places).toEqual([])
  expect(reader.planPlaces()).toEqual([])
  expect(store.list()).toHaveLength(2)
})

it('只有收起的清单变化时也更新版本和 ETag', async () => {
  const { reader, store } = setup([m('aaaa0001')])
  const first = reader.read('operator')
  const key = placeKey('/w/hidden')
  store.add([{ key, root: '/w/hidden', name: '收起的地方', hidden: true, position: 1 }], NOW)
  const second = reader.read('operator')
  expect(second.places).toEqual(first.places)
  expect(second.hidden).toEqual([{ key, name: '收起的地方' }])
  expect(second.version).not.toBe(first.version)
  const response = await call({ places: reader }, 'GET /v1/places', null, 'operator', new Headers({ 'if-none-match': first.version }))
  expect(response).toMatchObject({ status: 200, body: second, headers: { etag: second.version } })
})

it('地方只返回 operator 行标题所对应会话的小结；关掉后字节与旧接口一致', async () => {
  const term = (id: string, matter: string, at: number) => ({
    session_id: id, code: id, source: 'codex', status: 'idle', project: '/w/rici',
    matter_id: matter, last_summary: '样例', last_event_at: at, pending: null,
  })
  const terminals = [term('head', 'm-head', NOW - 1), term('older', 'm-older', NOW - 2)]
  const matters = [m('m-head', { kind: 'terminal', updatedAt: NOW - 1 }), m('m-older', { kind: 'terminal', updatedAt: NOW - 2 })]
  let enabled = true
  const recap = { source: 'cc' as const, text: '画册已排完，下一步选封面。', at: NOW, awayFrom: NOW - 30 * 60_000 }
  const read = vi.fn(() => recap)
  const { reader } = setup(matters, terminals, () => NOW, {
    recaps: { enabled: () => enabled, setEnabled: value => { enabled = value }, read, open: () => ({ writing: false }), check: async () => {}, stop() {} },
  })
  const baseline = setup(matters, terminals).reader
  const get = (reader: ReturnType<typeof makePlacesReader>, origin: 'operator' | 'device') => call({ places: reader }, 'GET /v1/places', null, origin)
  const before = await get(baseline, 'operator')
  const view = await get(reader, 'operator')
  expect(PlacesResponse.parse(view.body).places[0]?.recap).toEqual({ ...recap, sessionId: 'head' })
  expect(view.headers).not.toEqual(before.headers)
  expect(read.mock.calls).toEqual([['head']])
  read.mockClear().mockImplementation(() => { throw Error('disabled_read') })
  expect(JSON.stringify(await get(reader, 'device'))).toBe(JSON.stringify(await get(baseline, 'device')))
  enabled = false
  expect(JSON.stringify(await get(reader, 'operator'))).toBe(JSON.stringify(before))
  expect(read).not.toHaveBeenCalled()
})

it('只有 operator 地方展示七天内的已结束会话，手机地方与默认名单保持原样', async () => {
  const term = (id: string, status: CliSessionView['status'], age: number, project = '/w/rici'): CliSessionView => ({
    session_id: id, code: id, source: 'codex', status, project, last_summary: '沙盒回话',
    last_event_at: NOW - age, pending: null, stale: id === 'paused', cwd: project, machine: null,
    origin_agent: null, created_at: NOW - age, last_prompt_at: null,
  })
  const live = [term('paused', 'idle', 3 * DAY), term('working', 'running', DAY), term('waiting', 'waiting', DAY),
    term('other-live', 'idle', DAY / 2, '/w/live')]
  const ended = [term('ended', 'ended', DAY), term('newest-history', 'ended', 0), term('expired', 'ended', 8 * DAY), term('other', 'ended', DAY, '/w/other')]
  const rosterDeps = { matters: { list: () => [] }, terminals: (opts?: { includeEnded?: boolean }) => opts?.includeEnded ? [...live, ...ended] : live, seen: () => null, now: () => NOW }
  const { reader } = setup([], [], () => NOW, { roster: rosterDeps })
  const legacy = setup([], live)
  const device = await call({ places: legacy.reader }, 'GET /v1/places', null, 'device')
  expect((await call({ places: reader }, 'POST /v1/places/seen', { key: placeKey('/w/live') })).status).toBe(404)
  const operator = await call({ places: reader }, 'GET /v1/places', null)
  const places = PlacesResponse.parse(operator.body)
  expect(places.places.find(p => p.name === 'rici')?.sessions?.map(s => s.sessionId)).toEqual(['waiting', 'working', 'paused', 'newest-history', 'ended'])
  const historical = places.places.find(p => p.name === 'other')
  expect(historical?.status).toBe('done')
  expect(historical?.line === '沙盒回话').toBe(true)
  expect(historical?.sessions).toEqual([{ sessionId: 'other', agent: 'codex', status: 'done', updatedAt: NOW - DAY, endedAt: NOW - DAY }])
  expect(JSON.stringify((await call({ places: reader }, 'GET /v1/places', null, 'device')).body)).toBe(JSON.stringify(device.body))
  const api = rosterRoutes({ roster: makeRosterReader(rosterDeps) })['GET /v1/roster']!
  const baseline = rosterRoutes({ roster: makeRosterReader({ ...rosterDeps, terminals: () => live }) })['GET /v1/roster']!
  for (const origin of ['device', 'operator'] as const) {
    const request = [new URLSearchParams(), null, { tier: 'admin', origin }] as const
    const result = await api(...request)
    expect(JSON.stringify(result)).toBe(JSON.stringify(await baseline(...request)))
    expect((result.body as {items: {id:string}[]}).items.map(item => item.id)).toEqual(['waiting', 'working', 'other-live'])
  }
})

it('历史地方可以往下挪过另一条历史记录，手机只看到明确保存过的地方', async () => {
  const ended = ['/w/first', '/w/second'].map((project, i): CliSessionView => ({
    session_id: 'ended-' + i, code: 'ended-' + i, source: 'codex', status: 'ended', project, cwd: project,
    pending: null, last_event_at: NOW - i, stale: false, machine: null, origin_agent: null, last_summary: null,
    created_at: NOW - i, last_prompt_at: null,
  }))
  const roster = { matters: { list: () => [] }, terminals: (opts?: { includeEnded?: boolean }) => opts?.includeEnded ? ended : [],
    seen: () => null, now: () => NOW }
  const { reader, store } = setup([], [], () => NOW, { roster })
  const first = placeKey('/w/first'), second = placeKey('/w/second')
  const desktop = () => reader.read('operator').places.map(place => place.key)
  const phone = async () => JSON.stringify((await call({ places: reader }, 'GET /v1/places', null, 'device')).body)
  const before = await phone()
  expect(desktop()).toEqual([first, second])
  expect(store.list()).toEqual([])
  expect(await call({ places: reader }, 'POST /v1/places/seen', { key: first })).toEqual({ status: 200, body: { ok: true } })
  expect((await call({ places: reader }, 'POST /v1/places/seen', { key: first }, 'device')).status).toBe(404)
  expect(store.list()).toEqual([])
  expect(await phone()).toBe(before)

  expect(reader.move(first, 1)).toBe(true)
  expect(desktop()).toEqual([second, first])
  expect(store.list().map(place => place.key)).toEqual([first])
  const phoneWithSavedPlace = await phone()
  expect(phoneWithSavedPlace.includes(first)).toBe(true)
  expect(phoneWithSavedPlace.includes(second)).toBe(false)

  expect(reader.move(first, 0)).toBe(true)
  expect(desktop()).toEqual([first, second])
  expect(await phone()).toBe(phoneWithSavedPlace)
})

it('页签只取三十天内的活会话，封顶三十次；等你定的在最前，其余按开始的先后、新的在前', () => {
  const session = (id: string, status: CliSessionView['status'], days: number): CliSessionView => ({
    session_id: id, code: id, source: 'codex', status, project: '/w/rici', cwd: '/w/rici', stale: false,
    machine: null, origin_agent: null, last_summary: null, last_prompt_at: null, pending: null,
    last_event_at: NOW - days * DAY, created_at: NOW - days * DAY,
  })
  const paused = Array.from({ length: 29 }, (_, i) => session('paused-' + i, 'idle', i))
  const { reader } = setup([], [session('too-old', 'running', 31), session('working', 'running', 25),
    session('ended', 'ended', 0), ...paused.reverse(), session('waiting', 'waiting', 29)])
  const { sessions } = reader.read('operator').places[0]!
  expect(sessions).toHaveLength(30)
  // Kept: the waiting one, the working one, and the 28 most recently active of the rest (the ended one gives way).
  // Shown: waiting first; then by when each session began, newest first. The working one keeps its place (day 25).
  const name = (i: number) => 'paused-' + i
  expect(sessions?.map(row => row.sessionId)).toEqual(['waiting', ...Array.from({ length: 26 }, (_, i) => name(i)), 'working', name(26), name(27)])
})

it('页签标题取第一句有内容的原话，压成一行并按字符截断，只为桌面查且命中后不重查', async () => {
  const db = openTestDb()
  try {
    const matters = makeMatterStore(db, () => NOW)
    const log = makeMatterLog(db)
    const create = () => matters.create({ kind: 'terminal', title: '终端', projectPath: '/w/rici' })
    const first = create(), empty = create()
    for (const m of [first, empty]) matters.bind(m.id, 'cli', m.id)
    const add = (matterId: string, kind: 'agent_message' | 'user_message', payload: Record<string, unknown>) =>
      log.writeItem({ matterId, kind, status: 'completed', payload })
    add(first.id, 'agent_message', { text: '先说的 agent' })
    add(first.id, 'user_message', {})
    for (const prompt of ['  ', 'Continue!', '继续。', 'go', '好的，继续']) {
      add(first.id, 'user_message', { text: prompt })
    }
    add(first.id, 'user_message', {
      text: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: an old session',
    })
    add(empty.id, 'user_message', { text: 'continue' })
    add(first.id, 'user_message', { text: '短摘要', full: '  第一行\n\t第二行   ' + '🐈'.repeat(55) + '末尾' })
    add(first.id, 'user_message', { text: '主人的第二句' })
    const query = vi.fn(makeFirstTerminalMessageReader(db))
    const terminals = [first, empty].map(({ id }): CliSessionView => ({
      session_id: id, code: id, matter_id: id, source: 'codex', status: 'idle', project: '/w/rici',
      cwd: '/w/rici', stale: false, machine: null, origin_agent: null, pending: null,
      last_summary: null, last_event_at: NOW, created_at: NOW, last_prompt_at: NOW,
    }))
    const { reader } = setup([], [], () => NOW, {
      roster: { matters, terminals: () => terminals, seen: () => null, now: () => NOW },
      firstTerminalMessage: query,
    })
    const read = async (origin: 'operator' | 'device') =>
      PlacesResponse.parse((await call({ places: reader }, 'GET /v1/places', null, origin)).body)
    expect((await read('device')).places[0]).not.toHaveProperty('sessions')
    expect(query).not.toHaveBeenCalled()
    const initial = await read('operator')
    const initialSessions = initial.places[0]?.sessions
    expect(initialSessions?.find(s => s.matterId === first.id)?.title === '第一行 第二行 ' + '🐈'.repeat(52)).toBe(true)
    expect(initialSessions?.find(s => s.matterId === empty.id)).not.toHaveProperty('title')
    expect(query).toHaveBeenCalledTimes(2)
    add(empty.id, 'user_message', { text: '继续检查 build 40 的审核' })
    const updated = await read('operator')
    expect(updated.places[0]?.sessions?.find(s => s.matterId === empty.id)?.title === '继续检查 build 40 的审核').toBe(true)
    expect(updated.version).not.toBe(initial.version)
    expect((await read('operator')).version).toBe(updated.version)
    expect((await read('device')).places[0]).not.toHaveProperty('sessions')
    expect(query.mock.calls.map(([id]) => id).filter(id => id === first.id)).toHaveLength(1)
    expect(query).toHaveBeenCalledTimes(3)
  } finally { db.close() }
})

it('同一地方的等待目录跟着请求走，旧请求不会借用地方根目录', () => {
  const worktrees = ['/w/rici/.claude/worktrees/one', '/w/rici/.claude/worktrees/two']
  const rows = worktrees.map((projectPath, i) => m(String(i), { projectPath }))
  const display = { body: { kind: 'command', command: 'printf sample' } } satisfies PermissionDisplay
  let next = 0
  const { reader } = setup(rows, [], () => NOW, {
    roster: {
      matters: { list: () => rows }, seen: () => null, now: () => NOW, terminals: () => [],
      workbench: {
        list: () => ({ tasks: rows.map(({ id }) => ({ id, status: 'running' })) }),
        attention: () => ({ tasks: rows }),
        detail: id => ({ questions: [], permissions: id === rows[next % rows.length]?.id
          ? [{ id: 'req', tool: 'Bash', description: 'Sample', createdAt: NOW, display, cwd: worktrees[next] }] : [] }),
      },
    },
  })
  for (const cwd of [...worktrees, undefined]) {
    const { places } = reader.read('operator')
    expect(places).toHaveLength(1)
    expect(places[0]?.waiting?.display?.body.kind).toBe('command')
    expect(places[0]?.waiting?.cwd === cwd).toBe(true)
    next++
  }
})

it('地方只投影实际排在纸片上的那条请求，终端取 pending，提问不带审批字段', async () => {
  const display = { body: { kind: 'command', command: 'printf sample' } } satisfies PermissionDisplay
  const rows = [m('old'), m('new'), m('question', { projectPath: '/w/question' })]
  const pending = { tool: 'Edit', cwd: '/w/terminal/worktree', truncated: true, summary: 'sample…', since: NOW - 10,
    display: { body: { kind: 'text', text: 'terminal input' } } satisfies PermissionDisplay }
  const session = (id: string, request: typeof pending): CliSessionView => ({
    session_id: id, code: id, source: 'claude', status: 'waiting', stale: false, project: '/w/terminal',
    cwd: '/w/terminal', machine: null, origin_agent: null, last_summary: 'terminal summary',
    last_event_at: NOW, last_prompt_at: null, created_at: NOW - 20, pending: request,
  })
  const { reader } = setup([], [], () => NOW, {
    opinion: () => ({ ccOpinion: '请核对。', questionReason: '需要批准' }),
    roster: {
      matters: { list: () => rows }, seen: () => null, now: () => NOW,
      terminals: () => [session('terminal-old', pending), session('terminal-new', { ...pending, since: NOW - 1, tool: 'Write' })],
      workbench: {
        list: () => ({ tasks: rows.map(({ id }) => ({ id, status: 'running' })) }),
        attention: () => ({ tasks: rows }),
        detail: id => ({
          permissions: [
            { id: 'later', tool: 'Write', description: 'later', createdAt: NOW, display },
            { id: 'earlier', tool: 'Bash', description: 'earlier', createdAt: id === 'old' ? NOW - 7 : NOW - 4,
              cwd: '/w/rici/worktree', display, showSnapshotNotice: true,
              ...(id === 'old' ? { scripts: [{ path: 'sample.sh', content: 'sample' }] } : {}) },
          ],
          questions: id === 'question' ? [{ id: 'q', createdAt: NOW - 15, questions: [{ question: '选哪个？' }] }] : [],
        }),
      },
    },
  })
  for (const origin of ['operator', 'device'] as const) {
    const { places } = PlacesResponse.parse((await call({ places: reader }, 'GET /v1/places', null, origin)).body)
    const byName = (name: string) => places.find(place => place.name === name)?.waiting
    const approval = byName('rici')
    expect(approval).toMatchObject({ itemKey: 'matter:old', requestId: 'earlier', summary: '想运行 printf sample',
      count: 4, tool: 'Bash', showSnapshotNotice: true, hasScriptPreview: true, ccOpinion: '请核对。' })
    expect(approval).not.toHaveProperty('scripts')
    expect(approval?.cwd === '/w/rici/worktree' && JSON.stringify(approval.display) === JSON.stringify(display)).toBe(true)
    const terminal = byName('terminal')
    expect(terminal).toMatchObject({ sessionId: 'terminal-old', kind: 'terminal', count: 2, truncated: true, tool: 'Edit' })
    expect(terminal?.cwd === pending.cwd && JSON.stringify(terminal.display) === JSON.stringify(pending.display)).toBe(true)
    expect(terminal).not.toHaveProperty('showSnapshotNotice')
    const question = byName('question')
    expect(question).toMatchObject({ kind: 'question', requestId: 'q', count: 3 })
    for (const key of ['tool', 'cwd', 'display', 'truncated', 'showSnapshotNotice', 'hasScriptPreview']) expect(question).not.toHaveProperty(key)
  }
})

it('手机面板在转义后的名单超出帧预算时退回原形状，ETag 随所发内容', async () => {
  const rows = Array.from({ length: 24 }, (_, i) => m('task-' + i, { projectPath: '/w/sample-' + i }))
  const display = { body: { kind: 'command', command: '"\\'.repeat(4096) } } satisfies PermissionDisplay
  const { reader } = setup([], [], () => NOW, {
    opinion: () => ({ ccOpinion: '请核对。', questionReason: '需要批准' }),
    roster: {
      matters: { list: () => rows }, seen: () => null, now: () => NOW, terminals: () => [],
      workbench: {
        list: () => ({ tasks: rows.map(({ id }) => ({ id, status: 'running' })) }),
        attention: () => ({ tasks: rows }),
        detail: () => ({
          permissions: [{ id: 'r', tool: 'Bash', description: 'sample', createdAt: NOW, display, cwd: '/w/sample', showSnapshotNotice: true }],
          questions: [],
        }),
      },
    },
  })
  const stateDir = mkdtempSync(join(tmpdir(), 'cc-places-frame-'))
  const api = createInternalApi({ stateDir, daemonPid: 1 })
  try {
    api.provide({ places: reader })
    const dispatch = (origin: 'device' | 'link', frameBudget: number, version = '') =>
      api.panelDispatch(new Request('http://127.0.0.1/v1/places', { headers: { 'if-none-match': version } }),
        { tier: 'admin', origin, routeAllow: new Set(['GET /v1/places']) }, { frameBudget, client: 'app' })
    const full = await dispatch('device', 1_000_000)
    expect(full.status).toBe(200)
    const raw = await full.text()
    expect(framedTooLargeFor(raw, PHONE_FRAME_BUDGET_BYTES)).toBe(true)
    const places = PlacesResponse.parse(JSON.parse(raw))
    expect(places.places.every(place => place.waiting?.display?.body.kind === 'command')).toBe(true)
    expect(places.places.every(place => place.waiting?.showSnapshotNotice && place.waiting.hasScriptPreview === false)).toBe(true)

    const fitted = await dispatch('device', PHONE_FRAME_BUDGET_BYTES, places.version)
    expect(fitted.status).toBe(200)
    const text = await fitted.text()
    expect(framedTooLargeFor(text, PHONE_FRAME_BUDGET_BYTES)).toBe(false)
    const compact = PlacesResponse.parse(JSON.parse(text))
    expect(compact.places.map(place => place.key)).toEqual(places.places.map(place => place.key))
    for (const place of compact.places) {
      expect(place.waiting).toMatchObject({ requestId: 'r', summary: `想运行 ${display.body.command.slice(0, 115)}…`, count: 1, ccOpinion: '请核对。' })
      for (const key of ['tool', 'cwd', 'display', 'truncated', 'showSnapshotNotice', 'hasScriptPreview']) expect(place.waiting).not.toHaveProperty(key)
    }
    expect(compact.version).not.toBe(places.version)
    expect(fitted.headers.get('etag')).toBe(compact.version)
    expect((await dispatch('device', PHONE_FRAME_BUDGET_BYTES, compact.version)).status).toBe(304)
    expect((await dispatch('device', 1_000_000, compact.version)).status).toBe(200)

    const blocked = await dispatch('link', 1_000_000)
    expect(blocked.status).toBe(403)
    expect(await blocked.json()).toEqual({ error: 'route_not_allowed' })
  } finally {
    await api.stop()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

it('Codex 旧记录从强形状项目说明后取本人任务，截断或只有资料时回落，双绑定不混用标题', () => {
  const db = openTestDb()
  try {
    const matters = makeMatterStore(db, () => NOW), log = makeMatterLog(db)
    const read = makeFirstTerminalMessageReader(db)
    const header = '# AGENTS.md instructions for /work/app\n\n<INSTRUCTIONS>\n'
    const wrapped = header + '规则\n</INSTRUCTIONS>\n<environment_context>\n<cwd>/work/app</cwd>\n</environment_context>'
    const prepare = (id: string, rows: Array<{ text: string; full?: string; codexUserAuthored?: true }>) => {
      const m = matters.create({ kind: 'terminal', title: '项目' })
      matters.bind(m.id, 'cli', id)
      rows.forEach(payload => log.writeItem({ matterId: m.id, kind: 'user_message', status: 'completed', payload }))
      return m.id
    }
    const historical = prepare('one', [{ text: header + 'a'.repeat(700) + '…' }, { text: wrapped + '\n继续' }, { text: '查看项目架构' }])
    expect(read(historical, 'one', 'codex')).toBe('查看项目架构')
    expect(read(prepare('mixed', [{text: '短', full: wrapped + '\n\n保留规则后的任务'}]), 'mixed', 'codex')).toBe('保留规则后的任务')
    expect(read(prepare('empty', [{text: wrapped}]), 'empty', 'codex')).toBeUndefined()
    const pasted = prepare('pasted', [{text: wrapped, codexUserAuthored: true}])
    expect(read(pasted, 'pasted', 'codex')).toBe(wrapped)
    // 2026-12-26 真机:笔记本送来的 66 条里 42 条名字是这段说明
    const bare = wrapped.replace(' for /work/app', '')
    expect(read(prepare('sent', [{text: bare, codexUserAuthored: true}, {text: '两个手机能做什么？', codexUserAuthored: true}]), 'sent', 'codex')).toBe('两个手机能做什么？')
    const discussion = header.split('\n')[0] + '\n请解释这个标题'
    expect(read(prepare('talk', [{text: discussion}]), 'talk', 'codex')).toBe(discussion)
    expect(read(prepare('other', [{text: wrapped}]), 'other', 'claude')).toBe(wrapped)
    matters.bind(historical, 'cli', 'second')
    expect(read(historical, 'one', 'codex')).toBeUndefined()
    expect(read(historical, 'second', 'codex')).toBeUndefined()
  } finally { db.close() }
})

it('旧标题以本会话相同位置、时间和原文核实由主人粘贴的同形材料', () => {
  const db = openTestDb()
  const directory = mkdtempSync(join(tmpdir(), 'cc-codex-title-'))
  try {
    const transcript = join(directory, 'rollout.jsonl'), id = 'typed-session'
    const timestamp = '2026-12-03T18:00:00.000Z'
    const previous = '# AGENTS.md instructions for /work/demo\n\n<INSTRUCTIONS>\nexample\n</INSTRUCTIONS>'
    const meta = JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n'
    const row = JSON.stringify({ type: 'response_item', timestamp, payload: { role: 'user', type: 'message',
      content: [{ type: 'input_text', text: previous }], internal_chat_message_metadata_passthrough: {
        content_item_kinds: ['user.text'], content_item_metadata: [{ provenance: { type: 'user' } }],
      } } }) + '\n'
    writeFileSync(transcript, meta + row)
    const matters = makeMatterStore(db), log = makeMatterLog(db), read = makeFirstTerminalMessageReader(db)
    const m = matters.create({ kind: 'terminal', title: '项目' })
    matters.bind(m.id, 'cli', id)
    db.query("INSERT INTO cli_sessions (session_id,source,cwd,transcript_path,created_at,last_event_at) VALUES(?,'codex','/work/demo',?,1,2)").run(id, transcript)
    db.query("INSERT INTO terminal_reads(matter_id,path,offset,gen,pending_json,updated_at) VALUES(?,?,?,0,'{}',1)")
      .run(m.id, transcript, Buffer.byteLength(meta + row))
    const write = (at: number) => log.writeItem({ matterId: m.id, kind: 'user_message', key: 't:0:' + Buffer.byteLength(meta) + ':0', status: 'completed', payload: { kind: 'you', text: previous, at } })
    write(Date.parse(timestamp))
    expect(read(m.id, id, 'codex')).toBe(previous)
    write(Date.parse(timestamp) + 1000)
    expect(read(m.id, id, 'codex')).toBeUndefined()
    write(Date.parse(timestamp))
    writeFileSync(transcript, meta.replace(id, 'wrong-session') + row)
    expect(read(m.id, id, 'codex')).toBeUndefined()
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }) }
})

it('工作台检查和中断进入同一份话题进展；微信设备和桌面都不带命令、路径或错误原文', () => {
  const rows = [m('check', { state: 'done' }), m('copy', { state: 'done', updatedAt: NOW })]
  const tasks = [
    { id: 'check', status: 'completed', check: 'exhausted' as const, error: 'PRIVATE_LOG' },
    { id: 'copy', status: 'completed', check: 'passed' as const, path: '/PRIVATE_PATH' },
  ]
  const { reader } = setup(rows, [], undefined, {
    roster: { matters: { list: () => rows }, terminals: () => [], seen: () => null, now: () => NOW,
      workbench: { list: () => ({ tasks }), attention: () => ({ tasks: [] }), detail: () => ({ permissions: [], questions: [] }) } },
  })
  for (const scope of ['device', 'operator'] as const) {
    const out = PlacesResponse.parse(reader.read(scope))
    expect(out.places[0]!.progress).toMatchObject({ state: 'checkFailed', target: { id: 'check' } })
    expect(JSON.stringify(out)).not.toContain('PRIVATE')
  }
  tasks[0]!.status = 'interrupted'
  expect(reader.read('device').places[0]!.progress?.state).toBe('interrupted')
  tasks.shift()
  rows.shift()
  expect(reader.read('operator').places[0]!.progress?.state).toBe('checked')
})

it('没有终端事件不是收到回报，额度耗尽也能直接报明原因', () => {
  const { reader } = setup([], [], undefined, { roster: {
    matters: { list: () => [m('report', { state: 'failed' })] }, now: () => NOW, seen: () => null,
    terminals: () => [{ session_id: 'a', code: 'a', source: 'claude', status: 'idle', stale: true, project: '/w/else',
      machine: null, origin_agent: null, last_event_at: NOW - DAY, created_at: NOW - DAY, last_prompt_at: null, pending: null, cwd: '/w/else', last_summary: '启动构建' }],
    workbench: { list: () => ({ tasks: [{ id: 'report', status: 'failed', quota: true }] }),
      attention: () => ({ tasks: [] }), detail: () => ({ permissions: [], questions: [] }) },
  } })
  const ps = reader.read('device').places
  expect(ps.find(p => p.name === 'else')?.progress).toMatchObject({ state: 'quiet', blocked: 1 })
  expect(ps.find(p => p.name === 'rici')?.progress).toMatchObject({ state: 'quota', blocked: 1 })
})

it('手机一帧装不下两条动态时，留下原来的阻碍、下一步和打开目标', () => {
  const { reader } = setup([m('check', { state: 'failed', title: '手机登录验证' }), m('copy', { state: 'done', title: '修改登录页文案', updatedAt: NOW })])
  const full = reader.read('device')
  const p = full.places[0]!
  expect(p.progress?.other?.line).toBe('修改登录页文案')
  const budget = Buffer.byteLength(JSON.stringify({rid:'r'.repeat(64), status:200, body:JSON.stringify(full)})) - 1
  const short = reader.read('device', budget)
  expect(framedTooLargeFor(JSON.stringify(short), budget)).toBe(false)
  expect(short.places[0]!.progress).toMatchObject({ state: 'failed', next: '先排查原因', target: { kind: 'matter', id: 'check' } })
  expect(short.version).not.toBe(full.version)
})
