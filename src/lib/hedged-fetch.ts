/**
 * hedged-fetch — 一个请求迟迟没有回应时,把同一个请求再发一次,谁先回应用谁的。
 *
 * WHY(2026-12-25 主人的网关实测):同一个请求同时发两份,5.6 秒 / 35.3 秒、33.5 秒 / 5.5 秒、7.5 秒 / 25.4 秒 ——
 * 多半是单个请求卡在网关里,不是整个网关慢。再测 15 秒没回应的四次:原样补发赢了三次(30.9→28.6、34.4→23.1、超过 60→23.9),
 * 一次第一份先到。压的是特别久的那种,不是每次都变快。主脑最近四轮微信对话有三轮首字等了 95–148 秒,正常是 6 秒左右。
 *
 * 只用在没有副作用的请求上(模型补全:工具由我们自己执行,只执行被采用的那份)。每个请求最多多发一份。
 */
import type { FetchLike } from './timeout-fetch'

export interface HedgeOptions {
  /** 发出去多久还没拿到响应头就补发一份(ms)。 */
  afterMs: number
  /** 补发之前再核一次(网络守护);抛出 ⇒ 不补发,接着等第一份。 */
  beforeHedge?: (signal: AbortSignal) => Promise<void>
  onHedge?: () => void
}

type Settled = { ok: true; response: Response } | { ok: false; error: unknown }

const drop = (response: Response): void => { void response.body?.cancel().catch(() => {}) }

export function hedgedFetch(base: FetchLike, options: HedgeOptions): FetchLike {
  return async (input, init) => {
    const outer = init?.signal ?? undefined
    const aborts: AbortController[] = []
    const settled: (Settled | undefined)[] = []
    return new Promise<Response>((resolve, reject) => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (index: number, act: () => void) => {
        done = true
        clearTimeout(timer)
        aborts.forEach((a, i) => { if (i !== index) a.abort() })
        settled.forEach((s, i) => { if (i !== index && s?.ok) drop(s.response) })
        act()
      }
      /** 没有还在路上的了 ⇒ 交出第一份的结果(响应是错误状态也算结果,原样交给上层判)。 */
      const settleIfOver = () => {
        if (done || settled.some(s => s === undefined)) return
        const index = Math.max(0, settled.findIndex(s => s!.ok))
        const s = settled[index]!
        finish(index, () => { if (s.ok) resolve(s.response); else reject(s.error) })
      }
      const send = () => {
        const index = aborts.length, own = new AbortController()
        aborts.push(own)
        settled.push(undefined)
        const signal = outer ? AbortSignal.any([outer, own.signal]) : own.signal
        void (async () => base(input, { ...init, signal }))().then(
          response => {
            if (done) { drop(response); return }
            settled[index] = { ok: true, response }
            if (response.ok) finish(index, () => resolve(response))
            else settleIfOver()
          },
          error => {
            if (done) return
            settled[index] = { ok: false, error }
            settleIfOver()
          },
        )
      }
      send()
      timer = setTimeout(() => {
        if (done || outer?.aborted || settled[0]) return
        void (async () => {
          try {
            await options.beforeHedge?.(outer ?? new AbortController().signal)
            if (!done && !outer?.aborted && !settled[0]) { send(); options.onHedge?.() }
          } catch { /* 守护不放行 ⇒ 不补发 */ }
        })()
      }, options.afterMs)
    })
  }
}
