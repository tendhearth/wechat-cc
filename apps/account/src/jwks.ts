import { b64uDecode, b64uEncode } from '@wechat-cc/protocol'
import type { AccountEnv } from './env'
import { HttpError, now } from './http'

type Provider = 'google' | 'apple'
interface SigningJwk extends JsonWebKey { kid: string }
interface KeySet { keys: SigningJwk[]; fetchedAt: number; expiresAt: number }

const CACHE_NAME = 'account-provider-jwks-v1'
const MAX_TTL = 3600
const MAX_BYTES = 65_536
const REFRESH_INTERVAL = 60
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
const memory = new Map<string, KeySet>()
const pending = new Map<string, Promise<KeySet>>()
const refreshAfter = new Map<string, number>()
const unavailableUntil = new Map<string, number>()
const lastKids = new Map<string, Set<string>>()

function lifetime(headers: Headers) {
  const directives = new Map((headers.get('cache-control') ?? '').toLowerCase().split(',').map(directive => {
    const [name, value] = directive.trim().split('=', 2)
    return [name, value?.trim().replace(/^"|"$/g, '')] as const
  }))
  if (directives.has('no-store') || directives.has('no-cache') || directives.has('private')) return 0
  const maxAge = directives.get('s-maxage') ?? directives.get('max-age')
  if (!maxAge || !/^\d+$/.test(maxAge)) return 0
  const rawAge = headers.get('age') ?? ''
  const age = /^\d+$/.test(rawAge) ? Number(rawAge) : 0
  return Math.max(0, Math.min(MAX_TTL, Number(maxAge) - Math.max(0, age)))
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_jwks')
  return value as Record<string, unknown>
}

function rsaInteger(value: unknown, maxBytes: number) {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes * 4 / 3) ||
      !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('invalid_jwks')
  const bytes = b64uDecode(value)
  if (!bytes[0] || !(bytes.at(-1)! & 1) || b64uEncode(bytes) !== value) throw new Error('invalid_jwks')
  return bytes
}

async function signingKeys(value: unknown): Promise<SigningJwk[]> {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) throw new Error('invalid_jwks')
  const kids = new Set<string>()
  const keys: SigningJwk[] = []
  for (const entry of value) {
    const { kid, kty, alg, use, key_ops, n, e } = record(entry)
    if (typeof kid !== 'string' || !kid || kid.length > 256 || kids.has(kid) || kty !== 'RSA' ||
        (alg !== undefined && alg !== 'RS256') || (use !== undefined && use !== 'sig') ||
        (key_ops !== undefined && (!Array.isArray(key_ops) || key_ops.length !== 1 || key_ops[0] !== 'verify')) ||
        ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth'].some(field => Object.hasOwn(entry, field))) throw new Error('invalid_jwks')
    const modulus = rsaInteger(n, 1024)
    const exponent = rsaInteger(e, 4)
    if (modulus.length < 256 || (modulus.length === 256 && modulus[0]! < 128) ||
        (exponent.length === 1 && exponent[0]! < 3)) throw new Error('invalid_jwks')
    const key = { kid, kty, n: n as string, e: e as string, alg: 'RS256', use: 'sig' }
    await crypto.subtle.importKey('jwk', key, RSA, false, ['verify'])
    keys.push(key)
    kids.add(kid)
  }
  return keys
}

async function readJson(response: Response) {
  if (Number(response.headers.get('content-length')) > MAX_BYTES || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw new Error('invalid_jwks')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })
  let size = 0
  let body = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return record(JSON.parse(body + decoder.decode()))
      size += value.length
      if (size > MAX_BYTES) throw new Error('invalid_jwks')
      body += decoder.decode(value, { stream: true })
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

async function readCache(cacheKey: string) {
  try {
    const cache = await caches.open(CACHE_NAME)
    const response = await cache.match(cacheKey)
    if (!response) return undefined
    const { version, key, keys, fetchedAt, expiresAt } = await readJson(response)
    if (version !== 1 || key !== cacheKey || typeof fetchedAt !== 'number' || !Number.isSafeInteger(fetchedAt) ||
        fetchedAt <= 0 || fetchedAt > Date.now() || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) ||
        expiresAt <= now() || expiresAt > Math.floor(fetchedAt / 1000) + MAX_TTL) return undefined
    const checked = await signingKeys(keys)
    if (expiresAt <= now()) return undefined
    const existing = memory.get(cacheKey)
    if (existing && existing.expiresAt > now() && existing.fetchedAt >= fetchedAt) return existing
    const set = { keys: checked, fetchedAt, expiresAt }
    memory.set(cacheKey, set)
    lastKids.set(cacheKey, new Set(checked.map(key => key.kid)))
    return set
  } catch {
    return undefined
  }
}

