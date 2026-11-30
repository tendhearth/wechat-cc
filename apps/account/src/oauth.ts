import { b64uDecode } from '@wechat-cc/protocol'
import { accountFor } from './accounts'
import { equal, hash, parseJwt, randomToken, signJwt, TOKEN_RE } from './crypto'
import { approveReauth, requirePendingReauth } from './device'
import type { AccountEnv } from './env'
import { continuation, cookie, emailAddress, fields, HttpError, json, now, param, reauthTarget, redirect, setCookie, TTL } from './http'
import { providerKey } from './jwks'
import { browserLogin, issueTokens } from './session'

type OAuthProvider = 'google' | 'apple'
const APPLE_ISSUER = 'https://appleid.apple.com'
const oauthCookie = (provider: OAuthProvider) => '__Host-account-' + provider
const callback = (env: AccountEnv, provider: OAuthProvider) => `${env.ACCOUNT_ORIGIN}/login/${provider}/callback`

export async function startOAuth(req: Request, env: AccountEnv, provider: OAuthProvider) {
  const next = continuation((await fields(req)).next)
  await requirePendingReauth(env, next)
  const state = randomToken()
  const browser = randomToken()
  const nonce = randomToken()
  const google = provider === 'google'
  const verifier = google ? randomToken() : null
  const url = new URL(google ? env.GOOGLE_AUTHORIZE_URL : env.APPLE_AUTHORIZE_URL)
  url.search = new URLSearchParams({
    client_id: google ? env.GOOGLE_CLIENT_ID : env.APPLE_CLIENT_ID,
    redirect_uri: callback(env, provider),
    response_type: 'code',
    scope: google ? 'openid email' : 'email',
    state,
    nonce,
  }).toString()
  if (verifier) {
    if (reauthTarget(next)) url.searchParams.set('prompt', 'select_account')
    url.searchParams.set('code_challenge', await hash(verifier))
    url.searchParams.set('code_challenge_method', 'S256')
  } else {
    url.searchParams.set('response_mode', 'form_post')
  }
  await env.DB.prepare('INSERT INTO oauth_requests VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(await hash(state), provider, await hash(browser), nonce, verifier, next, now() + TTL).run()
  return redirect(url.toString(), [setCookie(oauthCookie(provider), browser, TTL, google ? 'Lax' : 'None')])
}

async function appleSecret(env: AccountEnv): Promise<string> {
  const pem = env.APPLE_PRIVATE_KEY.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '')
  const key = await crypto.subtle.importKey('pkcs8', new Uint8Array(b64uDecode(pem.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''))),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const issued = now()
  return signJwt({ alg: 'ES256', kid: env.APPLE_KEY_ID }, {
    iss: env.APPLE_TEAM_ID, sub: env.APPLE_CLIENT_ID, aud: APPLE_ISSUER, iat: issued, exp: issued + 300,
  }, key, { name: 'ECDSA', hash: 'SHA-256' })
}

async function verifiedIdentity(env: AccountEnv, provider: OAuthProvider, token: string, audience: string, nonce: string) {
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
        typeof claims.nonce !== 'string' || !equal(claims.nonce, nonce) ||
        !(claims.email_verified === true || (!google && claims.email_verified === 'true')) ||
        typeof claims.email !== 'string') throw new Error('invalid_claims')

    const jwk = await providerKey(env, provider, header.kid)
    if (!jwk) throw new Error('unknown_key')
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
    if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signed)) throw new Error('bad_signature')
    const email = emailAddress(claims.email)
    const domain = email.slice(email.lastIndexOf('@') + 1)
    const googleAuthoritative = google && (domain === 'gmail.com' || domain === 'googlemail.com' ||
      typeof claims.hd === 'string' && claims.hd.toLowerCase() === domain)
    return { subject: claims.sub, email, googleAuthoritative }
  } catch (error) {
    if (error instanceof HttpError && error.code === 'provider_unavailable') throw error
    throw new HttpError('invalid_identity_token', 401)
  }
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
  if (body.error) throw new HttpError('oauth_denied', 401)
  const clientId = google ? env.GOOGLE_CLIENT_ID : env.APPLE_CLIENT_ID
  const payload = new URLSearchParams({
    grant_type: 'authorization_code',
    code: param(body, 'code', 4096),
    client_id: clientId,
    client_secret: google ? env.GOOGLE_CLIENT_SECRET : await appleSecret(env),
    redirect_uri: callback(env, provider),
  })
  if (attempt.verifier) payload.set('code_verifier', attempt.verifier)
  let token: unknown
  try {
    const response = await fetch(google ? env.GOOGLE_TOKEN_URL : env.APPLE_TOKEN_URL, {
      method: 'POST', body: payload, redirect: 'error', signal: AbortSignal.timeout(5000),
    })
    if (response.ok) token = (await response.json<{ id_token: unknown }>()).id_token
  } catch { /* Don't expose an upstream response or transport error. */ }
  if (typeof token !== 'string') throw new HttpError('oauth_exchange_failed', 502)
  const identity = await verifiedIdentity(env, provider, token, clientId, attempt.nonce)
  const target = reauthTarget(attempt.next)
  const response = target
    ? await approveReauth(req, env, target, provider, identity.subject)
    : await browserLogin(env, (await accountFor(env.DB, provider, identity.subject, identity.email,
      { googleAuthoritative: identity.googleAuthoritative })).id, attempt.next)
  response.headers.append('set-cookie', setCookie(oauthCookie(provider), '', 0, google ? 'Lax' : 'None'))
  return response
}

export async function nativeChallenge(env: AccountEnv) {
  const nonce = randomToken()
  await env.DB.prepare('INSERT INTO native_challenges VALUES (?, ?)').bind(await hash(nonce), now() + TTL).run()
  return json({ nonce, expires_in: TTL })
}

export async function appleNative(req: Request, env: AccountEnv) {
  const body = await fields(req)
  const nonce = param(body, 'nonce', 64)
  const token = param(body, 'identityToken', 12_000)
  if (!TOKEN_RE.test(nonce)) throw new HttpError('invalid_nonce', 401)
  const nonceHash = await hash(nonce)
  const challenge = env.DB.prepare('SELECT 1 FROM native_challenges WHERE nonce_hash = ? AND expires_at > ?')
  if (!await challenge.bind(nonceHash, now()).first()) throw new HttpError('invalid_nonce', 401)
  const identity = await verifiedIdentity(env, 'apple', token, env.APPLE_BUNDLE_ID, nonce)
  const consumed = await env.DB.prepare('DELETE FROM native_challenges WHERE nonce_hash = ? AND expires_at > ? RETURNING nonce_hash')
    .bind(nonceHash, now()).first()
  if (!consumed) throw new HttpError('invalid_nonce', 401)
  const account = await accountFor(env.DB, 'apple', identity.subject, identity.email)
  return json(await issueTokens(env, account.id))
}
