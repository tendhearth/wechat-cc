/**
 * 主人那条对话用哪个服务 / 模型:读 + 钉(下一句生效,与微信 `/api <模型>` 同一处)。
 * 手机(设备令牌,含当手的电脑转过来的)和桌面(operator)共用这一个处理器;老 App 的 `/m/api/chat/model` 是别名。
 * 回包形状是手机一直在读的那份(ok / error),别改。
 */
import type { InternalApiDeps, RouteHandler, RouteTable } from './types'

export interface OwnerChatModelView {
  /** 'solo' 才有单一的 provider / model;多人模式(parallel / chatroom …)照实报,切换会改回 solo。 */
  mode: string
  provider: string
  /** 这个对话钉的模型;null = 用这个服务的默认(globalModel)。 */
  model: string | null
  globalModel: string | null
  providers: Array<{ id: string; name: string }>
}
export interface OwnerChatModelPort {
  ownerChatId(): string | null
  current(chatId: string): OwnerChatModelView
  set(chatId: string, provider: string, model: string | null): void
}

/** 模型名:字母数字与 . _ / : - [ ](claude 的 `[1m]`),1–120 字,不能有空格。 */
const MODEL_ID = /^[A-Za-z0-9._/:[\]-]{1,120}$/
const err = (error: string, status: number) => ({ status, body: { ok: false, error } })

export function ownerChatModelRoutes(deps: Pick<InternalApiDeps, 'ownerChatModel'>): RouteTable {
  const guarded = (run: (port: OwnerChatModelPort, chatId: string, body: unknown) => { status: number; body: Record<string, unknown> }): RouteHandler => (_q, body, caller) => {
    if (caller?.tier !== 'admin' || !['operator', 'device'].includes(caller.origin)) return err('forbidden', 403)
    const port = deps.ownerChatModel
    if (!port) return err('model_not_wired', 503)
    try {
      const chatId = port.ownerChatId()
      return chatId ? run(port, chatId, body) : err('no_owner_chat', 404)
    } catch { return err('unavailable', 503) }
  }
  return {
    'GET /v1/matter/owner-chat/model': guarded((port, chatId) => ({ status: 200, body: { ok: true, ...port.current(chatId) } })),
    'POST /v1/matter/owner-chat/model': guarded((port, chatId, body) => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return err('invalid', 400)
      const b = body as Record<string, unknown>
      if (Object.keys(b).some(k => k !== 'provider' && k !== 'model')) return err('invalid', 400)
      if (typeof b.provider !== 'string' || (b.model !== null && b.model !== undefined && (typeof b.model !== 'string' || !MODEL_ID.test(b.model)))) return err('invalid', 400)
      if (!port.current(chatId).providers.some(p => p.id === b.provider)) return err('unknown_provider', 400)
      if (port.ownerChatId() !== chatId) return err('no_owner_chat', 404)
      port.set(chatId, b.provider, typeof b.model === 'string' ? b.model : null)
      return { status: 200, body: { ok: true, ...port.current(chatId) } }
    }),
  }
}
