import { type PermissionDisplay } from '@wechat-cc/protocol'
/**
 * cli-events.ts — 主人自己在终端开的 claude / codex 会话,经两家的 hooks 报进来的
 * 事件,在这里决定「发不发、发到哪个面、怎么措辞」(spec 2026-09-09-cli-hook-push-design)。
 *
 * 纯逻辑:没有 HTTP、没有 ilink。发送、桌面通知、空闲探针、share_page 都由调用方注入。
 *
 * 在场判断(§5):主信号是「这台电脑有没有人在用」(空闲秒数),副信号是「这条会话
 * 最近敲没敲字」。人在电脑前 ⇒ 落桌面通知;机器空闲够久 ⇒ 走微信。不看手机那头
 * 的活动 —— 主人可能半天不回,那不说明他不在。
 *
 * 为什么要压一段时间再发:Stop 之后主人在场多半会马上再输入(UserPromptSubmit),那就撤;
 * 权限同理但压得短。发送失败只记日志、丢弃 —— 断线不重试。
 */

import { PRESENT_IDLE_S } from '../lib/owner-presence'
import { cliSourceLabel } from '../domain/cli-session-digest'
import { sortCliSessionViews, toCliSessionView } from '../domain/cli-session-view'
import { stripMarkdown, summarizeOneLine as oneLine } from '../domain/one-line'
import type { CliSessionIdentity, CliSessionListOptions, CliSessionRow, CliSessionStore, CliSessionView } from '../ports/cli-session'
import type { TerminalTurnLog } from '../ports/terminal-turns'

export type CliSource = 'claude' | 'codex' | 'cursor'
/** 会话的来源:钩子来的三种,加上没有钩子、由手那台读对话库记下的 agy。 */
export type CliSessionSource = CliSource | 'agy'
export type CliEventKind = 'stop' | 'prompt' | 'permission' | 'session_end'

export interface CliEvent {
  source: CliSource
  kind: CliEventKind
  session_id: string
  cwd: string
  /** stop 的最后一句 / permission 的工具摘要。 */
  text?: string
  /**
   * prompt 不是主人敲的,是 harness 自己塞的(/loop 唤醒、后台任务通知……)。
   * 这种 prompt 不算「主人回来了」:不撤待发、不刷在场、不重置「已推过」。
   * 不然一个自跑的循环每个 tick 都会推一条(2026-09-09 真机就是这么刷的)。
   */
  automated?: boolean
  /** hook 那头的 transcript 路径(「看 码」用它渲染会话尾巴)。 */
  transcript_path?: string
  /** hook 那头探到的本机空闲秒数;探不到就不带。 */
  idle_s?: number
  /** hook 那头的主机名。与 daemon 所在机器不同 ⇒ 「那边」。 */
  terminal?: import('@wechat-cc/protocol').TerminalLocation | undefined
  machine?: string
  /** 经 A2A 从哪只手转来的(脑侧由已验证的 agent id 填,永远不信 body 里的)。 */
  origin_agent?: string
  /** 这条会话的轮和步由那台电脑送来(features/terminal/follow-home.ts);这里照常登记和推送,不再各写一份。 */
  mirrored?: boolean
}

export type CliEventAction = 'scheduled' | 'cancelled' | 'cleared' | 'noop'

/** Stop 之后压多久再发 —— 主人在场时这段时间内多半会再敲一句。 */
export const STOP_HOLD_MS = 45_000
/** 权限请求压多久 —— 在场的话几秒内就答了。 */
export const PERMISSION_HOLD_MS = 20_000
/** 最多同时跟踪的会话数;超出丢最旧的。 */
export const MAX_TRACKED_SESSIONS = 64
/** 从主人敲下 prompt 到 Stop 不足这么久 ⇒ 「快问快答」,主人多半还在屏幕前,不推。 */
export const MIN_TURN_MS = 90_000
/** 最近这么久内敲过 prompt ⇒ 在场(没有空闲秒数时的副信号)。 */
export const PRESENT_WINDOW_MS = 180_000
/** 机器上次键鼠输入距今不足这么多秒 ⇒ 有人在用这台电脑(和一件事的提议同一个阈值,lib/owner-presence.ts)。 */
export { PRESENT_IDLE_S }
/** hook 报来的空闲秒数多久内算新鲜。 */
export const IDLE_FRESH_MS = 5 * 60_000
/** 刚在微信里问过这条会话的权限(卡片就是通知)⇒ 这段时间内的「等你批准」提醒不重复推。 */
export const RELAY_SUPPRESS_MS = 60_000
/** 完整放进微信的最后一句上限;更长的走 share_page 附链接。 */
export const INLINE_MAX = 1200
/** 多条会话先后完成,这段时间内的合成一条发。 */
export const DIGEST_WINDOW_MS = 15_000
const DESKTOP_BODY_MAX = 120
/** 登记处里 Stop 那一句的长度上限(一行)。 */
const SESSION_SUMMARY_MAX = 200
const MAX_SESSION_STATES = 256

