import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDb, type Db } from '../../../lib/db'
import { createProviderRegistry } from '../../../app/provider-registry'
import { makeWorkbenchStore, type WorkbenchStore } from '../../../adapters/store/workbench/store'
import { MANAGED_NATIVE_CAPABILITIES } from '../../../domain/workbench/executor-capabilities'
import { removeTempDir } from '../../../lib/test-temp'
import type { AgentProvider } from '../../../ports/agent-provider'
import { makeRuntimeState } from './state'
import { makeAttachmentsDomain } from './attachments'
import { makeQuotaDomain } from './quota'
import { makeAdmissionDomain } from './admission'
import { makeViewDomain } from './view'
import { makeNativeCheck } from './native-check'
import { makePendingInputs } from './pending-inputs'
import { makeInputsDomain } from './inputs'
import { makeLifecycleDomain } from './lifecycle'
import { makeNoticesDomain } from './notices'
import { makeArtifactsDomain } from './artifacts'
import { makeExecuteDomain } from './execute'
import type { ServiceCtx } from './ctx'
import { makeWorkbenchService } from '../service'
import { markPlannedRestart } from '../../../lib/restart-markers'

const dbs: Db[] = []; const dirs: string[] = []; const shutdowns: Array<() => Promise<void>> = []
afterEach(async () => { for (const s of shutdowns.splice(0)) await s(); for (const db of dbs.splice(0)) db.close(); for (const d of dirs.splice(0)) removeTempDir(d) })
const REQ = '11111111-1111-4111-8111-111111111111'

/** 每轮都能跑完的假执行者(照 service-review.test.ts):resume 时沿用 resumeSessionId。 */
function fakeProvider(): AgentProvider {
  let index = 0
  return {
    async spawn(_project, context) {
      const sessionId = context.resumeSessionId ?? `native-${index++}`
      return { async *dispatch() { yield { kind: 'init' as const, sessionId }; yield { kind: 'text' as const, text: '好了' }; yield { kind: 'result' as const, sessionId, numTurns: 1, durationMs: 1 } }, async close() {} }
    },
  }
}

