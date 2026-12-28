import { QuotaReadingsRequest } from '@wechat-cc/protocol/desktop-api'
import { redactConnections } from '../connections'
import type { InternalApiDeps, RouteHandler, RouteTable } from './types'

/** 手机设置面板那一口的令牌(设备 / 链接)。 */
const fromPhone = (caller: Parameters<RouteHandler>[2]): boolean => caller?.origin === 'device' || caller?.origin === 'link'

/**
 * 「CC 的连接」快照。operator(桌面 / CLI)拿全量:带插件目录与未就绪原因(detail)。
 * 订阅额度只回存着的读数:老客户端带的 `usage=refresh` 照收,但不触发任何查询(2026-12-25)。
 * 手机令牌(P3c-2,原 /m/api/connections 的处理器)拿去掉 detail 的那一份(redactConnections)—— 规矩随令牌走,不随路径走。
 */
export function connectionsRoutes(deps: InternalApiDeps): RouteTable {
  return {
    'GET /v1/connections': async (_q, _body, caller) => {
      if (!deps.connections) return { status: 503, body: { error: 'connections_not_wired' } }
      // 裁定 7:内部失败 503,不是 500。
      try {
        const snap = deps.connections()
        const base = fromPhone(caller) ? redactConnections(snap) : snap
        const canReadUsage = caller?.tier === 'admin' && (caller.origin === 'operator' || caller.origin === 'device')
        if (!canReadUsage || !deps.subscriptionQuota) return { status: 200, body: base }
        let quota = {}
        try { quota = deps.subscriptionQuota.connection() } catch { /* 额度读不到就省略 */ }
        return { status: 200, body: { ...base, ...quota } }
      } catch { return { status: 503, body: { error: 'unavailable' } } }
    },
    'POST /v1/hands/own': async (_q, body, caller) => {
      // 只认本机桌面 operator 与家里配对过的手机设备；链接令牌、聊天会话、以及手本身一律拒。
      if (!caller || caller.sessionKey === 'hand' || (caller.origin !== 'operator' && caller.origin !== 'device')) {
        return { status: 403, body: { error: 'forbidden' } }
      }
      const b = body as { id?: unknown; active?: unknown } | undefined
      if (!b || typeof b.id !== 'string' || !b.id.trim() || typeof b.active !== 'boolean') {
        return { status: 400, body: { error: 'invalid_body' } }
      }
      if (!deps.setOwnComputer) return { status: 503, body: { error: 'not_wired' } }
      const r = deps.setOwnComputer(b.id.trim(), b.active)
      if (!r.ok) return { status: r.error === 'unknown_hand' ? 404 : 400, body: { ok: false, error: r.error } }
      return { status: 200, body: { ok: true, id: r.id, active: r.active, online: r.online } }
    },
    'POST /v1/quota/readings': async (_q, body, caller) => {
      // 只收主人自己的另一台电脑(「这是我用的电脑」由 hand-entry 先核过);手机、桌面、链接、会话一律拒。
      if (caller?.tier !== 'admin' || caller.sessionKey !== 'hand') return { status: 403, body: { error: 'forbidden' } }
      const parsed = QuotaReadingsRequest.safeParse(body)
      if (!parsed.success) return { status: 400, body: { error: 'invalid_body' } }
      if (!deps.subscriptionQuota) return { status: 503, body: { error: 'not_wired' } }
      deps.subscriptionQuota.receive(parsed.data.accounts)
      return { status: 200, body: { ok: true } }
    },
  }
}
