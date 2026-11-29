import { verify, createPublicKey, type KeyObject } from 'node:crypto'
import { decodeJoinBytes, isStrictEd25519PublicKey } from '@wechat-cc/protocol'
import z from 'zod'

const KID = /^[A-Za-z0-9_-]{1,64}$/
const jwks = z.object({ keys: z.array(z.strictObject({
  kty: z.literal('OKP'), crv: z.literal('Ed25519'), x: z.string().length(43), kid: z.string().regex(KID),
  alg: z.literal('EdDSA').optional(), use: z.literal('sig').optional(),
})).min(1).max(2) })
const jwtHeader = z.strictObject({ alg: z.literal('EdDSA'), typ: z.literal('JWT'), kid: z.string().regex(KID) })
const jwtClaims = z.object({
  iss: z.literal('https://account.tendhearth.com'), aud: z.literal('tendhearth-cc'),
  sub: z.string().regex(/^u[A-Za-z0-9_-]{24}$/), sid: z.string().length(43),
  iat: z.number().int().nonnegative(), exp: z.number().int().positive(), nbf: z.number().int().nonnegative().optional(),
})
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const REFRESH_COOLDOWN_MS = 30_000
const MAX_BYTES = 64 * 1024
type KeySet = { keys: Map<string, KeyObject>; expiresAt: number }
type Cache = { stored?: KeySet; loading?: Promise<KeySet>; nextUnknownRefresh: number; retryAt: number }

export class PhoneJoinTokenError extends Error {
  constructor(readonly code: 'unauthorized' | 'jwks_unavailable') { super(code) }
}

function maxAge(response: Response, requestedAt: number): number {
  const control = response.headers.get('cache-control') ?? ''
  if (/(?:^|,)\s*(?:no-store|no-cache)(?:\s*[,=]|\s*$)/i.test(control)) return 0
  const seconds = Number(/(?:^|,)\s*max-age\s*=\s*"?(\d+)"?\s*(?:,|$)/i.exec(control)?.[1] ?? 0)
  const header = response.headers.get('age') ?? '0'
  if (!/^\d+$/.test(header)) return 0
  const date = Date.parse(response.headers.get('date') ?? '')
  const age = Math.max(Number(header), Number.isFinite(date) ? (requestedAt - date) / 1000 : 0)
  return Math.max(0, Math.min(300, seconds - age))
}

async function body(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('missing JWKS response')
  let size = 0
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let payload = ''
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > MAX_BYTES) throw new Error('oversized JWKS response')
      payload += text.decode(value, { stream: true })
    }
    signal.throwIfAborted()
    return jwks.parse(JSON.parse(payload + text.decode()))
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

export type PhoneJoinFetch = (url: string, init: RequestInit) => Promise<Response>

export function makePhoneJoinTokenVerifier(d: { fetch?: PhoneJoinFetch; now?: () => number; signal?: AbortSignal } = {}) {
  const now = d.now ?? Date.now
  const fetchKeys = d.fetch ?? globalThis.fetch
  const cache = new Map<string, Cache>()

  function refresh(origin: string, entry: Cache) {
    if (entry.loading) return entry.loading
    const started = now()
    entry.nextUnknownRefresh = started + REFRESH_COOLDOWN_MS
    const timeout = AbortSignal.timeout(3000)
    const signal = d.signal ? AbortSignal.any([timeout, d.signal]) : timeout
    entry.loading = (async () => {
      try {
        const response = await fetchKeys(origin + '/.well-known/jwks.json', { redirect: 'error', signal })
        if (!response.ok || response.redirected || Number(response.headers.get('content-length')) > MAX_BYTES) {
          void response.body?.cancel().catch(() => {})
          throw new Error('invalid JWKS response')
        }
        const { keys: raw } = await body(response, signal)
        const keys = new Map<string, KeyObject>()
        for (const { kty, crv, x, kid } of raw) {
          if (keys.has(kid) || !isStrictEd25519PublicKey(decodeJoinBytes(x, 32))) throw new Error('invalid JWKS key')
          keys.set(kid, createPublicKey({ format: 'jwk', key: { kty, crv, x } }))
        }
        signal.throwIfAborted()
        const stored = { keys, expiresAt: started + maxAge(response, started) * 1000 }
        entry.stored = stored.expiresAt > now() ? stored : undefined
        return stored
      } catch {
        entry.retryAt = now() + REFRESH_COOLDOWN_MS
        throw new PhoneJoinTokenError('jwks_unavailable')
      }
    })().finally(() => { entry.loading = undefined })
    return entry.loading
  }

  function claimsFresh(claims: z.infer<typeof jwtClaims>) {
    const seconds = Math.floor(now() / 1000)
    return claims.exp - seconds >= 600 && claims.iat <= seconds + 60 &&
      claims.exp > claims.iat && claims.exp - claims.iat <= 900 && (claims.nbf ?? 0) <= seconds
  }

  return async (origin: string, accountId: string, token: string): Promise<number | null> => {
    let header: z.infer<typeof jwtHeader>, claims: z.infer<typeof jwtClaims>, signature: Uint8Array, signed: Buffer
    try {
      const [head, payload, sig, extra] = token.split('.')
      if (!head || !payload || !sig || extra !== undefined || token.length > 4096) return null
      header = jwtHeader.parse(JSON.parse(decoder.decode(decodeJoinBytes(head))))
      claims = jwtClaims.parse(JSON.parse(decoder.decode(decodeJoinBytes(payload))))
      signature = decodeJoinBytes(sig, 64)
      decodeJoinBytes(claims.sid, 32)
      signed = Buffer.from(head + '.' + payload)
    } catch { return null }
    if (claims.sub !== accountId || !claimsFresh(claims)) return null

    let entry = cache.get(origin)
    if (!entry) { entry = { nextUnknownRefresh: 0, retryAt: 0 }; cache.set(origin, entry) }
    const fresh = entry.stored && entry.stored.expiresAt > now()
    let key = fresh ? entry.stored!.keys.get(header.kid) : undefined
    if (!key) {
      const loading = entry.loading ?? (now() >= entry.retryAt && (!fresh || now() >= entry.nextUnknownRefresh)
        ? refresh(origin, entry) : undefined)
      if (loading) {
        const fetched = await loading
        key = fetched.keys.get(header.kid)
        // A no-store response may satisfy this request but cannot serve a later lookup.
        if (!key && fetched.expiresAt <= now()) entry.retryAt = now() + REFRESH_COOLDOWN_MS
      }
    }
    return key && claimsFresh(claims) && verify(null, signed, key, signature) ? claims.exp - 600 : null
  }
}
