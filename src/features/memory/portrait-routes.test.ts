import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDb } from '../../lib/db'
import { OwnerMemPortraitViewResponse } from '@wechat-cc/protocol/desktop-api'
import { portraitRoutes, type PortraitRoutesDeps } from './portrait-routes'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const profile = (insight: string) => JSON.stringify({ version: 1, generatedAt: '2026-08-25T06:00:00Z', chatId: 'owner', insight, summary: '先看结论', tags: ['直接'], traits: [{ title: '直接', body: '先说结论', sources: ['memory.md'] }, { title: '空的' }], preferences: [], rememberedEvents: null })

function setup(over: Partial<PortraitRoutesDeps> & { notes?: boolean } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'portrait-')); dirs.push(stateDir)
  const dir = join(stateDir, 'memory', 'owner'); mkdirSync(dir, { recursive: true })
  if (over.notes !== false) for (const n of ['profile', 'people', 'style']) writeFileSync(join(dir, `${n}.md`), '- 回复喜欢直接,先说结论\n') // 三份笔记才够写
  let release = () => {}
  const gate = new Promise<void>(r => { release = r })
  const llm = {
    generateProfile: vi.fn(async () => { await gate; writeFileSync(join(dir, '_profile.json'), profile('新写的')); return { written: { path: '_profile.json', bytesWritten: 1 } } as never }),
    generatePortrait: vi.fn(async () => ({ ok: true })),
  }
  const log = vi.fn()
  const routes = portraitRoutes({ stateDir, db: openTestDb(), memoryLlm: () => llm, resolveAdminChatId: () => 'owner', log, projectsRoot: join(stateDir, 'no-projects'), ...over })
  const view = async () => OwnerMemPortraitViewResponse.parse((await routes['GET /v1/memory/portrait/view']!(new URLSearchParams(), null)).body)
  return { dir, llm, log, view, release, update: () => routes['POST /v1/memory/portrait/update']!(new URLSearchParams(), {}) }
}

describe('CC 眼中的主人', () => {
  it('还没写过 ⇒ 都是空的;写过 ⇒ 小像和几段一起给,不成形的卡片不给', async () => {
    const s = setup()
    expect(await s.view()).toEqual({ ok: true, svg: null, drawn_at: null, words: null, updating: false, failed: null })
    writeFileSync(join(s.dir, '_profile.json'), profile('先说结论的人'))
    writeFileSync(join(s.dir, 'portrait.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320"><circle cx="1" cy="1" r="1" fill="none"/></svg>')
    const v = await s.view()
    expect(v.svg).toContain('<circle')
    expect(v.words).toMatchObject({ at: '2026-08-25T06:00:00Z', stale: false, insight: '先说结论的人', groups: [{ kind: 'traits', cards: [{ title: '直接', body: '先说结论', sources: ['memory.md'] }] }] })
  })
  it('更新立刻回、在后台跑;跑着再点不会跑第二份;跑完读到新的', async () => {
    const s = setup()
    expect((await s.update()).body).toEqual({ ok: true })
    await s.update()
    expect((await s.view()).updating).toBe(true)
    s.release()
    await vi.waitFor(async () => expect((await s.view()).updating).toBe(false))
    expect(s.llm.generateProfile).toHaveBeenCalledTimes(1)
    expect(await s.view()).toMatchObject({ failed: null, words: { insight: '新写的' } })
  })
  it('没更新成说得出来,原来那份还在;小像画坏了不算没成', async () => {
    const s = setup(); s.release()
    writeFileSync(join(s.dir, '_profile.json'), profile('原来的'))
    s.llm.generateProfile.mockRejectedValueOnce(new Error('no provider'))
    await s.update()
    await vi.waitFor(async () => expect(await s.view()).toMatchObject({ updating: false, failed: 'failed', words: { insight: '原来的' } }))
    s.llm.generatePortrait.mockResolvedValueOnce({ ok: false })
    await s.update()
    await vi.waitFor(async () => expect(await s.view()).toMatchObject({ updating: false, failed: null, words: { insight: '新写的' } }))
  })
  it('记得的不够 ⇒ 不去问模型', async () => {
    const s = setup({ notes: false })
    await s.update()
    await vi.waitFor(async () => expect(await s.view()).toMatchObject({ updating: false, failed: 'not_enough' }))
    expect(s.llm.generateProfile).not.toHaveBeenCalled()
  })
})
