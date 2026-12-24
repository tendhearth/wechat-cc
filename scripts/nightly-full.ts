/**
 * 每晚全量(.github/workflows/nightly.yml):对 dev 触发一次全量 CI、等它跑完、红了开一个 issue,绿了把它关掉。
 *
 * - 这个提交已经有一轮绿的全量 ⇒ 不再跑。
 * - 机器没人接单(macOS 常有)⇒ 重跑那几条,最多 3 次;测试红 ⇒ 重跑 1 次,第二次还红就算真的。
 * - 只有一个 issue(按标题找),红着就往里加评论,不每天开新的。
 */
import { spawnSync } from 'node:child_process'
import { classifyRunJobs } from '../src/cli/ci-land'

export const ISSUE_TITLE = '每晚全量 CI 红了'
const POLL_MS = 60_000
const UNCLAIMED_RERUNS = 3
const RED_RERUNS = 1

interface Job { name: string; conclusion: string | null; steps?: unknown[] }
export interface NightlyDeps {
  /** 失败要抛。 */
  exec: (cmd: string, args: string[]) => string
  sleep: (ms: number) => Promise<void>
  log: (line: string) => void
}

export async function runNightly({ exec, sleep, log }: NightlyDeps): Promise<'green' | 'red'> {
  const gh = (...args: string[]) => exec('gh', args)
  const sha = exec('git', ['rev-parse', 'HEAD']).trim()
  const runs = () => JSON.parse(gh('run', 'list', '--workflow', 'ci.yml', '--event', 'workflow_dispatch', '--commit', sha,
    '--json', 'databaseId,conclusion,url')) as Array<{ databaseId: number; conclusion: string; url: string }>

  const before = runs()
  if (before.some(r => r.conclusion === 'success')) { log(`${sha.slice(0, 8)} 已经有一轮绿的全量,不再跑`); return 'green' }

  gh('workflow', 'run', 'ci.yml', '--ref', 'dev')
  let run: { databaseId: number; url: string } | undefined
  for (let i = 0; i < 10 && !run; i++) {
    await sleep(POLL_MS / 2)
    run = runs().find(r => !before.some(b => b.databaseId === r.databaseId))
  }
  // 触发和查询之间 dev 又合了东西 ⇒ 那一轮挂在新提交上,这里找不到。说清楚就停,明晚再来。
  if (!run) throw new Error(`触发了全量,但 ${sha.slice(0, 8)} 上等了 5 分钟没看到那一轮(dev 刚好又动了?)`)
  log(`全量:${run.url}`)

  let unclaimed = 0
  let red = 0
  let failed: string[] = []
  for (;;) {
    await sleep(POLL_MS)
    const view = JSON.parse(gh('run', 'view', String(run.databaseId), '--json', 'status,jobs')) as { status: string; jobs: Job[] }
    if (view.status !== 'completed') continue
    const verdict = classifyRunJobs(view.jobs)
    if (verdict === 'green') break
    failed = view.jobs.filter(j => !['success', 'skipped'].includes(j.conclusion ?? '') && j.name !== 'ci · gate')
      .map(j => `${j.name}(${j.steps?.length === 0 ? '没有机器接单' : j.conclusion})`)
    const again = verdict === 'unclaimed' ? unclaimed++ < UNCLAIMED_RERUNS : red++ < RED_RERUNS
    log(`${failed.join('、')} —— ${again ? '重跑这几条' : '不再重跑'}`)
    if (!again) {
      report(gh, `\`${sha}\`\n\n${run.url}\n\n${failed.map(f => `- ${f}`).join('\n')}`)
      return 'red'
    }
    gh('run', 'rerun', String(run.databaseId), '--failed')
  }
  if (failed.length) log(`重跑后绿了;第一次红的是:${failed.join('、')}`)
  const open = openIssue(gh)
  if (open) gh('issue', 'close', String(open), '--comment', `绿了:${run.url}`)
  return 'green'
}

type Gh = (...args: string[]) => string
function openIssue(gh: Gh): number | undefined {
  const list = JSON.parse(gh('issue', 'list', '--state', 'open', '--search', `in:title "${ISSUE_TITLE}"`, '--json', 'number,title')) as Array<{ number: number; title: string }>
  return list.find(i => i.title === ISSUE_TITLE)?.number
}
function report(gh: Gh, body: string): void {
  const open = openIssue(gh)
  if (open) gh('issue', 'comment', String(open), '--body', body)
  else gh('issue', 'create', '--title', ISSUE_TITLE, '--body', body)
}

if (import.meta.main) {
  const verdict = await runNightly({
    exec: (cmd, args) => {
      // 等几十分钟里 gh 偶尔抖一下:只读的查询重试,触发 / 重跑 / 开 issue 不重试(会做两遍)。
      const readOnly = args.includes('list') || args.includes('view')
      for (let left = readOnly ? 5 : 0; ; left--) {
        const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60_000 })
        if (r.status === 0) return r.stdout
        if (left <= 0) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')}: ${r.stderr || r.error || r.status}`)
        spawnSync('sleep', ['15'])
      }
    },
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    log: line => console.log(line),
  })
  process.exit(verdict === 'green' ? 0 : 1)
}
