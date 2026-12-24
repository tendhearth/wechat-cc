/** 合并门的测试清单:每一条都要对得上文件。改名、搬家后安静地少跑一片,别处不会红。 */
import { describe, expect, it } from 'vitest'
import { globSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GUARD_TESTS, HIGH_RISK_TESTS, markedGuards } from './gate-tests'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

describe('合并门的测试清单', () => {
  it('每一条都至少对上一个文件', () => {
    const exclude = (p: string | { name: string }) => /node_modules|\.cc-tasks/.test(typeof p === 'string' ? p : p.name)
    const empty = [...GUARD_TESTS, ...HIGH_RISK_TESTS].filter(p => globSync(p, { cwd: ROOT, exclude }).length === 0)
    expect(empty, 'scripts/gate-tests.ts 里这几条一个文件都没对上').toEqual([])
  })
  it('标了 @repo-guard 的守卫也在里面', () => {
    expect(markedGuards(ROOT)).toContain('src/lib/read-json-file.test.ts')
  })
})
