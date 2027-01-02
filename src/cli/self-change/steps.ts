/**
 * steps.ts —— 流水线的十二个步骤,每步一个 `(state, deps) => StepOutcome` 的函数。
 *
 * 步骤只做**一件事并说出结果**:过了就给 `next`,没过就给 `fail`(整条失败)或
 * `fixRound`(交回执行者重修)。轮数怎么算、失败怎么记、要不要停机,全在
 * run.ts 里 —— 三处修复轮共用一份计数与一份「回到 guard」的路径,散在三个
 * 步骤里迟早会走岔。
 *
 * 所有外界(git / bun / claude / daemon / CI / 部署 / 自检 / 文件系统 / 时间)都从
 * `PipelineDeps` 进来:整条流水线要能在没有网、没有 daemon、没有 claude 的机器上
 * 跑测试。
 *
 * 设计:docs/superpowers/specs/2026-09-18-self-change-pipeline-design.md §流程与闸门。
 */
import { join } from 'node:path'

import type { SelfChangeSettings } from '../../lib/agent-config'
import { formatTriage, relatedSources, stripAnsi, type TriageReport } from '../ci-triage'
import { CI_TRIAGE_EXIT } from '../ci-triage-run'
import { CI_LAND_EXIT } from '../ci-land'
import type { SelfDeployResult } from '../self-deploy'
import type { SelftestReport } from '../selftest'
import { fixPrompt, implementBrief, parseReviewVerdict, reviewPrompt, revertPrompt } from './brief'
import type { SelfChangeConfig } from './config'
import { writeSelfChangeConfigPatch } from './config'
import { identityArgs, type Git } from './git'
import { FORBIDDEN_EXCEPTIONS, FORBIDDEN_GLOBS, SELF_CHANGE_DEFAULTS, forbiddenPaths } from './policy'
import type { ImplementRunner, ReviewerChoice } from './runner'
import { providerDisplayName } from '../../domain/provider-display-names'
import type { DaemonClient } from './daemon-client'
import { prTitle, type Forge, type PrRef } from './forge'
import type { LessonRow } from './lessons'
import { DEFAULT_MAX_LOAD_PER_CPU, waitForQuietMachine, type MachineLoad } from '../self-ship'
import type { ReviewFinding, SelfChangeState, SelfChangeStep, StateStore } from './state'

export interface StepOutcome {
  ok: boolean
  next?: SelfChangeStep
  /** 整条流水线就此结束(失败码 / `declined` / `approval_timeout`)。 */
  fail?: string
  detail?: string
  /** 交回执行者重修(run.ts 负责计数、调 runner、跳回 guard)。 */
  fixRound?: FixKind
  fixPrompt?: string
}

export type FixKind = 'tests' | 'review' | 'ci'

export interface PipelineDeps {
  config: SelfChangeConfig
  state: StateStore
  git: Git
  runner: ImplementRunner
  /** 评审用谁(runner.ts chooseReviewer);不给 ⇒ 跟实现同一个 runner(只读)。 */
  // 懒取:挑人要跑一次 `codex login status`,建 deps 时就跑会让测试和不走评审的路径也起外部进程。
  reviewer?: () => { choice: ReviewerChoice; runner: ImplementRunner }
  daemon: DaemonClient
  /**
   * bun / npm。git 不走这里(有 git.ts)。
   *
   * 接线方(Task 7)**必须**用 `workbenchSubprocessEnv(process.env)` 造 env
   * (daemon 的凭据不能进测试 / 构建子进程),并且带 `windowsHide: true`。
   */
  exec: (cmd: string, args: string[], opts: { cwd: string; timeoutMs: number }) => Promise<{ code: number | null; stdout: string; stderr: string }>
  /** pushBranch:只认这条分支推送触发的那一轮(同一个提交上 PR 的绿灯不算)。 */
  ciTriage: (opts: { sha: string; branch: string; pushBranch?: string }) => Promise<{ report: TriageReport; exitCode: number }>
  /** 开 PR / 等 CI 合 / 关 PR(forge.ts)。 */
  forge: Forge
  recordDeployFailure?: (sha: string, stage: 'deploy' | 'selftest') => void
  lockDeployment?: () => { release(): void } | { busy: true }
  pendingDeployment?: () => string | null
  finishDeployment?: () => void
  deploy: (repoRoot: string) => Promise<SelfDeployResult>
  /** 收场时把这条运行的教训记下来(lessons.ts);不给 ⇒ 不记(测试缺省)。 */
  recordLessons?: (rows: LessonRow[]) => void
  /** 部署门的负载(self-ship.ts):1 分钟负载与核数。不给 ⇒ 不看负载(测试缺省)。 */
  machineLoad?: () => MachineLoad
  rollback: (repoRoot: string) => Promise<SelfDeployResult>
  selftest: () => Promise<{ workbench: SelftestReport; chat: SelftestReport }>
  fs: { exists(p: string): boolean; writeFile(p: string, s: string): void; mkdirp(p: string): void }
  now: () => number
  sleep: (ms: number) => Promise<void>
  log: (line: string) => void
  stateDir: string
  homeDir: string
  /** 停机 / fail_streak 写回 agent-config。缺省是真文件;测试塞假件。 */
  writeConfigPatch?: (patch: Partial<SelfChangeSettings>) => void
}

/** 部署前机器忙,最多等多久(一条自改没人盯,等一个小时比白白回滚强)。 */
const DEPLOY_LOAD_WAIT_MIN = 60

/** clone / fetch / push 的上限:首次 clone 这个仓库要几分钟。 */
const NETWORK_TIMEOUT_MS = 10 * 60_000
/** 失败输出交回执行者时留多少行。 */
const TAIL_LINES = 200
/** 拍板卡里 diffstat 留多少行。 */
const DIFFSTAT_LINES = 15
/** 拍板轮询间隔。 */
export const APPROVAL_POLL_MS = 20_000
/** 轮询总时长比 daemon 侧的超时多留的余量(卡片超时与本地轮询各算各的钟)。 */
const APPROVAL_GRACE_MS = 30_000
/** 评审会话的轮数上限(有预算封顶,这条只防打转)。 */
const REVIEW_MAX_TURNS = 100

/**
 * **中枢克隆**:只拿来 fetch 和管工作树,不在里面构建、不在里面 checkout 业务分支。
 *
 * 2026-09-21:以前这里就是干活的地方,所有自改共用一个目录 —— B 的 `repo` 步
 * (`checkout -B self/<id>` + `reset --hard`)会在 A 的树底下把文件换掉。
 */
export function hubPath(config: Pick<SelfChangeConfig, 'workdir'>): string {
  return join(config.workdir, 'repo')
}

/**
 * **一次运行一个工作树**:`<workdir>/runs/<id>`,从中枢克隆 `git worktree add` 出来。
 *
 * 路径由 id 推出来(不进 state):恢复一条老自改时不需要盘上记过这一格。
 */
export function runPath(config: Pick<SelfChangeConfig, 'workdir'>, id: string): string {
  return join(config.workdir, 'runs', id)
}

/** 机会性清理的年龄线:终局且超过这么久的运行,下一次自改顺手把它的工作树删掉。 */
export const WORKTREE_KEEP_MS = 24 * 60 * 60_000

function briefPath(config: SelfChangeConfig, id: string): string {
  return join(config.workdir, 'briefs', `${id}.md`)
}

