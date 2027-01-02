/**
 * pipeline.fixture.ts —— 步骤 / 运行器测试共用的那一套假件。
 *
 * 放在测试文件外面是因为 steps.test.ts、run.test.ts、run.integration.test.ts
 * 要的是**同一套**假件:哪天 PipelineDeps 多一个口子,只有一处要补。
 * (照 src/features/social/social-trio.fixture.ts 的先例。)
 */
import type { TriageReport } from '../ci-triage'
import type { SelfDeployResult } from '../self-deploy'
import type { SelftestReport } from '../selftest'
import type { SelfChangeConfig } from './config'
import type { SelfChangeDecision, DaemonClient } from './daemon-client'
import type { Git, GitResult } from './git'
import type { RunnerInput, RunnerResult } from './runner'
import type { PipelineDeps } from './steps'
import type { Forge } from './forge'
import { newState, type SelfChangeState, type StateStore } from './state'
import type { SelfChangeSettings } from '../../lib/agent-config'

export interface Recorded {
  git: string[][]
  /**
   * 同一批 git,连着 cwd 一起记。**这一份不是可选的**:一次运行一个工作树之后,
   * 「哪条 git 跑在中枢、哪条跑在这条运行自己的树里」就是这套机制的核心不变式 ——
   * 只记 argv 的话,把 `rebase` 打到中枢上、或把 `worktree` 系列打到运行的树里,
   * 全套单测照样绿。
   */
  gitCwd: Array<{ args: string[]; cwd: string | undefined }>
  exec: string[][]
  /** 同一批 exec,连着 cwd / 超时一起记(`build-sidecar` 必须在 apps/desktop 里跑)。 */
  execOpts: Array<{ cmd: string; args: string[]; cwd: string; timeoutMs: number }>
  runner: RunnerInput[]
  notices: string[]
  asks: string[]
  resolves: Array<[string, 'allow' | 'deny']>
  patches: Partial<SelfChangeSettings>[]
  sleeps: number[]
  deployed: string[]
  rolledBack: string[]
  /** forge 调用:['ensurePr', branch, base, title] / ['land', pr, base] / ['close', pr]。 */
  forge: string[][]
}

export function greenTriage(sha: string, verdict: TriageReport['verdict'] = 'green'): TriageReport {
  return { sha, runId: 42, url: 'https://github.com/x/y/actions/runs/42', verdict, base: null, changedFiles: [], jobs: [], reruns: 0 }
}

export function okSelftest(kind: 'workbench' | 'chat', ok = true): SelftestReport {
  return { ok, kind, target: 'claude', checks: [], durationMs: 1 }
}

export function okDeploy(ok = true): SelfDeployResult {
  return { ok, exitCode: ok ? 0 : 1, steps: [], version: '1.2.3' }
}

export const APPROVE_TEXT = '看过了。\n```json\n{"verdict":"approve","findings":[]}\n```\n'

export function runnerOk(over: Partial<RunnerResult> = {}): RunnerResult {
  // 显式的 undefined 不能盖掉缺省值(`{ text: undefined }` 是假件里最常见的写法)。
  const defined = Object.fromEntries(Object.entries(over).filter(([, v]) => v !== undefined)) as Partial<RunnerResult>
  return { ok: true, sessionId: 'sess-1', text: APPROVE_TEXT, costUsd: 1, turns: 3, stderrTail: [], timedOut: false, ...defined }
}

export function testConfig(over: Partial<SelfChangeConfig> = {}): SelfChangeConfig {
  return {
    repoUrl: 'file:///tmp/remote.git',
    branch: 'dev',
    workdir: '/w',
    implementBudgetUsd: 20,
    reviewBudgetUsd: 5,
    maxTurns: 300,
    maxPerDay: 5,
    approvalTimeoutMs: 60_000,
    selftestExecutor: 'claude',
    selftestProvider: 'claude',
    haltedAt: null,
    haltReason: null,
    failStreak: 0,
    ...over,
  }
}

export function memoryStore(seed: SelfChangeState[] = []): StateStore {
  const rows = new Map<string, SelfChangeState>(seed.map(s => [s.id, s]))
  return {
    load: id => rows.get(id) ?? null,
    save: s => { rows.set(s.id, JSON.parse(JSON.stringify(s)) as SelfChangeState) },
    list: () => [...rows.values()].sort((a, b) => b.startedAt - a.startedAt),
    countSince: ts => [...rows.values()].filter(s => s.startedAt >= ts).length,
  }
}

export interface FakeOpts {
  config?: Partial<SelfChangeConfig>
  /** 返回 undefined = 用缺省的「成功、无输出」。 */
  git?: (args: string[], call: number) => Partial<GitResult> | undefined
  exec?: (cmd: string, args: string[], call: number) => Partial<{ code: number | null; stdout: string; stderr: string }> | undefined
  runner?: (input: RunnerInput, call: number) => Partial<RunnerResult> | undefined
  decisions?: SelfChangeDecision[]
  ask?: () => { hash: string; code: string | null; delivered?: boolean } | null
  health?: boolean
  resolve?: boolean
  ciTriage?: (opts: { sha: string; branch: string; pushBranch?: string }) => TriageReport
  /** 缺省:开出 #77、合成功。 */
  forge?: Partial<Forge>
  deploy?: SelfDeployResult
  rollback?: SelfDeployResult
  selftest?: { workbench: boolean; chat: boolean }
  exists?: (p: string) => boolean
  state?: StateStore
  now?: () => number
}

