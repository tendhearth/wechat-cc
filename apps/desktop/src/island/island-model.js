// @ts-check
/**
 * island-model.js — 屏幕顶上的小岛的纯规则(设计稿 docs/superpowers/specs/2026-12-14-island-design.md §1、§3、§4.3)。
 *
 * 不碰 DOM、不碰网络、不读时钟(now 都是传进来的)。小岛画什么、数字是几、哪一问算「去看过了」、要不要提示一下,
 * 全在这里定;island-app.js 只管把结果画出来。
 */

/** @typedef {{tool:string,summary:string|null,since:number,display?:unknown,cwd?:string,truncated?:boolean}} IslandPending */
/**
 * 后台 GET /v1/subscribe/terminal 给的一行(终端会话登记处桌面口径)。
 * @typedef {{session_id:string,source:string,displayName?:string,status:'running'|'waiting'|'idle'|'ended',stale?:boolean,project:string,cwd?:string,
 *   machine?:string|null,origin_agent?:string|null,last_summary:string|null,last_event_at:number,last_prompt_at:number|null,
 *   pending:IslandPending|null,unhooked?:true,can_focus?:true,terminal_app?:string,helpers?:number,host?:import('../modules/terminal-waiting.js').SessionHost}} IslandSession
 */
/** @typedef {{waiting:IslandSession[],running:IslandSession[],done:IslandSession[]}} IslandGroups */
/** @typedef {{kind:'asked'|'done',session_id:string,project:string,source:string}} IslandCue */
/** @typedef {{bundleId:string|null,since:number}} IslandFront */

/** 「刚做完」留多久、最多几条。 */
export const RECENT_DONE_MS = 10 * 60_000
export const RECENT_DONE_MAX = 3
/** 那一问之后,会话所在的终端 app 在最前面连续待满这么久 ⇒ 算去看过。 */
export const ACK_FRONT_MS = 5_000
/** 提示显示多久:新来一问 / 刚做完一条。 */
export const CUE_ASKED_MS = 4_000
export const CUE_DONE_MS = 3_000
/** 做完超过这么久才第一次看到(比如断线刚恢复)就不再提示。 */
const CUE_DONE_FRESH_MS = 60_000
/** 「先安静一小时」。 */
export const QUIET_MS = 60 * 60_000

/** @param {IslandSession} row */
const askedAt = row => row.pending?.since ?? row.last_event_at

/**
 * 哪条会话的哪一问。同一条会话再问一次是新的一问(时间不同)。不在等 ⇒ null。
 * @param {IslandSession} row @returns {string | null}
 */
export function askKey(row) {
  return row.status === 'waiting' ? `${row.session_id}\n${askedAt(row)}` : null
}

/**
 * 分三组:在等你(等得最久的在最上)→ 在做(最近有动静的在上)→ 刚做完(10 分钟内,最多三条)。
 * 闲着很久的、已结束的、没接上 hook 的不进岛。
 * @param {readonly IslandSession[]} rows @param {number} now @returns {IslandGroups}
 */
export function groupSessions(rows, now) {
  const live = rows.filter(row => !row.unhooked && row.status !== 'ended')
  return {
    waiting: live.filter(row => row.status === 'waiting').sort((a, b) => askedAt(a) - askedAt(b)),
    running: live.filter(row => row.status === 'running').sort((a, b) => b.last_event_at - a.last_event_at),
    // 「刚做完」登记处没有单独的状态:闲着、不是放太久折算出来的、主人说过话之后又有过事件、而且就在刚才。
    done: live.filter(row => row.status === 'idle' && !row.stale && row.last_prompt_at !== null
      && row.last_event_at >= row.last_prompt_at && now - row.last_event_at <= RECENT_DONE_MS)
      .sort((a, b) => b.last_event_at - a.last_event_at).slice(0, RECENT_DONE_MAX),
  }
}

/**
 * 收起时的那个数:在等你、而且还没去看过的。
 * @param {readonly IslandSession[]} waiting @param {ReadonlySet<string>} acked
 */
export function unackedWaiting(waiting, acked) {
  return waiting.filter(row => { const key = askKey(row); return key !== null && !acked.has(key) })
}

/**
 * 只留还在等的那几问:答过的、结束的,它们的「去看过」不用再记。
 * @param {ReadonlySet<string>} acked @param {readonly IslandSession[]} waiting @returns {Set<string>}
 */
export function pruneAcks(acked, waiting) {
  const live = new Set(waiting.map(askKey))
  return new Set([...acked].filter(key => live.has(key)))
}

/**
 * 「去看过」的第二种:那一问之后,这条会话所在的终端 app 在最前面连续待满 ACK_FRONT_MS。
 * 只认本机、知道在哪个 app 里的会话(can_focus + terminal_app);别的电脑上的不会因为本机切了窗口就算看过。
 * @param {readonly IslandSession[]} waiting @param {ReadonlySet<string>} acked @param {IslandFront | null} front @param {number} now
 * @returns {{ acked: string[], nextAt: number | null }} 这一刻新算看过的;还没到点的最早什么时候再来看
 */
export function frontAcks(waiting, acked, front, now) {
  /** @type {string[]} */ const out = []
  /** @type {number | null} */ let nextAt = null
  if (!front?.bundleId) return { acked: out, nextAt }
  for (const row of waiting) {
    const key = askKey(row)
    if (!key || acked.has(key) || !row.can_focus || row.terminal_app !== front.bundleId) continue
    const due = Math.max(front.since, askedAt(row)) + ACK_FRONT_MS
    if (due <= now) out.push(key)
    else nextAt = nextAt === null ? due : Math.min(nextAt, due)
  }
  return { acked: out, nextAt }
}