export function writePatch(d: PipelineDeps, patch: Partial<SelfChangeSettings>): void {
  // agent-config.json 读不出来时 lib/json-file 拒写(3e,2026-10-22;以前会拿缺省值把整份配置覆盖掉)。自改流水线
  // 不能因此半路崩:记一行照实说哪一项没记上,接着走。停机标记没写上的话,下次不会自动停 —— 所以这行要说清楚。
  try {
    if (d.writeConfigPatch) d.writeConfigPatch(patch)
    else writeSelfChangeConfigPatch(d.stateDir, patch)
  } catch (err) {
    d.log(`⚠ 自改状态(${Object.keys(patch).join(' / ')})没能写进 agent-config.json:${err instanceof Error ? err.message : String(err)}`)
  }
}

/** 一条 git,失败就抛 —— 步骤用 `guardGit` 把它翻成 StepOutcome。 */
class GitFailed extends Error {
  constructor(readonly args: string[], readonly result: { code: number | null; stdout: string; stderr: string }) {
    super(`git ${args.join(' ')} → ${result.code}\n${result.stderr || result.stdout}`.trim())
  }
}

/**
 * 一条 git。**cwd 是必填的**:现在同一条流水线里有两个目录(中枢克隆和这一条
 * 运行自己的工作树),一个「忘了传就落到某个缺省目录」的口子迟早把 rebase 打到
 * 中枢上去。
 */
function git(d: PipelineDeps, cwd: string, args: string[], opts?: { timeoutMs?: number }): string {
  const r = d.git.run(args, { cwd, ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) })
  if (r.code !== 0) throw new GitFailed(args, r)
  return r.stdout
}

/** 尽力而为的一条 git(清理之类):失败只记一笔,不把整步判红。 */
function tryGit(d: PipelineDeps, cwd: string, args: string[], why: string): boolean {
  const r = d.git.run(args, { cwd })
  if (r.code !== 0) d.log(`[self-change] ${why}失败(不影响结果):git ${args.join(' ')} → ${r.code} ${(r.stderr || r.stdout).trim()}`)
  return r.code === 0
}

/** git 失败在这一步里是「这一步失败」,不是崩溃 —— 翻成一个带原文的 fail。 */
async function guardGit(fail: string, body: () => Promise<StepOutcome>): Promise<StepOutcome> {
  try {
    return await body()
  } catch (err) {
    if (err instanceof GitFailed) return { ok: false, fail, detail: err.message }
    throw err
  }
}

export function isDirty(d: PipelineDeps, cwd: string): boolean {
  return git(d, cwd, ['status', '--porcelain']).trim().length > 0
}

/**
 * 执行者忘了提交不算失败(它常常改完就交差)。这里替它提交,
 * 提交信息说清楚是谁提交的,人回头看 log 时不会以为是执行者干的。
 */
export function commitAll(d: PipelineDeps, cwd: string, message: string): void {
  git(d, cwd, ['add', '-A'])
  const identity = identityArgs(args => d.git.run(args, { cwd }))
  git(d, cwd, [...identity, 'commit', '-m', message])
}

/**
 * 报一句进展,并把原话记进 state 的 `notices`。
 * 事后追一条自改为什么这样收场时,人手里得有「当时到底告诉了主人什么」——
 * daemon 那边只有微信记录,state 文件才是这条流水线自己的账。
 */
export async function notify(s: SelfChangeState, d: PipelineDeps, text: string): Promise<void> {
  s.notices.push(text)
  await d.daemon.notice(text)
}

/**
 * 半步之内把 state 写回盘。
 *
 * run.ts 的存盘口径是「每一步前后各一次」,对跑得完的步骤够用;approval 这一步
 * **中间要停几小时等人**,而等的人恰恰要从盘上读 hash(`--approve` / `--list`)。
 */
export function saveNow(s: SelfChangeState, d: PipelineDeps): void {
  s.updatedAt = d.now()
  d.state.save(s)
}

function tail(text: string, lines: number): string {
  const all = stripAnsi(text).split('\n')
  return all.slice(Math.max(0, all.length - lines)).join('\n')
}

/** 注入件抛出来的东西(假件说谎、launchd 环境不对、磁盘满)翻成一行人话。 */
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function startOfDay(now: number): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

// ── intake ───────────────────────────────────────────────────────────────────

/**
 * 三道门:停机(上次部署 / 自检连续失败)、日配额、daemon 在不在。
 * 三个都算 blocked(退出码 2):不是这次改动的错,重试同样的需求没有意义。
 */
async function intake(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  if (d.config.haltedAt) {
    return { ok: false, fail: 'self_change_halted', detail: `${new Date(d.config.haltedAt).toISOString()} 起停机:${d.config.haltReason ?? '未记原因'}(wechat-cc self change --unhalt 解除)` }
  }
  // 自己这条已经被 run.ts 存过盘了,不能把自己算进配额里(否则实际上限少一条)。
  const today = d.state.list().filter(x => x.startedAt >= startOfDay(d.now()) && x.id !== s.id).length
  if (today >= d.config.maxPerDay) {
    return { ok: false, fail: 'self_change_quota', detail: `今天已经跑了 ${today} 条(上限 ${d.config.maxPerDay})` }
  }
  if (!(await d.daemon.health())) {
    return { ok: false, fail: 'daemon_not_running', detail: 'daemon 没起(或 api-info 读不到):没法把进展和拍板卡发给主人' }
  }
  await notify(s, d, `自改 #${s.id} 开始:${s.request.slice(0, 80)}`)
  return { ok: true, next: 'repo' }
}

// ── repo ─────────────────────────────────────────────────────────────────────

/**
 * 能扫的两种结局。**门不是「收场了没」,是「这条运行还有没有人可能接着跑」。**
 *
 * `done`(装上去了)和 `declined`(主人回了 n)是**不可恢复的终局** —— 没有任何
 * 命令会再回到那棵树。别的失败码都不是:`approval_timeout` / `ci_unavailable` /
 * `merge_conflict` / `tests_exhausted` … 文档明说 `--resume` 能接着跑
 * (docs/maintainer/self-change.md 五道闸门、run.ts 的失败通知)。而 `--resume`
 * 是从 `state.step` 起步的,只有 `deploy` 会重开工作树 —— 停在 `approval` 的那条
 * 树要是被扫了,`--resume` 的第一条 git 就在一个不存在的 cwd 里 spawn,得到的是
 * 一句 ENOENT;`refs/heads/self/<id>` 还在中枢里,但没有一条命令能把那轮花过钱的
 * 实现接回来(走 `repo` 步会重开分支,等于把它扔掉)。
 *
 * 代价是这些树会留在盘上,这是**有意的取舍**:宁可占着盘,也不能把一轮已经
 * 付过钱的实现扫掉。回收它们走显式的那条路:主人 `self change --abandon <id>`
 * (abandon.ts)把这条记成 `abandoned` 并当场删树 —— 那是第三种不可恢复的终局,
 * 当场删失败的话,这里一天后顺手补删。
 */
const SWEEPABLE_RESULTS: readonly string[] = ['done', 'declined', 'abandoned']

/**
 * 顺手把老工作树扫掉。
 *
 * 先 `worktree prune`(目录被人手工删了、机器崩过 —— 元数据还留在中枢里),
 * 再把**不可恢复的终局**(见 `SWEEPABLE_RESULTS`)里超过 24 小时的那几条运行的
 * 工作树连目录一起删掉。
 *
 * 全程尽力而为:清理失败绝不该把一条新自改判红。
 */
function sweepWorktrees(s: SelfChangeState, d: PipelineDeps, hub: string): void {
  tryGit(d, hub, ['worktree', 'prune'], '清理失效工作树')
  let rows: SelfChangeState[]
  try { rows = d.state.list() } catch { return }
  const cutoff = d.now() - WORKTREE_KEEP_MS
  for (const old of rows) {
    if (old.id === s.id || !SWEEPABLE_RESULTS.includes(old.result ?? '') || old.updatedAt > cutoff) continue
    const dir = runPath(d.config, old.id)
    if (!d.fs.exists(dir)) continue
    tryGit(d, hub, ['worktree', 'remove', '--force', dir], `清理 #${old.id} 的工作树`)
  }
}

