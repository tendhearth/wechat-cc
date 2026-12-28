import { describe, it, expect, afterEach, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { openTestDb, type Db } from '../../lib/db'
import { makeWorkbenchStore, type WorkbenchStore } from '../../adapters/store/workbench/store'
import { makeWorkbenchService, type WorkbenchService } from './service'
import { createProviderRegistry } from '../../app/provider-registry'
import { MANAGED_NATIVE_CAPABILITIES } from '../../domain/workbench/executor-capabilities'
import type { AgentEvent, AgentRuntimeSnapshot, AgentSession, AgentWorkbenchRuntime } from '../../ports/agent-provider'
import { AsyncQueue } from '../../lib/async-queue'
import type { LiveInput } from '../../ports/workbench'
import { saveArtifactSnapshot } from '../../adapters/workbench/artifacts'
import { captureGitBaseline, finishGitReview, GIT_REVIEW_MIME, serializeGitReview, type GitReview, type ReviewFile } from './git-review'
import { parseHunks } from './review-hunks'
import { removeTempDir } from '../../lib/test-temp'

// revertReviewHunk + 整文件撤销补门、按块感知
const services: WorkbenchService[] = [], dbs: Db[] = [], dirs: string[] = []
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) removeTempDir(dir)
})
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex')

function fakeProvider() {
  let index = 0
  return {
    async spawn(_p: unknown, context: { resumeSessionId?: string }) {
      const sessionId = context.resumeSessionId ?? `native-${index++}`
      return { async *dispatch() { yield { kind: 'init' as const, sessionId }; yield { kind: 'text' as const, text: '好了' }; yield { kind: 'result' as const, sessionId, numTurns: 1, durationMs: 1 } }, async close() {} }
    },
  }
}
const RESULT: AgentEvent = { kind: 'result', sessionId: 'retained-session', numTurns: 1, durationMs: 1 }
class Retained {
  queue = new AsyncQueue<AgentEvent>()
  state: AgentRuntimeSnapshot = { retained: true, foreground: 'running', backgroundCount: 0, input: 'send' }
  submitted = 0; texts: string[] = []
  runtime: AgentWorkbenchRuntime = {
    events: { [Symbol.asyncIterator]: () => this.queue.iterable()[Symbol.asyncIterator]() },
    start: () => { this.queue.push({ kind: 'init', sessionId: 'retained-session' }); this.queue.push({ kind: 'text', itemId: 't0', text: '做。' }) },
    submit: async (_id, text) => { this.submitted++; this.texts.push(text) },
    snapshot: () => this.state,
  }
  session: AgentSession = { workbenchRuntime: this.runtime, async *dispatch() {}, close: async () => { this.queue.end() } }
  finishTurn() { this.state = { ...this.state, foreground: 'idle', backgroundCount: 0 }; this.queue.push(RESULT) }
}

