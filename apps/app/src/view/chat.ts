// 「跟 CC 说」对话页的纯视图模型。被根目录测试 import:纯 TS,不碰 react / expo。
import { CHAT_TEXT_MAX, replyAttributionFields, type ReplyAttribution } from '@wechat-cc/protocol'
import type { ChatAttachmentT, ChatMessageT, ChatPageT } from '../backend/types'
import { composeOutcome } from './compose'

export type Bubble = Partial<ReplyAttribution> & {
  projection?:'result'|'stream'
  key: string; side: 'me' | 'cc'; text: string; at: number; source: 'wechat' | 'desktop' | 'phone'; state: 'sent' | 'thinking' | 'failed' | 'waiting'
  failedKind?: 'busy' | 'unavailable' | 'notConfigured' | 'maybeLost' | 'notConfirmed'; requestId?: string; truncated: boolean
  /** CC 回复里的语音 / 表情 / 文件(回复交付,2026-10-04);语音按 (key = 消息 id, 下标) 向电脑要声音。 */
  attachments?: ChatAttachmentT[]
  /** Stored incoming count-only text has no attachment reference to open. */
  originalUnavailable?: true
  /** 最后的话之前的过程话(没发到微信):灰、默认收起。 */
  narration?: string[]
}
export type Accepted = { requestId: string; text: string; at: number }
type JobState = Pick<ChatPageT, 'pending' | 'failed' | 'waiting'>

/** 同一台 daemon 的钟:消息 ts 与 job.since 只差取整,留 1 秒余量。 */
const TS_SLACK_MS = 1_000
/**
 * 修订 Ruling 5:本机回执过了这么久还没落地、daemon 也不认 ⇒ 气泡从「可能没送到」改成「没确认送到」(可重试 / 不管它),
 * 不会悄悄消失;只在看到落地、重试后有了回复、或主人点「不管它」时才清。
 */
export const ACCEPTED_TTL_MS = 120_000