/**
 * 中枢克隆 fetch 一遍,然后给**这一条运行**开一个自己的工作树。
 *
 * 不再 `reset --hard` / `clean -fd`:同一个 id 重跑(`--resume` 到这一步)是把
 * 旧工作树整棵删掉重开,丢掉的永远只是这一条自己的东西 —— 这是流水线自己的
 * 目录,没有人类改动可丢。
 *
 * `bun install --frozen-lockfile` 在新工作树里实测 306 毫秒(bun 自己的缓存
 * 就是 CoW 链接),所以不拷 `node_modules`。
 */
async function repo(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  return await guardGit('repo_failed', async () => {
    const workdir = d.config.workdir
    const hub = hubPath(d.config)
    const tree = runPath(d.config, s.id)
    d.fs.mkdirp(workdir)
    if (!d.fs.exists(hub)) {
      git(d, workdir, ['clone', d.config.repoUrl, 'repo'], { timeoutMs: NETWORK_TIMEOUT_MS })
    } else {
      git(d, hub, ['fetch', 'origin', '--prune'], { timeoutMs: NETWORK_TIMEOUT_MS })
    }

    sweepWorktrees(s, d, hub)

    // 同一个 id 重跑 `repo`(`--resume` 到这一步):旧工作树要先让路,否则
    // `worktree add` 会因为「目录已存在」直接失败。
    if (d.fs.exists(tree)) tryGit(d, hub, ['worktree', 'remove', '--force', tree], `清掉 #${s.id} 上一次的工作树`)
    // 分支用 `-B` 而不是「无条件 `branch -D` 再 `-b`」:新 id 的分支本来就不存在,
    // 那条 `branch -D` 每轮都要失败一次、每轮都打一行「失败(不影响结果)」——
    // 一条部署自己 daemon 的流水线不该把读日志的人训练成忽略失败行。`-B` 语义相同
    // (同名分支照样丢掉重开),而且分支被**别的工作树**检出时它照样拒绝。
    git(d, hub, ['worktree', 'add', '-B', s.branch, tree, `origin/${d.config.branch}`])
    s.baseSha = git(d, hub, ['rev-parse', `origin/${d.config.branch}`]).trim()

    const install = await d.exec('bun', ['install', '--frozen-lockfile'], { cwd: tree, timeoutMs: SELF_CHANGE_DEFAULTS.tests_timeout_ms })
    if (install.code !== 0) {
      return { ok: false, fail: 'repo_failed', detail: `bun install --frozen-lockfile → ${install.code}\n${tail(install.stderr || install.stdout, 40)}` }
    }

    d.fs.mkdirp(join(workdir, 'briefs'))
    d.fs.writeFile(briefPath(d.config, s.id), implementBrief({ id: s.id, branch: s.branch, forbidden: FORBIDDEN_GLOBS, exceptions: FORBIDDEN_EXCEPTIONS }))
    return { ok: true, next: 'implement' }
  })
}

// ── implement ────────────────────────────────────────────────────────────────

/** 拍板卡里「执行者说」那一节最多留多少字(留尾巴 —— 收尾那段话在最后)。 */
export const SUMMARY_MAX_CHARS = 1500

/** 执行者(或修复轮)最后那段话,截尾巴。空话不覆盖上一轮的。 */
export function summaryOf(text: string): string {
  const trimmed = text.trim()
  return trimmed.slice(-SUMMARY_MAX_CHARS)
}

async function implement(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  const dir = runPath(d.config, s.id)
  const res = await d.runner.run({
    cwd: dir,
    prompt: s.request,
    systemPromptFile: briefPath(d.config, s.id),
    budgetUsd: d.config.implementBudgetUsd,
    maxTurns: d.config.maxTurns,
  })
  if (res.sessionId) s.implement.sessionId = res.sessionId
  s.implement.costUsd += res.costUsd
  s.implement.turns += res.turns
  // 执行者最后那段话要原样进拍板卡 —— brief 里就是这么向它承诺的,
  // 主人拿着一份 diffstat 是拍不了板的。
  const summary = summaryOf(res.text)
  if (summary) s.implement.summary = summary
  if (res.stderrTail.length) s.stderrTail = res.stderrTail
  if (!res.ok) return { ok: false, fail: 'implement_failed', detail: `${res.error ?? 'unknown'}${res.timedOut ? '(被超时杀掉)' : ''}\n${res.text.slice(-1000)}` }

  return await guardGit('implement_failed', async () => {
    // 执行者忘了提交不算失败。
    if (isDirty(d, dir)) commitAll(d, dir, `自改 #${s.id}:执行者未提交的改动`)
    const count = Number(git(d, dir, ['rev-list', '--count', `origin/${d.config.branch}..HEAD`]).trim())
    if (!Number.isFinite(count) || count === 0) {
      return { ok: false, fail: 'no_changes', detail: `执行者一个提交都没留下。它最后说:\n${res.text.slice(-1000)}` }
    }
    return { ok: true, next: 'guard' }
  })
}

// ── guard ────────────────────────────────────────────────────────────────────

/** 禁改清单闸门。命中一个就整条失败 —— 这是护栏,不进修复轮。 */
async function guard(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  return await guardGit('guard_failed', async () => {
    const changed = git(d, runPath(d.config, s.id), ['diff', '--name-only', `origin/${d.config.branch}...HEAD`])
      .split('\n').map(x => x.trim()).filter(Boolean)
    const hits = forbiddenPaths(changed)
    if (hits.length) {
      return { ok: false, fail: 'forbidden_paths', detail: `改动碰了禁改清单:\n${hits.map(p => `- ${p}`).join('\n')}` }
    }
    return { ok: true, next: 'tests' }
  })
}

// ── tests ────────────────────────────────────────────────────────────────────

/**
 * `vitest` 为真:这条命令红了而一条 FAIL 行都没有,才可能是「整套被超时 / OOM
 * 杀掉」那种抖动。`typecheck` / `depcheck` 的红永远是确定性的 —— 它们没有 FAIL
 * 行不是因为抖动,是因为它们压根不长那个样子,重跑一次只是白等。
 */
const TEST_COMMANDS: ReadonlyArray<{ cmd: string; args: string[]; vitest?: true }> = [
  { cmd: 'bun', args: ['run', 'typecheck'] },
  { cmd: 'bun', args: ['run', 'depcheck'] },
  { cmd: 'bun', args: ['run', 'test'], vitest: true },
  { cmd: 'npm', args: ['run', 'test:node', '--', '--reporter=dot'], vitest: true },
]

/** 失败输出里认得出的 `FAIL <某个>.test.ts`(先去 ANSI)。 */
const FAIL_FILE_RE = /^\s*FAIL\s+(\S+\.test\.ts)\b/

/** 一段测试输出里红了哪几个测试文件(去重,保持出现顺序)。 */
export function failingTestFiles(output: string): string[] {
  const seen = new Set<string>()
  for (const line of stripAnsi(output).split('\n')) {
    const m = FAIL_FILE_RE.exec(line)
    if (m) seen.add(m[1]!)
  }
  return [...seen]
}

/** 这一轮执行者改了哪些文件。git 问不出来就是 `null`(当「不知道」,不敢判抖动)。 */
function changedFiles(d: PipelineDeps, cwd: string): string[] | null {
  try {
    return git(d, cwd, ['diff', '--name-only', `origin/${d.config.branch}...HEAD`])
      .split('\n').map(x => x.trim()).filter(Boolean)
  } catch {
    return null
  }
}

