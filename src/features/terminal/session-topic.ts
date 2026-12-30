/**
 * session-topic.ts —— 终端会话「变了就告诉我」的主题(设计稿 docs/superpowers/specs/2026-12-14-island-design.md §4.2)。
 *
 * 屏幕顶上的小岛订它:GET /v1/subscribe/terminal?since=<cursor>&wait_ms=。以前各处读登记处都是轮询(桌面 10 秒、手机 15 秒),
 * 小岛要「抬眼就是对的」,所以照桌宠 presence 主题的做法(daemon/internal-api/presence-topic.ts)做成长轮询:
 * 内容变了 cursor 才加一,读的人手里的 cursor 和现在的不一样就马上回,一样就挂着等。
 *
 * 什么时候重算:
 *  - 有人戳(`poke`):登记处或终端那件事有写入(lib/write-hints 的 cli / matter 提示、matter-feed 的变化)。合并一小会儿再算一次;
 *  - 兜底:有人在等时每 slowMs 算一次 —— 「30 分钟没动静读成闲着」那一下没有写入,只能靠到点重算;
 *  - 没人在等就一次都不算,只记一笔「脏了」,下一个来问的人先重算。
 *
 * 不撒谎:读不出来给 null(路由回 503,小岛画成「联系不上」),不拿旧的一份顶。
 * cursor 从开机那一刻的毫秒数起跳:daemon 重启后,读的人手里旧的 cursor 一定对不上,马上拿到新内容。
 */
import { terminalBundle } from '@wechat-cc/protocol'
import type { TerminalTopicRowT } from '@wechat-cc/protocol/desktop-api'

/**
 * 小岛的一行 = 登记处的一行 + 能不能跳回终端 + 这条会话在哪个 app 里(terminal_app,包名)+ 还有几个小助手在做(没有就不带)。
 * 小岛拿包名和「此刻最前面的 app」比:会话所在的终端被切到前面待了一会儿,那一问就算主人去看过了(设计稿 §3)。
 * 包名怎么认只有 protocol 的 terminalBundle 一处,页面那边不再抄一份对照表。
 */
export function islandRow<Row extends object>(row: Row, focus: Pick<TerminalTopicRowT, 'terminal' | 'can_focus' | 'host'>, helpers = 0) {
  const app = focus.terminal ? terminalBundle(focus.terminal) : undefined
  return { ...row, ...focus, ...(app ? { terminal_app: app } : {}), ...(helpers > 0 ? { helpers } : {}) }
}

export interface SessionTopicPayload<Row> {
  cursor: number
  /** 读不出来 ⇒ null。 */
  sessions: Row[] | null
}

export interface SessionTopic<Row> {
  /** 登记处的某个写口变了。 */
  poke(): void
  /** since 为 null ⇒ 马上回(先确保内容是新算的);否则 cursor 和 since 不一样就马上回,一样就等到变化、maxMs 或 signal 中止。 */
  wait(since: number | null, maxMs: number, signal?: AbortSignal): Promise<SessionTopicPayload<Row>>
  /** 叫醒所有等着的、停掉计时器(daemon 关机)。 */
  dispose(): void
}

export interface SessionTopicDeps<Row> {
  /** 现在登记处里要给小岛的那几行。抛了 ⇒ 这一份是 null。 */
  list: () => Row[]
  now?: () => number
  /** 内容比这更旧时,来问的人先重算一次。 */
  freshMs?: number
  /** 有人在等时的兜底重算间隔。 */
  slowMs?: number
  debounceMs?: number
}

export function makeSessionTopic<Row>(d: SessionTopicDeps<Row>): SessionTopic<Row> {
  const now = d.now ?? (() => Date.now())
  const freshMs = d.freshMs ?? 2_000
  const slowMs = d.slowMs ?? 15_000
  const debounceMs = d.debounceMs ?? 30
  let cursor = now()
  let key: string | null = null
  let sessions: Row[] | null = null
  let dirty = true
  let evaluatedAt: number | null = null
  let disposed = false
  type Waiter = { since: number; finish: () => void }
  const waiters = new Set<Waiter>()
  let debounce: ReturnType<typeof setTimeout> | null = null
  let recheck: ReturnType<typeof setTimeout> | null = null
  const unref = (t: ReturnType<typeof setTimeout>) => { (t as { unref?: () => void }).unref?.() }

  const payload = (): SessionTopicPayload<Row> => ({ cursor, sessions })

  function evaluate(): void {
    dirty = false
    try { sessions = d.list() } catch { sessions = null }
    evaluatedAt = now()
    const next = JSON.stringify(sessions)
    if (next !== key) {
      key = next
      cursor++
      for (const w of [...waiters]) if (w.since !== cursor) w.finish()
    }
    arm()
  }

  /** 有人在等才排下一次兜底重算。 */
  function arm(): void {
    if (recheck) { clearTimeout(recheck); recheck = null }
    if (disposed || waiters.size === 0) return
    recheck = setTimeout(() => { recheck = null; evaluate() }, slowMs)
    unref(recheck)
  }

  return {
    poke() {
      if (disposed) return
      dirty = true
      // 没人在等就只记一笔「脏了」:下一个来问的人会先重算。
      if (waiters.size === 0 || debounce) return
      debounce = setTimeout(() => { debounce = null; if (!disposed) evaluate() }, debounceMs)
      unref(debounce)
    },
    async wait(since, maxMs, signal) {
      if (!disposed && (evaluatedAt === null || dirty || now() - evaluatedAt >= freshMs)) evaluate()
      if (since === null || since !== cursor || maxMs <= 0 || disposed || signal?.aborted) return payload()
      return new Promise<SessionTopicPayload<Row>>(resolve => {
        let done = false
        const waiter: Waiter = {
          since,
          finish: () => {
            if (done) return
            done = true
            clearTimeout(timer)
            signal?.removeEventListener('abort', waiter.finish)
            waiters.delete(waiter)
            if (waiters.size === 0) arm()
            resolve(payload())
          },
        }
        const timer = setTimeout(waiter.finish, maxMs)
        unref(timer)
        signal?.addEventListener('abort', waiter.finish, { once: true })
        waiters.add(waiter)
        if (!recheck) arm()
      })
    },
    dispose() {
      disposed = true
      if (debounce) { clearTimeout(debounce); debounce = null }
      if (recheck) { clearTimeout(recheck); recheck = null }
      for (const w of [...waiters]) w.finish()
    },
  }
}