export type CliPresence = 'present' | 'away' | 'unknown'

export interface CliSessionInfo {
  session_id: string
  source: CliSessionSource
  cwd: string
  machine?: string
  transcript_path?: string
  origin_agent?: string
  lastSeenAt: number
}

export interface CliEventHubDeps {
  /** 推到主人微信。sent = 送出去了;rejected = 微信那边拒了(如 errcode=-2);no_target = 没有主人 chat / 没接外发。 */
  /** `appDelivered`:同一批已经交给手机推送了(交给中继,不是手机确认)。微信的主动推送窗口已知关着时,调用方据此不再去撞一定被拒的那一次(回 'skipped')。 */
  send: (text: string, ctx?: { appDelivered: boolean }) => Promise<'sent' | 'rejected' | 'no_target' | 'skipped'>
  /**
   * 第二个出口:主人手机 app 的原生推送(中继 v2)。与微信并列、互不牵连 —— 同一批、同一套在场 /
   * 快问快答 / 合并窗判断,合并窗到点时两边各发一次;微信拒了(errcode=-2)app 照样收到。
   * 同步、只投不等:失败由调用方记日志丢弃,不重试。缺席 ⇒ 只有微信,同改造前。
   */
  /** 回 true = 至少有一台手机交给了推送中继(不是手机确认收到);没接 / 没设备 / 没交出去 ⇒ false。 */
  pushApp?: (items: CliPushItem[]) => boolean | void
  /**
   * 微信拒了(或抛了)、手机也没交出去 ⇒ 这一批当时谁也没收到。交给调用方记下,等主人那边能收到时补说
   * (不带码:码会过期)。12-16~18 真机:手机 App 断着,两天丢了约百条,主人不知道。缺席 ⇒ 照旧只记日志。
   */
  keepMissed?: (items: CliPushItem[], episode: { first: boolean }) => void
  projectName: (cwd: string) => string
  log: (tag: string, line: string) => void
  /** 人在电脑前时的面。缺席 ⇒ 在场时干脆不发(人就在终端前)。 */
  notifyDesktop?: (title: string, body: string) => Promise<boolean>
  /** 发送时刻再探一次本机空闲(只对本机会话)。 */
  machineIdle?: () => Promise<number | null>
  /** 超长全文 → 页面链接;缺席或失败 ⇒ 截断。 */
  sharePage?: (title: string, markdown: string) => Promise<string | null>
  /** daemon 所在机器的主机名;事件里的 machine 与之不同 ⇒ 「那边」。 */
  localMachine?: string
  holds?: { stop?: number; permission?: number }
  now?: () => number
  /**
   * 终端会话登记处(v76,cli-session-store.ts)。有它 ⇒ 状态落库、「看 码」「@码」按库找,
   * daemon 重启也认得;缺席(老测试)⇒ 只用内存表,同改造前。
   */
  store?: CliSessionStore
  /** 终端会话成为一件事(M4a):钩子事件同时写进这件事的轮与步(和登记处并行)。缺席 ⇒ 只写登记处。写不上只记日志。 */
  turns?: TerminalTurnLog
}

/** 推给手机 app 的一条(结构化,措辞由 daemon 那头定;core 不碰推送协议)。 */
export interface CliPushItem {
  kind: 'stop' | 'permission'
  source: CliSource
  session_id: string
  projectName: string
  /** 「那边」的主机名;本机会话不带。 */
  remoteMachine?: string
  /** 最后一句 / 工具摘要压成的一行(去 markdown);可能为空串。 */
  summary: string
}