/**
 * 这次红,是不是这轮改动自己造成的。
 *
 * 判「无关」要两个条件都成立:解析得出失败文件,且没有一个文件与这轮改动沾边
 * (`relatedSources`:`x.test.ts` 也算 `x.ts` 的红)。
 *
 * 一条 FAIL 都解析不出来时分两种:**vitest 那两条**当「无关」(整套被超时 / OOM
 * 杀掉就是这个样子,输出里没有任何指向这次改动的证据);`typecheck` / `depcheck`
 * 当「有关」—— 它们的红是确定性的,没有 FAIL 行只是因为它们不长那个样子。
 *
 * 改动文件列表问不出来 ⇒ 当有关(宁可白走一轮修复轮,也不要把真红当抖动重跑)。
 */
function redLooksRelated(changed: string[] | null, output: string, isVitest: boolean): boolean {
  if (changed === null) return true
  const failing = failingTestFiles(output)
  if (!failing.length) return !isVitest
  const changedSet = new Set(changed)
  return failing.some(f => relatedSources(f).some(src => changedSet.has(src)))
}

/**
 * 四条依次跑,第一条红就停(后面那几条在同一个坏状态上跑没有信息量)。
 *
 * 红了不立刻进修复轮:先看红的是哪几个测试文件。一个都跟这轮改动不沾边
 * (或者压根没有 FAIL 行 —— 满载机器上整套超时就是这个样子)⇒ **原样重跑一次**。
 * 重跑绿了就是抖动,记一笔接着往下走;重跑还红,或者红的文件本来就跟改动有关,
 * 才照旧交回执行者。
 *
 * 2026-09-18 真机(f65f4c09):一条「只改这一个文件」的文档改动,整套测试被机器
 * 负载拖超时红了一次,修复轮花 $10 让执行者改了 10 个无关文件(还把 vitest 超时
 * 从 5s 放宽到 20s)。抖动不该由执行者来「修」。
 */
async function tests(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  const dir = runPath(d.config, s.id)
  const opts = { cwd: dir, timeoutMs: SELF_CHANGE_DEFAULTS.tests_timeout_ms }
  let changed: string[] | null | undefined
  for (const { cmd, args, vitest } of TEST_COMMANDS) {
    const line = `${cmd} ${args.join(' ')}`
    d.log(`[self-change] ${line}`)
    let out = await d.exec(cmd, args, opts)
    if (out.code === 0) continue

    // 只问一次 git:四条命令共用同一份改动文件列表。
    if (changed === undefined) changed = changedFiles(d, dir)
    if (!redLooksRelated(changed, `${out.stdout}\n${out.stderr}`, vitest === true)) {
      d.log(`[self-change] ${line} 红了,但失败文件与本次改动无关 —— 原样重跑一次`)
      const again = await d.exec(cmd, args, opts)
      if (again.code === 0) {
        // state 上有 tests 这一格是 v1.1b 才加的:`--resume` 一条老存盘时它是 undefined。
        if (!s.tests) s.tests = { flakes: [] }
        s.tests.flakes.push(line)
        d.log(`[self-change] tests: ${line} 第一次红是抖动(失败文件与本次改动无关),重跑绿了`)
        continue
      }
      out = again
    }

    const detail = `$ ${line}\n退出码 ${out.code}\n${tail(`${out.stdout}\n${out.stderr}`, TAIL_LINES)}`
    return { ok: false, fixRound: 'tests', fixPrompt: fixPrompt('tests', detail), detail }
  }
  return { ok: true, next: 'review' }
}

// ── review ───────────────────────────────────────────────────────────────────

function formatFindings(findings: readonly ReviewFinding[]): string {
  return findings.map(f => {
    const where = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : ''
    return `- [${f.severity}]${where} ${f.summary}`
  }).join('\n')
}

const SCOPE_PREFIX = 'scope:'

function isScopeFinding(f: ReviewFinding): boolean {
  return f.summary.trim().startsWith(SCOPE_PREFIX)
}

/**
 * 评审判的「越界」意见指的是哪几个文件。
 *
 * `file` 优先(评审的输出契约要求带上);没带就从 `scope:<file> …` 的 summary 里
 * 取第一个词 —— 那一格常常是「scope:与需求无关」这样一句话,取出来的「文件名」
 * 压根不是文件。所以最后一定要和**执行者真的改过的文件**求交集:
 *
 *  · 评审瞎编一个路径(或者那句话的第一个词),`git checkout <base> -- <它>`
 *    会直接失败,一轮预算白烧在一条跑不通的命令上;
 *  · 交集空了就当没有越界意见,退回普通的修复提示词。没有文件列表的
 *    `git checkout -- ` 会把整棵树还原掉。
 *
 * `changed === null`(git 问不出来)⇒ 一个都不敢还原,同样退回普通修复轮。
 */
function scopedFiles(findings: readonly ReviewFinding[], changed: string[] | null): string[] {
  if (changed === null) return []
  const changedSet = new Set(changed)
  const out = new Set<string>()
  for (const f of findings) {
    if (!isScopeFinding(f)) continue
    const summary = f.summary.trim()
    const file = f.file?.trim() || summary.slice(SCOPE_PREFIX.length).trim().split(/\s/)[0] || ''
    if (file && changedSet.has(file)) out.add(file)
  }
  return [...out]
}

/**
 * 独立评审:新会话、只读。
 *
 * 只读是用 `--disallowedTools` 挡的,而那是**执行者自己的**闸门 —— 所以评审完
 * 还要自己验一遍:工作树脏了 / HEAD 动了,就还原,并把这次评审直接按 changes 算。
 * 一个「评审」能改代码,后面三道闸门看到的就不是被评审的那份东西了。
 */
async function review(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  const dir = runPath(d.config, s.id)
  const baseRef = `origin/${d.config.branch}`
  let headBefore: string
  try {
    headBefore = git(d, dir, ['rev-parse', 'HEAD']).trim()
  } catch (err) {
    if (err instanceof GitFailed) return { ok: false, fail: 'review_failed', detail: err.message }
    throw err
  }

  const reviewer = d.reviewer?.()
  const reviewRunner = reviewer?.runner ?? d.runner
  if (reviewer) { s.review.by = reviewer.choice.id; s.review.why = reviewer.choice.why }
  const res = await reviewRunner.run({
    cwd: dir,
    prompt: reviewPrompt({ request: s.request, branch: s.branch, baseRef }),
    budgetUsd: d.config.reviewBudgetUsd,
    maxTurns: REVIEW_MAX_TURNS,
    readOnly: true,
  })
  if (res.sessionId) s.review.sessionId = res.sessionId
  s.review.costUsd += res.costUsd
  if (!res.ok) return { ok: false, fail: 'review_failed', detail: `${res.error ?? 'unknown'}${res.timedOut ? '(被超时杀掉)' : ''}\n${res.text.slice(-1000)}` }

  return await guardGit('review_failed', async () => {
    const tampered = isDirty(d, dir) || git(d, dir, ['rev-parse', 'HEAD']).trim() !== headBefore
    if (tampered) {
      // 必须是 `reset --hard`:`checkout -- .` 只把**索引**刷回工作树,评审要是
      // `git add` 过(改了又暂存、没提交),这一手会把它的改动原封不动留下,
      // 接着强制的 review 修复轮里 commitAll 就把评审的手笔提交进去了。
      git(d, dir, ['reset', '--hard', headBefore])
      git(d, dir, ['clean', '-fd'])
    }

    const parsed = parseReviewVerdict(res.text)
    const findings = tampered
      ? [{ severity: 'important' as const, summary: '评审会话改了工作树,已还原' }, ...parsed.findings]
      : parsed.findings
    s.review.verdict = tampered ? 'changes' : parsed.verdict
    s.review.findings = findings

    const blocking = findings.filter(f => f.severity === 'critical' || f.severity === 'important')
    if (blocking.length) {
      const detail = formatFindings(blocking)
      // 越界(`scope:`)的那几条要的是**还原**,不是接着在那些文件上改。但一条越界
      // 意见不能把同一轮里别的 critical / important 吞掉 —— 那些仍然要修,
      // 所以 revertPrompt 里还原和修各占一节。
      const scopeFiles = scopedFiles(blocking, changedFiles(d, dir))
      const prompt = scopeFiles.length
        ? revertPrompt({
            baseRef,
            files: scopeFiles,
            scopeDetail: formatFindings(blocking.filter(isScopeFinding)),
            restDetail: formatFindings(blocking.filter(f => !isScopeFinding(f))),
          })
        : fixPrompt('review', detail)
      return { ok: false, fixRound: 'review', fixPrompt: prompt, detail }
    }
    // 判了 `changes` 却一条 critical / important 都列不出来:这不是「只剩 minor 可以放行」,
    // 是评审自己没说清楚。回一轮修复(计数照算,所以最多两轮就到头),
    // 比拿着一句「要改」直接合进 dev 强。
    if (s.review.verdict === 'changes') {
      const minors = findings.filter(f => f.severity === 'minor')
      const detail = minors.length
        ? `评审判了 changes,但没有列出 critical / important。它列出来的是:\n${formatFindings(minors)}`
        : '评审判了 changes,但一条意见都没列出来。请自己复查一遍改动:哪里可能让它这么判?'
      return { ok: false, fixRound: 'review', fixPrompt: fixPrompt('review', detail), detail }
    }
    return { ok: true, next: 'ci' }
  })
}

