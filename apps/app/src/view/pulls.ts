// 「开着的 PR」(2027-01-02)的纯视图模型:红的在前,再是能合的,再是别的。纯 TS,不碰 react / expo。
import type { PhonePullT } from '@wechat-cc/protocol'
import { t, type Lang, type MessageKey } from '../i18n'

export type PullRow = {
  key: string
  title: string
  /** 仓库 · #编号 · 检查怎么样(不能合时带上为什么)。 */
  line: string
  red: boolean
  failing: string | null
  fix: string | null
  /** 红着、却认不出会话 ⇒ 说一句为什么没有「交回去」。 */
  noSession: boolean
  /** 交回去那一句后来怎样了。 */
  sent: string | null
  merge: boolean
}
/** 确认合并认的是这一份:提交或目标分支一变,之前那一下就不算。 */
export const pullSeen = (p: Pick<PhonePullT, 'repo' | 'number' | 'head' | 'base'>) => `${p.repo}#${p.number}@${p.head}>${p.base}`
export const pullKey = (p: { repo: string; number: number }) => `${p.repo}#${p.number}`
const rank = (p: PhonePullT) => p.ci === 'fail' ? 0 : p.merge === 'ready' ? 1 : 2

export function pullRows(pulls: readonly PhonePullT[], lang: Lang): PullRow[] {
  return [...pulls].sort((a, b) => rank(a) - rank(b) || b.updated_at - a.updated_at).map(p => {
    const red = p.ci === 'fail'
    const ci = red ? t(lang, 'pulls.ciFail', { n: String(p.failing.length) }) : t(lang, p.ci === 'running' ? 'pulls.ciRunning' : p.ci === 'stopped' ? 'pulls.ciStopped' : p.ci === 'pass' ? 'pulls.ciPass' : 'pulls.ciNone')
    const why = p.draft ? t(lang, 'pulls.draft') : p.merge === 'conflict' ? t(lang, 'pulls.conflict', { base: p.base }) : p.merge === 'blocked' && (p.ci === 'pass' || p.ci === 'none') ? t(lang, 'pulls.blocked') : null
    return {
      key: pullKey(p), title: p.title, line: [p.repo, `#${p.number}`, ci, why].filter(Boolean).join(' · '), red,
      failing: red ? t(lang, 'pulls.failing', { names: p.failing.slice(0, 6).join('、') }) : null,
      fix: red && p.session && p.fix !== 'sent' && p.fix !== 'sending' ? t(lang, 'pulls.fix', { project: p.session.project }) : null, noSession: red && !p.session, merge: p.merge === 'ready',
      sent: red && p.fix ? t(lang, p.fix === 'failed' ? 'pulls.fixFailed' : p.fix === 'sending' ? 'pulls.fixSending' : 'pulls.fixed') : null,
    }
  })
}

const NOTES: Record<string, MessageKey> = {
  pull_moved: 'pulls.moved', not_found: 'pulls.moved', pull_not_ready: 'pulls.notReady', pull_no_session: 'pulls.noSession', busy: 'pulls.busy', cli_ended: 'pulls.ended', cli_remote: 'pulls.away', cli_offline: 'pulls.away',
  pull_unsure: 'pulls.unsure', uncertain: 'pulls.uncertain', timeout: 'pulls.uncertain', gh_missing: 'pulls.ghMissing', gh_auth: 'pulls.ghAuth',
}
export const pullNote = (code: string): MessageKey => NOTES[code] ?? 'pulls.failed'
