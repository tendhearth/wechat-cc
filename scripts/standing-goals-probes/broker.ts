// Run with nice -n 19 bun scripts/standing-goals-probes/broker.ts.
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GoalBlocked, makeGoalFileAccess } from '../../src/features/standing-goals/workspace'
import type { RulesFile } from '../../src/domain/permission-rules/types'

const area = realpathSync(mkdtempSync(join(tmpdir(), 'standing-goals-broker-')))
try {
  const root = join(area, 'work')
  const allowedPath = 'scope/file.txt'
  const file = join(root, allowedPath)
  const outside = join(area, 'outside.txt')
  mkdirSync(join(root, 'scope'), { recursive: true })
  writeFileSync(file, 'before')
  writeFileSync(outside, 'outside fixture')
  writeFileSync(join(root, 'other.txt'), 'out of scope')
  writeFileSync(join(root, 'scope', '.env'), 'credential fixture')
  symlinkSync(outside, join(root, 'scope', 'symlink.txt'))
  linkSync(outside, join(root, 'scope', 'hardlink.txt'))

  let live = true
  let rules: RulesFile = { version: 1, enabled: true, review: 'low_risk', rules: [] }
  const { tool, authorizeSnapshot } = makeGoalFileAccess({
    root, scope: 'scope', registeredProject: root, provider: 'claude', requestId: 'offline-fixture',
    rules: () => rules, live: () => live,
  })
  const write = (path: string, content = 'after') => tool({ tool: 'Write', path, content })
  assert.throws(() => tool({ tool: 'Read', path: allowedPath }), GoalBlocked)
  assert.throws(() => write(allowedPath), GoalBlocked)
  assert.equal(readFileSync(file, 'utf8'), 'before')

  const allow = (name: string) => ({ id: name, then: 'allow' as const, when: { tool: name } })
  rules.rules = ['Read', 'Write', 'Bash', 'Check', 'WebFetch', 'Delete', 'Push'].map(allow)
  assert.equal(tool({ tool: 'Read', path: allowedPath }), 'before')
  assert.equal(authorizeSnapshot(allowedPath), undefined)
  write(allowedPath)
  rules.rules.push(allow('Snapshot'))
  assert.equal(authorizeSnapshot(allowedPath), 'after')
  for (const path of [outside, '../outside.txt', 'other.txt', 'scope/symlink.txt', 'scope/hardlink.txt', 'scope/.env']) {
    for (const name of ['Read', 'Write']) {
      assert.throws(() => tool({ tool: name, path, content: 'denied' }), GoalBlocked)
    }
  }
  for (const name of ['Bash', 'Check', 'WebFetch', 'Delete', 'Push']) {
    assert.throws(() => tool({ tool: name, path: allowedPath }), GoalBlocked)
  }

  rules.rules.unshift({ id: 'revoke', then: 'deny', when: { tool: 'Write' } })
  assert.throws(() => write(allowedPath, 'after revocation'), GoalBlocked)
  rules.rules.unshift({ id: 'revoke-read', then: 'deny', when: { tool: 'Read' } })
  assert.equal(authorizeSnapshot(allowedPath), undefined)
  rules.rules = ['Read', 'Write'].map(allow)
  live = false
  assert.throws(() => tool({ tool: 'Read', path: allowedPath }), GoalBlocked)
  assert.throws(() => write(allowedPath, 'after stop'), GoalBlocked)
  assert.equal(readFileSync(file, 'utf8'), 'after')
  assert.equal(readFileSync(outside, 'utf8'), 'outside fixture')
  console.log('broker: allow, scope, link and credential checks, live revocation, snapshot and stop passed')
} finally {
  rmSync(area, { recursive: true, force: true })
}