// ── ci ───────────────────────────────────────────────────────────────────────

/** 这条运行进 dev 的 PR:存盘里有就用,没有就开(或者认回上一次开过、还没记下的那个)。 */
async function ensurePr(s: SelfChangeState, d: PipelineDeps, dir: string): Promise<PrRef> {
  if (s.pr) return s.pr
  s.pr = await d.forge.ensurePr({
    cwd: dir,
    branch: s.branch,
    base: d.config.branch,
    title: prTitle(s.id, s.request),
    body: [`需求:${s.request}`, '', '由 `wechat-cc self change` 开。主人拍板放行之后由 `ci land` squash 合进去;拍板之前别手动合。'].join('\n'),
  })
  return s.pr
}

/**
 * 推上去、开进 dev 的 PR,让真 CI 跑(CI 只认 PR 这一份,`self/**` 的推送不再单跑)。
 * 强推是安全的:`self/<id>` 是这条流水线私有的分支,修复轮之后本地 HEAD 会和远端分叉。
 */
async function ci(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  return await guardGit('push_failed', async () => {
    const dir = runPath(d.config, s.id)
    git(d, dir, ['push', '-u', '--force', 'origin', s.branch], { timeoutMs: NETWORK_TIMEOUT_MS })
    const sha = git(d, dir, ['rev-parse', 'HEAD']).trim()
    try {
      await ensurePr(s, d, dir)
    } catch (err) {
      // 开不了 PR 就没有 CI(push 不再触发),跟「看不到 CI 结果」是同一回事:人去看,不交给执行者修。
      return { ok: false, fail: 'ci_unavailable', detail: `分支 ${s.branch} 推上去了,但开不了进 ${d.config.branch} 的 PR(没有 PR 就没有 CI):${errText(err)}` }
    }
    const { report, exitCode } = await d.ciTriage({ sha, branch: s.branch })
    s.ci = { runId: report.runId, url: report.url, verdict: report.verdict, sha }
    if (report.verdict === 'green') return { ok: true, next: 'approval' }
    // 退 2 是「没看到 CI 结果」(压根没有运行、等超时、gh 没登录 / 出错),
    // 不是「改动有问题」。交给执行者修等于白烧一轮预算 —— 这条得人去看。
    if (exitCode === CI_TRIAGE_EXIT.noRun) {
      return {
        ok: false,
        fail: 'ci_unavailable',
        detail: `看不到 CI 结果(ci triage 退 ${exitCode}:没有运行 / 等超时 / gh 出错)。分支 ${s.branch} 已经推上去了,人可以自己去看:\n${formatTriage(report)}`,
      }
    }
    const detail = formatTriage(report)
    return { ok: false, fixRound: 'ci', fixPrompt: fixPrompt('ci', detail), detail }
  })
}

// ── approval ─────────────────────────────────────────────────────────────────

/** 抖动重跑过的命令,拍板卡 / 收尾报告里一行。没抖过就没这一行。 */
function flakeLine(s: SelfChangeState): string[] {
  const flakes = s.tests?.flakes ?? []
  return flakes.length ? [`测试抖动重跑:${flakes.join('、')}`] : []
}

function approvalCard(s: SelfChangeState, d: PipelineDeps, diffstat: string): string {
  const minors = s.review.findings.filter(f => f.severity === 'minor')
  const cost = s.implement.costUsd + s.review.costUsd
  return [
    `自改 #${s.id} 请拍板`,
    '',
    `需求:${s.request}`,
    `分支:${s.branch} → ${d.config.branch}`,
    '',
    // brief 里向执行者承诺过「最后那段话会原样进主人的拍板卡」——
    // 主人看 diffstat 看不出为什么这么改,这一节才是他拍板的依据。
    '执行者说:',
    s.implement.summary || '(它什么都没说)',
    '',
    '改动:',
    diffstat,
    '',
    '测试:typecheck / depcheck / bun test / node test 四条全绿',
    // 「全绿」是最后的口径,但中间抖过一次的话,主人有权在拍板前知道。
    ...flakeLine(s),
    `评审${s.review.by ? `(${providerDisplayName(s.review.by)})` : ''}:${s.review.verdict ?? 'unknown'}${minors.length ? `,残余 minor:\n${formatFindings(minors)}` : '(没有残余意见)'}`,
    `CI:${s.ci.url ?? '(没有链接)'}`,
    ...(s.pr ? [`PR:${s.pr.url}`] : []),
    `费用:$${cost.toFixed(2)}(实现 $${s.implement.costUsd.toFixed(2)} + 评审 $${s.review.costUsd.toFixed(2)})`,
  ].join('\n')
}

/**
 * 卡片没进微信时把别的拍板口说给人听。
 *
 * 2026-09-18 真机:实现 / 测试 / 评审 / CI 全绿之后,拍板卡撞上
 * `ilink/sendmessage errcode=-2: prepare failed`,整条流水线白等到
 * approval_timeout。daemon 现在**不会**因为发不出去就把条目删掉,所以人还有
 * 两条路;问题只剩「他不知道」。notify 自己多半也送不出去(同一条外发链路),
 * 那就让它失败 —— `log` 这一条在终端里是看得见的,而终端正是另一个拍板口。
 */
async function announceUndelivered(s: SelfChangeState, d: PipelineDeps, delivered: boolean): Promise<void> {
  if (delivered) return
  const line = `微信卡没送到(外发不通);桌面权限卡或终端 wechat-cc self change --approve ${s.id} 都能拍板`
  d.log(line)
  await notify(s, d, line)
}

/**
 * 发拍板卡,然后在进程里等。
 *
 * 为什么是轮询而不是一条长连接吊着:中间可能 `self deploy` 换掉 daemon,
 * 任何长连接都会断;轮询每次重读 api-info,换了端口也接得上(见 daemon-client)。
 */