function fetchKeys(source: string, cacheKey: string, previous?: KeySet) {
  const inFlight = pending.get(cacheKey)
  if (inFlight) return inFlight
  const current = memory.get(cacheKey)
  if (current && current !== previous && current.expiresAt > now()) return Promise.resolve(current)
  if ((unavailableUntil.get(cacheKey) ?? 0) > now()) throw new HttpError('provider_unavailable', 503)
  const request = (async () => {
    let response: Response
    let keys: SigningJwk[]
    try {
      response = await fetch(source, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) })
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        throw new Error('jwks_http_error')
      }
      keys = await signingKeys((await readJson(response)).keys)
    } catch {
      unavailableUntil.set(cacheKey, now() + REFRESH_INTERVAL)
      throw new HttpError('provider_unavailable', 503)
    }
    const ttl = lifetime(response.headers)
    const fetchedAt = Date.now()
    const keySet = { keys, fetchedAt, expiresAt: Math.floor(fetchedAt / 1000) + ttl }
    lastKids.set(cacheKey, new Set(keys.map(key => key.kid)))
    if (ttl > 0) memory.set(cacheKey, keySet)
    else memory.delete(cacheKey)
    try {
      const cache = await caches.open(CACHE_NAME)
      if (ttl > 0) {
        await cache.put(cacheKey, Response.json({ version: 1, key: cacheKey, ...keySet }, {
          headers: { 'cache-control': 'max-age=' + ttl },
        }))
      } else {
        await cache.delete(cacheKey)
      }
    } catch { /* The fetched keys are still available. */ }
    return keySet
  })().finally(() => pending.delete(cacheKey))
  pending.set(cacheKey, request)
  return request
}

async function claimEarlyRefresh(env: AccountEnv, cacheKey: string) {
  if ((refreshAfter.get(cacheKey) ?? 0) > now()) return false
  // D1 arbitrates misses across isolates and locations. Scheduled cleanup removes expired claims.
  const claimed = await env.DB.prepare(`INSERT INTO provider_jwks_refresh(cache_key, refresh_after)
    VALUES (?, unixepoch() + ?) ON CONFLICT(cache_key) DO UPDATE SET refresh_after = excluded.refresh_after
    WHERE provider_jwks_refresh.refresh_after <= unixepoch() RETURNING refresh_after`)
    .bind(cacheKey, REFRESH_INTERVAL).first<number>('refresh_after')
  if (claimed !== null) refreshAfter.set(cacheKey, claimed)
  return claimed !== null
}

export async function providerKey(env: AccountEnv, provider: Provider, kid: string) {
  const source = provider === 'google' ? env.GOOGLE_JWKS_URL : env.APPLE_JWKS_URL
  const cacheUrl = new URL('/.well-known/internal/oauth-jwks/' + provider, env.ACCOUNT_ORIGIN)
  cacheUrl.searchParams.set('source', source)
  const cacheKey = cacheUrl.toString()
  const find = (set?: KeySet) => set?.keys.find(key => key.kid === kid)

  const current = memory.get(cacheKey)
  const fresh = current && current.expiresAt > now() ? current : undefined
  const localKey = find(fresh)
  if (localKey) return localKey
  const previous = await readCache(cacheKey) ?? fresh
  const cachedKey = find(previous)
  if (cachedKey) return cachedKey
  const inFlight = pending.get(cacheKey)
  if (inFlight) return find(await inFlight)

  // A cold read and an expired known key still honor the provider's cache policy.
  const known = lastKids.get(cacheKey)
  if (!previous && (!known || known.has(kid))) return find(await fetchKeys(source, cacheKey))
  if (await claimEarlyRefresh(env, cacheKey)) return find(await fetchKeys(source, cacheKey, previous))
  return find(await readCache(cacheKey))
}
