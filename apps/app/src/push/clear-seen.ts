// 看过的就从通知中心撤掉:打开一条终端会话 / 一件事 / 对话,只撤它自己的通知,别的不动。
// 认的是通知的线程标识(native/ios-notify PushPresenter:单电脑 = taskId 或 kind,多电脑前面带 `电脑:设备:`),
// 不解密、不看正文;没解开的占位通知没有线程标识,不碰。

export type SeenOn = { daemonId: string; deviceId: string } | null

/** 这一页对应的线程标识;不是具体某件事的页 ⇒ 空。 */
export function threadsFor(pathname: string, on: SeenOn): string[] {
  const [page, raw] = pathname.split('/').filter(Boolean)
  let id = ''
  try { id = raw ? decodeURIComponent(raw) : '' } catch { return [] }
  const thread = page === 'terminal' && id ? `cli:${id}`
    : page === 'matter' && id ? id
    : !page || page === 'chat' ? 'companion' // 首页就是和 CC 的对话
    : null
  if (!thread) return []
  return on ? [thread, `${on.daemonId}:${on.deviceId}:${thread}`] : [thread]
}

type Presented = { request: { identifier: string; content: object } }

export function seenNotifications(presented: readonly Presented[], threads: readonly string[]): string[] {
  return presented
    .filter(n => { const thread = (n.request.content as { threadIdentifier?: unknown }).threadIdentifier; return typeof thread === 'string' && threads.includes(thread) })
    .map(n => n.request.identifier)
}