export function mergeChatPages(latest: ChatPageT, older: ChatPageT[]): ChatMessageT[] {
  const byId = new Map<string, ChatMessageT>()
  for (const p of [...older, latest]) for (const m of p.messages) byId.set(m.id, m)
  return [...byId.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
}

export function olderCursor(latest: ChatPageT, older: ChatPageT[]): string | null {
  const last = older.length ? older[older.length - 1]! : latest
  return last.hasMore ? last.nextBefore : null
}

/**
 * 本机发过的这句是否已经出现在对话里:手机来源的「我」消息,时间不早于回执前 1 秒(同一台 daemon 的钟,
 * 只留 ts 取整的余量 —— 一分钟前说过的同一句「好」不能冒充这一句),且
 * - 正文 trim 后相等;或
 * - 被 daemon 截断过:正好截到 CHAT_TEXT_MAX、原文更长且以它开头(上一句回完才能说下一句,
 *   开头相同的上一条长消息不会被认成这一条)。空正文永远不算。
 */
function landed(msgs: ChatMessageT[], accepted: Accepted): boolean {
  const want = accepted.text.trim()
  return msgs.some(m => {
    if (m.role !== 'me' || m.source !== 'phone' || m.at < accepted.at - TS_SLACK_MS) return false
    if (m.text.trim() !== '' && m.text.trim() === want) return true
    return m.truncated && m.text.length >= CHAT_TEXT_MAX && accepted.text.length > m.text.length && accepted.text.startsWith(m.text)
  })
}

/**
 * accepted:本机收过回执的句子(可以几句:前一句没确认时主人又说了一句);now 用 daemon 的钟(与 accepted.at 同一把)。
 * 失败 / 丢了的气泡按时间插回对话里(稳定排序,同一时刻保持原序);正在等回复的那一对永远在最后。
 * daemon 的 failed 那句若其实已落进对话(超时后回复才到,终审 I2)⇒ 不画失败气泡,免得主人点重试。
 */
export function chatBubbles(msgs: ChatMessageT[], page: JobState, accepted: Accepted | readonly Accepted[] | null, now: number): Bubble[] {
  const { pending, failed, waiting = [] } = page
  const mine: readonly Accepted[] = accepted === null ? [] : Array.isArray(accepted) ? accepted : [accepted as Accepted]
  // The persisted count suffix is not an attachment reference. Only annotate stored
  // rows, never local pending/receipt bubbles or an upload still being processed.
  const countOnly = (m: ChatMessageT) => m.role === 'me' && !m.attachments?.length
    && /\[(?:图片|文件)\s*×\s*[1-9]\d*\]\s*$/.test(m.text)
    && !(pending && landed([m], { requestId: pending.requestId, text: pending.text, at: pending.since }))
    && !mine.some(a => landed([m], a))
  const out: Bubble[] = msgs.map(m => ({
    key: m.id, side: m.role, text: m.text, at: m.at, source: m.source, state: 'sent', truncated: m.truncated,
    ...replyAttributionFields(m),
    ...(m.attachments?.length ? { attachments: m.attachments } : {}),
    ...(countOnly(m) ? { originalUnavailable: true as const } : {}),
    ...(m.role === 'cc' && m.narration?.length ? { narration: m.narration } : {}),
  }))
  if (failed && failed.requestId !== pending?.requestId && !landed(msgs, { requestId: failed.requestId, text: failed.text, at: failed.since })) {
    const failedKind = failed.error === 'busy' ? 'busy' : failed.error === 'not_configured' ? 'notConfigured' : 'unavailable'
    out.push({ key: `f:${failed.requestId}`, side: 'me', text: failed.text, at: failed.since, source: 'phone', state: 'failed', failedKind, requestId: failed.requestId, truncated: false })
  }
  for (const a of mine) {
    if (pending?.requestId === a.requestId || failed?.requestId === a.requestId || waiting.some(w => w.requestId === a.requestId) || landed(msgs, a)) continue
    out.push({ key: `l:${a.requestId}`, side: 'me', text: a.text, at: a.at, source: 'phone', state: 'failed', failedKind: now - a.at > ACCEPTED_TTL_MS ? 'notConfirmed' : 'maybeLost', requestId: a.requestId, truncated: false })
  }
  out.sort((x, y) => x.at - y.at)   // Array.prototype.sort 是稳定的
  if (pending) {
    out.push({ key: `p:${pending.requestId}`, side: 'me', text: pending.text, at: pending.since, source: 'phone', state: 'sent', truncated: false })
    out.push({ key: `t:${pending.requestId}`, side: 'cc', text: '', at: pending.since, source: 'phone', state: 'thinking', truncated: false })
  }
  // CC 拿着、还没说的:排在最后,先来的在前
  for (const w of waiting) out.push({ key: `w:${w.requestId}`, side: 'me', text: w.text, at: w.since, source: 'phone', state: 'waiting', requestId: w.requestId, truncated: w.text.length >= CHAT_TEXT_MAX })
  return out
}

/**
 * 发送成功后输入框该剩什么(Task 11 a):只去掉发出去的那段。
 * - 还是发出去那句 ⇒ 清空;
 * - 发送途中接着往后打(仍以发出去那句开头)⇒ 去掉这段前缀和紧跟的空白,留下新打的字;
 * - 改了发出去那句本身 ⇒ 原样留着,不猜哪些已经发过。
 */
export function textAfterSend(current: string, sent: string): string {
  if (current === sent) return ''
  return sent !== '' && current.startsWith(sent) ? current.slice(sent.length).trimStart() : current
}

/**
 * 最新页刷新后,已经往上翻过的旧页还接不接得上(Task 11 c)。旧页是从「上一份最新页」最旧那条往前翻的:
 * - 新最新页与上一份最新页有重叠 ⇒ 把上一份并进最近的旧页(否则两页交界那几条会漏掉),最旧那页的游标不动;
 * - 没重叠(新消息一页都盖不住)⇒ 清掉旧页,从新最新页重新往上翻 —— 不悄悄留个洞。
 */
export function rebaseOlder(prev: ChatPageT | undefined, next: ChatPageT, older: ChatPageT[]): ChatPageT[] {
  if (!older.length || !prev || prev === next) return older
  const prevIds = new Set(prev.messages.map(m => m.id))
  if (!next.messages.some(m => prevIds.has(m.id))) return []
  const [head, ...rest] = older
  const byId = new Map<string, ChatMessageT>()
  for (const m of [...head!.messages, ...prev.messages]) byId.set(m.id, m)
  return [{ ...head!, messages: [...byId.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)) }, ...rest]
}