export function makeFakeDeps(opts: FakeOpts = {}): { deps: PipelineDeps; rec: Recorded; files: Map<string, string> } {
  const rec: Recorded = { git: [], gitCwd: [], exec: [], execOpts: [], runner: [], notices: [], asks: [], resolves: [], patches: [], sleeps: [], deployed: [], rolledBack: [], forge: [] }
  const files = new Map<string, string>()
  let gitCalls = 0
  let execCalls = 0
  let runnerCalls = 0
  let decisionCalls = 0

  const git: Git = {
    run(args, gitOpts) {
      rec.git.push(args)
      rec.gitCwd.push({ args, cwd: gitOpts?.cwd })
      const r = opts.git?.(args, gitCalls++)
      return { code: r?.code ?? 0, stdout: r?.stdout ?? '', stderr: r?.stderr ?? '' }
    },
  }

  const daemon: DaemonClient = {
    notice: async text => { rec.notices.push(text); return true },
    ask: async prompt => {
      rec.asks.push(prompt)
      const r = opts.ask ? opts.ask() : { hash: `h${rec.asks.length}`, code: 'AB12' }
      return r === null ? null : { ...r, delivered: r.delivered ?? true }
    },
    decision: async () => {
      const list = opts.decisions ?? ['allow']
      const d = list[Math.min(decisionCalls++, list.length - 1)] ?? 'allow'
      return d
    },
    health: async () => opts.health ?? true,
    guard: async () => ({ enabled: true, safe: true, detail: 'bx 保护中' }),
    resolve: async (hash, decision) => { rec.resolves.push([hash, decision]); return opts.resolve ?? true },
  }

  const deps: PipelineDeps = {
    config: testConfig(opts.config),
    state: opts.state ?? memoryStore(),
    git,
    runner: {
      run: async input => {
        rec.runner.push(input)
        return runnerOk(opts.runner?.(input, runnerCalls++) ?? {})
      },
    },
    daemon,
    exec: async (cmd, args, execOpts) => {
      rec.exec.push([cmd, ...args])
      rec.execOpts.push({ cmd, args, cwd: execOpts.cwd, timeoutMs: execOpts.timeoutMs })
      const r = opts.exec?.(cmd, args, execCalls++)
      return { code: r?.code ?? 0, stdout: r?.stdout ?? '', stderr: r?.stderr ?? '' }
    },
    ciTriage: async o => ({ report: opts.ciTriage ? opts.ciTriage(o) : greenTriage(o.sha), exitCode: 0 }),
    forge: {
      ensurePr: async o => { rec.forge.push(['ensurePr', o.branch, o.base, o.title]); return opts.forge?.ensurePr ? opts.forge.ensurePr(o) : { number: 77, url: 'https://github.com/x/y/pull/77' } },
      land: async o => { rec.forge.push(['land', String(o.pr), o.base]); return opts.forge?.land ? opts.forge.land(o) : { exitCode: 0, message: '合完 1 层', mergeSha: 'a'.repeat(40) } },
      close: async o => { rec.forge.push(['close', String(o.pr)]); if (opts.forge?.close) await opts.forge.close(o) },
    },
    deploy: async root => { rec.deployed.push(root); return opts.deploy ?? okDeploy() },
    rollback: async root => { rec.rolledBack.push(root); return opts.rollback ?? okDeploy() },
    selftest: async () => ({
      workbench: okSelftest('workbench', opts.selftest?.workbench ?? true),
      chat: okSelftest('chat', opts.selftest?.chat ?? true),
    }),
    fs: {
      exists: p => (opts.exists ? opts.exists(p) : files.has(p)),
      writeFile: (p, s) => { files.set(p, s) },
      mkdirp: p => { files.set(p, '') },
    },
    now: opts.now ?? (() => 1_700_000_000_000),
    sleep: async ms => { rec.sleeps.push(ms) },
    log: () => {},
    stateDir: '/state',
    homeDir: '/home',
    writeConfigPatch: patch => { rec.patches.push(patch) },
  }

  return { deps, rec, files }
}

/** 假 git:按 args 里包含的字串挑回答,没挑到就是「成功、无输出」。 */
export function gitReply(map: Record<string, string | Partial<GitResult>>): (args: string[]) => Partial<GitResult> | undefined {
  return (args) => {
    const key = args.join(' ')
    for (const [needle, value] of Object.entries(map)) {
      if (key.includes(needle)) return typeof value === 'string' ? { stdout: value } : value
    }
    return undefined
  }
}

/**
 * 一条假 state。**`id` 换了分支名跟着换**:分支(`self/<id>`)和工作树
 * (`<workdir>/runs/<id>`)都由 id 推出来,一个「id 是 B、分支还是 A」的假件
 * 会让 `worktree add -b` 在真 git 上撞车 —— 而那正是这套测试要验的东西。
 */
export function fakeState(over: Partial<SelfChangeState> = {}): SelfChangeState {
  const id = over.id ?? 'ab12cd34'
  return { ...newState({ id, request: '给 flake 表加一行', from: 'cli', noDeploy: false, now: 1_700_000_000_000 }), ...over }
}
