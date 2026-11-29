import z from 'zod'
import { loadOrCreateRelayIdentity } from '../phone'

const DEFAULT_ORIGIN = 'https://account.tendhearth.com'
const seconds = z.number().int().positive().max(3600)
const opaque = z.string().regex(/^[\w-]{43}$/)
const deviceCode = z.object({
  device_code: opaque,
  user_code: z.string().regex(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/),
  verification_uri_complete: z.string(),
  expires_in: seconds,
  interval: seconds,
})
const credentials = z.object({
  access_token: z.string().regex(/^[\w-]+\.[\w-]+\.[\w-]+$/),
  refresh_token: opaque,
  expires_in: seconds,
})
const claims = z.object({ sub: z.string().regex(/^u[\w-]+$/), exp: z.number().int().positive() })
export const accountEmail = z.string().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
const profile = z.object({ id: z.string(), email: accountEmail })

export class AccountServiceError extends Error {
  constructor(readonly code: string, readonly status: number, readonly retryAfterMs: number) { super(code) }
}

export function resolveAccountOrigin(value: string | undefined, allowTestHttp = false): string {
  const url = new URL(value ?? DEFAULT_ORIGIN)
  const testHttp = allowTestHttp && url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (!(url.protocol === 'https:' || testHttp) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) throw new Error('account_origin_invalid')
  return url.origin
}

function retryDelay(header: string | null, now: number): number {
  if (header && /^\d+$/.test(header)) return Math.min(Number(header) * 1000, Number.MAX_SAFE_INTEGER)
  const date = Date.parse(header ?? '')
  return Number.isFinite(date) ? Math.max(0, date - now) : 0
}

export function accountClient(d: {
  origin?: string
  allowTestHttp?: boolean
  stateDir: string
  computerName: string
  fetch: typeof fetch
  now: () => number
  shutdown: AbortSignal
}) {
  // Resolve before any request. The daemon stays usable if the account configuration is invalid.
  const origin = () => resolveAccountOrigin(d.origin, d.allowTestHttp)
  async function request(path: string, opts: { body?: object; access?: string; signal?: AbortSignal; ignoreSuccessBody?: boolean } = {}) {
    const timeout = AbortSignal.timeout(8000)
    const response = await d.fetch(origin() + path, {
      method: opts.body ? 'POST' : 'GET',
      headers: {
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
        ...(opts.access ? { authorization: 'Bearer ' + opts.access } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      redirect: 'error',
      signal: AbortSignal.any(opts.signal ? [timeout, d.shutdown, opts.signal] : [timeout, d.shutdown]),
    })
    if (response.ok) return response.status === 204 || opts.ignoreSuccessBody ? null : await response.json()
    const error = z.object({ error: z.string() }).safeParse(await response.json().catch(() => undefined))
    throw new AccountServiceError(error.success ? error.data.error : 'unknown', response.status,
      retryDelay(response.headers.get('retry-after'), d.now()))
  }

  function readCredentials(value: unknown) {
    const data = credentials.parse(value)
    // The HTTPS response supplies the credential. Only use its claims to form requests to that same service.
    const { sub, exp } = claims.parse(JSON.parse(Buffer.from(data.access_token.split('.')[1]!, 'base64url').toString('utf8')))
    return {
      accountId: sub,
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Math.min(exp * 1000, d.now() + data.expires_in * 1000),
    }
  }

  return {
    async code(signal: AbortSignal) {
      const data = deviceCode.parse(await request('/v1/device/code', { body: { client_name: d.computerName }, signal }))
      const verification = new URL(data.verification_uri_complete)
      const codes = verification.searchParams.getAll('code')
      if (verification.origin !== origin() || verification.pathname !== '/activate' ||
          verification.username || verification.password || codes.length !== 1 || codes[0] !== data.user_code) {
        throw new Error('account_activation_url_invalid')
      }
      return { deviceCode: data.device_code, userCode: data.user_code, verificationUri: origin() + '/activate?' + new URLSearchParams({ code: data.user_code }),
        expiresAt: d.now() + data.expires_in * 1000, interval: data.interval * 1000 }
    },
    async poll(code: string, signal: AbortSignal) {
      return readCredentials(await request('/v1/device/token', { body: { device_code: code }, signal }))
    },
    async refresh(refreshToken: string) {
      return readCredentials(await request('/v1/token/refresh', { body: { refresh_token: refreshToken } }))
    },
    async email(access: string, accountId: string) {
      const me = profile.parse(await request('/v1/me', { access }))
      if (me.id !== accountId) throw new Error('account_profile_mismatch')
      return me.email
    },
    async join(access: string, accountId: string) {
      const identity = loadOrCreateRelayIdentity(d.stateDir)
      const { nonce } = z.object({ nonce: opaque }).parse(await request('/v1/computers/join/challenge', {
        access, body: { computerId: identity.id },
      }))
      const name = d.computerName
      const proof = identity.signAccountJoin({ accountId, nonce, name })
      await request('/v1/computers/join', {
        access, body: { computerId: identity.id, name, nonce, ...proof },
      })
    },
    async logout(refreshToken: string) {
      await request('/v1/logout', { body: { refresh_token: refreshToken }, ignoreSuccessBody: true })
    },
  }
}
