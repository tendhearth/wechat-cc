/**
 * ci-land-sync.ts —— `ci land` 不走队列时,target 走在 PR 前面就自己同步、重等 CI、再合。给自改用(self-change/forge.ts)。
 *
 * 2027-01-02 停了 dev 的合并队列,大家直推 dev:自改等主人拍板的那几个小时里 dev 多半动过,`ci land` 只会停下说「落后」。
 * 不放宽「合进去的组合 CI 跑过」这一条,所以是同步 + 重跑,不是直接合。
 *
 * 三条边界(2027-01-02 Codex 评审):
 *   - **只合主人批准的那条**:PR 的 head 必须是批准的提交,或者在它上面一层层「自动合进 target」得来的。每一条都重算一遍
 *     合并、比树 —— 别人推的提交、夹带在合并里的改动都认得出;不用另外存盘,被杀了重跑也认得自己上次同步的。
 *   - **不碰工作树**:合并用 merge-tree / commit-tree 在对象库里做,半路被杀不留冲突现场。
 *   - 用 merge 不用 rebase:批准的提交原样留在历史里(进 dev 是 squash,不留痕迹)。冲突不猜,停下来交给人。
 */
import { CI_LAND_EXIT, isNetworkError, runCiLand, type CiLandDeps, type CiLandOpts, type CiLandResult } from './ci-land'
import { identityArgs } from './self-change/git'

const MAX_SYNCS = 5
const NET_BACKOFF_MS = [5_000, 15_000, 45_000]
const HEAD_POLL_MS = 5_000
const HEAD_POLLS = 24
const MAX_SYNC_DEPTH = 100

export interface SyncedOpts extends Omit<CiLandOpts, 'queue' | 'expectHead'> {
  /** PR 应有的来源分支。 */
  branch: string
  /** 主人批准的那条提交。 */
  approved: string
}

export async function runCiLandSynced(deps: CiLandDeps, opts: SyncedOpts, maxSyncs = MAX_SYNCS): Promise<CiLandResult> {
  const { branch, approved, ...land } = opts
  const target = opts.target ?? 'dev'
  for (let synced = 0; ; synced++) {
    const before = approvedHead(deps, opts.top, target, branch, approved)
    if ('stop' in before) return before.stop
    const res = await runCiLand(deps, { ...land, expectHead: before.head })
    if (res.exitCode === CI_LAND_EXIT.landed) {
      // 可能是别人手合的(这时没经过上面钉的 head):合进去的也得是批准的那条,不然不部署。
      const after = approvedHead(deps, opts.top, target, branch, approved)
      return 'stop' in after ? { ...after.stop, merged: res.merged } : { ...res, mergedHead: after.head }
    }
    if (!res.behind) return res
    if (synced >= maxSyncs) return { exitCode: CI_LAND_EXIT.moved, merged: [], message: `${target} 一直在动:同步了 ${synced} 次都没赶上,先停下(分支停在最近一次同步的样子,稍后重跑接着来)` }
    const stopped = await syncBranch(deps, opts.top, target, res.behind)
    if (stopped) return stopped
  }
}

const gitIn = (deps: CiLandDeps) => (...args: string[]) => deps.exec('git', args, { cwd: deps.cwd })
const last = (s: string) => s.trim().split('\n').pop() ?? ''
const stop = (exitCode: number, message: string): CiLandResult => ({ exitCode, merged: [], message })

/** PR 现在的 head,前提是它还是「批准的那条 + 自动同步」,而且还是从这条分支直接进 target。 */
function approvedHead(deps: CiLandDeps, pr: number, target: string, branch: string, approved: string): { head: string } | { stop: CiLandResult } {
  const git = gitIn(deps)
  const v = deps.exec('gh', ['pr', 'view', String(pr), '--json', 'state,baseRefName,headRefName,headRefOid'], { cwd: deps.cwd })
  let info: { baseRefName: string; headRefName: string; headRefOid: string }
  try { info = JSON.parse(v.stdout) as typeof info } catch { return { stop: stop(CI_LAND_EXIT.precondition, `gh pr view #${pr} 没回东西(登录态?网络?):重跑接着来`) } }
  if (info.baseRefName !== target || info.headRefName !== branch) {
    return { stop: stop(CI_LAND_EXIT.moved, `#${pr} 被改过:现在是 ${info.headRefName} → ${info.baseRefName},应当是 ${branch} → ${target}。没合`) }
  }
  // refs/pull/N/head 合完、删了分支以后也还在。取不到就靠本地有没有这个对象,没有的话下面认不出、照样停。
  const fetched = git('fetch', '-q', 'origin', target)
  if (fetched.code !== 0) return { stop: stop(CI_LAND_EXIT.precondition, `git fetch origin ${target} 失败:${last(fetched.stderr)}`) }
  git('fetch', '-q', 'origin', `refs/pull/${pr}/head`)
  if (!isSyncOf(git, approved, info.headRefOid, target)) {
    return { stop: stop(CI_LAND_EXIT.moved, `#${pr} 上有主人没批准的提交(批准的是 ${approved.slice(0, 8)},现在是 ${info.headRefOid.slice(0, 8)}):不合也不部署,要重新拍板`) }
  }
  return { head: info.headRefOid }
}