/** 迷你组装:和 service.ts 同一套接线,只是没有 public 对象与 wechatControl。 */
function setup(over: { executionConflict?: NonNullable<ServiceCtx['deps']['executionConflict']>; owner?: string | null; ready?: Promise<void> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wb-execute-domain-'))); dirs.push(root)
  const stateDir = join(root, 'state'), project = join(root, 'project')
  mkdirSync(stateDir, { recursive: true }); mkdirSync(project, { recursive: true })
  const db = openTestDb(); dbs.push(db)
  const store: WorkbenchStore = makeWorkbenchStore(db)
  const registry = createProviderRegistry()
  registry.register('claude', fakeProvider(), { displayName: 'Claude', canResume: () => true, workbench: MANAGED_NATIVE_CAPABILITIES })
  const state = makeRuntimeState()
  const ctx: ServiceCtx = { store, stateDir, state, hub: { bumped: vi.fn(), dispose: vi.fn() }, deps: { ownerChatId: () => over.owner === undefined ? 'owner' : over.owner, registry, ...(over.executionConflict ? { executionConflict: over.executionConflict } : {}), ...(over.ready ? { networkGate: { check: async () => { await over.ready; return { safe: true, source: 'bx' as const, detail: '' } } } } : {}) }, ensureAccepting: () => { if (state.stopping) throw new Error('workbench_stopping') }, now: Date.now }
  const attachments = makeAttachmentsDomain(ctx), quota = makeQuotaDomain(ctx), artifacts = makeArtifactsDomain(ctx), pending = makePendingInputs(ctx)
  const admission = makeAdmissionDomain(ctx, { quota }), notices = makeNoticesDomain(ctx, { quota, artifacts })
  const view = makeViewDomain(ctx, { admission, quota }), native = makeNativeCheck(ctx, { admission })
  const until = { afterTurn: () => {}, stop: () => {} }   // 这里不测「直到检查通过」
  const lifecycle = makeLifecycleDomain(ctx, { view, artifacts, notices, pending, until })
  const inputs = makeInputsDomain(ctx, { admission, attachments, view, lifecycle, pending })
  const execute = makeExecuteDomain(ctx, { admission, attachments, quota, view, native, inputs, lifecycle, notices, artifacts, until })
  shutdowns.push(lifecycle.shutdown)
  const settled = async (id: string) => { await vi.waitFor(() => expect(store.get(id).status).not.toMatch(/^(queued|running|cancelling)$/), { timeout: 5000 }) }
  return { store, state, execute, view, project, settled, ctx, registry, lifecycle }
}

describe('makeExecuteDomain · 创建与派发', () => {
  it('does not classify an invoked spawn without a session id as an unstarted request', async () => {
    const s = setup()
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const spawn = vi.spyOn(s.registry.get('claude')!.provider, 'spawn').mockImplementation(async () => ({
      async *dispatch() { await hold },
      async close() { release() },
    }))
    const task = s.execute.create({ path: s.project, providerId: 'claude', text: '执行者已经开始但尚未报会话号' })
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1))
    expect(s.store.get(task.id).sessionId).toBeNull()
    markPlannedRestart(s.ctx.stateDir, 'self-deploy')
    await s.lifecycle.shutdown()
    const resumed = makeWorkbenchService({ store: s.store, registry: s.registry, stateDir: s.ctx.stateDir, ownerChatId: () => 'owner' })
    shutdowns.push(() => resumed.shutdown())
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(s.store.events(task.id).at(-1)?.text).toContain('restart_confirmation_required')
  })

  it('deployment resumes a first request interrupted before provider.spawn', async () => {
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    const s = setup({ ready })
    const spawn = vi.spyOn(s.registry.get('claude')!.provider, 'spawn')
    const task = s.execute.create({ path: s.project, providerId: 'claude', text: '尚未开始的原请求' })
    await Promise.resolve()
    expect(s.state.runsByTask.get(task.id)?.state).toBe('active')
    expect(spawn).not.toHaveBeenCalled()
    markPlannedRestart(s.ctx.stateDir, 'self-deploy')
    const stopping = s.lifecycle.shutdown()
    release()
    await stopping
    const resumed = makeWorkbenchService({ store: s.store, registry: s.registry, stateDir: s.ctx.stateDir, ownerChatId: () => 'owner' })
    shutdowns.push(() => resumed.shutdown())
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1), { timeout: 5000 })
    await s.settled(task.id)
    expect(s.store.events(task.id).filter(e => e.kind === 'user').at(-1)?.text).toContain('尚未开始的原请求')
    expect(s.store.events(task.id).filter(e => e.kind === 'user').at(-1)?.text).toContain('CC 重启打断了上一轮')
  })

  it('create ⇒ 排队视图、runsByTask 有它;经 lifecycle.pump → run.launch 真派发,fakeProvider 跑到 completed,事件里有回答', async () => {
    const { execute, store, state, project, settled } = setup()
    const view = execute.create({ path: project, providerId: 'claude', text: '做点事' })
    expect(view).toMatchObject({ status: 'queued', phase: 'queued' }); expect(state.runsByTask.has(view.id)).toBe(true)
    await settled(view.id)
    expect(store.get(view.id).status).toBe('completed'); expect(store.events(view.id).some(e => e.kind === 'text' && e.text === '好了')).toBe(true)
    expect(state.runsByTask.size).toBe(0); expect(state.reservations.size).toBe(0)
  })
  it('createTask 守门:标题非法 ⇒ invalid_title;外部占着 ⇒ native_session_busy;stopping ⇒ workbench_stopping', () => {
    const { execute, project, state } = setup({ executionConflict: () => true })
    expect(() => execute.create({ path: project, providerId: 'claude', text: 'x', title: ' ' })).toThrow('invalid_title')
    expect(() => execute.create({ path: project, providerId: 'claude', text: 'x' })).toThrow('native_session_busy')
    state.stopping = true
    expect(() => execute.create({ path: project, providerId: 'claude', text: 'x' })).toThrow('workbench_stopping')
  })
  it('createTask 带 entry:事务里抛错 ⇒ 没有任务被创建、runsByTask 空(接受的 run 绝不活过回滚的事务)', () => {
    const { execute, project, state, store } = setup()
    const entry = { context: { ownerKey: 'owner', surface: 'desktop' as const }, workspaceKind: 'project' as const, fromChat: false, materials: [], beforeCreate: () => { throw new Error('boom') }, verifyDirectory: () => {} }
    expect(() => execute.createTask({ path: project, providerId: 'claude', text: 'x' }, undefined, undefined, entry as never)).toThrow()
    expect(state.runsByTask.size).toBe(0); expect(store.listPage({}).tasks).toEqual([])
  })
  // 评审 minor(2026-09-28):上一条在 beforeCreate 里抛,那时 run 还没进内存,测不到这条不变式。
  // 这里在 onAccepted(start 里 persist 回调,run 已预留)抛:事务回滚后内存里也不能留下 run。
  it('createTask:onAccepted 抛错 ⇒ 事务回滚,已预留的 run 也不留在内存里', () => {
    const { execute, project, state, store } = setup()
    expect(() => execute.createTask({ path: project, providerId: 'claude', text: 'x' }, () => { throw new Error('persist failed') })).toThrow('persist failed')
    expect(state.runsByTask.size).toBe(0); expect(state.reservations.size).toBe(0)
    expect(store.listPage({}).tasks).toEqual([])
  })
  it('start:任务已在跑 ⇒ workbench_busy', async () => {
    const { execute, store, project, settled } = setup()
    const view = execute.create({ path: project, providerId: 'claude', text: '做点事' })
    expect(() => execute.start(store.get(view.id), 'again', 'x')).toThrow('workbench_busy')
    await settled(view.id)
  })
})

