import { b64uDecode, RELAY_ID_RE } from '@wechat-cc/protocol'
import z from 'zod'
import { PROD_RELAY_HOST, STAGING_RELAY_HOST } from '../net/system-link'

export const ACCOUNT_ORIGIN = 'https://account.tendhearth.com'
const STAGING_ORIGIN = 'https://account-staging.tendhearth.com'

export function resolveAccountOrigin(value: unknown, test: boolean): string {
  if (value === undefined || value === ACCOUNT_ORIGIN) return ACCOUNT_ORIGIN
  if (test && value === STAGING_ORIGIN) return STAGING_ORIGIN
  if (test && typeof value === 'string') {
    const url = new URL(value)
    if (url.origin === value && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return value
  }
  throw new Error('account_origin_invalid')
}

/** Test-only loopback account services use an injected join transport. */
export function accountRelayHost(origin: string): string | undefined {
  if (origin === ACCOUNT_ORIGIN) return PROD_RELAY_HOST
  if (origin === STAGING_ORIGIN) return STAGING_RELAY_HOST
}

const seconds = z.number().int().positive().max(3600)
const opaque = z.string().regex(/^[\w-]{43}$/)
const jwt = z.string().regex(/^[\w-]+\.[\w-]+\.[\w-]+$/)
export const accountId = z.string().regex(/^u[\w-]+$/)
const profile = z.object({ id: accountId, email: z.string().min(1).max(254) })
const challenge = z.object({ nonce: opaque, expires_in: seconds })
const deviceCode = z.object({
  device_code: opaque,
  user_code: z.string().regex(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/),
  verification_uri_complete: z.string(),
  expires_in: seconds,
  interval: seconds,
})
const credentials = z.object({ access_token: jwt, refresh_token: opaque, token_type: z.literal('Bearer'), expires_in: seconds })
const deletionGrant = z.object({ account_id: accountId, deletion_token: opaque, expires_in: seconds.max(600) })
export type AppleSignIn = (nonce: string) => Promise<{ identityToken: string | null; authorizationCode: string | null } | string | null>
export type DeletionGrant = { accountId: string; token: string; expiresAt: number }
const computer = z.object({
  computerId: z.string().regex(RELAY_ID_RE),
  name: z.string().min(1),
  added_at: z.number().int().nonnegative(),
  last_seen_at: z.number().int().nonnegative(),
})
export type Computer = z.infer<typeof computer>
export const refreshToken = opaque

export function alignComputers(computers: readonly Computer[], pairedId: string | readonly string[] | undefined) {
  return computers.map(computer => ({ ...computer, paired: typeof pairedId === 'string' ? computer.computerId === pairedId : pairedId?.includes(computer.computerId) ?? false }))
}

export class AccountError extends Error {
  constructor(readonly code: string, readonly status = 0, readonly retryAfterMs?: number) { super(code) }
}

type RequestOptions = { body?: object; access?: string; signal: AbortSignal; empty?: boolean; deletionResult?: boolean; method?: 'DELETE' }
export type AccountFetch = (url: string, init: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'headers' | 'json'>>

function ensureActive(signal: AbortSignal) {
  if (signal.aborted) throw new Error('account_request_aborted')
}

function retryDelay(header: string | null, now: number) {
  if (header && /^\d+$/.test(header)) return Math.min(Number(header) * 1000, Number.MAX_SAFE_INTEGER)
  const date = Date.parse(header ?? '')
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined
}

// Read claims only to compare the nonce or bind a session. The account service verifies signatures.
function claims(token: string): unknown {
  return JSON.parse(new TextDecoder().decode(b64uDecode(jwt.parse(token).split('.')[1]!)))
}

export function makeAccountClient(origin: string, fetch: AccountFetch, now = Date.now) {
  async function request(path: string, { body, access, signal, empty, method, deletionResult }: RequestOptions): Promise<unknown> {
    const controller = new AbortController()
    const abort = () => controller.abort()
    ensureActive(signal)
    signal.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(abort, 8000)
    try {
      const response = await fetch(origin + path, {
        method: method ?? (body ? 'POST' : 'GET'),
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(access ? { authorization: 'Bearer ' + access } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      })
      ensureActive(controller.signal)
      if (response.ok) {
        if (deletionResult) {
          if (response.status !== 204) throw new AccountError('invalid_response', response.status)
          return response.headers.get('x-account-apple-manual') === '1'
        }
        const result = empty ? null : await response.json().catch(() => { throw new AccountError('invalid_response', response.status) })
        ensureActive(controller.signal)
        return result
      }
      const error = z.object({ error: z.string() }).safeParse(await response.json().catch(() => undefined))
      ensureActive(controller.signal)
      throw new AccountError(error.success ? error.data.error : 'unknown', response.status,
        retryDelay(response.headers.get('retry-after'), now()))
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
    }
  }

  function readCredentials(value: unknown) {
    const data = credentials.parse(value)
    const { sub, exp } = z.object({ sub: accountId, exp: z.number().int().positive() }).parse(claims(data.access_token))
    const expiresAt = Math.min(exp * 1000, now() + data.expires_in * 1000)
    if (expiresAt <= now()) throw new Error('account_access_expired')
    return { accountId: sub, accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt }
  }

  function readDeletionGrant(value: unknown, startedAt: number): DeletionGrant {
    const data = deletionGrant.parse(value)
    return { accountId: data.account_id, token: data.deletion_token, expiresAt: startedAt + data.expires_in * 1000 }
  }

  async function appleProof(path: string, signIn: AppleSignIn, signal: AbortSignal, access?: string) {
    const startedAt = now()
    const { nonce, expires_in } = challenge.parse(await request(path + '/challenge', { body: {}, access, signal }))
    const expiresAt = startedAt + expires_in * 1000
    if (now() >= expiresAt) throw new AccountError('expired_token')
    const signed = await signIn(nonce)
    ensureActive(signal)
    if (now() >= expiresAt) throw new AccountError('expired_token')
    const identityToken = typeof signed === 'string' ? signed : signed?.identityToken
    if (!identityToken || z.object({ nonce: opaque }).parse(claims(identityToken)).nonce !== nonce) {
      throw new AccountError('invalid_nonce')
    }
    const authorizationCode = typeof signed === 'object' ? signed?.authorizationCode : undefined
    const body = { nonce, identityToken, ...(authorizationCode ? { authorizationCode } : {}) }
    const submittedAt = now()
    return { result: await request(path, { body, access, signal }), submittedAt }
  }

  async function deletionResult(token: string, signal: AbortSignal) {
    try {
      return await request('/v1/me/deletion-result', { body: { deletion_token: token }, signal, deletionResult: true }) as boolean
    } catch (error) {
      if (error instanceof AccountError && error.status === 404 && error.code === 'deletion_unconfirmed') return undefined
      throw error
    }
  }

  return {
    origin,
    async apple(signIn: AppleSignIn, signal: AbortSignal) {
      return readCredentials((await appleProof('/v1/auth/apple/native', signIn, signal)).result)
    },
    async appleDeletion(signIn: AppleSignIn, access: string, signal: AbortSignal) {
      const { result, submittedAt } = await appleProof('/v1/auth/apple/native/delete', signIn, signal, access)
      return readDeletionGrant(result, submittedAt)
    },
    async deviceCode(signal: AbortSignal, reauthAccess?: string) {
      const startedAt = now()
      const body = { client_name: 'Tendhearth CC', ...(reauthAccess ? { purpose: 'reauth' } : {}) }
      const data = deviceCode.parse(await request('/v1/device/code', { body, access: reauthAccess, signal }))
      const url = new URL(data.verification_uri_complete)
      const codes = url.searchParams.getAll('code')
      if (url.origin !== origin || url.pathname !== '/activate' || url.username || url.password ||
          codes.length !== 1 || codes[0] !== data.user_code) throw new Error('account_activation_url_invalid')
      return {
        deviceCode: data.device_code, userCode: data.user_code, interval: data.interval * 1000,
        url: origin + '/activate?code=' + encodeURIComponent(data.user_code), expiresAt: startedAt + data.expires_in * 1000,
      }
    },
    async poll(code: string, signal: AbortSignal) {
      const body = { device_code: code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }
      const result = await request('/v1/device/token', { body, signal })
      try { return readCredentials(result) } catch { throw new AccountError('invalid_response', 200) }
    },
    async refresh(token: string, signal: AbortSignal) {
      return readCredentials(await request('/v1/token/refresh', { body: { refresh_token: token }, signal }))
    },
    async me(access: string, signal: AbortSignal) {
      return profile.parse(await request('/v1/me', { access, signal }))
    },
    async pollDeletion(code: string, access: string, signal: AbortSignal) {
      const body = { device_code: code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', purpose: 'reauth' }
      const startedAt = now()
      const result = await request('/v1/device/token', { body, access, signal })
      try { return readDeletionGrant(result, startedAt) } catch { throw new AccountError('invalid_response', 200) }
    },
    deletionResult,
    async deleteAccount(access: string, token: string, signal: AbortSignal) {
      try {
        return await request('/v1/me', {
          method: 'DELETE', access, body: { deletion_token: token }, signal, deletionResult: true,
        }) as boolean
      } catch (error) {
        ensureActive(signal)
        const receipt = await deletionResult(token, signal).catch(() => undefined)
        if (receipt !== undefined) return receipt
        if (error instanceof AccountError) throw error
        throw new AccountError('network_error')
      }
    },
    async computers(access: string, signal: AbortSignal) {
      return z.object({ computers: z.array(computer) }).parse(await request('/v1/computers', { access, signal })).computers
    },
    async logout(token: string, signal: AbortSignal) {
      await request('/v1/logout', { body: { refresh_token: token }, signal, empty: true })
    },
  }
}

export type AccountClient = ReturnType<typeof makeAccountClient>
