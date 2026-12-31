/**
 * away-say.ts — 主人从手机对「在另一台电脑上的会话」说一句(设计稿 2026-12-17 §4 ④ 家到手)。
 *
 * 不另写一套规矩:家里只把这句经那条加密连接交过去,在跑 / 等批准 / 开着窗口 / 已经结束怎么办,都由会话所在的那台
 * 按它自己「手机说一句」的规矩定(phone-actions.ts 的 say)。
 *
 * 一句话最多送一遍:断线不重发;交出去了没回音 ⇒ 'silent',照实说不确定,不当成没送到(主人重发就成了两遍)。
 */
import type { CliSessionInfo } from '../../app/cli-events'
import type { YiHub } from '../../app/yi-hub'
import { PHONE_CLI_SAY_MAX, type CliPhoneActions, type CliPhoneSayResult, type CliPhoneSayState } from './phone-actions'

type SayError = Extract<CliPhoneSayResult, { ok: false }>['error']
/** 那台只会回这几种;别的(版本不同)一律当接不上。 */
const ERRORS: ReadonlySet<string> = new Set<SayError>(['not_found', 'cli_session_busy', 'cli_session_ended', 'cli_session_gone', 'cli_folder_gone'])

/** 那台收下只是登记一下,用不了多久。 */
export const AWAY_SAY_MS = 10_000
/** 送进窗口的小进程最多跑 90 秒,那台等到有结果为止。 */
export const AWAY_SETTLE_MS = 100_000
const SETTLE_POLL_MS = 500
const ID = /^[A-Za-z0-9._:-]{1,200}$/
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export type AwaySayOutcome = { state: 'accepted'; say_id?: string } | { state: 'refused'; error: SayError } | { state: 'silent' }
export interface AwaySay {
  say(s: CliSessionInfo, text: string): Promise<AwaySayOutcome>
  /** 送进窗口那一句后来怎样了;连接断了 / 等不到 ⇒ null。 */
  settled(s: CliSessionInfo, sayId: string): Promise<Pick<CliPhoneSayState, 'state' | 'error'> | null>
}

/** 家里这一头。 */
export function makeAwaySay(deps: { hub: Pick<YiHub, 'cliSay'>; mine(handId: string): boolean }): AwaySay {
  return {
    async say(s, text) {
      if (!s.origin_agent || !deps.mine(s.origin_agent)) return { state: 'refused', error: 'cli_session_remote' }
      const r = await deps.hub.cliSay(s.origin_agent, { session_id: s.session_id, text }, AWAY_SAY_MS)
      if (!r.sent) return { state: 'refused', error: r.why === 'offline' ? 'cli_computer_offline' : 'cli_session_remote' }
      const a = r.result
      if (!isObj(a)) return { state: 'silent' }
      if (a.ok === true) return { state: 'accepted', ...(typeof a.say_id === 'string' && ID.test(a.say_id) ? { say_id: a.say_id } : {}) }
      return { state: 'refused', error: typeof a.error === 'string' && ERRORS.has(a.error) ? a.error as SayError : 'cli_session_remote' }
    },
    async settled(s, sayId) {
      if (!s.origin_agent) return null
      const r = await deps.hub.cliSay(s.origin_agent, { session_id: s.session_id, say_id: sayId }, AWAY_SETTLE_MS + 5_000)
      const a = r.sent ? r.result : null
      if (!isObj(a) || a.ok !== true || (a.state !== 'sent' && a.state !== 'failed')) return null
      return { state: a.state, ...(typeof a.error === 'string' && a.error ? { error: a.error.slice(0, 300) } : {}) }
    },
  }
}

/** 会话所在的那台:按这台自己的规矩说。starting:没开窗口时是另起一轮接着跑,它的钩子是静默的,要替它告诉家里;回的函数撤掉这一次。 */
export function makeAwaySayHandler(deps: { actions: Pick<CliPhoneActions, 'say' | 'lastSay'>; starting(sessionId: string): () => void }): (raw: unknown) => Promise<unknown> {
  return async raw => {
    const b = isObj(raw) ? raw : {}, id = b.session_id
    if (typeof id !== 'string' || !ID.test(id)) return { ok: false, error: 'invalid' }
    if (typeof b.say_id === 'string') {
      for (const until = Date.now() + AWAY_SETTLE_MS; Date.now() < until;) {
        const last = deps.actions.lastSay?.(id)
        if (!last || last.id !== b.say_id) return { ok: false, error: 'not_found' }
        if (last.state !== 'sending') return { ok: true, state: last.state, ...(last.error ? { error: last.error } : {}) }
        await new Promise<void>(r => { setTimeout(r, SETTLE_POLL_MS) })
      }
      return { ok: false, error: 'timeout' }
    }
    const text = typeof b.text === 'string' ? b.text.trim() : ''
    if (!text || text.length > PHONE_CLI_SAY_MAX || text.includes('\0')) return { ok: false, error: 'invalid' }
    const cancel = deps.starting(id)
    const r = await deps.actions.say(id, text)
    if (!r.ok || r.say_id) cancel()
    return r
  }
}
