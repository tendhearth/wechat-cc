/**
 * PR 的状态和动作:隔几分钟问一遍 GitHub;检查从没红变成红 ⇒ 手机响一次(同一个提交只响一次);
 * 主人点「交回去修」⇒ 说给开它的那条会话,只说哪条 PR、怎么看日志 —— 日志是外来的字,让会话自己去读,不混进主人的话;
 * 主人点「合并」⇒ 现查一遍、钉死主人看到的提交和目标分支再合。
 */
import type { PhonePullT } from '@wechat-cc/protocol'
import { GhError, type GhProblem, type Github, type Pull } from './github'
import type { Trace } from './trace'

export const POLL_MS = 3 * 60_000
const FRESH_MS = 20_000
/** 手机没收到就下一拍再推,推这么久还不行就算了(打开列表也看得到)。 */
const RING_MS = 60 * 60_000
/** 同一个提交交回去过:这么久之内不再说第二遍。 */
const FIXING_MS = 30 * 60_000
const KEEP_MS = 30 * 86_400_000

/** 响过的 `仓库#编号@提交` → 几时;null ⇒ 第一次跑:已经红着的先记下,不补响。 */
export interface Told { load(): Record<string, number> | null; save(v: Record<string, number>): void }
export interface PullsDeps {
  github: Github
  trace: { scan(created: number): void; of: Trace }
  /** said:最近一句送进那条会话的窗口、后来怎样了。 */
  session(id: string): { project: string; source: string; said?: { id: string; state: string } } | null
  say(sessionId: string, text: string): Promise<{ ok: true; say_id?: string } | { ok: false; error: string }>
  /** 回 true ⇒ 手机收得到(推出去了,或者先替主人压着)。 */
  push(p: { title: string; body: string; repo: string; number: number }): boolean
  told: Told
  log(line: string): void
  now?: () => number
}
/** 主人在手机上看到的那一份。 */
export interface Seen { repo: string; number: number; head: string; base: string }
export type PullsView = { ok: true; pulls: PhonePullT[]; at: number; problem?: GhProblem } | { ok: false; error: GhProblem }
export type PullAct = { ok: true; session_id?: string; queued?: true } | { ok: false; error: string }

const keyOf = (p: { repo: string; number: number }) => `${p.repo}#${p.number}`
const headOf = (p: { repo: string; number: number; head: string }) => `${keyOf(p)}@${p.head}`

