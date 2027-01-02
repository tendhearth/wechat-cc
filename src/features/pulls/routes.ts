/** PR 三条:看、交回去修、合并。只给主人:配过对的手机(设备令牌)和桌面(operator);链接令牌、会话都碰不到。 */
import type { RouteHandler, RouteTable } from '../../daemon/internal-api/types'
import { REPO_RE } from './github'
import type { Pulls } from './pulls'

const STATUS: Record<string, number> = { not_found: 404, gh_missing: 503, gh_auth: 503, gh_offline: 503, invalid: 400 }
const out = (r: { ok: boolean; error?: string }) => ({ status: r.ok ? 200 : STATUS[r.error ?? ''] ?? 409, body: r })
const owner = (c: Parameters<RouteHandler>[2]) => c?.tier === 'admin' && (c.origin === 'device' || c.origin === 'operator')
function target(body: unknown): [string, number, string] | null {
  const b = body as Record<string, unknown> | null
  if (!b || typeof b !== 'object' || Object.keys(b).some(k => !['repo', 'number', 'head'].includes(k))) return null
  const { repo, number: n, head } = b
  return typeof repo === 'string' && REPO_RE.test(repo) && Number.isSafeInteger(n) && (n as number) > 0 && typeof head === 'string' && /^[0-9a-f]{40}$/.test(head) ? [repo, n as number, head] : null
}

export function pullsRoutes(pulls: Pulls): RouteTable {
  const act = (run: (...a: [string, number, string]) => Promise<{ ok: boolean; error?: string }>): RouteHandler => async (_q, body, caller) => {
    if (!owner(caller)) return { status: 403, body: { ok: false, error: 'forbidden' } }
    const t = target(body)
    return out(t ? await run(...t) : { ok: false, error: 'invalid' })
  }
  return {
    'GET /v1/pulls': async (_q, _b, caller) => owner(caller) ? out(await pulls.list()) : { status: 403, body: { ok: false, error: 'forbidden' } },
    'POST /v1/pulls/fix': act(pulls.fix),
    'POST /v1/pulls/merge': act(pulls.merge),
  }
}