/** 权限请求里登记处用得到的那几样(CliPermissionRequest 的子集,不 import 它免得成环)。 */
export interface CliPermissionAsk extends CliSessionIdentity {
  /** 权限请求只从钩子来;agy 没有钩子。 */
  source: CliSource
  tool_name: string
  summary?: string | undefined
  display?: PermissionDisplay | undefined
  execution_cwd?: string | undefined
  truncated?: boolean | undefined
  /** hook 等到几点:手机上的卡挂到那时,登记处到那时都算「等你」。 */
  deadline_at?: number | undefined
  /** 开出去的码:一个码一张卡。 */
  hash?: string | undefined
}

export interface CliEventHub {
  ingest(ev: CliEvent): CliEventAction
  /**
   * 主人在不在这条会话前。可传一份刚探到的空闲秒数(权限中继的 POST 带着);
   * 没有就用最近报来的(新鲜的)或本机现探;都没有回落到「最近敲没敲字」。
   */
  presence(sessionId: string, idleS?: number | null): Promise<CliPresence>
  /** 权限中继刚在微信里问过这条会话 ⇒ 之后 RELAY_SUPPRESS_MS 内的 permission 提醒不推。 */
  notePermissionRelay(sessionId: string): void
  /** 见过的会话(「看 码」「@码」按前缀找)。 */
  lookup(codePrefix: string): CliSessionInfo | null
  sessions(): CliSessionInfo[]
  /** 只登记、不推:手侧把事件转给脑时,本机登记处也记一笔。 */
  observe(ev: CliEvent): void
  /** 权限请求来了(中继 open 时,在场判断之前):登记处记 waiting + 等批准的那一项。 */
  permissionAsked(req: CliPermissionAsk): void
  /** 中继有了结果:allow / deny ⇒ 回到 running;过期 / 没送到 ⇒ 终端自己会问,仍是 waiting。 */
  permissionSettled(sessionId: string, status: string, ownerPermission?: import('../domain/permission-rules/types').RememberHistory, hash?: string): boolean
  /** 登记处的列表(内部 API / 手机):等你批准的在前,其余按最近事件倒序;stale 已折算。 */
  list(opts?: CliSessionListOptions): CliSessionView[]
  pending(): { session_id: string; kind: CliEventKind }[]
  /** 把合并窗里攒着的立刻发掉(测试 / 关机用)。 */
  flush(): Promise<void>
  dispose(): void
}

interface Pending { kind: CliEventKind; timer: ReturnType<typeof setTimeout> }
interface SessionState {
  info: CliSessionInfo
  lastPromptAt?: number
  pushedSincePrompt: boolean
  lastRelayAt?: number
  lastIdle?: { s: number; at: number }
}

