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
const FETCH_LEASE = 10
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
const memory = new Map<string, KeySet>()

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

async function checkedSet(value: unknown, cacheKey: string) {
  const { version, key, keys, fetchedAt, expiresAt } = record(value)
  if (version !== 1 || key !== cacheKey || typeof fetchedAt !== 'number' || !Number.isSafeInteger(fetchedAt) ||
      fetchedAt <= 0 || fetchedAt > Date.now() || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now() || expiresAt > Math.floor(fetchedAt / 1000) + MAX_TTL) return undefined
  const checked = await signingKeys(keys)
  if (expiresAt <= now()) return undefined
  return { keys: checked, fetchedAt, expiresAt }
}

async function readCache(cacheKey: string) {
  try {
    const cache = await caches.open(CACHE_NAME)
    const response = await cache.match(cacheKey)
    if (response) return await checkedSet(await readJson(response), cacheKey)
  } catch { /* The shared D1 snapshot can still be read. */ }
}

async function readShared(db: D1Database, cacheKey: string) {
  const payload = await db.prepare('SELECT payload FROM provider_jwks_sets WHERE cache_key = ? AND expires_at > ?')
    .bind(cacheKey, now()).first<string>('payload')
  if (!payload) return undefined
  try {
    return await checkedSet(JSON.parse(payload), cacheKey)
  } catch {
    return undefined
  }
}

async function fetchKeys(source: string): Promise<KeySet> {
  try {
    const response = await fetch(source, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new Error('jwks_http_error')
    }
    const keys = await signingKeys((await readJson(response)).keys)
    const fetchedAt = Date.now()
    return { keys, fetchedAt, expiresAt: Math.floor(fetchedAt / 1000) + lifetime(response.headers) }
  } catch {
    throw new HttpError('provider_unavailable', 503)
  }
}

const activeLease = 'SELECT 1 FROM provider_jwks_refresh WHERE cache_key = ? AND refresh_after > unixepoch()'
const ownsLease = activeLease + ' AND owner = ?'

function claimFetch(db: D1Database, key: string, requiredLease?: string) {
  return db.prepare(`INSERT INTO provider_jwks_refresh(cache_key, refresh_after, owner)
    SELECT ?, unixepoch() + ?, ? WHERE NOT EXISTS (${activeLease})
    ON CONFLICT(cache_key) DO UPDATE SET refresh_after = excluded.refresh_after, owner = excluded.owner
    WHERE provider_jwks_refresh.refresh_after <= unixepoch() RETURNING refresh_after, owner`)
    .bind(key, FETCH_LEASE, crypto.randomUUID(), requiredLease ?? null).first<string>('owner')
}

function claimEarlyRefresh(db: D1Database, cacheKey: string, earlyLease: string, owner: string, requiredLease: string) {
  return db.prepare(`INSERT INTO provider_jwks_refresh(cache_key, refresh_after)
    SELECT ?, unixepoch() + ? WHERE EXISTS (${ownsLease}) AND NOT EXISTS (${activeLease})
    ON CONFLICT(cache_key) DO UPDATE SET refresh_after = excluded.refresh_after
    WHERE provider_jwks_refresh.refresh_after <= unixepoch() RETURNING refresh_after`)
    .bind(cacheKey, REFRESH_INTERVAL, earlyLease, owner, requiredLease).first<number>('refresh_after')
}

async function publish(db: D1Database, cacheKey: string, leaseKey: string, lease: string, set: KeySet, early: boolean) {
  const payload = JSON.stringify({ version: 1, key: cacheKey, ...set })
  const ttl = set.expiresAt - now()
  const snapshot = ttl > 0
    ? db.prepare(`INSERT INTO provider_jwks_sets(cache_key, payload, expires_at)
        SELECT ?, ?, ? WHERE EXISTS (${ownsLease})
        ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at`)
      .bind(cacheKey, payload, set.expiresAt, leaseKey, lease)
    : db.prepare(`DELETE FROM provider_jwks_sets WHERE cache_key = ? AND EXISTS (${ownsLease})`).bind(cacheKey, leaseKey, lease)
  const statements = [db.prepare(ownsLease).bind(leaseKey, lease), snapshot]
  if (!early) {
    // A normal fetch starts a fresh cache period with its own early-refresh allowance.
    statements.push(db.prepare(`DELETE FROM provider_jwks_refresh WHERE cache_key = ? AND EXISTS (${ownsLease})`)
      .bind(cacheKey, leaseKey, lease))
  }
  const [owner] = await db.batch(statements)
  if (!owner?.results.length) return false

  if (ttl > 0) memory.set(cacheKey, set)
  else memory.delete(cacheKey)
  try {
    const cache = await caches.open(CACHE_NAME)
    if (ttl > 0) {
      await cache.put(cacheKey, new Response(payload, { headers: { 'cache-control': 'max-age=' + ttl } }))
    } else {
      await cache.delete(cacheKey)
    }
  } catch { /* D1 and the fetched keys are still available. */ }
  return true
}

