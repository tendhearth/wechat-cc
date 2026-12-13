import { DEPLOYMENT_BUSY, type deploymentTransactions } from './deployment-transaction'
import {
  collectDiagnostics, judgePlugins, judgePolling, kickstart, planSelfDeploy, waitForHealth,
  type PlanSelfDeployInput, type SelfDeployDeps, type SelfDeployPlan, type SelfDeployStep,
} from './self-deploy'
import { SHIP_EXIT } from './self-ship'

export interface BundleResult {
  ok: boolean
  exitCode: number
  steps: SelfDeployStep[]
  oldVersion?: string
  newVersion?: string
  rolledBack: boolean
  diagnostics?: string
}

export interface AdoptOptions {
  app: string
  staged?: string
  expectVersion?: string
  manifestSha?: string
  result?: string
  verifyOnly?: boolean
  rollback?: boolean
}

export interface BundleDeps extends SelfDeployDeps {
  input: PlanSelfDeployInput
  manifest(path: string): string
  remove(path: string): void
}

export interface AdoptDeps extends BundleDeps {
  lock: NonNullable<SelfDeployDeps['lock']>
  taskGate: NonNullable<SelfDeployDeps['taskGate']>
  journal: Pick<ReturnType<typeof deploymentTransactions>, 'pending' | 'begin' | 'finish'>
  writeAtomic(path: string, value: BundleResult): void
}

export function verifyBundle(deps: SelfDeployDeps, app: string) {
  const r = deps.spawnSync('codesign', ['--verify', '--deep', '--strict', app], { timeoutMs: 60_000 })
  if (r.status !== 0) throw Error('整包签名验证失败：' + (r.stderr || r.stdout))
}

function version(deps: AdoptDeps, app: string) {
  const plan = planSelfDeploy({ ...deps.input, app, exists: deps.fs.exists })
  const r = deps.spawnSync(plan.sidecarPath, ['--version'], { timeoutMs: 30_000 })
  if (r.status !== 0 || !r.stdout.trim()) throw Error('读不到版本：' + app + ' ' + r.stderr)
  return r.stdout.trim()
}

async function restart(deps: AdoptDeps, plan: SelfDeployPlan, result: BundleResult, expected: string, rollback: boolean) {
  const prefix = rollback ? 'rollback_' : ''
  function record(step: SelfDeployStep) {
    result.steps.push({ ...step, name: prefix + step.name })
    return step.ok
  }
  try {
    const since = deps.now()
    if (!record(kickstart(deps, plan, rollback ? 'self-deploy-rollback' : 'self-deploy'))) return false
    const gate = await waitForHealth(plan, deps, since, plan.healthTimeoutMs, expected, true)
    if (!record(gate.step)) return false
    const plugins = !gate.plugins || record(judgePlugins(gate.plugins))
    const polling = !gate.polling || record(judgePolling(gate.polling))
    return plugins && polling
  } catch (err) {
    return record({ name: 'health', ok: false, detail: String(err) })
  }
}

