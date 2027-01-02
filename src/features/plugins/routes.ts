/** 插件三条:看、装 / 更新、开关。装和启用会在这台电脑上跑程序:只给主人配过对的手机和桌面;链接令牌、会话、别的电脑都碰不到。 */
import type { RouteHandler, RouteTable } from '../../daemon/internal-api/types'
import type { Market } from './market'

const STATUS: Record<string, number> = { not_found: 404, invalid: 400, plugin_catalog: 503 }
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const owner = (c: Parameters<RouteHandler>[2]) => c?.tier === 'admin' && c.sessionKey !== 'hand' && (c.origin === 'device' || c.origin === 'operator')
const exact = (b: unknown, keys: string[]): Record<string, unknown> | null =>
  b && typeof b === 'object' && !Array.isArray(b) && Object.keys(b).sort().join() === [...keys].sort().join() ? b as Record<string, unknown> : null
const only = (run: (b: unknown) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string }): RouteHandler => async (_q, b, caller) => {
  if (!owner(caller)) return { status: 403, body: { ok: false, error: 'forbidden' } }
  const r = await run(b)
  return { status: r.ok ? 200 : STATUS[r.error ?? ''] ?? 409, body: r }
}
const invalid = { ok: false, error: 'invalid' }

export function marketRoutes(m: Market): RouteTable {
  return {
    'GET /v1/plugins/market': only(() => m.view()),
    'POST /v1/plugins/market/add': only(raw => {
      const b = exact(raw, ['name', 'version', 'commit'])
      return b && typeof b.name === 'string' && NAME.test(b.name) && typeof b.version === 'string' && b.version.length <= 40 && typeof b.commit === 'string' && /^[0-9a-f]{40}$/.test(b.commit)
        ? m.add({ name: b.name, version: b.version, commit: b.commit }) : invalid
    }),
    'POST /v1/plugins/market/switch': only(raw => {
      const b = exact(raw, ['name', 'on'])
      return b && typeof b.name === 'string' && NAME.test(b.name) && typeof b.on === 'boolean' ? m.switch(b.name, b.on) : invalid
    }),
  }
}