/**
 * 屏幕该不该清掉本机回执(修订 Ruling 5):只有看到落地才清。daemon 还说 pending / failed 着 ⇒ 留(那两种自己有气泡);
 * 过了 ACCEPTED_TTL_MS 也不清 —— chatBubbles 把它画成「没确认送到」,由重试(同一个 requestId)或「不管它」收尾。
 */
export function acceptedSettled(accepted: Accepted | null, msgs: ChatMessageT[], page: JobState): boolean {
  // 还被 CC 拿着的那句没说过:前面那句字一样也不算它落了地
  return !accepted || (!page.waiting?.some(w => w.requestId === accepted.requestId) && landed(msgs, accepted))
}

/** 提交结果 ⇒ 对话页输入框上方那一行提示的种类。 */
export function chatSendOutcome(r: 'ok' | 'busy' | { error: string }): 'ok' | 'busy' | 'ccBusy' | 'uncertain' | 'revoked' | 'failed' | 'refused' | 'imagesGone' | 'imagesUnsupported' {
  if (r === 'ok' || r === 'busy') return r
  const o = composeOutcome(r.error)
  if (o === 'imagesGone' || o === 'imagesUnsupported') return o
  // 接着做电脑会话细分出来的那几种只在「一件事」上出现;跟 CC 说只分:没送到(离线 / daemon 没接上)与电脑答了但没接下(中性一句)
  if (o === 'ccBusy' || o === 'uncertain' || o === 'revoked' || o === 'failed') return o
  return 'refused'
}

/** 只有主人的那条聊天才改道去 /chat(Ruling 9);ownerChatMatterId 来自 GET chat 的 matterId,没主人 ⇒ null。 */
export function isOwnerChatMatter(m: { id: string; kind: string }, ownerChatMatterId: string | null): boolean {
  return m.kind === 'chat' && ownerChatMatterId !== null && m.id === ownerChatMatterId
}

/** 语音放不出来时说哪一句:太长(一帧装不下)/ 电脑没设朗读 / 其它。 */
export function voiceFailureKey(code: string): 'chat.voiceTooLong' | 'chat.voiceNotSet' | 'chat.voiceFailed' {
  return code === 'too_large' ? 'chat.voiceTooLong' : code === 'no_voice' ? 'chat.voiceNotSet' : 'chat.voiceFailed'
}

/** 声音的 mime → 存缓存文件用的扩展名(播放器按扩展名认格式)。 */
export function audioExt(mime: string): string {
  const m = mime.toLowerCase()
  if (m.includes('wav')) return 'wav'
  if (m.includes('ogg') || m.includes('opus')) return 'ogg'
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a'
  return 'mp3'
}

/**
 * CC 发来的图(2026-10-18:微信上发给主人的图、信纸也记进对话):这几种在对话里直接画成图,别的文件仍是一个可点的名字。
 * 画成图的只读到 INLINE_IMAGE_MAX_BYTES(信纸一页几百 KB);更大的照旧点开再看,不在列表里悄悄下好几 MB。
 */
export const INLINE_IMAGE_MAX_BYTES = 4 * 1024 * 1024
const INLINE_IMAGE = /\.(png|jpe?g|gif|webp)$/i
export function isInlineImage(name: string): boolean { return INLINE_IMAGE.test(name) }
export function inlineImageMime(name: string): string {
  const ext = (/\.([A-Za-z0-9]+)$/.exec(name)?.[1] ?? '').toLowerCase()
  return ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/png'
}
