/**
 * places.ts —— 「地方」那几行在手机上怎么说、点了去哪、怎么筛说话(设计稿 2026-11-18-cc-two-sides-design.md §3–4;
 * 桌面同一套说法在 apps/desktop/src/modules/places-strip.js)。不用状态词:圆点 = 在等你,加粗 = 没看过,「现在」= 在干。
 */
import { progressWords, type PlaceT } from '@wechat-cc/protocol'
import type { Lang } from '../i18n'
import type { ConversationItem } from './conversation-work'

const MIN = 60_000

export function placeTime(place: PlaceT, now: number, lang: Lang): string {
  const zh = lang === 'zh-Hans'
  if (place.progress ? place.progress.state === 'working' : place.moving) return zh ? '现在' : 'now'
  const at = place.progress?.at ?? place.updatedAt
  if (at == null) return ''
  const d = now - at
  if (d < MIN) return zh ? '刚刚' : 'just now'
  if (d < 60 * MIN) return zh ? `${Math.floor(d / MIN)} 分钟前` : `${Math.floor(d / MIN)} min ago`
  const a = new Date(at), n = new Date(now)
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((day(n) - day(a)) / 86_400_000)
  if (days === 0) return `${String(a.getHours()).padStart(2, '0')}:${String(a.getMinutes()).padStart(2, '0')}`
  if (days === 1) return zh ? '昨天' : 'yesterday'
  if (days < 7) return zh ? ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][a.getDay()]! : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][a.getDay()]!
  return zh ? `${a.getMonth() + 1} 月 ${a.getDate()} 日` : `${a.getMonth() + 1}/${a.getDate()}`
}

export function placeLine(place: PlaceT, lang: Lang): string {
  const line = place.line?.trim() ?? ''
  const zh = lang === 'zh-Hans'
  if (!line) return !place.opensTopic ? '' : zh ? '还没有可核实的进展，打开话题看记录' : 'No recent updates. Open the topic to review it.'
  // 坐回来:你上次看过这一行以后,除了这一句,还有几件也动过。
  const other = place.progress?.other
  const n = Math.max(0, (place.alsoChanged ?? 0) - Number(!!other))
  const also = n ? (zh ? `，另有 ${n} 件也动过` : ` · ${n} more changed`) : ''
  if (place.waiting) return line + also
  if (place.progress) {
    const g = zh ? place.progress : progressWords(place.progress.state, 'en')
    const second = !other ? '' : zh ? `。${other.line}（${other.summary}）` : `. ${other.line} (${progressWords(other.state, 'en').summary})`
    // 记忆行先读决定本身。任务名可能占满两行，先说状态和下一步。
    const sep = zh ? '，' : ' · '
    const lead = place.opensTopic ? `${g.summary} · ${line}${sep}${g.next}` : `${g.summary}${sep}${g.next} · ${line}`
    return lead + second + also
  }
  if (place.status === 'working') return (line.endsWith('…') ? line : `${line}…`) + also
  if (place.status === 'failed') return (zh ? `${line}(没做成)` : `${line} (didn't work out)`) + also
  if (place.status === 'stopped') return (zh ? `${line}(停了)` : `${line} (stopped)`) + also
  return line + also
}

/** 「›」打开哪一件:在等你的那件,否则最近的一件事,否则最近的终端会话;都没有 ⇒ null。 */
export function placeHref(place: PlaceT): string | null {
  // 没有文件夹的话题那一行:去话题详情(设计稿 2026-12-20 §5 末条)
  if (place.progress?.target.kind === 'topic' && place.progress.target.id !== place.opensTopic) return null
  if (place.opensTopic) return `/topic?id=${encodeURIComponent(place.opensTopic)}&open=1`
  const w = place.waiting
  if (w?.kind === 'terminal' && w.sessionId) return `/terminal/${encodeURIComponent(w.sessionId)}`
  if (w?.matterId) return `/matter/${encodeURIComponent(w.matterId)}`
  if (w?.sessionId) return `/terminal/${encodeURIComponent(w.sessionId)}`
  const target = place.progress?.target
  if (target) {
    const ids = target.kind === 'matter' ? place.matterIds : place.sessionIds
    return ids.includes(target.id) ? `/${target.kind}/${encodeURIComponent(target.id)}` : null
  }
  if (place.matterIds[0]) return `/matter/${encodeURIComponent(place.matterIds[0])}`
  if (place.sessionIds[0]) return `/terminal/${encodeURIComponent(place.sessionIds[0])}`
  return null
}

/** 说话只看这个地方的:那几件事的引用、分出它们的那几句、它们的回复、挂着的终端;在路上的(还没发出去)照留。 */
export function inPlace(item: ConversationItem, place: PlaceT | null): boolean {
  if (!place) return true
  if (item.gap) return true
  const matters = new Set(place.matterIds), messages = new Set(place.messageIds), sessions = new Set(place.sessionIds)
  const row = item.row
  if (row) {
    if (row.source === 'terminal') return sessions.has(row.id)
    return matters.has(row.matterId ?? row.id)
  }
  const b = item.bubble
  if (!b) return false
  if (b.state === 'thinking' || b.state === 'waiting') return true
  return messages.has(b.key) || (!!b.matterId && matters.has(b.matterId))
}