export async function providerKey(env: AccountEnv, provider: Provider, kid: string) {
  const source = provider === 'google' ? env.GOOGLE_JWKS_URL : env.APPLE_JWKS_URL
  const cacheUrl = new URL('/.well-known/internal/oauth-jwks/' + provider, env.ACCOUNT_ORIGIN)
  cacheUrl.searchParams.set('source', source)
  const cacheKey = cacheUrl.toString()
  const requiredLease = 'fetch:' + cacheKey
  const earlyLease = 'early-fetch:' + cacheKey
  const retryKey = 'retry:' + cacheKey
  const db = env.DB
  const find = (set?: KeySet) => set?.keys.find(key => key.kid === kid)
  const fresh = (set?: KeySet) => set && set.expiresAt > now() ? set : undefined
  const localKey = find(fresh(memory.get(cacheKey)))
  if (localKey) return localKey
  const cached = await readCache(cacheKey)
  if (cached && cached.fetchedAt >= (memory.get(cacheKey)?.fetchedAt ?? 0)) memory.set(cacheKey, cached)

  async function latest() {
    const shared = await readShared(db, cacheKey)
    const local = fresh(memory.get(cacheKey))
    if (shared && shared.fetchedAt >= (local?.fetchedAt ?? 0)) {
      memory.set(cacheKey, shared)
      return shared
    }
    return local
  }

  // D1 coordinates cold reads and refreshes even when the Cache API is local to an edge.
  const waits = [0, 50, 100, 200, 400, 800, 1600, 3200]
  let attemptedEarly = false
  for (const delay of waits) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay))
    const current = await latest()
    const key = find(current)
    if (key) return key
    const early = Boolean(fresh(current))
    if (early && attemptedEarly) return undefined
    const leaseKey = early ? earlyLease : requiredLease
    const lease = await claimFetch(db, leaseKey, early ? requiredLease : undefined)
    if (lease === null) continue
    try {
      // A different worker may have published between our read and claim.
      const previous = await latest()
      const key = find(previous)
      if (key) return key
      if (early !== Boolean(fresh(previous))) continue
      if (early) {
        if (await claimEarlyRefresh(db, cacheKey, leaseKey, lease, requiredLease) === null) {
          if (await db.prepare(activeLease).bind(requiredLease).first()) continue
          const published = find(await latest())
          if (published) return published
          if (fresh(previous)) return undefined
          continue
        }
        if (!fresh(previous)) continue
        attemptedEarly = true
      } else if (await db.prepare(activeLease).bind(retryKey).first()) {
        throw new HttpError('provider_unavailable', 503)
      } else {
        // Expiry can require a fetch while an early refresh is still in flight.
        // Fence off that response before fetching so it cannot overwrite this result.
        await db.prepare(`DELETE FROM provider_jwks_refresh WHERE cache_key = ? AND EXISTS (${ownsLease})`)
          .bind(earlyLease, leaseKey, lease).run()
      }

      let set: KeySet
      try {
        set = await fetchKeys(source)
      } catch (error) {
        if (!early) await db.prepare(`INSERT INTO provider_jwks_refresh(cache_key, refresh_after)
          SELECT ?, unixepoch() + ? WHERE EXISTS (${ownsLease})
          ON CONFLICT(cache_key) DO UPDATE SET refresh_after = excluded.refresh_after`)
          .bind(retryKey, REFRESH_INTERVAL, leaseKey, lease).run()
        throw error
      }
      if (await publish(db, cacheKey, leaseKey, lease, set, early)) return find(set)
    } finally {
      await db.prepare('DELETE FROM provider_jwks_refresh WHERE cache_key = ? AND owner = ?')
        .bind(leaseKey, lease).run()
    }
  }
  throw new HttpError('provider_unavailable', 503)
}
