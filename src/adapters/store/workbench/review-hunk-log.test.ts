import { describe, it, expect } from 'vitest'
import { openTestDb } from '../../../lib/db'
import { makeWorkbenchStore } from './store'

const S = 'a'.repeat(64), H = 'h'.repeat(64)
function setup() {
  const db = openTestDb(), store = makeWorkbenchStore(db)
  const t = store.create({ title: 't', path: '/p', providerId: 'codex', ownerChatId: 'o' })
  return { db, store, t }
}

describe('review hunk log (v83)', () => {
  it('hunk log: set overwrites per hunk and resets notified; markNotified once', () => {
    const { store, t } = setup()
    const key = { artifactSha256: S, path: 'src/a.ts', hunkIndex: 0 }
    const v = store.version(t.id)
    store.reviewHunks.set({ taskId: t.id, ...key, hunkSha256: H, state: 'reverted', createdAt: 10 })
    expect(store.version(t.id)).toBe(v + 1)
    expect(store.reviewHunks.markNotified(t.id, [key], 20)).toBe(1)
    expect(store.reviewHunks.markNotified(t.id, [key], 30)).toBe(0)
    expect(store.reviewHunks.list(t.id)).toEqual([{ taskId: t.id, ...key, hunkSha256: H, state: 'reverted', notifiedAt: 20, createdAt: 10 }])
    store.reviewHunks.set({ taskId: t.id, ...key, hunkSha256: H, state: 'restored', createdAt: 40 })
    expect(store.reviewHunks.list(t.id)).toEqual([{ taskId: t.id, ...key, hunkSha256: H, state: 'restored', notifiedAt: null, createdAt: 40 }])
    // 同一状态再记(崩溃后重试 / 幂等补记)⇒ 原行不动
    expect(store.reviewHunks.markNotified(t.id, [key], 50)).toBe(1)
    store.reviewHunks.set({ taskId: t.id, ...key, hunkSha256: H, state: 'restored', createdAt: 60 })
    expect(store.reviewHunks.list(t.id)).toEqual([{ taskId: t.id, ...key, hunkSha256: H, state: 'restored', notifiedAt: 50, createdAt: 40 }])
    // 块 sha 变了 ⇒ 当新的一笔
    store.reviewHunks.set({ taskId: t.id, ...key, hunkSha256: 'f'.repeat(64), state: 'restored', createdAt: 70 })
    expect(store.reviewHunks.list(t.id)[0]).toMatchObject({ notifiedAt: null, createdAt: 70 })
  })

  it('deleting the task cascades', () => {
    const { db, store, t } = setup()
    store.reviewHunks.set({ taskId: t.id, artifactSha256: S, path: 'src/a.ts', hunkIndex: 0, hunkSha256: H, state: 'reverted' })
    db.query('DELETE FROM workbench_tasks WHERE id=?').run(t.id)
    expect(db.query('SELECT * FROM workbench_review_hunks').all()).toEqual([])
  })
})
