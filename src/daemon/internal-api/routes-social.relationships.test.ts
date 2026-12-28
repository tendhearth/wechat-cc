import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../lib/db'
import { makeMessagesStore } from '../../lib/messages-store'
import { socialRoutes } from './routes-social'
import { makeRoutes } from './routes'
import { minTierFor, moduleFor } from './route-tiers'
import type { InternalApiDeps } from './types'

const qs = () => new URLSearchParams()

describe('GET /v1/social/relationships —— 三种对方一张表', () => {
  it('registry 对端(去掉手)+ 邻居 + 来过的人', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'rel-'))
    mkdirSync(join(stateDir, 'companion'), { recursive: true })
    writeFileSync(join(stateDir, 'companion', 'config.json'), JSON.stringify({ default_chat_id: 'owner@im.wechat' }))
    writeFileSync(join(stateDir, 'companion', 'neighbors.json'), JSON.stringify({ lastId: 'ayou', introduced: true, notes: { ayou: { at: '2026-09-02T00:00:00Z', note: '聊了豆子', visits: 2 } } }))
    const db = openDb({ path: ':memory:' })
    const ms = makeMessagesStore(db)
    await ms.append({ id: 'm1', chatId: 'friend@im.wechat', ts: '2026-09-04T01:00:00Z', direction: 'in', kind: 'text', text: 'hi', source: 'live' })
    await ms.append({ id: 'm2', chatId: 'owner@im.wechat', ts: '2026-09-04T02:00:00Z', direction: 'in', kind: 'text', text: 'hi', source: 'live' })

    const deps = {
      stateDir, db,
      a2a: { registry: { list: () => [
        { id: 'cc-b', name: '老王的 bot', capabilities: [], transport: 'mailbox', paused: false },
        { id: 'win', name: '公司那台', capabilities: ['exec'], transport: 'push', paused: false },   // 手,不该出现
      ] } },
    } as unknown as InternalApiDeps
    const r = await socialRoutes(deps)['GET /v1/social/relationships']!(qs(), undefined)
    expect(r.status).toBe(200)
    const rels = (r.body as { relationships: Array<{ id: string; kind: string; label: string; channel: string | null; autoVisit: boolean; familiarity: { visits: number } }> }).relationships
    const ids = rels.map(x => x.id)
    expect(ids).toContain('peer:cc-b')
    expect(ids).not.toContain('peer:win')            // 手是设备
    expect(ids).toContain('neighbor:ayou')
    expect(ids).toContain('human:friend@im.wechat')
    expect(ids).not.toContain('human:owner@im.wechat') // 主人自己不算
    const peer = rels.find(x => x.id === 'peer:cc-b')!
    expect(peer).toMatchObject({ label: '老王的 bot', channel: null, autoVisit: false })
    expect(rels.find(x => x.id === 'neighbor:ayou')!.familiarity.visits).toBe(2)
  })

  it('没接 db / social 也不炸 —— 至少有邻居', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'rel-'))
    const r = await socialRoutes({ stateDir } as unknown as InternalApiDeps)['GET /v1/social/relationships']!(qs(), undefined)
    const rels = (r.body as { relationships: Array<{ kind: string }> }).relationships
    expect(rels.length).toBeGreaterThan(0)
    expect(rels.every(x => x.kind === 'neighbor')).toBe(true)
  })

  it('接线 + 分级 trusted', () => {
    const table = makeRoutes({ deps: { stateDir: '/tmp', daemonPid: 1 } as unknown as InternalApiDeps, getDelegate: () => null, maybePrefix: (_c: string, t: string) => t })
    expect(Object.keys(table)).toContain('GET /v1/social/relationships')
    // 串门那条归社交模块自己挂(src/features/social),不在总表里
    expect(Object.keys(table)).not.toContain('POST /v1/social/visit')
    expect(moduleFor('POST /v1/social/visit')).toBe('social')
    expect(minTierFor('GET /v1/social/relationships')).toBe('trusted')
    expect(minTierFor('POST /v1/social/visit')).toBe('trusted')
  })
})