async function approval(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  let diffstat: string
  try {
    diffstat = git(d, runPath(d.config, s.id), ['diff', '--stat', `origin/${d.config.branch}...HEAD`])
      .split('\n').slice(0, DIFFSTAT_LINES).join('\n').trimEnd()
  } catch (err) {
    if (err instanceof GitFailed) return { ok: false, fail: 'approval_failed', detail: err.message }
    throw err
  }

  const prompt = approvalCard(s, d, diffstat)
  const asked = await d.daemon.ask(prompt, d.config.approvalTimeoutMs)
  if (!asked) return { ok: false, fail: 'owner_chat_unknown', detail: '拍板卡没发出去(daemon 不知道主人是谁,或者没起)' }
  s.approval.hash = asked.hash
  s.approval.code = asked.code
  s.approval.delivered = asked.delivered
  s.approval.askedAt = d.now()
  // **立刻落盘**:run.ts 的存盘是「每一步前后各一次」,而这一步一等就是几小时。
  // 2026-09-18 真机:hash 只在内存里,盘上还是上一轮的 approval_timeout 和旧
  // hash,`--approve` 的三道门(result===null / step==='approval' / hash 在)
  // 一道都过不了 —— 等于第二条拍板口是个哑弹。
  saveNow(s, d)
  await announceUndelivered(s, d, asked.delivered)

  const deadline = d.now() + d.config.approvalTimeoutMs + APPROVAL_GRACE_MS
  let polledAgain = false
  let reAsked = false
  for (;;) {
    const decision = await d.daemon.decision(s.approval.hash)
    s.approval.decision = decision
    if (decision === 'allow') return { ok: true, next: 'merge' }
    if (decision === 'deny') {
      // 分支留着给人看,PR 关掉:整合者的列表里不该躺着一条主人已经说了不要的。
      if (s.pr) await d.forge.close({ cwd: runPath(d.config, s.id), pr: s.pr.number, comment: `主人回了 n,自改 #${s.id} 不合。分支 ${s.branch} 留着。` })
      return { ok: false, fail: 'declined', detail: '主人回了 n' }
    }
    if (decision === 'timeout' || decision === 'undelivered') {
      return { ok: false, fail: 'approval_timeout', detail: `daemon 侧报 ${decision}` }
    }
    if (decision === 'unknown') {
      // unknown 有两种:daemon 正在重启(这一次够不着,下一轮就好了)和
      // daemon 真把 PendingPermissions 丢了(卡没了)。先多等一轮问第二次 ——
      // 部署那一步本来就会把 daemon 换掉,一次 unknown 就重发卡等于主人平白多收一张。
      // 第二次还 unknown 才当卡丢了,重发一次;再丢就别缠着他了。
      if (!polledAgain) {
        polledAgain = true
      } else if (!reAsked) {
        reAsked = true
        const again = await d.daemon.ask(prompt, Math.max(0, deadline - d.now()))
        if (!again) return { ok: false, fail: 'approval_timeout', detail: '拍板卡丢了,重发也没发出去' }
        s.approval.hash = again.hash
        s.approval.code = again.code
        s.approval.delivered = again.delivered
        s.approval.askedAt = d.now()
        // 重发卡换了 hash:盘上那个旧的已经没人认了,`--approve` 会拍空。
        saveNow(s, d)
        await announceUndelivered(s, d, again.delivered)
      } else {
        return { ok: false, fail: 'approval_timeout', detail: '拍板卡两次都丢了(daemon 在重启?)' }
      }
    }
    if (d.now() >= deadline) return { ok: false, fail: 'approval_timeout', detail: `等了 ${Math.round((d.now() - (s.approval.askedAt ?? d.now())) / 60000)} 分钟没等到拍板` }
    await d.sleep(APPROVAL_POLL_MS)
  }
}

// ── merge ────────────────────────────────────────────────────────────────────

/**
 * 交给 `ci land` 合那个 PR(squash),再把工作树放到合进去的那条提交上,deploy 的断言照旧认 `merge.sha`。
 *
 * 以前是 rebase + 不带 `--force` 的快进推 dev:一条改动在 GitHub 上没有记录,dev 上是执行者的一串零碎提交。
 * 现在跟人走同一条路(设计稿 2026-10-23-cc-runs-development §6 第 3 步)。dev 在这中间前进了(2027-01-02 起没有
 * 合并队列、大家直推):land 把最新的 dev 合进分支、重等一轮 CI 再合,不用主人重新拍板;冲突就停(⇒ merge_conflict,
 * 分支和 PR 都留着)。万一合的那一瞬间 dev 又动了、合入的树跟 CI 跑过的不一样:记 `rebased`,deploy 那一步等推 dev 那一轮 CI 绿了才动手。
 *
 * ci land 要在 detached、干净的树里跑(它是给整合者写的,会 checkout / rebase;单层 PR 其实不会)。
 */
async function merge(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  return await guardGit('merge_failed', async () => {
    const dir = runPath(d.config, s.id)
    let pr: PrRef
    try {
      // 老存盘(这一版之前停在 approval 的那条)没有 PR:现在补开,ci land 会等它的 CI。
      pr = await ensurePr(s, d, dir)
    } catch (err) {
      return { ok: false, fail: 'merge_failed', detail: `开不了进 ${d.config.branch} 的 PR:${errText(err)}` }
    }
    git(d, dir, ['checkout', '-q', '--detach'])
    const landed = await d.forge.land({ cwd: dir, pr: pr.number, base: d.config.branch, branch: s.branch, approved: s.ci.sha })
    if (landed.exitCode !== CI_LAND_EXIT.landed) {
      // 合不进去(冲突)、dev / head 被人动过 ⇒ 远端和这条改动对不齐,要重来一轮;别的(CI 红了、超时、gh 出错)⇒ 人看。
      const conflict = landed.exitCode === CI_LAND_EXIT.conflict || landed.exitCode === CI_LAND_EXIT.moved
      return { ok: false, fail: conflict ? 'merge_conflict' : 'merge_failed', detail: `PR #${pr.number} 没合进去(ci land 退 ${landed.exitCode};分支和 PR 都留着):${landed.message}` }
    }

    // 树放到合进去的那条上,merge.sha 读的是树自己的 HEAD —— deploy 断言的就是这两者一致。
    // 放到**这个 PR 的合入提交**上(队列同批、或者别人紧跟着直推,顶端都可能不是这一个),先核它确实在 base 上。
    git(d, dir, ['fetch', 'origin', d.config.branch], { timeoutMs: NETWORK_TIMEOUT_MS })
    if (!landed.mergeSha) {
      return { ok: false, fail: 'merge_failed', detail: `PR #${pr.number} 合进 ${d.config.branch} 了,但拿不到它的合入提交(顶端可能是别人的):不部署;wechat-cc self change --resume ${s.id} 接着来` }
    }
    // 核不到(不在 base 上、git 出错)⇒ 停下来不部署:代码已经在 base 上了,但部署哪一条不能猜(#1119 复审)。
    if (d.git.run(['merge-base', '--is-ancestor', landed.mergeSha, `origin/${d.config.branch}`], { cwd: dir }).code !== 0) {
      return { ok: false, fail: 'merge_failed', detail: `PR #${pr.number} 已合进 ${d.config.branch},但核不到合入提交 ${landed.mergeSha.slice(0, 8)} 在 origin/${d.config.branch} 上:不部署,人看一眼` }
    }
    git(d, dir, ['checkout', '-q', '--detach', landed.mergeSha])
    const head = git(d, dir, ['rev-parse', 'HEAD']).trim()
    s.merge.sha = head
    // 合之前同步过 base ⇒ CI 真跑过的是同步后的那条,不是拍板前的那条。
    const tested = landed.testedHead ?? s.ci.sha
    const synced = !!s.ci.sha && tested !== s.ci.sha
    // 合入的树和 CI 跑的树一样吗?不一样 = 合的那一瞬间 dev 上又多了别人的提交(或者上一次停在合完之后,接着来的)。
    // 经合并队列合的:合进去的组合就是队列那一轮测过的,不算「合入的树 CI 没跑过」。
    s.merge.rebased = !landed.viaQueue && !!tested && d.git.run(['diff', '--quiet', tested, head], { cwd: dir }).code !== 0
    // dev 多出来的提交可能改过依赖。
    const install = await d.exec('bun', ['install', '--frozen-lockfile'], { cwd: dir, timeoutMs: SELF_CHANGE_DEFAULTS.tests_timeout_ms })
    if (install.code !== 0) d.log(`[self-change] 合入后 bun install 失败(构建会再报):${tail(install.stderr || install.stdout, 5)}`)

    // 删远端分支失败只记一笔:代码已经在 dev 上了,一个残留分支不值得把整条判失败。
    // 带租约:合完以后别人又往这条分支推了东西,就留着不删。
    const mergedHead = landed.mergedHead ?? tested
    const lease = mergedHead ? [`--force-with-lease=refs/heads/${s.branch}:${mergedHead}`] : []
    const del = d.git.run(['push', ...lease, 'origin', '--delete', s.branch], { cwd: dir, timeoutMs: NETWORK_TIMEOUT_MS })
    if (del.code !== 0) d.log(`[self-change] 删远端分支 ${s.branch} 失败(不影响结果):${del.stderr.trim()}`)

    await notify(s, d, `自改 #${s.id} 已合入 ${d.config.branch}(PR #${pr.number},${s.merge.sha.slice(0, 8)})${synced ? `;等拍板时 ${d.config.branch} 动过,已同步并重跑 CI` : ''}${s.noDeploy ? ',按 --no-deploy 不部署' : ',开始部署'}`)
    return { ok: true, next: s.noDeploy ? 'report' : 'deploy' }
  })
}

