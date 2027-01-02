/**
 * 每晚全量(.github/workflows/nightly.yml):对 dev 触发一次全量 CI、等它跑完、红了开一个 issue,绿了把它关掉。
 *
 * - dev 顶端已经有一轮绿的全量 ⇒ 不再跑。
 * - 机器没人接单(macOS 常有)⇒ 重跑那几条,最多 3 次;测试红 ⇒ 重跑 1 次,第二次还红就算真的。
 * - 自己触发的那一轮按标题里的标记认(ci.yml 的 run-name),不按提交认:触发时 dev 可能刚好又动了。
 * - 没跑成(超时、gh 出错)也要报:没有消息不等于绿。
 * - 只有一个 issue(按标题找),红着就往里加评论,不每天开新的。
 */
import { spawnSync } from 'node:child_process'
import { classifyRunJobs } from '../src/cli/ci-land'

export const ISSUE_TITLE = '每晚全量 CI 红了'
/** 手动触发的非全量分档(ci.yml run-name 带 [gate] / [desktop] 前缀)不算当晚全量。 */
export function isScopedDispatchTitle(title: string): boolean {
  return /^\[(gate|desktop)\](?:\s|$)/.test(title)
}
const POLL_MS = 60_000
const UNCLAIMED_RERUNS = 3
const RED_RERUNS = 1
/** 比 nightly.yml 的 timeout-minutes(330)早停,留得出时间报告。 */
const DEADLINE_MS = 300 * 60_000

interface Run { databaseId: number; conclusion: string; url: string; displayTitle: string; headSha: string }
interface Job { name: string; conclusion: string | null; steps?: unknown[] }
export interface NightlyDeps {
  /** 失败要抛。 */
  exec: (cmd: string, args: string[]) => string
  sleep: (ms: number) => Promise<void>
  now: () => number
  log: (line: string) => void
  /** 这一次的标记,每次不同。 */
  tag: string
}

export async function runNightly(deps: NightlyDeps): Promise<'green' | 'red'> {
  const gh: Gh = (...args) => deps.exec('gh', args)
  let outcome: { ok: boolean; note: string }
  try { outcome = await runAndWait(deps, gh) }
  catch (err) { outcome = { ok: false, note: `没跑成:${err instanceof Error ? err.message : String(err)}` } }
  deps.log(outcome.note)

  const list = JSON.parse(gh('issue', 'list', '--state', 'open', '--search', `in:title "${ISSUE_TITLE}"`, '--json', 'number,title')) as Array<{ number: number; title: string }>
  const open = list.find(i => i.title === ISSUE_TITLE)?.number
  if (outcome.ok) { if (open) gh('issue', 'close', String(open), '--comment', outcome.note) }
  else if (open) gh('issue', 'comment', String(open), '--body', outcome.note)
  else gh('issue', 'create', '--title', ISSUE_TITLE, '--body', outcome.note)
  return outcome.ok ? 'green' : 'red'
}

type Gh = (...args: string[]) => string

async function runAndWait({ exec, sleep, now, log, tag }: NightlyDeps, gh: Gh): Promise<{ ok: boolean; note: string }> {
  const deadline = now() + DEADLINE_MS
  const sha = exec('git', ['rev-parse', 'HEAD']).trim()
  const runs = () => JSON.parse(gh('run', 'list', '--workflow', 'ci.yml', '--event', 'workflow_dispatch', '--limit', '20',
    '--json', 'databaseId,conclusion,url,displayTitle,headSha')) as Run[]

  const already = runs().find(r => r.headSha === sha && r.conclusion === 'success' && !isScopedDispatchTitle(r.displayTitle))
  if (already) return { ok: true, note: `${sha.slice(0, 8)} 已经有一轮绿的全量:${already.url}` }

  gh('workflow', 'run', 'ci.yml', '--ref', 'dev', '-f', `tag=${tag}`)
  let run: Run | undefined
  for (let i = 0; i < 10 && !run; i++) {
    await sleep(POLL_MS / 2)
    run = runs().find(r => r.displayTitle === tag)
  }
  if (!run) throw new Error(`触发了全量,等了 5 分钟没看到标题是「${tag}」的那一轮`)
  const where = `\`${run.headSha}\`\n\n${run.url}`
  log(`全量:${run.url}`)

  let unclaimed = 0
  let red = 0
  let failed: string[] = []
  /** 每一次红的都记着:先没人接单、再真红、再绿,只报第一次会把不稳的测试盖住。 */
  const reds: string[] = []
  for (;;) {
    await sleep(POLL_MS)
    if (now() > deadline) return { ok: false, note: `${where}\n\n等了 ${DEADLINE_MS / 3_600_000} 小时还没跑完。${reds.length ? `之前红过:${reds.join(';')}` : ''}` }
    const view = JSON.parse(gh('run', 'view', String(run.databaseId), '--json', 'status,jobs')) as { status: string; jobs: Job[] }
    if (view.status !== 'completed') continue
    const verdict = classifyRunJobs(view.jobs)
    if (verdict === 'green') return { ok: true, note: `绿了:${run.url}${reds.length ? `\n\n重跑过,之前红过:${reds.join(';')}` : ''}` }
    failed = view.jobs.filter(j => !['success', 'skipped'].includes(j.conclusion ?? '') && j.name !== 'ci · gate')
      .map(j => `${j.name}(${j.steps?.length === 0 ? '没有机器接单' : j.conclusion})`)
    reds.push(failed.join('、'))
    const again = verdict === 'unclaimed' ? unclaimed++ < UNCLAIMED_RERUNS : red++ < RED_RERUNS
    if (!again) return { ok: false, note: `${where}\n\n${failed.map(f => `- ${f}`).join('\n')}` }
    log(`${failed.join('、')} —— 重跑这几条`)
    gh('run', 'rerun', String(run.databaseId), '--failed')
  }
}

if (import.meta.main) {
  const verdict = await runNightly({
    exec: (cmd, args) => {
      // 等几十分钟里 gh 偶尔抖一下:只读的查询重试,触发 / 重跑 / 开 issue 不重试(会做两遍)。
      const readOnly = args[1] === 'list' || args[1] === 'view'
      for (let left = readOnly ? 5 : 0; ; left--) {
        const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60_000 })
        if (r.status === 0) return r.stdout
        if (left <= 0) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')}: ${r.stderr || r.error || r.status}`)
        spawnSync('sleep', ['15'])
      }
    },
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    now: () => Date.now(),
    log: line => console.log(line),
    tag: `每晚全量 ${new Date().toISOString().slice(0, 16)}Z #${process.env.GITHUB_RUN_ID ?? process.pid}-${process.env.GITHUB_RUN_ATTEMPT ?? 1}`,
  })
  process.exit(verdict === 'green' ? 0 : 1)
}