export function makeCliEventHub(deps: CliEventHubDeps): CliEventHub {
  const stopHold = deps.holds?.stop ?? STOP_HOLD_MS
  const permissionHold = deps.holds?.permission ?? PERMISSION_HOLD_MS
  const now = deps.now ?? (() => Date.now())
  // Map 保持插入顺序 ⇒ 第一个就是最旧的。
  const pending = new Map<string, Pending>()
  const sessions = new Map<string, SessionState>()
  let outbox: { text: string; item: CliPushItem }[] = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null

  function state(ev: Pick<CliEvent, 'session_id' | 'source' | 'cwd' | 'machine' | 'transcript_path' | 'origin_agent'>): SessionState {
    let st = sessions.get(ev.session_id)
    if (!st) {
      st = { info: { session_id: ev.session_id, source: ev.source, cwd: ev.cwd, lastSeenAt: now() }, pushedSincePrompt: false }
      while (sessions.size >= MAX_SESSION_STATES) {
        const oldest = sessions.keys().next().value
        if (oldest === undefined) break
        sessions.delete(oldest)
      }
      sessions.set(ev.session_id, st)
    }
    st.info.lastSeenAt = now()
    st.info.cwd = ev.cwd
    if (ev.machine) st.info.machine = ev.machine
    if (ev.transcript_path) st.info.transcript_path = ev.transcript_path
    if (ev.origin_agent) st.info.origin_agent = ev.origin_agent
    return st
  }

  /** 登记处写失败只记日志 —— 推送那条路不能因为库出错就断。 */
  function persist(what: string, fn: (store: CliSessionStore) => void): void {
    if (!deps.store) return
    try { fn(deps.store) } catch (err) { deps.log('CLI_SESSIONS', `${what} failed: ${err instanceof Error ? err.message : String(err)}`) }
  }

  function record(ev: CliEvent, t: number): void {
    persist(`record ${ev.kind} ${short(ev.session_id)}`, (store) => {
      store.touch(ev, t)
      // 状态 / 最近一句 / 等你那一项从那件事推(M4d),登记处只记最近一次发问:harness 自己塞的 prompt 不算主人敲字。
      if (ev.kind === 'prompt' && !ev.automated) store.seen(ev.session_id, t, { promptAt: t })
    })
    turnsDo(`turn ${ev.kind} ${short(ev.session_id)}`, (turns) => turns.event(ev, t))
  }

  /** 这件事的轮与步(M4a)写失败只记日志 —— 钩子的回包和推送那条路都不能因此断。 */
  function turnsDo(what: string, fn: (turns: TerminalTurnLog) => boolean | void): boolean {
    if (!deps.turns) return false
    try { return fn(deps.turns) !== false }
    catch (err) { deps.log('CLI_TURNS', `${what} failed: ${err instanceof Error ? err.message : String(err)}`); return false }
  }

  function isLocal(machine: string | undefined): boolean {
    return !machine || !deps.localMachine || machine === deps.localMachine
  }

  function cancel(sessionId: string): boolean {
    const p = pending.get(sessionId)
    if (!p) return false
    clearTimeout(p.timer)
    pending.delete(sessionId)
    return true
  }

  async function idleFor(sessionId: string, machine: string | undefined, fresh?: number | null): Promise<number | null> {
    if (typeof fresh === 'number') return fresh
    const st = sessions.get(sessionId)
    if (st?.lastIdle && now() - st.lastIdle.at < IDLE_FRESH_MS) return st.lastIdle.s
    if (isLocal(machine) && deps.machineIdle) {
      try { return await deps.machineIdle() } catch { return null }
    }
    return null
  }

  /** 这一段「两头都没送到」已经开始了:微信再送到一次才算结束。 */
  let missedEpisode = false

  async function flush(): Promise<void> {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
    if (outbox.length === 0) return
    const batch = outbox
    outbox = []
    // app 先投(同步、只投不等):微信那边拒了 / 抛了都不影响手机这一路。
    let appDelivered = false
    if (deps.pushApp) {
      try { appDelivered = deps.pushApp(batch.map(b => b.item)) === true }
      catch (err) { deps.log('CLI_PUSH', `app push failed (${batch.length} item(s)): ${err instanceof Error ? err.message : String(err)}`) }
    }
    const text = batch.length === 1 ? batch[0]!.text : batch.map(b => b.text).join('\n\n— — —\n\n')
    const missed = () => {
      if (appDelivered || !deps.keepMissed) return
      const first = !missedEpisode
      missedEpisode = true
      try { deps.keepMissed(batch.map(b => b.item), { first }) }
      catch (err) { deps.log('CLI_PUSH', `keep missed failed: ${err instanceof Error ? err.message : String(err)}`) }
    }
    try {
      const outcome = await deps.send(text, { appDelivered })
      if (outcome === 'rejected') missed()
      else if (outcome === 'sent') missedEpisode = false
      // 服务端拒了(如 ilink errcode=-2)不能记成「已发」:那正是「出了错但没人知道」。
      deps.log('CLI_PUSH', outcome === 'sent' ? `sent ${batch.length} item(s) to wechat`
        : outcome === 'rejected' ? `not delivered (${batch.length} item(s)): wechat refused the send`
        : outcome === 'skipped' ? `skip wechat (${batch.length} item(s)): proactive window closed, handed to phone push`
        : `dropped ${batch.length} item(s): no operator chat or no sender`)
    } catch (err) {
      // 不重试:外发那一层自己有退避;这里排队只会在断线时堆成风暴。
      deps.log('CLI_PUSH', `send failed (${batch.length} item(s)): ${err instanceof Error ? err.message : String(err)}`)
      missed()
    }
  }

  function enqueue(text: string, item: CliPushItem): void {
    outbox.push({ text, item })
    if (!flushTimer) {
      flushTimer = setTimeout(() => { void flush() }, DIGEST_WINDOW_MS)
      ;(flushTimer as { unref?: () => void }).unref?.()
    }
  }

  async function fire(ev: CliEvent): Promise<void> {
    pending.delete(ev.session_id)
    const projectName = safeProjectName(deps.projectName, ev.cwd)
    const st = state(ev)
    if (ev.kind === 'stop') st.pushedSincePrompt = true
    const idle = await idleFor(ev.session_id, ev.machine)
    const header = formatCliHeader(ev, projectName, deps.localMachine)
    if (idle !== null && idle < PRESENT_IDLE_S) {
      // 人就在这台电脑前:落桌面,不进微信。没有桌面面就算了 —— 终端就在眼前。
      const body = ev.text ? summarizeOneLine(stripMarkdown(ev.text), DESKTOP_BODY_MAX) : ''
      const ok = deps.notifyDesktop ? await deps.notifyDesktop(header, body).catch(() => false) : false
      deps.log('CLI_PUSH', `${ok ? 'desktop' : 'skip'} ${ev.source}/${ev.kind} ${short(ev.session_id)}: machine idle ${Math.round(idle)}s`)
      return
    }
    let link: string | null = null
    const full = ev.text ? stripMarkdown(ev.text) : ''
    if (full.length > INLINE_MAX && deps.sharePage) {
      try { link = await deps.sharePage(header, ev.text!) } catch { link = null }
    }
    const remote = ev.machine && deps.localMachine && ev.machine !== deps.localMachine ? ev.machine : undefined
    enqueue(formatCliPush(ev, projectName, { localMachine: deps.localMachine, link }), {
      kind: ev.kind === 'permission' ? 'permission' : 'stop',
      source: ev.source, session_id: ev.session_id, projectName,
      ...(remote ? { remoteMachine: remote } : {}),
      summary: full ? summarizeOneLine(full, SESSION_SUMMARY_MAX) : '',
    })
    deps.log('CLI_PUSH', `queued ${ev.source}/${ev.kind} ${short(ev.session_id)}${idle === null ? '' : ` (machine idle ${Math.round(idle)}s)`}`)
  }

  function schedule(ev: CliEvent, ms: number): CliEventAction {
    cancel(ev.session_id)
    while (pending.size >= MAX_TRACKED_SESSIONS) {
      const oldest = pending.keys().next().value
      if (oldest === undefined) break
      cancel(oldest)
    }
    const timer = setTimeout(() => { void fire(ev) }, ms)
    ;(timer as { unref?: () => void }).unref?.()
    pending.set(ev.session_id, { kind: ev.kind, timer })
    return 'scheduled'
  }

  return {
    ingest(ev) {
      const t = now()
      record(ev, t)
      const st = state(ev)
      if (typeof ev.idle_s === 'number') st.lastIdle = { s: ev.idle_s, at: t }
      switch (ev.kind) {
        case 'stop': {
          // 这次敲字之后已经推过「完成了」:再多的 Stop(自动续跑、循环 tick)
          // 都不是新消息 —— 主人没说话,就最多告诉他一次。
          if (st.pushedSincePrompt) { deps.log('CLI_PUSH', `skip stop ${short(ev.session_id)}: already pushed since last prompt`); return 'noop' }
          if (st.lastPromptAt !== undefined && t - st.lastPromptAt < MIN_TURN_MS) {
            deps.log('CLI_PUSH', `skip stop ${short(ev.session_id)}: quick turn (${Math.round((t - st.lastPromptAt) / 1000)}s)`)
            return 'noop'
          }
          return schedule(ev, stopHold)
        }
        case 'permission': {
          if (st.lastRelayAt !== undefined && t - st.lastRelayAt < RELAY_SUPPRESS_MS) {
            deps.log('CLI_PUSH', `skip permission ${short(ev.session_id)}: relayed to wechat ${Math.round((t - st.lastRelayAt) / 1000)}s ago`)
            return 'noop'
          }
          return schedule(ev, permissionHold)
        }
        case 'prompt': {
          if (ev.automated) { deps.log('CLI_PUSH', `ignore automated prompt ${short(ev.session_id)}`); return 'noop' }
          st.lastPromptAt = t
          st.pushedSincePrompt = false
          return cancel(ev.session_id) ? 'cancelled' : 'noop'
        }
        case 'session_end':
          sessions.delete(ev.session_id)
          return cancel(ev.session_id) ? 'cleared' : 'noop'
      }
    },
    async presence(sessionId, idleS) {
      const st = sessions.get(sessionId)
      const idle = await idleFor(sessionId, st?.info.machine, idleS)
      if (idle !== null) return idle < PRESENT_IDLE_S ? 'present' : 'away'
      if (!st || st.lastPromptAt === undefined) return 'unknown'
      return now() - st.lastPromptAt < PRESENT_WINDOW_MS ? 'present' : 'away'
    },
    notePermissionRelay(sessionId) {
      const st = sessions.get(sessionId)
      if (st) st.lastRelayAt = now()
      else sessions.set(sessionId, { info: { session_id: sessionId, source: 'claude', cwd: '', lastSeenAt: now() }, pushedSincePrompt: false, lastRelayAt: now() })
    },
    lookup(codePrefix) {
      const p = codePrefix.trim().toLowerCase()
      if (!p) return null
      if (deps.store) {
        try {
          const row = deps.store.findByPrefix(p)
          if (row) return rowInfo(row)
        } catch (err) { deps.log('CLI_SESSIONS', `lookup failed: ${err instanceof Error ? err.message : String(err)}`) }
      }
      let best: CliSessionInfo | null = null
      for (const st of sessions.values()) {
        if (!st.info.session_id.toLowerCase().startsWith(p)) continue
        if (!best || st.info.lastSeenAt > best.lastSeenAt) best = st.info
      }
      return best
    },
    sessions() {
      if (deps.store) {
        try { return deps.store.list({ limit: MAX_SESSION_STATES }).map(rowInfo) }
        catch (err) { deps.log('CLI_SESSIONS', `list failed: ${err instanceof Error ? err.message : String(err)}`) }
      }
      return [...sessions.values()].map(s => ({ ...s.info })).sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    },
    observe(ev) {
      record(ev, now())
      if (ev.kind === 'session_end') sessions.delete(ev.session_id)
      else state(ev)
    },
    permissionAsked(req) {
      const t = now()
      state({ session_id: req.session_id, source: req.source, cwd: req.cwd, machine: req.machine })
      persist(`permission ${short(req.session_id)}`, (store) => {
        store.touch(req, t)
      })
      turnsDo(`turn permission ${short(req.session_id)}`, (turns) => turns.permissionAsked(req, t))
    },
    permissionSettled(sessionId, status, ownerPermission, hash) {
      // 任何结果都收掉那张卡(那件事里,turns.permissionSettled):timeout / undelivered 之后终端自己问,主人在终端前答,
      // 不会再有事件,留着就会一直挂「等你批准」(评审 10-15 #1)。还在等的那一刻算一次动静(同以前 waiting → running)。
      persist(`permission settled ${short(sessionId)}`, (store) => {
        if (store.get(sessionId)?.status === 'waiting') store.seen(sessionId, now())
      })
      return turnsDo(`turn permission settled ${short(sessionId)}`, (turns) => turns.permissionSettled(sessionId, status, ownerPermission, hash))
    },
    list(opts) {
      const t = now()
      if (deps.store) {
        try { return sortCliSessionViews(deps.store.list(opts).map(r => toCliSessionView(r, t))) }
        catch (err) { deps.log('CLI_SESSIONS', `list failed: ${err instanceof Error ? err.message : String(err)}`); return [] }
      }
      // 没接登记处(老测试):内存表里没有状态,一律当 idle。
      return sortCliSessionViews([...sessions.values()].filter(s => s.info.cwd).map(s => toCliSessionView({
        session_id: s.info.session_id, source: s.info.source, cwd: s.info.cwd, machine: s.info.machine ?? null,
        transcript_path: s.info.transcript_path ?? null, origin_agent: s.info.origin_agent ?? null, status: 'idle',
        last_event_at: s.info.lastSeenAt, last_prompt_at: s.lastPromptAt ?? null, last_summary: null,
        pending_tool: null, pending_summary: null, pending_at: null, created_at: s.info.lastSeenAt,
      }, t))).slice(0, opts?.limit ?? MAX_SESSION_STATES)
    },
    pending() {
      return [...pending.entries()].map(([session_id, p]) => ({ session_id, kind: p.kind }))
    },
    flush,
    dispose() {
      for (const p of pending.values()) clearTimeout(p.timer)
      pending.clear()
      sessions.clear()
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
      outbox = []
    },
  }
}

