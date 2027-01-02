import { posix } from 'node:path'
import { APP_BUNDLE_NAME } from '../lib/app-identity'
import { verifyBundle, type BundleDeps, type BundleResult } from './adopt-staged'
import {
  planSelfDeploy, resolveSigningInputs, sealApp, signSidecar, stageBinary, stageCompanions, type SelfDeployStep,
} from './self-deploy'
import { checkShipTree, DEFAULT_MAX_LOAD_PER_CPU, SHIP_EXIT, waitForQuietMachine, type ShipDeps, type ShipTree } from './self-ship'
import { shipTransport } from './ship-transport'

export const SHIP_TO_EXIT = { ...SHIP_EXIT, preflight: 7, unknown: 8 } as const
export interface ShipToDeps extends BundleDeps {
  tree(): ShipTree & { short: string }
  build: ShipDeps['build']
  temporary(): string
  copy(source: string, destination: string): void
  id(): string
  /** 出口闸门:核对目标提交在 GitHub 上的后台 CI 已绿(Trunk-Based 直推 dev 时守住主脑)。 */
  ciGreen?: (sha: string) => { ok: boolean; detail: string }
}
interface Options {
  host: string
  remoteApp?: string
  baseApp?: string
  skipBuild?: boolean
  skipCi?: boolean
  allowOffDev?: boolean
  maxLoad?: number
  dryRun?: boolean
  status?: boolean
  rollback?: boolean
}

export interface CiRunRow {
  status?: string
  conclusion?: string | null
  displayTitle?: string
}

/** 根据 `gh run list --workflow ci.yml --commit <sha>` 结果判定该提交后台 CI 是否已绿。 */
export function checkCommitCiRuns(rows: readonly CiRunRow[]): { ok: boolean; detail: string } {
  const relevant = rows.filter(r => !/^\[desktop\](?:\s|$)/.test(r.displayTitle ?? ''))
  if (relevant.length === 0) return { ok: false, detail: '没查到该提交的 CI 运行记录' }
  const latest = relevant[0]!
  if (latest.status !== 'completed') return { ok: false, detail: `后台 CI 还在跑(${latest.status ?? 'in_progress'})` }
  if (latest.conclusion === 'success') return { ok: true, detail: 'green' }
  return { ok: false, detail: `后台 CI 未通过(${latest.conclusion ?? 'unknown'})` }
}
const DEFAULT_APP_PATH = '/Applications/' + APP_BUNDLE_NAME

function baseApp(deps: ShipToDeps) {
  try {
    const path = planSelfDeploy({ ...deps.input, exists: deps.fs.exists }).appPath
    return path?.endsWith('.app') ? path : DEFAULT_APP_PATH
  }
  catch { return DEFAULT_APP_PATH }
}