// ── deploy ───────────────────────────────────────────────────────────────────

function bumpFailStreak(d: PipelineDeps): void {
  d.config.failStreak += 1
  writePatch(d, { fail_streak: d.config.failStreak })
}

/**
 * 部署之前先确认:**这条运行自己的工作树**里躺着的正是批准并合入的那条提交。
 *
 * 2026-09-21:这里以前是一整套「把共用克隆钉回批准的提交」——`fetch` +
 * `merge-base --is-ancestor` + `checkout` + `reset --hard` + `clean -fd` + 再验
 * 一遍。那是给「所有自改共用一个目录」打的补丁(审查 #4:A 批准合入了但部署
 * 失败,之后 B 在这个目录里被闸门拦下,`--resume A` 构建的是 B)。现在一次运行
 * 一个工作树,没有别人能动它 —— 补丁整条删掉,只剩一条便宜的断言。
 *
 * 断言对不上就 `deploy_tree_mismatch`:不猜、不洗、不硬拉,交给人看一眼。
 * 记不得批准的是哪条(`merge.sha` 为空)也算对不上。
 *
 * 工作树整个不在了(人手工删过 / 顺手清理过 / `--resume` 一条很老的运行)⇒
 * 按 `merge.sha` 重开一个 detached 的再断言。重开不成也是「说不清要装什么」。
 */
async function ensureRunTree(s: SelfChangeState, d: PipelineDeps, tree: string): Promise<StepOutcome | null> {
  const approved = s.merge.sha
  const mismatch = (why: string): StepOutcome => ({ ok: false, fail: 'deploy_tree_mismatch', detail: why })
  if (!approved) {
    return mismatch(`工作树 ${tree} 里要装哪条说不清:state 里没有记下合入的提交(merge.sha 为空),不构建。`)
  }

  try {
    if (!d.fs.exists(tree)) {
      const hub = hubPath(d.config)
      // 目录被 `rm -rf` 掉之后中枢里还登记着这棵树,不先 prune 的话
      // `worktree add` 会以「missing but already registered」直接拒绝。
      tryGit(d, hub, ['worktree', 'prune'], '清理失效工作树')
      d.log(`[self-change] 工作树 ${tree} 不在了,按批准的 ${approved.slice(0, 8)} 重开一个`)
      git(d, hub, ['worktree', 'add', '--detach', tree, approved])
      // 新开出来的树里没有 node_modules,`bun run build-sidecar` 会当场红。
      const install = await d.exec('bun', ['install', '--frozen-lockfile'], { cwd: tree, timeoutMs: SELF_CHANGE_DEFAULTS.tests_timeout_ms })
      if (install.code !== 0) {
        return mismatch(`重开工作树之后装依赖失败,不构建:bun install --frozen-lockfile → ${install.code}\n${tail(install.stderr || install.stdout, 40)}`)
      }
    }

    const head = git(d, tree, ['rev-parse', 'HEAD']).trim()
    const dirty = git(d, tree, ['status', '--porcelain']).trim()
    if (head === approved && dirty === '') return null
    return mismatch(`批准合入的是 ${approved},工作树 ${tree} 现在是 ${head || '(读不出 HEAD)'}${dirty ? '、而且工作树脏' : ''},不构建。`)
  } catch (err) {
    if (err instanceof GitFailed) return mismatch(`确认工作树站在 ${approved} 上时 git 失败了,不构建:\n${err.message}`)
    throw err
  }
}

async function deploy(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  const dir = runPath(d.config, s.id)
  const mismatch = await ensureRunTree(s, d, dir)
  // 装错东西不算「机器坏了」,是「不知道该装什么」—— 不加 fail_streak、不停机,
  // 要的是人来看一眼(把 `<workdir>/runs/<id>` 删掉,`--resume` 会按批准的提交重开)。
  if (mismatch) return mismatch

  // 合出来的这一版 PR 上没测过(合的那一瞬间 dev 又动了)⇒ 等它推进 dev 那一轮绿了才部署。放在这里而不是 merge:
  // `--resume` 直接从 deploy 起步也绕不过去,`--no-deploy` 又用不着等。机器没坏,不推 fail_streak。
  if (s.merge.rebased && s.merge.sha) {
    const { report, exitCode } = await d.ciTriage({ sha: s.merge.sha, branch: d.config.branch, pushBranch: d.config.branch })
    if (report.verdict !== 'green') {
      return { ok: false, fail: 'ci_unavailable', detail: `已合进 ${d.config.branch}(${s.merge.sha.slice(0, 8)}),但合的时候 ${d.config.branch} 又动了,合出来的这一版没看到绿的 CI(ci triage 退 ${exitCode})。没部署;wechat-cc self change --resume ${s.id} 接着来\n${formatTriage(report)}` }
    }
  }

  // 部署门(跟 `self ship` 同一道,设计稿 2026-10-23-cc-runs-development §6 第 4 步):什么都还没动的时候先问能不能动。
  // 两种都停在 deploy、不推 fail_streak(机器没坏,是现在不合适),`--resume` 从这里接着来。
  if (d.machineLoad) {
    const busy = await waitForQuietMachine({ load: d.machineLoad, sleep: d.sleep, now: d.now, log: d.log }, { waitMin: DEPLOY_LOAD_WAIT_MIN, maxLoadPerCpu: DEFAULT_MAX_LOAD_PER_CPU })
    if (busy) return { ok: false, fail: 'machine_busy', detail: `${busy}。没部署;wechat-cc self change --resume ${s.id} 接着来` }
  }
  // 自检要调模型:网络守护不安全时部署完也验不了,只能回滚。
  const g = await d.daemon.guard().catch(() => null)
  if (!g || (g.enabled && !g.safe)) {
    const why = !g ? '读不到网络守护的状态(daemon 不通?)' : `网络守护说现在不安全:${g.detail}`
    return { ok: false, fail: 'network_unprotected', detail: `${why}。没部署(自检要调模型);wechat-cc self change --resume ${s.id} 接着来` }
  }

  const build = await d.exec('bun', ['run', 'build-sidecar'], { cwd: join(dir, 'apps', 'desktop'), timeoutMs: SELF_CHANGE_DEFAULTS.tests_timeout_ms })
  if (build.code !== 0) {
    s.deploy.ok = false
    bumpFailStreak(d)
    return { ok: false, fail: 'deploy_failed', detail: `bun run build-sidecar → ${build.code}\n${tail(build.stderr || build.stdout, 40)}` }
  }

  // `planSelfDeploy` 在 launchagent 找不到 / 不是 app bundle / 非 darwin 上**抛**
  // 而不是返回。不接住的话异常一路跑到 run.ts 的兜底,记成 `crashed` ——
  // 而 `crashed` 既不加 fail_streak 也不停机,于是「连红两次就停机」这条护栏
  // 在最该生效的那一天整条失效。
  let result: SelfDeployResult
  try {
    result = await d.deploy(dir)
  } catch (err) {
    s.deploy.ok = false
    bumpFailStreak(d)
    return { ok: false, fail: 'deploy_failed', detail: `部署没跑起来:${errText(err)}` }
  }
  if(result.blocked==='tasks')return {ok:false,fail:'deploy_tasks_blocked',detail:`${result.steps.filter(x=>!x.ok).map(x=>x.detail??'').join('\n')} 未部署；wechat-cc self change --resume ${s.id} 接着来`}
  s.deploy.ok = result.ok
  s.deploy.version = result.version ?? null
  if (result.ok) {
    // 真换上去了才记「机器上装的是这条」—— 构建出来但没装上去的不算数。
    s.deploy.sha = s.merge.sha
    // 换上去了 ⇒ 跑的不再是回滚回去的那一版。没换成就别动这笔:
    // 跑着的还是上一次回滚留下的旧二进制。
    s.deploy.rolledBack = false
  }
  if (!result.ok) {
    bumpFailStreak(d)
    return { ok: false, fail: 'deploy_failed', detail: `${result.diagnostics ?? ''}\n${result.steps.filter(x => !x.ok).map(x => `- ${x.name}: ${x.detail ?? ''}`).join('\n')}`.trim() }
  }
  return { ok: true, next: 'selftest' }
}

