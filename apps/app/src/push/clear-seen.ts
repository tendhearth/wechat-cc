// 看过的就从通知中心撤掉:打开一条终端会话 / 一件事 / 对话,只撤它自己的通知,别的不动;
// 会话来了通知之后主人已经在电脑上接着说过的,也算看过。
// 认的是通知的线程标识(native/ios-notify PushPresenter:单电脑 = taskId 或 kind,多电脑前面带 `电脑:设备:`),
// 不解密、不看正文;没解开的占位通知没有线程标识,不碰。

import { notificationTimeMs } from './open'

export type SeenOn = { daemonId: string; deviceId: string } | null

const scoped = (thread: string, on: SeenOn) => on ? [thread, `${on.daemonId}:${on.deviceId}:${thread}`] : [thread]

/** 这一页对应的线程标识;不是具体某件事的页 ⇒ 空。 */
export function threadsFor(pathname: string, on: SeenOn): string[] {
  const [page, raw] = pathname.split('/').filter(Boolean)
  let id = ''
  try { id = raw ? decodeURIComponent(raw) : '' } catch { return [] }
  const thread = page === 'terminal' && id ? `cli:${id}`
    : page === 'matter' && id ? id
    : page === 'all' ? 'cli:' // 几条会话合成的一条通知,点开就是这页
    : !page || page === 'chat' ? 'companion' // 首页就是和 CC 的对话
    : null
  if (!thread) return []
  return scoped(thread, on)
}

type Presented = { date?: number; request: { identifier: string; content: object } }

const threadOf = (n: Presented): string | null => {
  const t = (n.request.content as { threadIdentifier?: unknown }).threadIdentifier
  return typeof t === 'string' ? t : null
}

export function seenNotifications(presented: readonly Presented[], threads: readonly string[]): string[] {
  return presented.filter(n => { const t = threadOf(n); return t !== null && threads.includes(t) }).map(n => n.request.identifier)
}

/**
 * 通知之后主人又跟那条会话说过话 ⇒ 撤。只认 last_prompt_at(主人自己说的),不看状态:
 * 列表可能比通知旧,拿「现在不在等」当依据会把刚来的待批准撤掉。
 */
export function answeredNotifications(presented: readonly Presented[], sessions: readonly { session_id: string; last_prompt_at: number | null }[], on: SeenOn): string[] {
  const saidAt = new Map<string, number>()
  for (const s of sessions) if (s.last_prompt_at !== null) for (const t of scoped(`cli:${s.session_id}`, on)) saidAt.set(t, s.last_prompt_at)
  return presented.filter(n => {
    const at = saidAt.get(threadOf(n) ?? ''), shown = notificationTimeMs(n.date ?? 0, 'ios')
    return at !== undefined && shown > 0 && at > shown
  }).map(n => n.request.identifier)
}
