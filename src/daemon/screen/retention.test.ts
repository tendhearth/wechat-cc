import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCREEN_RETENTION_MS, sweepOldScreens } from './retention'

let dir = ''
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = '' })

describe('截图只留 24 小时', () => {
  it('删掉 screens/ 里超过 24 小时的,留下新的;别的目录不碰', async () => {
    dir = mkdtempSync(join(tmpdir(), 'screen-ret-'))
    const screens = join(dir, 'screens')
    mkdirSync(screens)
    const now = Date.parse('2026-12-08T12:00:00Z')
    const put = (name: string, ageMs: number, where = screens) => {
      const p = join(where, name); writeFileSync(p, 'x')
      const t = (now - ageMs) / 1000; utimesSync(p, t, t)
    }
    put('old.png', SCREEN_RETENTION_MS + 60_000)
    put('fresh.png', 60_000)
    put('outside.png', SCREEN_RETENTION_MS * 3, dir)
    expect(await sweepOldScreens(dir, now)).toBe(1)
    expect(readdirSync(screens)).toEqual(['fresh.png'])
    expect(readdirSync(dir).sort()).toEqual(['outside.png', 'screens'])
  })
  it('没有 screens/ ⇒ 0,不抛', async () => {
    dir = mkdtempSync(join(tmpdir(), 'screen-ret-'))
    expect(await sweepOldScreens(dir)).toBe(0)
  })
})
