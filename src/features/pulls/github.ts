/**
 * 主人自己开着的 PR:一次问齐(所有仓库、检查结果、能不能合),经本机的 gh,用主人登录好的那个账号。
 * 这里只有读和「合并」一条写;合并钉死主人在手机上看到的那个 head,绝不带 --admin,GitHub 自己的规则照样管着。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { PhonePullT } from '@wechat-cc/protocol'

export type GhProblem = 'gh_missing' | 'gh_auth' | 'gh_offline'
export class GhError extends Error { constructor(readonly problem: GhProblem, detail = '') { super(detail || problem) } }
export type GhExec = (args: string[]) => Promise<string>

const CANDIDATES = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']
export function makeGh(exists: (p: string) => boolean = existsSync): GhExec {
  return args => new Promise((resolve, reject) => {
    const gh = CANDIDATES.find(exists) ?? (process.platform === 'win32' ? 'gh' : null)
    if (!gh) return reject(new GhError('gh_missing'))
    execFile(gh, args, { timeout: 30_000, maxBuffer: 16 << 20, windowsHide: true, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout))
      const why = String(stderr ?? '').trim()
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new GhError('gh_missing'))
      if (/gh auth login|not logged in|bad credentials|HTTP 401/i.test(why)) return reject(new GhError('gh_auth', why.slice(0, 200)))
      reject(new GhError('gh_offline', why.slice(0, 200)))
    })
  })
}

/** GitHub 那边的一条,比给手机的多两样:几时开的(认会话用)、没过的是哪几个作业(交给会话自己去看日志)。 */
export type Pull = Omit<PhonePullT, 'session' | 'fix'> & { created_at: number; jobs: string[] }

const PULL = `number title url isDraft createdAt updatedAt headRefOid headRefName baseRefName mergeable mergeStateStatus repository{nameWithOwner isArchived}
 commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{name status conclusion detailsUrl startedAt checkSuite{app{id} workflowRun{event workflow{id}}}} ... on StatusContext{context state createdAt}}}}}}}`
const LIST = `query{viewer{pullRequests(states:OPEN,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{${PULL}}}}}`
const ONE = `query($o:String!,$r:String!,$n:Int!){viewer{login} repository(owner:$o,name:$r){pullRequest(number:$n){author{login} state isInMergeQueue autoMergeRequest{enabledAt} ${PULL}}}}`

interface Node { __typename?: string; name?: string; status?: string; conclusion?: string | null; detailsUrl?: string | null; startedAt?: string | null; context?: string; state?: string; createdAt?: string; checkSuite?: { app?: { id: string } | null; workflowRun: { event: string; workflow: { id: string } } | null } | null }
interface Raw {
  number: number; title: string; url: string; isDraft: boolean; createdAt: string; updatedAt: string; headRefOid: string; headRefName: string; baseRefName: string
  mergeable: string; mergeStateStatus: string; repository: { nameWithOwner: string; isArchived: boolean }; state?: string; author?: { login: string } | null; isInMergeQueue?: boolean; autoMergeRequest?: object | null
  commits: { nodes: Array<{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: boolean }; nodes: Node[] } } | null } }> }
}
const OK = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
/** 没跑完就停掉的:不算红(不响),也绝不算过。 */
const STOPPED = new Set(['CANCELLED', 'STALE'])
/** 刚推上去检查还没登记全:一项都没有时从上次更新算,有的从最早那项开始算,过了这么久才当真就这些。 */
const SETTLE_MS = 3 * 60_000