// ── selftest ─────────────────────────────────────────────────────────────────

/**
 * 回滚二进制 + 记一次失败。
 *
 * **代码已经在 dev 上了**,回滚回不去 —— 所以 detail 里必须写明这件事,
 * 不然主人看到「已回滚」会以为什么都没发生。
 *
 * 回滚本身也会抛(`planSelfDeploy` 在 launchagent 不对时抛):那比自检红一级
 * 更糟 —— 机器上跑着的还是那个新二进制。归 `deploy_failed`(同样是 HALTABLE,
 * 连着两次就停机),话要说到「需要人」为止。
 *
 * **盘上要写现在跑着的是什么**(2026-09-21 审查 #8):老代码回滚完 `deploy.ok`
 * 还留着 true、步还停在 `selftest`,于是 `--resume` 直接又跑一遍自检 —— 对着
 * 那个已经被换回去的**旧**二进制。旧的当然是绿的,流水线就报「部署:绿」、
 * 把 fail_streak 清零,机器上其实根本没有这条改动。所以回滚之后:部署记成
 * 没成、版本清掉、记一笔 rolledBack,并把步退回 `deploy` —— 恢复要重新构建
 * 重新部署,而不是重新自检。
 */
async function rollBack(s: SelfChangeState, d: PipelineDeps, why: string): Promise<StepOutcome> {
  const stillOnDev = `但 dev 上的提交 ${s.merge.sha?.slice(0, 8) ?? '(未知)'} 还在,需要人处理(改好或 revert)。`
  /** 记下「现在机器上跑的不是这条改动」,并让 `--resume` 从 deploy 重来。 */
  const persist = (rolledBack: boolean): void => {
    s.deploy.ok = false
    s.deploy.version = null
    s.deploy.rolledBack = rolledBack
    s.step = 'deploy'
  }
  let rolled: SelfDeployResult
  try {
    rolled = await d.rollback(runPath(d.config, s.id))
  } catch (err) {
    bumpFailStreak(d)
    // 回滚没跑起来:跑着的还是新二进制,`rolledBack` 不能记成 true。
    persist(false)
    return {
      ok: false,
      fail: 'deploy_failed',
      detail: `${why};回滚也没跑起来:${errText(err)} —— 机器上跑的还是新二进制,要人手工换回 .prev。${stillOnDev}`,
    }
  }
  bumpFailStreak(d)
  persist(rolled.ok)
  return {
    ok: false,
    fail: 'selftest_failed_rolled_back',
    detail: `${why};二进制已${rolled.ok ? '回滚到上一版' : '回滚失败'}。${stillOnDev}`,
  }
}

/** 自检红 ⇒ 回滚二进制(见 rollBack);全绿 ⇒ fail_streak 归零。 */
async function selftest(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  let r: { workbench: SelftestReport; chat: SelftestReport }
  try {
    r = await d.selftest()
  } catch (err) {
    // 自检自己抛了(执行者起不来、daemon 换上去之后接不上):按红了处理。
    // 「跑不出结果」和「跑出来是红的」对这台机器的意思是一样的 —— 新二进制不可信。
    return await rollBack(s, d, `自检没跑完:${errText(err)}`)
  }
  s.selftest.workbench = r.workbench.ok
  s.selftest.chat = r.chat.ok
  if (!r.workbench.ok || !r.chat.ok) {
    const which = [r.workbench.ok ? null : '工作台', r.chat.ok ? null : '对话'].filter(Boolean).join(' / ')
    return await rollBack(s, d, `自检红了(${which})`)
  }
  if (d.config.failStreak !== 0) {
    d.config.failStreak = 0
    writePatch(d, { fail_streak: 0 })
  }
  return { ok: true, next: 'report' }
}

// ── report ───────────────────────────────────────────────────────────────────

function mark(v: boolean | null): string {
  return v === null ? '未跑' : v ? '绿' : '红'
}

async function report(s: SelfChangeState, d: PipelineDeps): Promise<StepOutcome> {
  const cost = s.implement.costUsd + s.review.costUsd
  const lines = [
    `自改 #${s.id} 完成:已合入 ${d.config.branch}(${s.merge.sha?.slice(0, 8) ?? '?'})`,
    `需求:${s.request.slice(0, 80)}`,
    `费用:$${cost.toFixed(2)};修复轮 tests ${s.implement.rounds.tests} / review ${s.implement.rounds.review} / ci ${s.implement.rounds.ci}`,
    s.noDeploy ? '部署:按 --no-deploy 未部署' : `部署:${mark(s.deploy.ok)}${s.deploy.version ? `(${s.deploy.version})` : ''}`,
    `自检:工作台 ${mark(s.selftest.workbench)} · 对话 ${mark(s.selftest.chat)}`,
    ...flakeLine(s),
  ]
  if (s.merge.rebased && s.ci.sha) {
    lines.push(`注意:合的时候 ${d.config.branch} 上又多了别人的提交,合入的那一版跟 PR 上测的不一样;${s.noDeploy ? `没部署,看推 ${d.config.branch} 那一轮 CI` : `部署前已等推 ${d.config.branch} 那一轮 CI 绿了`}`)
  }
  await notify(s, d, lines.join('\n'))
  return { ok: true, next: 'done' }
}

export const steps: Record<Exclude<SelfChangeStep, 'done'>, (s: SelfChangeState, d: PipelineDeps) => Promise<StepOutcome>> = {
  intake, repo, implement, guard, tests, review, ci, approval, merge, deploy, selftest, report,
}
