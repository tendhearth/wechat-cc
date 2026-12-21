import { APPLE_ISSUER, appleSecret, saveAppleCredential } from './apple'
import { accountFor } from './accounts'
import { equal, hash, parseJwt, randomToken, TOKEN_RE } from './crypto'
import { nativeDeletionGrant, requireReauthEnabled } from './deletion'
import { approveReauth, pendingReauth, requirePendingReauth } from './device'
import type { AccountEnv } from './env'
import { continuation, cookie, emailAddress, fields, HttpError, json, now, param, reauthTarget, redirect, setCookie, TTL } from './http'
import { providerKey } from './jwks'
import { browserLogin, issueTokens, requireBearer, type SessionIdentity } from './session'

type OAuthProvider = 'google' | 'apple'
const oauthCookie = (provider: OAuthProvider) => '__Host-account-' + provider
const callback = (env: AccountEnv, provider: OAuthProvider) => `${env.ACCOUNT_ORIGIN}/login/${provider}/callback`

export async function startOAuth(req: Request, env: AccountEnv, provider: OAuthProvider) {
  const next = continuation((await fields(req)).next)
  await requirePendingReauth(env, next)
  const state = randomToken()
  const browser = randomToken()
  const nonce = randomToken()
  const google = provider === 'google'
  const target = reauthTarget(next)
  const verifier = google ? randomToken() : null
  const url = new URL(google ? env.GOOGLE_AUTHORIZE_URL : env.APPLE_AUTHORIZE_URL)
  url.search = new URLSearchParams({
    client_id: google ? env.GOOGLE_CLIENT_ID : env.APPLE_CLIENT_ID,
    redirect_uri: callback(env, provider),
    response_type: target && !google ? 'code id_token' : 'code',
    scope: google ? 'openid email' : 'email',
    state,
    nonce,
  }).toString()
  if (verifier) {
    if (target) url.searchParams.set('prompt', 'select_account')
    url.searchParams.set('code_challenge', await hash(verifier))
    url.searchParams.set('code_challenge_method', 'S256')
  } else {
    url.searchParams.set('response_mode', 'form_post')
  }
  const created = await env.DB.prepare(`INSERT INTO oauth_requests
    SELECT ?, ?, ?, ?, ?, ?, ? WHERE ? IS NULL OR EXISTS (${pendingReauth})`)
    .bind(await hash(state), provider, await hash(browser), nonce, verifier, next, now() + TTL, target ?? null, target ?? null).run()
  if (!created.meta.changes) throw new HttpError('invalid_user_code')
  return redirect(url.toString(), [setCookie(oauthCookie(provider), browser, TTL, google ? 'Lax' : 'None')])
}

async function verifiedClaims(env: AccountEnv, provider: OAuthProvider, token: string, audience: string, nonce: string, exchange = false) {
  try {
    const { header, claims, signed, signature } = parseJwt(token)
    const google = provider === 'google'
    const issuers = google ? ['https://accounts.google.com', 'accounts.google.com'] : [APPLE_ISSUER]
    const time = now()
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' ||
        typeof claims.iss !== 'string' || !issuers.includes(claims.iss) ||
        claims.aud !== audience || typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= time ||
        typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) ||
        claims.iat > time + 60 || claims.iat > claims.exp ||
        typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 256 ||
        (!(exchange && claims.nonce === undefined) &&
          (typeof claims.nonce !== 'string' || !equal(claims.nonce, nonce)))) throw new Error('invalid_claims')

    const jwk = await providerKey(env, provider, header.kid)
    if (!jwk) throw new Error('unknown_key')
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
    if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signed)) throw new Error('bad_signature')
    return claims as Record<string, unknown> & { sub: string }
  } catch (error) {
    if (error instanceof HttpError && error.code === 'provider_unavailable') throw error
    throw new HttpError('invalid_identity_token', 401)
  }
}

function loginIdentity(provider: OAuthProvider, claims: Awaited<ReturnType<typeof verifiedClaims>>) {
  const google = provider === 'google'
  if (!(claims.email_verified === true || (!google && claims.email_verified === 'true')) ||
      typeof claims.email !== 'string') throw new HttpError('invalid_identity_token', 401)
  let email: string
  try { email = emailAddress(claims.email) } catch { throw new HttpError('invalid_identity_token', 401) }
  const domain = email.slice(email.lastIndexOf('@') + 1)
  const googleAuthoritative = google && (domain === 'gmail.com' || domain === 'googlemail.com' ||
    typeof claims.hd === 'string' && claims.hd.toLowerCase() === domain)
  return { email, googleAuthoritative }
}