export function pullOf(r: Raw, now = Date.now()): Pull {
  const ctx = r.commits.nodes[0]?.commit.statusCheckRollup?.contexts
  // 重跑过的检查出现两次:只认最后开始的那次。不同流程、不同触发里同名的各算各的
  const latest = new Map<string, Node>()
  for (const n of ctx?.nodes ?? []) {
    const key = JSON.stringify([n.__typename, n.checkSuite?.app?.id, n.checkSuite?.workflowRun?.workflow.id, n.checkSuite?.workflowRun?.event, n.name ?? n.context]), was = latest.get(key)
    if (!was || Date.parse(n.startedAt ?? n.createdAt ?? '') >= Date.parse(was.startedAt ?? was.createdAt ?? '')) latest.set(key, n)
  }
  const nodes = [...latest.values()], end = (n: Node) => n.__typename === 'CheckRun' ? n.status === 'COMPLETED' ? n.conclusion ?? '' : null : n.state === 'PENDING' || n.state === 'EXPECTED' ? null : n.state ?? ''
  const running = nodes.some(n => end(n) === null), stopped = nodes.some(n => STOPPED.has(end(n) ?? ''))
  const failed = nodes.filter(n => { const e = end(n); return e !== null && !OK.has(e) && !STOPPED.has(e) })
  const ci = failed.length ? 'fail' : running ? 'running' : stopped ? 'stopped' : nodes.length ? 'pass' : 'none'
  const starts = (ctx?.nodes ?? []).map(n => Date.parse(n.startedAt ?? n.createdAt ?? '')).filter(Number.isFinite)
  const passed = (ci === 'pass' || ci === 'none') && now - (starts.length ? Math.min(...starts) : Date.parse(r.updatedAt)) > SETTLE_MS
  return {
    repo: r.repository.nameWithOwner, number: r.number, title: r.title, url: r.url, head: r.headRefOid, branch: r.headRefName, base: r.baseRefName, draft: r.isDraft,
    created_at: Date.parse(r.createdAt), updated_at: Date.parse(r.updatedAt), ci, failing: failed.map(n => n.name ?? n.context ?? '').slice(0, 20),
    jobs: failed.flatMap(n => /\/actions\/runs\/\d+\/job\/(\d+)/.exec(n.detailsUrl ?? '')?.[1] ?? []).slice(0, 5),
    // 一页装不下的检查数不清 ⇒ 不敢说全绿,不给合
    merge: r.mergeable === 'CONFLICTING' ? 'conflict' : r.mergeable === 'UNKNOWN' || r.mergeStateStatus === 'UNKNOWN' ? 'unknown'
      : !r.isDraft && passed && !ctx?.pageInfo.hasNextPage && (r.mergeStateStatus === 'CLEAN' || r.mergeStateStatus === 'HAS_HOOKS') ? 'ready' : 'blocked',
  }
}

/** merged / queued 只在 GitHub 明说时才回;refused ⇒ 还开着、没排上;unsure ⇒ 问不到,不下结论。 */
export type MergeResult = 'merged' | 'queued' | 'refused' | 'unsure'
export interface Github {
  mine(): Promise<Pull[]>
  /** 现在的样子;不是主人自己开的、已经关了 ⇒ null。 */
  one(repo: string, n: number): Promise<Pull | null>
  merge(p: Pick<Pull, 'repo' | 'number' | 'head' | 'base'>): Promise<MergeResult>
}

export const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/

export function makeGithub(gh: GhExec): Github {
  const query = async <T>(q: string, vars: string[] = []): Promise<T> => {
    const out = await gh(['api', 'graphql', '-f', `query=${q}`, ...vars])
    const data = (JSON.parse(out) as { data?: T }).data
    if (!data) throw new GhError('gh_offline', 'graphql 没有给 data')
    return data
  }
  const raw = async (repo: string, n: number) => {
    const [o, r] = repo.split('/') as [string, string]
    const d = await query<{ viewer: { login: string }; repository: { pullRequest: Raw | null } | null }>(ONE, ['-f', `o=${o}`, '-f', `r=${r}`, '-F', `n=${n}`])
    const p = d.repository?.pullRequest
    return p && p.author?.login === d.viewer.login ? p : null
  }
  return {
    async one(repo, n) { const p = await raw(repo, n); return p?.state === 'OPEN' ? pullOf(p) : null },
    async mine() {
      const d = await query<{ viewer: { pullRequests: { nodes: Raw[] } } }>(LIST)
      return d.viewer.pullRequests.nodes.filter(r => !r.repository.isArchived).map(r => pullOf(r))
    },
    async merge({ repo, number: n, head, base }) {
      let failed = false
      try { await gh(['pr', 'merge', String(n), '-R', repo, '--squash', '--match-head-commit', head]) } catch { failed = true }
      // 命令的回应不作数(会丢,也可能只是排了队):看它现在到底怎样
      const now = await raw(repo, n).catch(() => null)
      // 合掉的、排上的得是主人看到的那一份:别人推了新的、改了目标,就不替它报喜
      const same = now?.headRefOid === head && now.baseRefName === base
      if (now?.state === 'MERGED') return same ? 'merged' : 'unsure'
      if (now?.state === 'OPEN' && (now.isInMergeQueue || now.autoMergeRequest)) return same ? 'queued' : 'unsure'
      return now && (failed || now.state === 'CLOSED') ? 'refused' : 'unsure'
    },
  }
}