describe('makeExecuteDomain · 续接', () => {
  it('continueTask:在跑 ⇒ workbench_busy;归档 ⇒ workbench_archived;restartToken 畸形 ⇒ invalid_request;能续 ⇒ 新一轮跑完', async () => {
    const { execute, store, project, settled } = setup()
    const first = execute.create({ path: project, providerId: 'claude', text: '做点事' })
    expect(() => execute.continueTask(first.id, '再来')).toThrow('workbench_busy')
    await settled(first.id)
    expect(() => execute.continueTask(first.id, '再来', { restartToken: 'short' })).toThrow('invalid_request')
    const second = execute.continueTask(first.id, '再来')
    expect(second).toMatchObject({ id: first.id, status: 'queued' })
    await settled(first.id)
    expect(store.events(first.id).filter(e => e.kind === 'text')).toHaveLength(2)
    store.setArchived(first.id, true)
    expect(() => execute.continueTask(first.id, '三来')).toThrow('workbench_archived')
  })
  it('continueTask 幂等:同 inputRequestId 重发同文 ⇒ 回视图不再派发;异文 ⇒ input_conflict', async () => {
    const { execute, store, project, state, settled } = setup()
    const task = execute.create({ path: project, providerId: 'claude', text: '做点事' }); await settled(task.id)
    execute.continueTask(task.id, '再来', { inputRequestId: REQ })
    const replay = execute.continueTask(task.id, '再来', { inputRequestId: REQ })
    expect(replay.id).toBe(task.id); expect(state.runsByTask.size).toBeLessThanOrEqual(1)
    expect(() => execute.continueTask(task.id, '另一句', { inputRequestId: REQ })).toThrow('input_conflict')
    await settled(task.id)
    expect(store.liveInputs.get(REQ)).toMatchObject({ taskId: task.id, text: '再来' })
  })
})

describe('makeExecuteDomain · 微信创建与出生地', () => {
  it('createWechat:身份不符 ⇒ invalid_wechat_identity;hash 畸形 ⇒ invalid_request;项目不存在 ⇒ project_stale', async () => {
    const { execute } = setup()
    const input = { ownerChatId: 'owner', accountId: 'acct', requestId: REQ, commandHash: 'a'.repeat(64), projectId: 'nope', text: '做' }
    await expect(execute.createWechat({ ...input, ownerChatId: 'x' })).rejects.toThrow('invalid_wechat_identity')
    await expect(execute.createWechat({ ...input, commandHash: 'zz' })).rejects.toThrow('invalid_request')
    await expect(execute.createWechat(input)).rejects.toThrow('project_stale')
  })
  it('safeOriginMatterId:没接 matters ⇒ null', () => {
    expect(setup().execute.safeOriginMatterId('owner')).toBeNull()
  })
})