/** head 是不是只在 approved 上自动合过 target:一层层往回走,每层两个父提交、第二个在 target 上、树跟重算的合并一样。 */
function isSyncOf(git: ReturnType<typeof gitIn>, approved: string, head: string, target: string): boolean {
  let at = head
  for (let i = 0; i < MAX_SYNC_DEPTH; i++) {
    if (at === approved) return true
    const line = git('rev-list', '--parents', '-n1', at)
    const [, ours, theirs, extra] = line.code === 0 ? line.stdout.trim().split(' ') : []
    if (!ours || !theirs || extra) return false
    if (git('merge-base', '--is-ancestor', theirs, `origin/${target}`).code !== 0) return false
    const merged = mergeTree(git, ours, theirs)
    if (!('tree' in merged) || git('rev-parse', `${at}^{tree}`).stdout.trim() !== merged.tree) return false
    at = ours
  }
  return false
}

/** 在对象库里合并,不碰工作树。冲突回文件名;别的错回 error。 */
function mergeTree(git: ReturnType<typeof gitIn>, ours: string, theirs: string): { tree: string } | { conflicts: string[] } | { error: string } {
  const r = git('-c', 'core.quotePath=false', 'merge-tree', '--write-tree', '--name-only', '--no-messages', ours, theirs)
  const [tree, ...files] = r.stdout.trim().split('\n')
  if (r.code === 0 && tree) return { tree }
  return r.code === 1 ? { conflicts: files.filter(Boolean) } : { error: last(r.stderr) }
}

/** 把 origin/<target> 合进 PR 的分支、带租约推上去。成了回 null;停下来就回结果。 */
async function syncBranch(deps: CiLandDeps, pr: number, target: string, from: { branch: string; head: string }): Promise<CiLandResult | null> {
  const git = gitIn(deps)
  const tip = git('rev-parse', `origin/${target}`).stdout.trim()
  const m = mergeTree(git, from.head, tip)
  if ('conflicts' in m) return stop(CI_LAND_EXIT.conflict, `#${pr} 跟最新的 ${target} 冲突:${m.conflicts.join('、')}。分支没动,交给人处理`)
  const c = 'tree' in m ? git(...identityArgs((args) => git(...args)), 'commit-tree', m.tree, '-p', from.head, '-p', tip, '-m', `同步 ${target}(自动,合入 #${pr} 之前)`) : null
  const head = c?.code === 0 ? c.stdout.trim() : ''
  if (!head) return stop(CI_LAND_EXIT.precondition, `#${pr} 同步 ${target} 失败:${'error' in m ? m.error : last(c?.stderr ?? '')}`)
  // --no-verify:本机钩子认的是「这份内容本机跑过 verify」,刚合出来的树必然没有;它由下面那轮 PR CI 验。
  const push = () => git('push', '--no-verify', `--force-with-lease=refs/heads/${from.branch}:${from.head}`, 'origin', `${head}:refs/heads/${from.branch}`)
  let p = push()
  for (let i = 0; i < NET_BACKOFF_MS.length && p.code !== 0 && isNetworkError(p.stderr); i++) {
    await deps.sleep(NET_BACKOFF_MS[i]!)
    p = push()
  }
  if (p.code !== 0) return stop(CI_LAND_EXIT.moved, `#${pr} 同步 ${target} 后推不上去(分支被人动过?):${last(p.stderr)}`)
  deps.log(`#${pr} 落后 ${target}:已把最新的 ${target} 合进来(${from.head.slice(0, 8)} → ${head.slice(0, 8)}),等新的 CI`)
  // GitHub 认到新 head 之前别接着来:拿旧 head 看会以为还落后,或者把旧 CI 当成这一版的。
  for (let i = 0; i < HEAD_POLLS; i++) {
    const v = deps.exec('gh', ['pr', 'view', String(pr), '--json', 'headRefOid'], { cwd: deps.cwd })
    if (v.code === 0 && v.stdout.includes(head)) return null
    await deps.sleep(HEAD_POLL_MS)
  }
  return stop(CI_LAND_EXIT.timeout, `#${pr} 已同步并推上去(${head.slice(0, 8)}),但 GitHub 两分钟还没认到新 head:稍后重跑接着来`)
}
