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

/** GitHub 那边的一条,比给手机的多两样:几时开的(认会话用)、没过的检查各是哪个作业(取日志用)。 */
export type Pull = Omit<PhonePullT, 'session'> & { created_at: number; failed: Array<{ name: string; job: string | null }> }

const PULL = `number title url isDraft createdAt updatedAt headRefOid headRefName baseRefName mergeable mergeStateStatus repository{nameWithOwner isArchived}
 commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{name status conclusion detailsUrl startedAt} ... on StatusContext{context state createdAt}}}}}}}`
const LIST = `query{viewer{pullRequests(states:OPEN,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{${PULL}}}}}`
const ONE = `query($o:String!,$r:String!,$n:Int!){viewer{login} repository(owner:$o,name:$r){pullRequest(number:$n){author{login} state ${PULL}}}}`

interface Node { __typename?: string; name?: string; status?: string; conclusion?: string | null; detailsUrl?: string | null; startedAt?: string | null; context?: string; state?: string; createdAt?: string }
interface Raw {
  number: number; title: string; url: string; isDraft: boolean; createdAt: string; updatedAt: string; headRefOid: string; headRefName: string; baseRefName: string
  mergeable: string; mergeStateStatus: string; repository: { nameWithOwner: string; isArchived: boolean }; state?: string; author?: { login: string } | null
  commits: { nodes: Array<{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: boolean }; nodes: Node[] } } | null } }> }
}
const RED = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'ERROR'])

export function pullOf(r: Raw): Pull {
  const ctx = r.commits.nodes[0]?.commit.statusCheckRollup?.contexts
  // 重跑过的检查同名出现两次:只认最后开始的那次
  const latest = new Map<string, Node>()
  for (const n of ctx?.nodes ?? []) {
    const key = `${n.__typename}:${n.name ?? n.context ?? ''}`, was = latest.get(key)
    if (!was || Date.parse(n.startedAt ?? n.createdAt ?? '') >= Date.parse(was.startedAt ?? was.createdAt ?? '')) latest.set(key, n)
  }
  const nodes = [...latest.values()]
  const failed = nodes.filter(n => RED.has(n.conclusion ?? n.state ?? '')).map(n => ({ name: n.name ?? n.context ?? '', job: /\/actions\/runs\/\d+\/job\/(\d+)/.exec(n.detailsUrl ?? '')?.[1] ?? null }))
  const running = nodes.some(n => n.__typename === 'CheckRun' ? n.status !== 'COMPLETED' : n.state === 'PENDING' || n.state === 'EXPECTED')
  const ci = failed.length ? 'fail' : running ? 'running' : nodes.length ? 'pass' : 'none'
  return {
    repo: r.repository.nameWithOwner, number: r.number, title: r.title, url: r.url, head: r.headRefOid, branch: r.headRefName, base: r.baseRefName, draft: r.isDraft,
    created_at: Date.parse(r.createdAt), updated_at: Date.parse(r.updatedAt), ci, failing: failed.map(f => f.name).slice(0, 20), failed,
    // 一页装不下的检查数不清 ⇒ 不敢说全绿,不给合
    merge: r.mergeable === 'CONFLICTING' ? 'conflict' : r.mergeable === 'UNKNOWN' || r.mergeStateStatus === 'UNKNOWN' ? 'unknown'
      : !r.isDraft && (ci === 'pass' || ci === 'none') && !ctx?.pageInfo.hasNextPage && (r.mergeStateStatus === 'CLEAN' || r.mergeStateStatus === 'HAS_HOOKS') ? 'ready' : 'blocked',
  }
}

export interface Github {
  mine(): Promise<Pull[]>
  /** 现在的样子;不是主人自己开的、已经关了 ⇒ null。 */
  one(repo: string, n: number): Promise<Pull | null>
  /** 没过的那个作业最后几行;取不到 ⇒ 空。 */
  failedLog(repo: string, job: string): Promise<string>
  merge(repo: string, n: number, head: string): Promise<{ ok: true; queued: boolean } | { ok: false }>
}

export const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/

export function makeGithub(gh: GhExec): Github {
  const query = async <T>(q: string, vars: string[] = []): Promise<T> => {
    const out = await gh(['api', 'graphql', '-f', `query=${q}`, ...vars])
    const data = (JSON.parse(out) as { data?: T }).data
    if (!data) throw new GhError('gh_offline', 'graphql 没有给 data')
    return data
  }
  const one: Github['one'] = async (repo, n) => {
    const [o, r] = repo.split('/') as [string, string]
    const d = await query<{ viewer: { login: string }; repository: { pullRequest: Raw | null } | null }>(ONE, ['-f', `o=${o}`, '-f', `r=${r}`, '-F', `n=${n}`])
    const p = d.repository?.pullRequest
    return p && p.state === 'OPEN' && p.author?.login === d.viewer.login ? pullOf(p) : null
  }
  return {
    one,
    async mine() {
      const d = await query<{ viewer: { pullRequests: { nodes: Raw[] } } }>(LIST)
      return d.viewer.pullRequests.nodes.filter(r => !r.repository.isArchived).map(pullOf)
    },
    async failedLog(repo, job) {
      try { return await gh(['run', 'view', '--job', job, '--log-failed', '-R', repo]) } catch { return '' }
    },
    async merge(repo, n, head) {
      try { await gh(['pr', 'merge', String(n), '-R', repo, '--squash', '--match-head-commit', head]) }
      catch (e) {
        // 回应丢了不等于没合:问一遍再下结论
        const now = await one(repo, n).catch(() => undefined)
        if (now === undefined) throw e
        if (now) return { ok: false }
      }
      return { ok: true, queued: (await one(repo, n).catch(() => null)) !== null }
    },
  }
}
