import { BackendError } from '../backend/types'
import type { PushTarget } from './target'

export type PushRoute =
  | { kind: 'home' }
  | { kind: 'phoneJoins' }
  | { kind: 'gone' }
  | { kind: 'approval'; id: string; request?: string }
  | { kind: 'matter'; id: string }
  /** 终端会话(daemon 的 features/terminal/app-push.ts):id 空 ⇒ 「全部」。那页自己拍板、自己处理会话已不在。 */
  | { kind: 'terminal'; id: string }
  /** 检查没过的 PR:去列表,那页自己拉最新的。 */
  | { kind: 'pulls' }
  /** CC 主动找你(companion,微信不通时落到 App 的那一句):去对话页,那页自己拉最新历史。 */
  | { kind: 'chat' }

/**
 * 旧通知(spec §3):先按 taskId 拉一次最新详情。事情不在 ⇒ gone;拉不到(离线 / 超时)⇒ 照样去目标页,
 * 那页自己显示离线提示。批准页与进展页打开时还会再拉新(refreshOnMount),请求已处理 ⇒ 批准页显示「已处理」。
 */
export async function resolvePushRoute(t: PushTarget | null, fetchDetail: (id: string) => Promise<unknown>, timeoutMs = 5000, scopedAccount = false): Promise<PushRoute> {
  if (t?.kind === 'phone_join') return { kind: scopedAccount ? 'phoneJoins' : 'home' }
  if (t?.kind === 'companion') return { kind: 'chat' }   // 不带 taskId、不拉详情
  if (!t || !t.taskId) return { kind: 'home' }
  const id = t.taskId
  if (id.startsWith('cli:')) return { kind: 'terminal', id: id.slice(4) }
  if (id.startsWith('pr:')) return { kind: 'pulls' }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      fetchDetail(id),
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new BackendError('timeout')), timeoutMs) }),
    ])
  } catch (e) {
    if (e instanceof BackendError && e.code === 'not_found') return { kind: 'gone' }
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (t.kind === 'permission' || t.kind === 'question') return { kind: 'approval', id, ...(t.requestId ? { request: t.requestId } : {}) }
  return { kind: 'matter', id }
}

export function hrefFor(r: PushRoute): string {
  if (r.kind === 'approval') return `/matter/${encodeURIComponent(r.id)}/decide${r.request ? `?request=${encodeURIComponent(r.request)}` : ''}`
  if (r.kind === 'matter') return `/matter/${encodeURIComponent(r.id)}`
  if (r.kind === 'terminal') return r.id ? `/terminal/${encodeURIComponent(r.id)}` : '/all'
  if (r.kind === 'pulls') return '/pulls'
  if (r.kind === 'phoneJoins') return '/phone-joins'
  if (r.kind === 'chat') return '/chat'
  return '/'
}

export function pushOpenHref(t: PushTarget): string {
  const q = new URLSearchParams({ kind: t.kind })
  if (t.taskId) q.set('taskId', t.taskId)
  if (t.requestId) q.set('requestId', t.requestId)
  return `/push-open?${q.toString()}`
}
