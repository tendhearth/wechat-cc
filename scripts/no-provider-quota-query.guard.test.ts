/** 主人 2026-12-25 定:CC 不向任何供应商查额度(查得勤可能触发风控),只读 AI Meter 的本地文件。 */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('源码里没有查额度的接口', () => {
  const r = spawnSync('git', ['grep', '-nE', 'api/oauth/usage|account/rateLimits/read|backend-api/wham/usage|retrieveUserQuota', '--', 'src', 'apps', 'packages', 'cli.ts'], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' })
  expect(r.stdout).toBe('')
  expect(r.status).toBe(1)
})