async function exchangeCode(url: string, body: URLSearchParams) {
  let tokens: { id_token?: unknown; refresh_token?: unknown } | undefined
  try {
    const response = await fetch(url, { method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(5000) })
    if (response.ok) tokens = await response.json()
  } catch { /* Don't expose an upstream response or transport error. */ }
  if (typeof tokens?.id_token !== 'string') throw new HttpError('oauth_exchange_failed', 502)
  return { identityToken: tokens.id_token, refreshToken: tokens.refresh_token }
}

export async function finishOAuth(req: Request, env: AccountEnv, provider: OAuthProvider) {
  const google = provider === 'google'
  const origin = req.headers.get('origin')
  // Apple is the one cross-site form POST. The state and browser cookie are mandatory even without Origin.
  if (!google && origin && origin !== 'null' && origin !== new URL(env.APPLE_AUTHORIZE_URL).origin) throw new HttpError('invalid_origin', 403)
  const body = google ? Object.fromEntries(new URL(req.url).searchParams) : await fields(req)
  const state = param(body, 'state', 64)
  const browser = cookie(req, oauthCookie(provider))
  if (!TOKEN_RE.test(state) || !browser || !TOKEN_RE.test(browser)) throw new HttpError('invalid_state', 401)
  const attempt = await env.DB.prepare(`DELETE FROM oauth_requests
    WHERE state_hash = ? AND provider = ? AND browser_hash = ? AND expires_at > ?
    RETURNING nonce, verifier, next`).bind(await hash(state), provider, await hash(browser), now())
    .first<{ nonce: string; verifier: string | null; next: string }>()
  if (!attempt) throw new HttpError('invalid_state', 401)
  const target = reauthTarget(attempt.next)
  await requirePendingReauth(env, attempt.next)
  if (body.error) throw new HttpError('oauth_denied', 401)
  const response = target && !google
    ? await finishBrowserAppleDeletion(req, env, body, target, attempt.nonce)
    : await finishWebLogin(req, env, provider, body, attempt, target)
  response.headers.append('set-cookie', setCookie(oauthCookie(provider), '', 0, google ? 'Lax' : 'None'))
  return response
}

async function finishWebLogin(req: Request, env: AccountEnv, provider: OAuthProvider, body: Record<string, unknown>,
  attempt: { nonce: string; verifier: string | null; next: string }, target?: string) {
  const google = provider === 'google'
  const clientId = google ? env.GOOGLE_CLIENT_ID : env.APPLE_CLIENT_ID
  const code = param(body, 'code', 4096)
  const tokens = google
    ? await exchangeCode(env.GOOGLE_TOKEN_URL, new URLSearchParams({
      grant_type: 'authorization_code', code, client_id: clientId, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: callback(env, provider), code_verifier: attempt.verifier!,
    }))
    : await exchangeAppleCode(env, clientId, code, callback(env, provider))
  const claims = await verifiedClaims(env, provider, tokens.identityToken, clientId, attempt.nonce)
  const { email, googleAuthoritative } = loginIdentity(provider, claims)
  if (target) return approveReauth(req, env, target, provider, claims.sub)
  const { id } = await accountFor(env.DB, provider, claims.sub, email, { googleAuthoritative })
  if (!google) await saveAppleCredential(env, id, claims.sub, clientId, tokens.refreshToken)
  return browserLogin(env, id, attempt.next)
}

async function finishBrowserAppleDeletion(req: Request, env: AccountEnv, body: Record<string, unknown>, target: string, nonce: string) {
  const clientId = env.APPLE_CLIENT_ID
  const claims = await verifiedClaims(env, 'apple', param(body, 'id_token', 12_000), clientId, nonce)
  const owner = await env.DB.prepare(`SELECT s.account_id FROM device_auth d JOIN sessions s ON s.id = d.reauth_session_id
    JOIN identities i ON i.account_id = s.account_id
    WHERE d.device_hash = ? AND d.status = 'pending' AND d.reauthenticated_at IS NULL
      AND d.expires_at > unixepoch() AND s.expires_at > unixepoch() AND i.provider = 'apple' AND i.subject = ?`)
    .bind(target, claims.sub).first<string>('account_id')
  if (owner) {
    // Save before making the browser approval visible to the polling App.
    await trySaveAppleCredential(env, owner, claims.sub, clientId, nonce, body.code, callback(env, 'apple'))
  }
  return approveReauth(req, env, target, 'apple', claims.sub)
}

export async function nativeChallenge(env: AccountEnv) {
  const nonce = randomToken()
  await env.DB.prepare('INSERT INTO native_challenges VALUES (?, ?)').bind(await hash(nonce), now() + TTL).run()
  return json({ nonce, expires_in: TTL })
}

