import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDb, type Db } from '../../lib/db'
import { makeWorkbenchStore } from '../../adapters/store/workbench/store'
import { makeWorkbenchService, type WorkbenchService } from './service'
import { createProviderRegistry } from '../../app/provider-registry'
import { MANAGED_NATIVE_CAPABILITIES } from '../../domain/workbench/executor-capabilities'
import type { AgentProvider } from '../../ports/agent-provider'
import { saveArtifactSnapshot } from '../../adapters/workbench/artifacts'
import { GIT_REVIEW_MIME, serializeGitReview, type GitReview, type ReviewFile } from './git-review'
import { parseHunks } from './review-hunks'
import { removeTempDir } from '../../lib/test-temp'

// reviewList 只读地多带 hunks(老字段不变)
const services: WorkbenchService[] = [], dbs: Db[] = [], dirs: string[] = []
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) removeTempDir(dir)
})
const provider = (): AgentProvider => ({
  async spawn(_p, ctx) {
    const sessionId = ctx.resumeSessionId ?? 'native-0'
    return { async *dispatch() { yield { kind: 'init' as const, sessionId }; yield { kind: 'result' as const, sessionId, numTurns: 1, durationMs: 1 } }, async close() {} }
  },
})
const DIFF = '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n@@ -10,3 +10,4 @@\n h\n-i\n+I\n+I2\n j\n'
const file = (path: string, over: Partial<ReviewFile> = {}): ReviewFile => ({ path, preexisting: false, kind: 'modified', beforeSha256: 'a'.repeat(64), afterSha256: 'b'.repeat(64), diff: DIFF, ...over })
const review = (files: ReviewFile[]): GitReview => ({ version: 1, scope: 'working-tree-before-after', startedAt: 1, finishedAt: 2, headBefore: 'h1', headAfter: 'h2', status: 'complete', preexistingPaths: [], notes: [], files })

async function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wb-lines-'))); dirs.push(root)
  const stateDir = join(root, 'state'), project = join(root, 'project')
  mkdirSync(stateDir, { recursive: true }); mkdirSync(project, { recursive: true })
  const db = openTestDb(); dbs.push(db)
  const store = makeWorkbenchStore(db), registry = createProviderRegistry()
  registry.register('claude', provider(), { displayName: 'Claude', canResume: () => true, workbench: MANAGED_NATIVE_CAPABILITIES })
  const service = makeWorkbenchService({ store, registry, stateDir, ownerChatId: () => 'owner' }); services.push(service)
  const task = service.create({ path: project, providerId: 'claude', text: '做点事', execution: { defaults: 'provider', model: null, reasoningEffort: null } })
  await vi.waitFor(() => expect(service.detail(task.id).task.status).toBe('completed'))
  const plant = (name: string, r: GitReview) => { saveArtifactSnapshot(store, task.id, { name, mime: GIT_REVIEW_MIME, bytes: serializeGitReview(r) }, stateDir); return store.artifacts(task.id).find(a => a.name === name)! }
  const first = plant('r1.json', review([file('src/a.ts'), file('src/bad.ts', { diff: 'not a diff' }), file('src/x.bin', { kind: 'not_reviewed', diff: undefined, beforeSha256: undefined, afterSha256: undefined }), file('src/mode.sh', { diff: '' })]))
  const second = plant('r2.json', review([file('src/a.ts')]))
  return { service, store, id: task.id, first, second }
}

describe('reviewList hunk fields (v83, read-only)', () => {
  it('adds hunks only for parseable diffs, and nothing else changes shape', async () => {
    const { service, id } = await setup()
    const [r2, r1] = service.reviewList(id)
    const files = Object.fromEntries(r1!.files.map(f => [f.path, f]))
    const hunks = parseHunks(DIFF)!
    expect(files['src/a.ts']!.hunks).toEqual([
      { index: 0, sha256: hunks[0]!.sha256, header: '@@ -1,3 +1,3 @@', oldStart: 1, oldCount: 3, newStart: 1, newCount: 3, rows: 4 },
      { index: 1, sha256: hunks[1]!.sha256, header: '@@ -10,3 +10,4 @@', oldStart: 10, oldCount: 3, newStart: 10, newCount: 4, rows: 5 },
    ])
    for (const p of ['src/bad.ts', 'src/x.bin', 'src/mode.sh']) expect(files[p]).not.toHaveProperty('hunks')
    expect(r2!.files[0]!.hunks).toHaveLength(2)
  })

  it('marks reverted hunks only while the hunk sha still matches', async () => {
    const { service, store, id, first } = await setup()
    const hunks = parseHunks(DIFF)!
    const set = (hunkIndex: number, createdAt: number, state: 'reverted' | 'restored' = 'reverted', sha = hunks[hunkIndex]!.sha256) =>
      store.reviewHunks.set({ taskId: id, artifactSha256: first.sha256, path: 'src/a.ts', hunkIndex, hunkSha256: sha, state, createdAt })
    set(1, 2000)
    let a = service.reviewList(id).find(t => t.artifactId === first.id)!.files[0]!
    expect(a.hunks![0]).not.toHaveProperty('reverted')
    expect(a.hunks![1]!.reverted).toEqual({ at: 2000 })
    set(1, 3000, 'restored')
    set(0, 3000, 'reverted', 'f'.repeat(64))
    a = service.reviewList(id).find(t => t.artifactId === first.id)!.files[0]!
    expect(a.hunks!.some(h => h.reverted)).toBe(false)
  })
})
