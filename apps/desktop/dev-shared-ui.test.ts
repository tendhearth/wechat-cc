import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { shouldRebuildSharedUi, watchSharedDesktopUi } from './dev-shared-ui'

describe('dev-shared-ui(桌面共用画面热重打)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dev-shared-ui-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('过滤测试文件和编辑器临时文件,保留真实源码', () => {
    expect(shouldRebuildSharedUi('ui/MemoryFacts.tsx')).toBe(true)
    expect(shouldRebuildSharedUi('desktop/shared-ui.tsx')).toBe(true)
    expect(shouldRebuildSharedUi('ui/MemoryFacts.test.tsx')).toBe(false)
    expect(shouldRebuildSharedUi('ui/foo.test.ts')).toBe(false)
    expect(shouldRebuildSharedUi('ui/.MemoryFacts.tsx.swp')).toBe(false)
    expect(shouldRebuildSharedUi('ui/MemoryFacts.tsx~')).toBe(false)
    expect(shouldRebuildSharedUi('.DS_Store')).toBe(false)
    expect(shouldRebuildSharedUi('')).toBe(false)
  })

  it('内容变化时写盘并打日志,内容不变不重写文件', async () => {
    const outPath = join(dir, 'shared-ui.js')
    const logs: string[] = []
    let body = 'export const v = 1;\n'
    const w = watchSharedDesktopUi({
      roots: [],
      outPath,
      build: async () => body,
      log: l => logs.push(l),
    })
    try {
      await w.trigger()
      expect(readFileSync(outPath, 'utf8')).toBe(body)
      expect(logs).toHaveLength(1)
      expect(logs[0]).toContain('shared-ui rebuilt')

      const mtime1 = statSync(outPath).mtimeMs
      await w.trigger()
      expect(statSync(outPath).mtimeMs).toBe(mtime1)
      expect(logs).toHaveLength(1)

      body = 'export const v = 2;\n'
      await w.trigger()
      expect(readFileSync(outPath, 'utf8')).toBe(body)
      expect(logs).toHaveLength(2)
    } finally {
      w.close()
    }
  })

  it('构建进行中再次触发会串行补跑最新一次,绝不并发写盘', async () => {
    const outPath = join(dir, 'shared-ui.js')
    let calls = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(r => { releaseFirst = r })
    const w = watchSharedDesktopUi({
      roots: [],
      outPath,
      build: async () => {
        calls++
        const n = calls
        if (n === 1) await firstGate
        return `export const build = ${n};\n`
      },
    })
    try {
      const p1 = w.trigger()
      const p2 = w.trigger()
      const p3 = w.trigger()
      releaseFirst()
      await Promise.all([p1, p2, p3])
      expect(calls).toBe(2)
      expect(readFileSync(outPath, 'utf8')).toBe('export const build = 2;\n')
    } finally {
      w.close()
    }
  })

  it('构建失败只记日志不抛错,修好后继续恢复写盘', async () => {
    const outPath = join(dir, 'shared-ui.js')
    writeFileSync(outPath, 'export const ok = 0;\n')
    const logs: string[] = []
    let broken = true
    const w = watchSharedDesktopUi({
      roots: [],
      outPath,
      build: async () => {
        if (broken) throw new Error('syntax boom')
        return 'export const ok = 1;\n'
      },
      log: l => logs.push(l),
    })
    try {
      await w.trigger()
      expect(readFileSync(outPath, 'utf8')).toBe('export const ok = 0;\n')
      expect(logs.at(-1)).toContain('syntax boom')

      broken = false
      await w.trigger()
      expect(readFileSync(outPath, 'utf8')).toBe('export const ok = 1;\n')
    } finally {
      w.close()
    }
  })
})
