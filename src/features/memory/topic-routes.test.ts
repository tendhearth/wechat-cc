import { describe, it, expect } from 'vitest'
import { hostname } from 'node:os'
import { makeCliSessionStore } from '../../adapters/store/cli-session-store'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { openTestDb } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { topicRoutes } from './topic-routes'
import { ROUTES } from '@wechat-cc/protocol/routes'

describe('POST /v1/memory/topics/search', () => {
  it('路由表里是 admin、挂在 memory 下;admin 才给,query 要合法', async () => {
    expect(ROUTES['POST /v1/memory/topics/search']).toEqual({ module: 'memory', desktop: { tier: 'admin' } })
    const db = openTestDb()
    const threads = makeThreadsStore(db)
    const t = await threads.create({ chatId: 'owner', title: 'bx', summary: '网络工具', facets: ['task'], tags: [], private: false, episodes: [] })
    await threads.addEntry({ threadId: t, kind: 'decision', line: 'UDP 走 hysteria2' })
    const h = topicRoutes({ db, ownerChatId: () => 'owner' })['POST /v1/memory/topics/search']!
    const r = await h(new URLSearchParams(), { query: 'bx UDP' }, { tier: 'admin', origin: 'session', chatId: 'owner' } as never)
    expect(r.status).toBe(200)
    expect((r.body as { topics: Array<{ title: string }> }).topics.map(x => x.title)).toEqual(['bx'])
    expect((await h(new URLSearchParams(), { query: 'bx' }, { tier: 'trusted', origin: 'session', chatId: 'owner' } as never)).status).toBe(403)
    expect((await h(new URLSearchParams(), { query: '' }, { tier: 'admin', origin: 'session' } as never)).status).toBe(400)
    expect((await h(new URLSearchParams(), {}, { tier: 'admin', origin: 'session' } as never)).status).toBe(400)
  })

  // 2026-12-26 真机:「忘了在哪里聊的」—— 条目上记着出处,搜出来却没带,CC 只好拿命令翻了八分钟
  it('搜到的条目带出它是哪条会话里聊的;只给主人自己的对话', async () => {
    const db = openTestDb(), threads = makeThreadsStore(db), matters = makeMatterStore(db)
    const m = matters.create({ kind: 'terminal', title: 'codex_杂事', origin: 'cli', projectPath: process.cwd(), ownerChatId: null })
    matters.bind(m.id, 'cli', 'sess-1')
    makeCliSessionStore(db).touch({ session_id: 'sess-1', source: 'codex', cwd: process.cwd(), machine: hostname() }, Date.now())
    db.query("INSERT INTO matter_items(matter_id,seq,kind,status,payload_json,created_at,updated_at,cursor) VALUES (?,1,'user_message','completed',?,1,1,1)").run(m.id, JSON.stringify({ text: '两个手机能做什么？' }))
    const t = await threads.create({ chatId: 'owner', title: 'Nate Social', summary: '社交账号', facets: ['task'], tags: [], private: false, episodes: [] })
    const e = await threads.addEntry({ threadId: t, kind: 'decision', line: '每 72 小时巡检' })
    db.query('UPDATE topic_entries SET matter_id=? WHERE id=?').run(m.id, e)
    const h = topicRoutes({ db, ownerChatId: () => 'owner' })['POST /v1/memory/topics/search']!
    const own = await h(new URLSearchParams(), { query: 'Nate Social 巡检' }, { tier: 'admin', origin: 'session', chatId: 'owner' } as never)
    expect(own.body).toMatchObject({ topics: [{ title: 'Nate Social' }], sessions: [{ sessionId: 'sess-1', app: 'codex', notes: 1, opening: '两个手机能做什么？' }] })
    const other = await h(new URLSearchParams(), { query: 'Nate Social 巡检' }, { tier: 'admin', origin: 'session', chatId: 'group' } as never)
    expect(other.body).not.toHaveProperty('sessions')
  })
})