export function rowInfo(row: CliSessionRow): CliSessionInfo {
  return {
    session_id: row.session_id, source: row.source, cwd: row.cwd, lastSeenAt: row.last_event_at,
    ...(row.machine ? { machine: row.machine } : {}),
    ...(row.transcript_path ? { transcript_path: row.transcript_path } : {}),
    ...(row.origin_agent ? { origin_agent: row.origin_agent } : {}),
  }
}

function short(sessionId: string): string {
  return sessionId.slice(0, 6)
}

function safeProjectName(fn: (cwd: string) => string, cwd: string): string {
  try { return fn(cwd) } catch { return basename(cwd) }
}

/** 压成一行、截到上限;空串原样(实现在 domain/one-line.ts)。 */
export function summarizeOneLine(text: string, max = DESKTOP_BODY_MAX): string {
  return oneLine(text, max)
}

export { stripMarkdown }

/** 标题行:哪家 · 干了什么 · 哪台机(非本机才写)· 项目 · 会话短码。 */
/** 没送到的一条,事后补说用:不带码(早过期了),一行。 */
export function formatMissedCliItem(item: CliPushItem): string {
  const verb = item.kind === 'permission' ? '要过你批准(那张卡已经作废)' : '做完了'
  const where = item.remoteMachine ? ` · 那边(${item.remoteMachine})` : ''
  const said = item.summary ? `:${summarizeOneLine(item.summary, MISSED_SUMMARY_MAX)}` : ''
  return `${cliSourceLabel(item.source)} ${verb} · ${item.projectName}${where}${said}`
}
const MISSED_SUMMARY_MAX = 60