/**
 * 这一份比上一份多了什么值得提示一下的。上一份是 null(刚打开、断线刚恢复)⇒ 只当基线,不补报。
 * 新来一问优先于刚做完;同一类里取最新的那条。
 * @param {readonly IslandSession[] | null} prev @param {readonly IslandSession[]} next @param {number} now @returns {IslandCue | null}
 */
export function cueFor(prev, next, now) {
  if (!prev) return null
  const before = new Map(prev.map(row => [row.session_id, row]))
  const asked = new Set(prev.map(askKey))
  /** @type {IslandSession | null} */ let newestAsk = null
  /** @type {IslandSession | null} */ let newestDone = null
  for (const row of next) {
    if (row.unhooked) continue
    const key = askKey(row)
    if (key && !asked.has(key)) { if (!newestAsk || askedAt(row) > askedAt(newestAsk)) newestAsk = row; continue }
    const was = before.get(row.session_id)?.status
    if (row.status === 'idle' && !row.stale && (was === 'running' || was === 'waiting') && now - row.last_event_at <= CUE_DONE_FRESH_MS) {
      if (!newestDone || row.last_event_at > newestDone.last_event_at) newestDone = row
    }
  }
  const row = newestAsk ?? newestDone
  return row ? { kind: newestAsk ? 'asked' : 'done', session_id: row.session_id, project: row.project, source: row.source } : null
}

/** @param {IslandCue} cue */
export const cueDurationMs = cue => (cue.kind === 'asked' ? CUE_ASKED_MS : CUE_DONE_MS)

/** 提示那一行写什么:只有项目名和一个状态词,不带任何命令或对话内容。 @param {IslandCue} cue */
export function cueText(cue) {
  return `${cue.project} ${cue.kind === 'asked' ? '在等你' : '做完了'}`
}

/**
 * 收起时画什么:只说有几条在等你(设计稿 §1.1)。有会话在跑也只是个暗点。
 * @param {IslandGroups | null} groups null = 联系不上后台
 * @param {ReadonlySet<string>} acked
 * @returns {{ tone: 'down' | 'waiting' | 'calm', count: number, sources: string[] }}
 */
export function collapsedView(groups, acked) {
  if (!groups) return { tone: 'down', count: 0, sources: [] }
  const rows = unackedWaiting(groups.waiting, acked)
  /** @type {string[]} */ const sources = []
  for (const row of rows) if (!sources.includes(row.source)) sources.push(row.source)
  return { tone: rows.length ? 'waiting' : 'calm', count: rows.length, sources }
}

/** 过了多久:刚刚 / N 分钟 / N 小时。 @param {number} ms */
export function agoLabel(ms) {
  if (ms < 60_000) return '刚刚'
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟`
  return `${Math.floor(ms / 3_600_000)} 小时`
}

/** 这条会话在不在这台电脑上(别的电脑经多机转过来的带 origin_agent)。 @param {IslandSession} row */
export const isRemote = row => !!row.origin_agent

/** 最下面那一句:只数画出来的。 @param {IslandGroups} groups */
export function footerText(groups) {
  /** @type {string[]} */ const parts = []
  if (groups.waiting.length) parts.push(`${groups.waiting.length} 条在等你`)
  if (groups.running.length) parts.push(`${groups.running.length} 条在做`)
  if (!parts.length && groups.done.length) parts.push('都做完了')
  return parts.join(',')
}

// ── 尺寸(窗口多大由页面算好告诉宿主;行高固定、文字单行,所以不用量 DOM)────────────────────────────

/** 展开后的宽度;提示那一行最宽多少。 */
export const PANEL_WIDTH = 420
export const CUE_WIDTH = 260
export const CUE_HEIGHT = 28
/** 刘海两侧各伸出多少:平时只放一个点;有数字时放得下三个图标加两位数。 */
export const WING_CALM = 30
export const WING_COUNT = 68
export const ROW_HEIGHT = 34
export const GROUP_LABEL_HEIGHT = 24
export const FOOTER_HEIGHT = 38
export const EMPTY_HEIGHT = 64
export const NOTE_HEIGHT = 22
export const PANEL_PADDING = 8
export const PANEL_MAX_HEIGHT = 460

/**
 * 展开的那一块有多高(不含顶上那一条)。
 * @param {IslandGroups | null} groups @param {number} [notes] 有几行底下多挂着一句说明(跳不了的原因)
 */
export function panelHeight(groups, notes = 0) {
  if (!groups) return EMPTY_HEIGHT + PANEL_PADDING
  const lists = [groups.waiting, groups.running, groups.done].filter(list => list.length)
  const rows = lists.reduce((n, list) => n + list.length, 0)
  const body = rows ? lists.length * GROUP_LABEL_HEIGHT + rows * ROW_HEIGHT + notes * NOTE_HEIGHT : EMPTY_HEIGHT
  return Math.min(body + FOOTER_HEIGHT + PANEL_PADDING, PANEL_MAX_HEIGHT)
}

/**
 * 窗口此刻该多大。宿主把它贴着屏幕顶边、对着刘海居中放。
 * @param {{ notchWidth: number, barHeight: number, wing: number, expanded: boolean, cue: boolean, panel: number }} s
 * @returns {{ width: number, height: number }}
 */
export function windowSize({ notchWidth, barHeight, wing, expanded, cue, panel }) {
  const bar = notchWidth + wing * 2
  if (expanded) return { width: Math.max(bar, PANEL_WIDTH), height: barHeight + panel }
  if (cue) return { width: Math.max(bar, CUE_WIDTH), height: barHeight + CUE_HEIGHT }
  return { width: bar, height: barHeight }
}