function base(opts: { canResume?: boolean; retained?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wb-review-act-'))); dirs.push(root)
  const stateDir = join(root, 'state'), project = join(root, 'project')
  mkdirSync(stateDir, { recursive: true }); mkdirSync(project, { recursive: true })
  const db = openTestDb(); dbs.push(db)
  const store = makeWorkbenchStore(db), registry = createProviderRegistry()
  const runtimes: Retained[] = []
  const provider = opts.retained ? { async spawn() { const r = new Retained(); runtimes.push(r); return r.session } } : fakeProvider()
  registry.register('claude', provider as never, { displayName: 'Claude', canResume: () => opts.canResume ?? true, workbench: MANAGED_NATIVE_CAPABILITIES })
  const service = makeWorkbenchService({checkpointDeadlineMs:120_000,reviewDeadlineMs:120_000, store, registry, stateDir, ownerChatId: () => 'owner' }); services.push(service)
  return { service, store, stateDir, project, runtimes }
}
async function settled(opts: { canResume?: boolean } = {}) {
  const f = base(opts)
  const task = f.service.create({ path: f.project, providerId: 'claude', text: '做点事', execution: { defaults: 'provider', model: null, reasoningEffort: null } })
  await vi.waitFor(() => expect(f.service.detail(task.id).task.status).toBe('completed'))
  return { ...f, id: task.id }
}
const plant = (store: WorkbenchStore, taskId: string, stateDir: string, name: string, r: GitReview) => {
  saveArtifactSnapshot(store, taskId, { name, mime: GIT_REVIEW_MIME, bytes: serializeGitReview(r) }, stateDir)
  return store.artifacts(taskId).find(a => a.name === name)!
}
const DIFF = '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n@@ -10,3 +10,4 @@\n h\n-i\n+I\n+I2\n j\n'
const HUNKS = parseHunks(DIFF)!
const synthetic = (path: string, over: Partial<ReviewFile> = {}): ReviewFile => ({ path, preexisting: false, kind: 'modified', beforeSha256: 'a'.repeat(64), afterSha256: 'b'.repeat(64), diff: DIFF, ...over })
const review = (files: ReviewFile[]): GitReview => ({ version: 1, scope: 'working-tree-before-after', startedAt: 1, finishedAt: 2, headBefore: 'h1', headAfter: 'h2', status: 'complete', preexistingPaths: [], notes: [], files })

/** 真 git 生成的快照(和工作台存的同一种):先写改动前,拍基线,再写改动后。 */
async function real(files: Record<string, { before: string | Buffer; after: string | Buffer; mode?: number }>) {
  const f = await settled()
  execFileSync('git', ['init', '-q'], { cwd: f.project })
  for (const [p, v] of Object.entries(files)) { mkdirSync(join(f.project, p, '..'), { recursive: true }); writeFileSync(join(f.project, p), v.before); if (v.mode) chmodSync(join(f.project, p), v.mode) }
  const baseline = await captureGitBaseline(f.project)
  for (const [p, v] of Object.entries(files)) writeFileSync(join(f.project, p), v.after)
  const snapshot = (await finishGitReview(baseline))!
  const art = plant(f.store, f.id, f.stateDir, `代码变更-${randomUUID().slice(0, 4)}.json`, snapshot)
  const fileOf = (p: string) => snapshot.files.find(x => x.path === p)!
  const hunks = (p: string) => parseHunks(fileOf(p).diff!)!
  const act = (p: string, hunk: number, action: 'revert' | 'restore') => f.service.revertReviewHunk(f.id, { artifactId: art.id, path: p, hunk, hunkSha256: hunks(p)[hunk]!.sha256, action })
  return { ...f, art, snapshot, fileOf, hunks, act, disk: (p: string) => readFileSync(join(f.project, p)) }
}
const lines = (n: number, eol = '\n', label = 'line') => Array.from({ length: n }, (_, i) => `${label} ${i + 1}${eol}`)
/** 20 行,改第 2 行、第 15 行(并在后面加一行)⇒ 两块。 */
function twoHunks(eol = '\n', prefix = '') {
  const before = lines(20, eol), after = [...before]
  after[1] = `LINE 2${eol}`; after.splice(14, 1, `LINE 15${eol}`, `extra${eol}`)
  const mid = [...before]; mid.splice(14, 1, `LINE 15${eol}`, `extra${eol}`)   // 第 1 块撤回后
  return { before: prefix + before.join(''), after: prefix + after.join(''), firstReverted: prefix + mid.join('') }
}

describe('revertReviewHunk', () => {
  it('reverts one hunk byte for byte, restore inverts it, reverting all hunks gives exactly the before bytes; logged + events', async () => {
    const t = twoHunks()
    const f = await real({ 'src/a.ts': { before: t.before, after: t.after } })
    expect(f.hunks('src/a.ts')).toHaveLength(2)
    expect(f.act('src/a.ts', 0, 'revert')).toEqual({ path: 'src/a.ts', hunk: 0, state: 'reverted' })
    expect(f.disk('src/a.ts').toString()).toBe(t.firstReverted)
    expect(f.service.reviewList(f.id)[0]!.files[0]!.hunks!.map(h => !!h.reverted)).toEqual([true, false])
    expect(f.act('src/a.ts', 0, 'restore')).toEqual({ path: 'src/a.ts', hunk: 0, state: 'restored' })
    expect(f.disk('src/a.ts').toString()).toBe(t.after)
    f.act('src/a.ts', 1, 'revert'); f.act('src/a.ts', 0, 'revert')
    expect(sha(f.disk('src/a.ts'))).toBe(f.fileOf('src/a.ts').beforeSha256)
    expect(f.disk('src/a.ts').toString()).toBe(t.before)
    const texts = f.service.detail(f.id).events.map(e => e.text)
    expect(texts).toContain('已撤回 src/a.ts 的第 1 块改动(原第 1–5 行)。')
    expect(texts).toContain('已恢复 src/a.ts 的第 1 块改动(第 1–5 行)。')
    expect(texts.some(t => t.startsWith('已撤回 src/a.ts 的第 2 块改动(原第 12–18 行)'))).toBe(true)
  })

  it('is idempotent: already in the target state ⇒ {unchanged:true}, nothing written', async () => {
    const t = twoHunks()
    const f = await real({ 'src/a.ts': { before: t.before, after: t.after } })
    expect(f.act('src/a.ts', 1, 'restore')).toEqual({ path: 'src/a.ts', hunk: 1, state: 'restored', unchanged: true })
    f.act('src/a.ts', 1, 'revert')
    const mtime = statSync(join(f.project, 'src/a.ts')).mtimeMs, events = f.service.detail(f.id).events.length
    expect(f.act('src/a.ts', 1, 'revert')).toMatchObject({ unchanged: true })
    expect(statSync(join(f.project, 'src/a.ts')).mtimeMs).toBe(mtime)
    expect(f.service.detail(f.id).events.length).toBe(events)
  })

  it('crash window: written but not recorded ⇒ the retry (unchanged) still records it; same-state upsert keeps notified_at', async () => {
    const t = twoHunks()
    const f = await real({ 'src/a.ts': { before: t.before, after: t.after } })
    const set = f.store.reviewHunks.set
    f.store.reviewHunks.set = () => { throw new Error('crash') }
    expect(() => f.act('src/a.ts', 0, 'revert')).toThrow()
    f.store.reviewHunks.set = set
    expect(f.disk('src/a.ts').toString()).toBe(t.firstReverted)
    expect(f.store.reviewHunks.list(f.id)).toEqual([])
    expect(f.act('src/a.ts', 0, 'revert')).toMatchObject({ unchanged: true, state: 'reverted' })
    const [row] = f.store.reviewHunks.list(f.id)
    expect(row).toMatchObject({ hunkIndex: 0, state: 'reverted', notifiedAt: null })
    expect(f.service.reviewList(f.id)[0]!.files[0]!.hunks!.map(h => !!h.reverted)).toEqual([true, false])
    // 告知过之后再幂等重试 ⇒ 不清 notified_at、不改 created_at
    f.store.reviewHunks.markNotified(f.id, [row!])
    const notified = f.store.reviewHunks.list(f.id)[0]!
    f.act('src/a.ts', 0, 'revert')
    expect(f.store.reviewHunks.list(f.id)[0]).toEqual(notified)
    // 状态真变了 ⇒ 重新算没告知
    f.act('src/a.ts', 0, 'restore')
    expect(f.store.reviewHunks.list(f.id)[0]).toMatchObject({ state: 'restored', notifiedAt: null })
  })

  it('crash window for whole-file revert: the retry records every hunk as reverted (and still reports review_file_changed)', async () => {
    const t = twoHunks()
    const f = await real({ 'src/a.ts': { before: t.before, after: t.after } })
    const set = f.store.reviewHunks.set
    f.store.reviewHunks.set = () => { throw new Error('crash') }
    expect(() => f.service.revertReviewFile(f.id, { artifactId: f.art.id, path: 'src/a.ts' })).toThrow('crash')
    f.store.reviewHunks.set = set
    expect(f.disk('src/a.ts').toString()).toBe(t.before)
    expect(f.store.reviewHunks.list(f.id)).toEqual([])
    expect(() => f.service.revertReviewFile(f.id, { artifactId: f.art.id, path: 'src/a.ts' })).toThrow('review_file_changed')
    expect(f.store.reviewHunks.list(f.id).map(e => [e.hunkIndex, e.state])).toEqual([[0, 'reverted'], [1, 'reverted']])
  })

  it('whole-file revert still works after partial hunk reverts, and marks every hunk reverted', async () => {
    const t = twoHunks()
    const f = await real({ 'src/a.ts': { before: t.before, after: t.after } })
    f.act('src/a.ts', 0, 'revert')
    expect(f.service.revertReviewFile(f.id, { artifactId: f.art.id, path: 'src/a.ts' })).toEqual({ path: 'src/a.ts', restored: 'content' })
    expect(f.disk('src/a.ts').toString()).toBe(t.before)
    expect(f.store.reviewHunks.list(f.id).map(e => [e.hunkIndex, e.state])).toEqual([[0, 'reverted'], [1, 'reverted']])
    // 已经全撤了 ⇒ 同改造前:review_file_changed
    expect(() => f.service.revertReviewFile(f.id, { artifactId: f.art.id, path: 'src/a.ts' })).toThrow('review_file_changed')
  })

  it('refuses when the file was edited elsewhere after the snapshot (review_file_changed), and on a stale hunk sha', async () => {
    const t = twoHunks()
    const f = await real({ 'src/a.ts': { before: t.before, after: t.after } })
    writeFileSync(join(f.project, 'src/a.ts'), t.after.replace('line 9\n', 'line nine\n'))
    expect(() => f.act('src/a.ts', 0, 'revert')).toThrow('review_file_changed')
    expect(() => f.service.revertReviewFile(f.id, { artifactId: f.art.id, path: 'src/a.ts' })).toThrow('review_file_changed')
    expect(readFileSync(join(f.project, 'src/a.ts'), 'utf8')).toContain('line nine')
    expect(() => f.service.revertReviewHunk(f.id, { artifactId: f.art.id, path: 'src/a.ts', hunk: 0, hunkSha256: f.hunks('src/a.ts')[1]!.sha256, action: 'revert' })).toThrow('review_hunk_stale')
    expect(() => f.service.revertReviewHunk(f.id, { artifactId: f.art.id, path: 'src/a.ts', hunk: 5, hunkSha256: 'a'.repeat(64), action: 'revert' })).toThrow('invalid_review_reference')
    // 不是合法 UTF-8 ⇒ 安全失败
    writeFileSync(join(f.project, 'src/a.ts'), Buffer.concat([Buffer.from(t.after), Buffer.from([0xff, 0xfe, 0x00])]))
    expect(() => f.act('src/a.ts', 0, 'revert')).toThrow('review_file_changed')
  })

  it('only modified files: added / deleted ⇒ review_revert_unavailable', async () => {
    const f = await real({ 'new.ts': { before: '', after: 'brand new\n' } })
    // before='' 写的是空文件 ⇒ 是 modified;再造一份 added 的
    const art = plant(f.store, f.id, f.stateDir, 'added.json', review([synthetic('src/a.ts', { kind: 'added' })]))
    expect(() => f.service.revertReviewHunk(f.id, { artifactId: art.id, path: 'src/a.ts', hunk: 0, hunkSha256: HUNKS[0]!.sha256, action: 'revert' })).toThrow('review_revert_unavailable')
  })

  it.skipIf(process.platform === 'win32')('keeps the file mode', async () => {
    const t = twoHunks()
    const f = await real({ 'run.sh': { before: t.before, after: t.after, mode: 0o755 } })
    chmodSync(join(f.project, 'run.sh'), 0o750)
    f.act('run.sh', 1, 'revert')
    expect(statSync(join(f.project, 'run.sh')).mode & 0o777).toBe(0o750)
  })

  it('CRLF and BOM files: raw bytes in, raw bytes out — pinned exactly', async () => {
    const crlf = twoHunks('\r\n'), bom = twoHunks('\n', '﻿')
    const f = await real({ 'win.txt': { before: crlf.before, after: crlf.after }, 'bom.txt': { before: bom.before, after: bom.after } })
    expect(f.fileOf('win.txt').diff).toContain('\r\n')
    f.act('win.txt', 0, 'revert')
    expect(f.disk('win.txt').equals(Buffer.from(crlf.firstReverted, 'utf8'))).toBe(true)
    expect(f.disk('win.txt').subarray(0, 16).toString('hex')).toBe(Buffer.from('line 1\r\nline 2\r\n').toString('hex'))
    f.act('win.txt', 1, 'revert')
    expect(f.disk('win.txt').equals(Buffer.from(crlf.before, 'utf8'))).toBe(true)
    f.act('bom.txt', 0, 'revert')
    expect(f.disk('bom.txt').subarray(0, 3).toString('hex')).toBe('efbbbf')
    expect(f.disk('bom.txt').equals(Buffer.from(bom.firstReverted, 'utf8'))).toBe(true)
    f.service.revertReviewFile(f.id, { artifactId: f.art.id, path: 'bom.txt' })
    expect(f.disk('bom.txt').equals(Buffer.from(bom.before, 'utf8'))).toBe(true)
  })

  it('handles a huge gap between hunks', async () => {
    // 快照单文件上限 256KB:3 万行短行,两块之间隔着近 3 万行(纯函数那边测了 30 万行)
    const before = lines(30_000, '\n', 'l'), after = [...before]
    after[0] = 'L 1\n'; after[29_999] = 'L 30000\n'
    const f = await real({ 'big.txt': { before: before.join(''), after: after.join('') } })
    f.act('big.txt', 1, 'revert')
    const mid = [...after]; mid[29_999] = 'l 30000\n'
    expect(f.disk('big.txt').toString()).toBe(mid.join(''))
  })

  it('gates: writer_not_closed, any run of this task (even replied), removed worktree ⇒ refused; merged worktree is allowed with a note', async () => {
    const t = twoHunks()
    const f = await real({ 'src/a.ts': { before: t.before, after: t.after } })
    f.store.update(f.id, 'interrupted', 'writer_not_closed')
    expect(() => f.act('src/a.ts', 0, 'revert')).toThrow('workbench_busy')
    expect(() => f.service.revertReviewFile(f.id, { artifactId: f.art.id, path: 'src/a.ts' })).toThrow('workbench_busy')
    f.store.clearWriterError(f.id)
    f.store.worktrees.record({ taskId: f.id, projectPath: f.project, repoRoot: f.project, root: f.project, branch: 'cc/x' })
    f.store.worktrees.markRemoved(f.id)
    expect(() => f.act('src/a.ts', 0, 'revert')).toThrow('review_revert_unavailable')
    expect(() => f.service.revertReviewFile(f.id, { artifactId: f.art.id, path: 'src/a.ts' })).toThrow('review_revert_unavailable')
    f.store.worktrees.markReopened(f.id); f.store.worktrees.markMerged(f.id)
    f.act('src/a.ts', 0, 'revert')
    expect(f.service.detail(f.id).events.at(-1)!.text).toBe('已撤回 src/a.ts 的第 1 块改动(原第 1–5 行)。只改独立工作区,项目里已经合进去的不变。')
    expect(f.disk('src/a.ts').toString()).toBe(t.firstReverted)
  })

  it('refuses with workbench_busy while this task has any run, even a replied retained one', async () => {
    const f = base({ retained: true })
    const task = f.service.create({ path: f.project, providerId: 'claude', text: '做点事' })
    await vi.waitFor(() => expect(f.service.detail(task.id).events.some(e => e.kind === 'text')).toBe(true))
    const art = plant(f.store, task.id, f.stateDir, 'r1.json', review([synthetic('src/a.ts')]))
    const act = () => f.service.revertReviewHunk(task.id, { artifactId: art.id, path: 'src/a.ts', hunk: 0, hunkSha256: HUNKS[0]!.sha256, action: 'revert' })
    expect(act).toThrow('workbench_busy')
    f.runtimes[0]!.finishTurn()
    await vi.waitFor(() => expect(f.service.detail(task.id).task.phase).toBe('replied'))
    expect(act).toThrow('workbench_busy')
  })
})