export async function adoptStaged(deps: AdoptDeps, opts: AdoptOptions): Promise<BundleResult> {
  const { app, rollback, staged, expectVersion, manifestSha } = opts
  const result: BundleResult = { ok: false, exitCode: SHIP_EXIT.deploy_failed, steps: [], rolledBack: false }
  let name = '参数'
  const pass = (detail = '') => result.steps.push({ name, ok: true, detail })
  const fail = (detail: string, code: number = SHIP_EXIT.deploy_failed) => {
    result.steps.push({ name, ok: false, detail })
    result.exitCode = code
  }
  const success = () => { result.ok = true; result.exitCode = SHIP_EXIT.shipped }

  async function execute() {
    if (!app?.startsWith('/') || !app.endsWith('.app') || (!opts.verifyOnly && !opts.result)) throw Error('需要 --app 和结果路径')
    if (rollback && opts.verifyOnly) throw Error('回滚不能同时演练')
    if (!rollback) {
      if (!staged || !expectVersion || !manifestSha || staged === app) throw Error('需要暂存包、版本和清单哈希')
      name = '清单'
      if (deps.manifest(staged) !== manifestSha) throw Error('暂存包清单哈希不一致')
      pass(manifestSha)
      name = '签名'
      verifyBundle(deps, staged)
      pass()
      name = '版本'
      result.newVersion = version(deps, staged)
      if (result.newVersion !== expectVersion) throw Error(`期望 ${expectVersion}，实际 ${result.newVersion}`)
      pass(expectVersion)
      if (opts.verifyOnly) return success()
    }

    name = '部署锁'
    const plan = planSelfDeploy({ ...deps.input, app, exists: deps.fs.exists })
    const held = deps.lock(plan.lockPath!)
    if ('busy' in held) return fail(DEPLOYMENT_BUSY, SHIP_EXIT.busy)
    try {
      pass()
      const { journal, fs } = deps
      const prev = app + '.prev', old = prev + '.old', failed = app + '.failed-' + deps.now()
      name = '事务'
      const pending = journal.pending()
      if (pending) return fail(pending.message)
      if (fs.exists(old) || fs.exists(failed)) throw Error('有未处理的旧备份或同名失败包，请先核对')
      if (rollback && !fs.exists(prev)) throw Error('找不到备份 ' + prev)
      pass()
      if (!rollback) {
        name = '交办'
        const busy = await deps.taskGate(deps.input.stateDir)
        if (busy) return fail(busy, SHIP_EXIT.busy)
        pass()
      }
      name = '备份'
      result.oldVersion = version(deps, app)
      if (rollback) result.newVersion = version(deps, prev)
      const target = result.newVersion!
      const backupPath = rollback ? failed : prev
      journal.begin({ previousVersion: result.oldVersion, targetVersion: target, backupPath, startedAt: new Date(deps.now()).toISOString() })
      const keep = !rollback && fs.exists(prev)
      let saved = false, moved = false
      try {
        if (keep) { fs.rename(prev, old); saved = true }
        fs.rename(app, backupPath)
        moved = true
        pass(backupPath)
        name = '换包'
        fs.rename(rollback ? prev : staged!, app)
        pass(target)
      } catch (err) {
        // 只有原布局完全恢复才结清，恢复本身出错要把事务留给人查。
        fail(String(err))
        name = '恢复原布局'
        if (moved) fs.rename(backupPath, app)
        if (saved) fs.rename(old, prev)
        journal.finish()
        return pass()
      }
      result.rolledBack = !!rollback
      name = '结清事务'
      if (await restart(deps, plan, result, target, !!rollback)) {
        journal.finish()
        // 新包已经健康:删不掉更早的那份备份只记一笔,不能把这次换包说成失败。
        if (keep) {
          try { deps.remove(old) }
          catch (err) { result.steps.push({ name: '清更早的备份', ok: true, detail: `没删掉 ${old}:${String(err)}` }) }
        }
        return success()
      }

      // 诊断失败也不能妨碍救回旧包。
      function diagnose() {
        try { result.diagnostics = [result.diagnostics, collectDiagnostics(deps, plan)].filter(Boolean).join('\n') }
        catch (err) { result.steps.push({ name: '诊断', ok: false, detail: String(err) }) }
      }
      diagnose()
      if (rollback) return
      name = '自动换回'
      fs.rename(app, failed)
      fs.rename(prev, app)
      result.rolledBack = true
      pass(failed)
      const healthy = await restart(deps, plan, result, result.oldVersion, true)
      if (!healthy) diagnose()
      if (keep) fs.rename(old, prev)
      if (healthy) journal.finish()
    } finally { held.release() }
  }
  try { await execute() } catch (err) { result.ok = false; fail(String(err)) }
  if (opts.result && !opts.verifyOnly) {
    try { deps.writeAtomic(opts.result, result) }
    catch (err) { name = '写结果'; result.ok = false; fail(String(err)) }
  }
  return result
}
