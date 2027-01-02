// @ts-check
import { messageDay } from './desk-page.js'

/** @typedef {import('../../../../packages/protocol/src/roster').RosterItemT & {endedAt?:number|null, sessionTitle?:string}} RosterItem */
/** @typedef {import('../../../../packages/protocol/src/places').PlaceT} Place */
/** @typedef {import('@wechat-cc/protocol').CliSessionRowT} Session */
/** @typedef {import('@wechat-cc/protocol').CliActivityPageT['items'][number] & {id:string}} Activity */

export const VISIBLE_SESSIONS = 6

/** @param {Place} place @param {RosterItem[]} roster */
export function placeSessions(place, roster) {
  if (place.sessions) {
    /** @type {RosterItem[]} */
    const sessions = place.sessions.map(s => ({
      key: s.matterId ? `matter:${s.matterId}` : `terminal:${s.sessionId}`,
      id: s.matterId ?? s.sessionId, kind: s.matterId ? 'matter' : 'terminal',
      title: place.name, sessionTitle: s.title, status: s.status, updatedAt: s.updatedAt, endedAt: s.endedAt,
      group: s.status === 'waiting' ? 'waiting' : s.status === 'working' ? 'working' : 'back',
      quiet: false, unseen: false, agents: [{ id: s.agent, current: true }],
      terminal: { sessionId: s.sessionId, code: s.sessionId.slice(0, 6), summary: null },
    }))
    const tasks = roster.filter(item => item.kind === 'matter' && !item.terminal && place.matterIds.includes(item.id))
    const live = sessions.filter(item => item.endedAt == null)
    return [...tasks, ...live, ...sessions.filter(item => item.endedAt != null)]
  }
  return roster.filter(item => item.kind === 'terminal'
    ? place.sessionIds.includes(item.id)
    : place.matterIds.includes(item.id) || (item.terminal && place.sessionIds.includes(item.terminal.sessionId)))
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

/** @param {RosterItem[]} items @param {string|undefined} [selected] @param {number} [limit] */
export function splitSessions(items, selected, limit = VISIBLE_SESSIONS) {
  const visible = items.slice(0, limit)
  const promoted = items.slice(limit).find(item => item.key === selected)
  if (promoted) visible[limit - 1] = promoted
  const keys = new Set(visible.map(item => item.key))
  return { visible, earlier: items.filter(item => !keys.has(item.key)) }
}

/** @param {RosterItem[]} ordered @param {string|null|undefined} remembered */
export function initialSession(ordered, remembered = null) {
  // Tabs keep a stable order, so "the latest" is found by time, not by position.
  const latest = ordered.filter(item => item.endedAt == null)
    .reduce((/** @type {RosterItem|undefined} */ best, item) => !best || item.updatedAt > best.updatedAt ? item : best, undefined)
  return ordered.find(item => item.key === remembered)
    ?? ordered.find(item => item.group === 'waiting') ?? latest ?? ordered[0]
}

/** @param {Session|null} session @param {string} name @param {boolean} waiting
 * @param {{stopped?:boolean,fresh?:boolean,remote?:boolean}} availability */
export function terminalInputReason(session, name, waiting, availability = {}) {
  if (availability.stopped) return 'CC 没在运行'
  if (availability.fresh === false) return '会话尚未同步'
  if (availability.remote) return '这次会话在另一台电脑上'
  if (waiting || session?.status === 'waiting') return session?.pending?.actionable || waiting
    ? '可先写草稿，处理上面的请求后再发' : '可先写草稿，在原程序处理请求后再发'
  if (!session) return '暂时读不到这次会话'
  if (session.status === 'ended') return ''
  if (session.stale && !session.live_window) return '它的窗口不在了，回到原程序接着说'
  if (session.stale) return ''
  if (!session.live_window && session.status !== 'idle') return `可先写草稿，等 ${name} 这一轮结束再发`
  return ''
}

/** Why a finished session could not be picked up again; other failures keep the general wording.
 * @param {unknown} error */
export function reopenRefusal(error) {
  const text = String(error)
  if (/cli_session_gone/.test(text)) return '原来的记录已经不在了，接不回去；可以新开一条'
  if (/cli_computer_offline/.test(text)) return '那台电脑现在没连上，这句没送出'
  if (/pick_upload|invalid_attachment|images_not_wired/.test(text)) return '网页截图没传上去，这句没发出去；可以移除截图再发'
  if (/pick_too_long/.test(text)) return '话和点选的位置加起来太长，这句没发出去'
  if (/cli_folder_gone/.test(text)) return '原来的文件夹已经不在了，接不回去；可以新开一条'
  return ''
}

/** Merge ordered pages without reading any meaning into the server's IDs.
 * @param {Activity[]} current @param {Activity[]} incoming @param {'earlier'|'latest'} direction
 */
export function mergeActivity(current, incoming, direction) {
  const indices = new Map(current.map((item, index) => [item.id, index]))
  const merged = []
  let position = 0
  /** @type {Activity[]} */ let added = []
  for (const item of incoming) {
    const index = indices.get(item.id)
    if (index === undefined) { added.push(item); continue }
    merged.push(...current.slice(position, index), ...added, item)
    added = []
    position = index + 1
  }
  const rest = current.slice(position)
  if (!position && direction === 'earlier') return [...added, ...rest]
  return [...merged, ...rest, ...added]
}

/** @param {Activity[]} items */
export function groupActivity(items) {
  /** @type {Array<[Activity,...Activity[]]>} */ const groups = []
  let day
  for (const item of items) {
    const previous = groups.at(-1)
    const nextDay = messageDay(item.at ?? undefined)?.toDateString()
    if (item.kind === 'step' && !item.notice && previous?.[0]?.kind === 'step' && !previous[0].notice && (!nextDay || nextDay === day)) previous.push(item)
    else groups.push([item])
    if (nextDay) day = nextDay
  }
  return groups
}