export async function runShipTo(deps: ShipToDeps, opts: Options): Promise<BundleResult> {
  const app = opts.remoteApp ?? DEFAULT_APP_PATH
  const steps: SelfDeployStep[] = []
  const result: BundleResult = { ok: false, steps, exitCode: SHIP_EXIT.deploy_failed, rolledBack: false }
  let name = '参数'
  function pass(detail = '') { steps.push({ name, ok: true, detail }) }
  function checked(step: SelfDeployStep) {
    name = step.name
    if (!step.ok) throw Error(step.detail || name)
    pass(step.detail)
  }
  try {
    const remote = shipTransport(deps.spawnSync, opts.host, app)
    const maxLoadPerCpu = opts.maxLoad ?? DEFAULT_MAX_LOAD_PER_CPU
    if (!Number.isFinite(maxLoadPerCpu) || maxLoadPerCpu <= 0) throw Error('负载上限必须为正数')
    if ([opts.status, opts.rollback, opts.dryRun].filter(Boolean).length > 1) throw Error('查询、回滚、演练只能选一个')
    if (opts.status) {
      name = '查询'
      result.exitCode = SHIP_TO_EXIT.unknown
      const last = remote.result()
      if (!last) throw Error('尚未读到结果，请稍后用 --status 再查')
      return last
    }
    let path: string
    let staged: ReturnType<typeof remote.staging> | undefined
    if (opts.rollback) {
      name = '启动回滚'
      path = remote.start(deps.id())
    } else {
      name = '工作树'
      result.exitCode = SHIP_EXIT.tree_unfit
      const tree = deps.tree()
      const rejected = checkShipTree(tree, opts, deps.log)
      if (rejected) throw Error(rejected.message)
      if (!tree.short || !tree.head.startsWith(tree.short)) throw Error('取不到 HEAD 短提交号')
      pass(tree.head)
      if (!opts.dryRun && !opts.skipCi && !opts.allowOffDev && deps.ciGreen) {
        name = '后台 CI'
        result.exitCode = SHIP_EXIT.tree_unfit
        const ci = deps.ciGreen(tree.head)
        if (!ci.ok) throw Error(`目标提交 ${tree.short} 的后台 CI 尚未通过(${ci.detail});主脑只装已绿提交(紧急抢修加 --skip-ci)`)
        pass(ci.detail)
      }
      result.exitCode = SHIP_EXIT.deploy_failed
      name = '签名身份'
      const signing = resolveSigningInputs({ repoRoot: deps.input.repoRoot, disabled: false, spawnSync: deps.spawnSync, exists: deps.fs.exists })
      const team = signing.signingIdentity?.name.match(/\(([A-Z0-9]+)\)$/)?.[1]
      if (!team || !signing.entitlementsPath) throw Error('缺少 Developer ID 或 entitlements.plist')
      pass(team)

      result.exitCode = SHIP_TO_EXIT.preflight
      name = '架构'
      const arch = remote.arch()
      if (arch !== (deps.input.arch === 'x64' ? 'x86_64' : deps.input.arch)) throw Error('远端架构不符：' + arch)
      pass(arch)
      name = '已装包'
      remote.exists()
      pass(app)
      name = '启动项'
      const program = remote.program()
      if (posix.dirname(program) !== posix.join(app, 'Contents/MacOS') || posix.normalize(program) !== program) {
        throw Error('远端 LaunchAgent 实际指向 ' + program)
      }
      pass(program)
      name = '签名团队'
      const installed = remote.team()
      if (installed !== team) throw Error(`远端团队 ${installed ?? '未知'} 与本机 ${team} 不同，换包将丢失权限`)
      pass(team)
      name = '同卷'
      const [a,b] = remote.volumes()
      if (!a || a !== b) throw Error('暂存目录与已装包不在同一卷')
      pass(a)
      name = '磁盘'
      const free = remote.free()
      if (!(free >= 1024 ** 2)) throw Error('远端可用空间不足 1 GB')
      pass(free + ' KiB')
      name = '负载'
      const load = remote.load()
      const busy = await waitForQuietMachine({ ...deps, load: () => load }, { waitMin: 0, maxLoadPerCpu })
      if (busy) { result.exitCode = SHIP_EXIT.busy; throw Error(busy) }
      pass(`${load.load1} / ${load.cpus} 核`)
      name = '远端版本'
      result.oldVersion = remote.version()
      if (!result.oldVersion) throw Error('远端版本为空')
      pass(result.oldVersion)

      if (!opts.skipBuild) {
        result.exitCode = SHIP_EXIT.build_failed
        name = '构建'
        const built = await deps.build()
        if (!built.ok) throw Error(built.detail)
        pass()
      }
      result.exitCode = SHIP_EXIT.deploy_failed
      name = '复制整包'
      const tmp = deps.temporary()
      try {
        const local = posix.join(tmp, APP_BUNDLE_NAME)
        const source = opts.baseApp?.replace(/\/+$/, '') ?? baseApp(deps)
        if (!source.endsWith('.app')) throw Error('本机底包必须是 .app 目录')
        deps.copy(source, local)
        pass(local)
        const plan = planSelfDeploy({ ...deps.input, ...signing, app: local, exists: deps.fs.exists })
        name = '原生库'
        for (const { from } of plan.companions ?? []) {
          if (!deps.fs.exists(from)) throw Error('缺少随包原生库：' + from)
        }
        checked(stageCompanions(plan, deps).install(true))
        name = '签名'
        stageBinary(deps, plan.newBinaryPath, plan.tmpPath)
        let version = ''
        checked(signSidecar(plan, deps, v => { version = v }))
        name = '提交号'
        if (!version.includes(tree.short)) throw Error(`签名后版本 ${version} 缺少 HEAD ${tree.short}`)
        result.newVersion = version
        pass(version)
        deps.fs.rename(plan.tmpPath, plan.sidecarPath)
        // 底包是公证过的发行版时,包里钉着一张公证票据(Contents/CodeResources)。它证明的是改动前的那份代码,
        // 换了 sidecar 再重封以后就对不上了。摘掉,传过去的就是一个普通的 Developer ID 包 ——
        // 和 12-13、12-14 两次真换过去的是同一种(那两次的底包本来就没有票据)。这个文件不在封条里,摘掉不影响验签。
        const ticket = posix.join(local, 'Contents', 'CodeResources')
        if (deps.fs.exists(ticket)) deps.fs.unlink(ticket)
        checked(sealApp(plan.signing!, deps))
        name = '整包验签'
        verifyBundle(deps, local)
        pass()
        name = '清单'
        const hash = deps.manifest(local)
        const stage = remote.staging(version, hash)
        pass(hash)
        name = '传包'
        try {
          remote.send(tmp, stage)
          pass(stage.staged)
          name = '远端验包'
          steps.push(...remote.verify(stage))
          pass(version)
        } catch (err) {
          try { remote.clean(stage) } catch (cleanup) { steps.push({ name: '清暂存', ok: false, detail: String(cleanup) }) }
          throw err
        }
        if (opts.dryRun) {
          name = '清暂存'
          remote.clean(stage)
          pass('演练:没有换包')
          return { ...result, ok: true, exitCode: SHIP_EXIT.shipped }
        }
        name = '启动换包'
        staged = stage
        path = remote.start(deps.id(), stage)
      } finally {
        // nohup 一旦发出，本地清理失败也不能把远端结论遮掉。
        try { deps.remove(tmp) }
        catch (err) { steps.push({ name: '清本机临时目录', ok: false, detail: String(err) }) }
      }
    }
    pass(path)
    name = '等结果'
    result.exitCode = SHIP_TO_EXIT.unknown
    const deadline = deps.now() + 300_000
    while (deps.now() < deadline) {
      await deps.sleep(Math.min(2000, deadline - deps.now()))
      const remaining = deadline - deps.now()
      if (remaining <= 0) break
      try {
        const done = remote.result(path, Math.min(15_000, remaining))
        if (done) {
          // 换包进程写下结论才会走到这里:暂存目录要么已经空了(包改名进去了,或留成了 .failed-<时间>),
          // 要么是那头拒绝换包后原样留下的整包。两种都清掉,不让被拒的包一份份攒在 /Applications 旁边。
          // 结果未知(超时)时不清:换包可能还在进行。
          if (staged) {
            try { remote.clean(staged) }
            catch (err) { steps.push({ name: '清暂存', ok: true, detail: `没清掉 ${staged.dir}:${String(err)}` }) }
          }
          return { ...result, ...done, steps: [...steps, ...done.steps] }
        }
      } catch { /* 连接中断时不能假定远端换包失败。 */ }
    }
    throw Error('五分钟未读到结果，换包状态未知，请用 --status 查询')
  } catch (err) {
    steps.push({ name, ok: false, detail: String(err) })
    return result
  }
}
