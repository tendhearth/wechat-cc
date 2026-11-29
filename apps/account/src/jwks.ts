import type { AccountEnv } from './env'
import { HttpError, now } from './http'

type Provider = 'google' | 'apple'
interface SigningJwk extends JsonWebKey { kid: string }
interface KeySet { keys: SigningJwk[]; expiresAt: number }

const memory = new Map<string, KeySet>()
const pending = new Map<string, Promise<KeySet>>()

function lifetime(headers: Headers) {
  const directives = new Map((headers.get('cache-control') ?? '').toLowerCase().split(',').map(directive => {
    const [name, value] = directive.trim().split('=', 2)
    return [name, value?.trim().replace(/^"|"$/g, '')] as const
  }))
  if (directives.has('no-store') || directives.has('no-cache') || directives.has('private')) return 0
  const maxAge = directives.get('s-maxage') ?? directives.get('max-age')
  if (!maxAge || !/^\d+$/.test(maxAge)) return 0
  const age = Number(headers.get('age')) || 0
  return Math.max(0, Math.min(3600, Number(maxAge) - Math.max(0, age)))
}

function fetchKeys(source: string, cacheKey: string, previous?: KeySet) {
  const inFlight = pending.get(cacheKey)
  if (inFlight) return inFlight
  const current = memory.get(cacheKey)
  if (current && current !== previous && current.expiresAt > now()) return Promise.resolve(current)
  const request = (async () => {
    let response: Response
    let keys: SigningJwk[]
    try {
      response = await fetch(source, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) })
      if (!response.ok) throw new Error('jwks_http_error')
      const body = await response.json<{ keys: SigningJwk[] }>()
      if (!Array.isArray(body.keys) || !body.keys.every(key => key && typeof key === 'object')) throw new Error('invalid_jwks')
      keys = body.keys
    } catch {
      throw new HttpError('provider_unavailable', 503)
    }
    const ttl = lifetime(response.headers)
    const keySet = { keys, expiresAt: now() + ttl }
    if (ttl > 0) memory.set(cacheKey, keySet)
    else memory.delete(cacheKey)
    try {
      if (ttl > 0) {
        await caches.default.put(cacheKey, Response.json(keySet, { headers: { 'cache-control': 'max-age=' + ttl } }))
      } else {
        await caches.default.delete(cacheKey)
      }
    } catch { /* The in-memory cache and the fetched keys are still available. */ }
    return keySet
  })().finally(() => pending.delete(cacheKey))
  pending.set(cacheKey, request)
  return request
}

async function loadKeys(source: string, cacheKey: string) {
  const local = memory.get(cacheKey)
  if (local && local.expiresAt > now()) return local
  const inFlight = pending.get(cacheKey)
  if (inFlight) return inFlight
  try {
    const cached = await caches.default.match(cacheKey)
    const keySet = await cached?.json<KeySet>()
    if (keySet && keySet.expiresAt > now()) {
      const current = memory.get(cacheKey)
      if (current && current.expiresAt > now()) return current
      memory.set(cacheKey, keySet)
      return keySet
    }
  } catch { /* A cache failure can be recovered by fetching the provider keys. */ }
  return fetchKeys(source, cacheKey)
}

export async function providerKey(env: AccountEnv, provider: Provider, kid: string) {
  const source = provider === 'google' ? env.GOOGLE_JWKS_URL : env.APPLE_JWKS_URL
  const cacheUrl = new URL('/.well-known/internal/oauth-jwks/' + provider, env.ACCOUNT_ORIGIN)
  cacheUrl.searchParams.set('source', source)
  const cacheKey = cacheUrl.toString()
  const find = ({ keys }: KeySet) => keys.find(key => key.kid === kid && key.kty === 'RSA' &&
    (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig'))
  const first = await loadKeys(source, cacheKey)
  return find(first) ?? find(await fetchKeys(source, cacheKey, first))
}