export function makePulls(d: PullsDeps) {
  const now = d.now ?? Date.now
  let got: Pull[] | null = null, at = 0, problem: GhProblem | undefined, asking: Promise<void> | null = null
  const acting = new Set<string>(), ringing = new Map<string, number>()
  const fixing = new Map<string, { session: string; say?: string; state?: string; at: number }>()

  /** 这个提交交回去了没有;没送进去的不算,可以再交。 */
  const fixOf = (p: Pick<Pull, 'repo' | 'number' | 'head'>): PhonePullT['fix'] => {
    const f = fixing.get(headOf(p))
    if (!f || now() - f.at > FIXING_MS) return undefined
    // 会话行上只留最近一句的结果:看到过就记下,后来说了别的也不忘
    const said = f.say ? d.session(f.session)?.said : undefined
    if (said && said.id === f.say) f.state = said.state
    return f.state === 'failed' || f.state === 'sending' ? f.state : 'sent'
  }
  const view = (p: Pull): PhonePullT => {
    const { jobs: _j, created_at: _c, ...rest } = p, id = d.trace.of(p.repo, p.number, p.created_at), s = id ? d.session(id) : null, fix = p.ci === 'fail' ? fixOf(p) : undefined
    return { ...rest, ...(id && s ? { session: { id, project: s.project, source: s.source } } : {}), ...(fix ? { fix } : {}) }
  }
  const tell = (pulls: Pull[]) => {
    const was = d.told.load(), told = Object.fromEntries(Object.entries(was ?? {}).filter(([k, t]) => now() - t < KEEP_MS || pulls.some(p => headOf(p) === k)))
    for (const p of pulls) {
      const key = headOf(p)
      if (p.ci !== 'fail' || told[key]) continue
      const since = ringing.get(key) ?? now()
      ringing.set(key, since)
      const rung = !!was && d.push({ title: `PR #${p.number} 的检查没过`, body: `${p.title}\n${p.repo} · ${p.failing.slice(0, 3).join('、')}`, repo: p.repo, number: p.number })
      if (was && !rung && now() - since < RING_MS) continue
      told[key] = now(); ringing.delete(key)
      if (was) d.log(`red ${key.slice(0, -31)} ${rung ? 'pushed' : 'gave up'}`)
    }
    if (!was || Object.keys(was).join() !== Object.keys(told).join()) d.told.save(told)
  }
  const scan = (since: number) => { try { d.trace.scan(since) } catch (e) { d.log(`trace: ${String(e)}`) } }
  const refresh = () => asking ??= (async () => {
    try {
      const pulls = await d.github.mine()
      got = pulls; at = now(); problem = undefined
      if (pulls.length) scan(Math.min(...pulls.map(p => p.created_at)))
      tell(pulls)
    } catch (e) {
      const next = e instanceof GhError ? e.problem : 'gh_offline'
      if (next !== problem) d.log(`github: ${e instanceof Error ? e.message : String(e)}`)
      problem = next
    } finally { asking = null }
  })()
  /** 动手前现查一遍:提交和目标分支还是不是主人看到的那一份。一条 PR 同时只做一件事;做完(成没成)都让列表重新问。 */
  const act = async (seen: Seen, run: (p: Pull) => Promise<PullAct>): Promise<PullAct> => {
    const key = keyOf(seen)
    if (acting.has(key)) return { ok: false, error: 'pull_busy' }
    acting.add(key)
    try {
      const p = await d.github.one(seen.repo, seen.number)
      return !p ? { ok: false, error: 'not_found' } : p.head !== seen.head || p.base !== seen.base ? { ok: false, error: 'pull_moved' } : await run(p)
    } catch (e) { return { ok: false, error: e instanceof GhError ? e.problem : 'gh_offline' } } finally { acting.delete(key); await asking; at = 0 }
  }

  return {
    poll: refresh,
    async list(): Promise<PullsView> {
      if (!got || now() - at > FRESH_MS) await refresh()
      return got ? { ok: true, pulls: got.map(view), at, ...(problem ? { problem } : {}) } : { ok: false, error: problem ?? 'gh_offline' }
    },
    /** session:手机上写着要交给的那条;这会儿认出来的不是它 ⇒ 不说,让主人重看。 */
    fix: (seen: Seen, session: string) => act(seen, async p => {
      if (p.ci !== 'fail') return { ok: false, error: 'pull_moved' }
      scan(p.created_at)
      const id = d.trace.of(p.repo, p.number, p.created_at)
      if (!id || !d.session(id)) return { ok: false, error: 'pull_no_session' }
      if (id !== session) return { ok: false, error: 'pull_moved' }
      const before = fixOf(p)
      if (before === 'sent' || before === 'sending') return { ok: true, session_id: id }
      const logs = p.jobs.map(j => `gh run view --job ${j} --log-failed -R ${p.repo}`)
      const r = await d.say(id, [
        `你开的 PR 检查没过:${p.url}(提交 ${p.head.slice(0, 9)})。请查明原因、修好、推到同一个分支,不要合并。`,
        logs.length ? `看没过的日志:\n${logs.join('\n')}` : `看是哪几项没过:gh pr checks ${p.number} -R ${p.repo}`,
      ].join('\n\n'))
      d.log(`fix ${keyOf(p)} → ${id.slice(0, 6)}: ${r.ok ? 'accepted' : r.error}`)
      if (!r.ok) return { ok: false, error: r.error }
      for (const [k, f] of fixing) if (now() - f.at > FIXING_MS) fixing.delete(k)
      fixing.set(headOf(p), { session: id, ...(r.say_id ? { say: r.say_id } : {}), at: now() })
      return { ok: true, session_id: id }
    }),
    merge: (seen: Seen) => act(seen, async p => {
      if (p.merge !== 'ready') return { ok: false, error: 'pull_not_ready' }
      const r = await d.github.merge(p)
      d.log(`merge ${headOf(p).slice(0, -31)} into ${p.base}: ${r}`)
      return r === 'merged' ? { ok: true } : r === 'queued' ? { ok: true, queued: true } : { ok: false, error: r === 'unsure' ? 'pull_unsure' : 'pull_not_ready' }
    }),
  }
}
export type Pulls = ReturnType<typeof makePulls>