export function formatCliHeader(ev: CliEvent, projectName: string, localMachine?: string): string {
  const verb = ev.kind === 'permission' ? '等你批准' : '完成了'
  const remote = ev.machine && localMachine && ev.machine !== localMachine ? ` · 那边(${ev.machine})` : ''
  return `${cliSourceLabel(ev.source)} ${verb}${remote} · ${projectName} · 码 ${short(ev.session_id)}`
}

/**
 * 主人一眼要看到的:哪家、哪台机、哪个项目、哪个会话、要他干什么,然后是**完整**的
 * 最后一句(去 markdown 记号)。超过 INLINE_MAX 才截,截了就附全文链接。
 */
export function formatCliPush(ev: CliEvent, projectName: string, opts: { localMachine?: string; link?: string | null } = {}): string {
  const head = formatCliHeader(ev, projectName, opts.localMachine)
  if (ev.kind === 'permission') {
    const lines = [head]
    if (ev.text) lines.push(summarizeOneLine(stripMarkdown(ev.text), 200))
    lines.push('这类请求暂时不能在微信里答，请回到原程序处理。')
    return lines.join('\n')
  }
  if (!ev.text) return head
  const full = stripMarkdown(ev.text)
  if (full.length <= INLINE_MAX) return `${head}\n${full}`
  const cut = full.slice(0, INLINE_MAX - 1) + '…'
  return opts.link ? `${head}\n${cut}\n全文:${opts.link}` : `${head}\n${cut}`
}

function basename(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}

/**
 * cwd → 项目名:对已登记项目的 path 做最长前缀匹配(目录边界对齐),
 * 没命中或列表读不到就用 cwd 末段目录名。
 */
export function makeProjectNamer(
  list: () => readonly { alias: string; path: string }[],
): (cwd: string) => string {
  return (cwd) => {
    let items: readonly { alias: string; path: string }[]
    try { items = list() } catch { return basename(cwd) }
    const norm = (s: string) => s.replace(/[\\/]+$/, '')
    const c = norm(cwd)
    let best: { alias: string; len: number } | null = null
    for (const it of items) {
      const p = norm(it.path)
      if (!p) continue
      if (c === p || c.startsWith(p + '/') || c.startsWith(p + '\\')) {
        if (!best || p.length > best.len) best = { alias: it.alias, len: p.length }
      }
    }
    return best?.alias ?? basename(cwd)
  }
}