export async function nativeDeleteChallenge(req: Request, env: AccountEnv) {
  requireReauthEnabled(env)
  const session = await requireBearer(req, env)
  const nonce = randomToken()
  const created = await env.DB.prepare(`INSERT INTO native_delete_challenges(nonce_hash, session_id, expires_at)
    SELECT ?, id, MIN(expires_at, unixepoch() + ?) FROM sessions
    WHERE id = ? AND account_id = ? AND expires_at > unixepoch()`)
    .bind(await hash(nonce), TTL, session.id, session.account_id).run()
  if (!created.meta.changes) throw new HttpError('unauthorized', 401)
  return json({ nonce, expires_in: TTL })
}

async function exchangeAppleCode(env: AccountEnv, clientId: string, code: string, redirectUri?: string) {
  return exchangeCode(env.APPLE_TOKEN_URL, new URLSearchParams({
    grant_type: 'authorization_code', code, client_id: clientId, client_secret: await appleSecret(env, clientId),
    ...(redirectUri ? { redirect_uri: redirectUri } : {}),
  }))
}

async function appleRefreshToken(env: AccountEnv, clientId: string, code: string, nonce: string, subject: string, redirectUri?: string) {
  const tokens = await exchangeAppleCode(env, clientId, code, redirectUri)
  const claims = await verifiedClaims(env, 'apple', tokens.identityToken, clientId, nonce, true)
  if (claims.sub !== subject) throw new HttpError('reauth_account_mismatch', 403)
  return tokens.refreshToken
}

async function trySaveAppleCredential(env: AccountEnv, accountId: string, subject: string, clientId: string,
  nonce: string, code: unknown, redirectUri?: string) {
  if (typeof code !== 'string' || !code || code.length > 4096) return
  try {
    const refresh = await appleRefreshToken(env, clientId, code, nonce, subject, redirectUri)
    await saveAppleCredential(env, accountId, subject, clientId, refresh)
  } catch {
    // The independently verified Apple identity is sufficient to authorize deletion.
    console.error('apple_credential_unavailable')
  }
}

export async function appleNative(req: Request, env: AccountEnv, deletion = false) {
  if (deletion) requireReauthEnabled(env)
  const session = deletion ? await requireBearer(req, env) : undefined
  const body = await fields(req)
  const nonce = param(body, 'nonce', 64)
  const token = param(body, 'identityToken', 12_000)
  const code = body.authorizationCode == null ? undefined : param(body, 'authorizationCode', 4096)
  if (!TOKEN_RE.test(nonce)) throw new HttpError('invalid_nonce', 401)
  const nonceHash = await hash(nonce)
  const table = session ? 'native_delete_challenges' : 'native_challenges'
  const condition = 'nonce_hash = ? AND expires_at > unixepoch()' + (session ? ' AND session_id = ?' : '')
  const binding = session ? [nonceHash, session.id] : [nonceHash]
  if (!await env.DB.prepare(`SELECT 1 FROM ${table} WHERE ${condition}`).bind(...binding).first()) {
    throw new HttpError('invalid_nonce', 401)
  }
  const claims = await verifiedClaims(env, 'apple', token, env.APPLE_BUNDLE_ID, nonce)
  // Check the ordinary login claims before consuming its one-time challenge.
  const login = session ? undefined : loginIdentity('apple', claims)
  const consumed = await env.DB.prepare(`DELETE FROM ${table} WHERE ${condition} RETURNING nonce_hash`).bind(...binding).first()
  if (!consumed) throw new HttpError('invalid_nonce', 401)
  if (session) return finishNativeDeletion(env, session, claims.sub, nonce, code)
  const refresh = code ? await appleRefreshToken(env, env.APPLE_BUNDLE_ID, code, nonce, claims.sub) : undefined
  const account = await accountFor(env.DB, 'apple', claims.sub, login!.email)
  await saveAppleCredential(env, account.id, claims.sub, env.APPLE_BUNDLE_ID, refresh)
  return json(await issueTokens(env, account.id))
}

async function finishNativeDeletion(env: AccountEnv, session: SessionIdentity, subject: string, nonce: string, code?: string) {
  const match = await env.DB.prepare(`SELECT EXISTS (
      SELECT 1 FROM identities i WHERE i.provider = 'apple' AND i.subject = ? AND i.account_id = s.account_id
    ) AS matched FROM sessions s
    WHERE s.id = ? AND s.account_id = ? AND s.expires_at > unixepoch()`)
    .bind(subject, session.id, session.account_id).first<number>('matched')
  if (match === null) throw new HttpError('unauthorized', 401)
  if (!match) throw new HttpError('reauth_account_mismatch', 403)
  await trySaveAppleCredential(env, session.account_id, subject, env.APPLE_BUNDLE_ID, nonce, code)
  return nativeDeletionGrant(env, session, subject)
}
