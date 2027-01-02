/** PR 三条:看、交回去修、合并。只给主人:配过对的手机(设备令牌)和桌面(operator);链接令牌、会话、别的电脑都碰不到。 */
import type { RouteHandler, RouteTable } from '../../daemon/internal-api/types'
import { REPO_RE } from './github'
import type { Pulls, Seen } from './pulls'

const STATUS: Record<string, number> = { not_found: 404, gh_missing: 503, gh_auth: 503, gh_offline: 503, invalid: 400 }
const out = (r: { ok: boolean; error?: string }) => ({ status: r.ok ? 200 : STATUS[r.error ?? ''] ?? 409, body: r })
const owner = (c: Parameters<RouteHandler>[2]) => c?.tier === 'admin' && c.sessionKey !== 'hand' && (c.origin === 'device' || c.origin === 'operator')
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max
/** 正文恰好是主人看到的那一份(交回去再加要交给哪条会话);多一个键、少一个键都不做。 */
function seenOf(body: unknown, extra: string[] = []): Seen | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const { repo, number: n, head, base } = body as Record<string, unknown>
  if (Object.keys(body).sort().join() !== ['base', 'head', 'number', 'repo', ...extra].sort().join()) return null
  return text(repo, 140) && REPO_RE.test(repo) && Number.isSafeInteger(n) && (n as number) > 0 && text(head, 64) && /^[0-9a-f]{40,64}$/.test(head) && text(base, 255) ? { repo, number: n as number, head, base } : null
}
const only = (run: (body: unknown) => Promise<{ ok: boolean; error?: string }>): RouteHandler => async (_q, body, caller) =>
  owner(caller) ? out(await run(body)) : { status: 403, body: { ok: false, error: 'forbidden' } }
const invalid = { ok: false, error: 'invalid' }

export function pullsRoutes(pulls: Pulls): RouteTable {
  return {
    'GET /v1/pulls': only(() => pulls.list()),
    'POST /v1/pulls/fix': only(async b => { const seen = seenOf(b, ['session_id']), id = (b as { session_id?: unknown } | null)?.session_id; return seen && text(id, 200) ? pulls.fix(seen, id) : invalid }),
    'POST /v1/pulls/merge': only(async b => { const seen = seenOf(b); return seen ? pulls.merge(seen) : invalid }),
  }
}
