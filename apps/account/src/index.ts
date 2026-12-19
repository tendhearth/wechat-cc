import { computerJoinChallenge, joinComputer, listComputers, removeComputer } from './computers'
import { revokeAppleCredentials } from './apple'
import { deleteAccount, deletionResult } from './deletion'
import { activate, deviceCode, deviceToken, requirePendingReauth } from './device'
import { EMAIL_LIMIT_WINDOW, prepareEmailBrowser, sendCode, verifyCode, verifyLink } from './email'
import type { AccountEnv } from './env'
import { continuation, fields, HttpError, json, now, param, reauthTarget, redirect, TTL } from './http'
import { appleNative, finishOAuth, nativeChallenge, nativeDeleteChallenge, startOAuth } from './oauth'
import { authenticate, clearSessionCookie, publicKeys, refreshTokens, requireSession, revokeRefreshSession } from './session'
import { turnstileSiteKey, verifyTurnstile } from './turnstile'
import { errorPage, loginPage, signedInPage } from './views'

async function route(req: Request, env: AccountEnv, url: URL, ctx: ExecutionContext) {
  const path = url.pathname
  const key = req.method + ' ' + path
  if (url.origin !== env.ACCOUNT_ORIGIN) throw new HttpError('invalid_origin', 403)
  if (['POST', 'DELETE'].includes(req.method) && key !== 'POST /login/apple/callback') {
    const origin = req.headers.get('origin')
    const mustHaveOrigin = !path.startsWith('/v1/') || req.headers.has('cookie') ||
      req.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded') && req.headers.has('sec-fetch-site')
    const sameOriginLinkForm = key === 'POST /login/email/link' && origin === 'null' &&
      hasSameOriginReferer(req, env.ACCOUNT_ORIGIN)
    if (!sameOriginLinkForm && (origin !== null ? origin !== env.ACCOUNT_ORIGIN : mustHaveOrigin)) {
      throw new HttpError('invalid_origin', 403)
    }
  }
  const ip = req.headers.get('cf-connecting-ip')
  const emailForm = key === 'POST /login/email' ? await fields(req) : undefined
  if (emailForm) {
    const error = await verifyTurnstile(env, emailForm['cf-turnstile-response'], ip)
    if (error) {
      const email = typeof emailForm.email === 'string' ? emailForm.email.slice(0, 254) : ''
      return prepareEmailBrowser(req, loginPage(req, continuation(emailForm.next), turnstileSiteKey(env), { email, error }))
    }
  }
  if (ip && env.IP_LIMIT && (path === '/login' || path.startsWith('/login/') || path === '/activate' ||
      path.startsWith('/v1/auth/') || path.startsWith('/v1/device/') || path === '/v1/token/refresh' || key === 'POST /v1/logout' || key === 'POST /v1/me/deletion-result' || key === 'DELETE /v1/me')) {
    const { success } = await env.IP_LIMIT.limit({ key: ip })
    if (!success) throw new HttpError('rate_limited', 429)
  }
  if (emailForm) return sendCode(req, env, emailForm)

  switch (key) {
    case 'GET /':
    case 'GET /login': {
      const next = continuation(url.searchParams.get('next'))
      if (reauthTarget(next)) await requirePendingReauth(env, next)
      else if (await authenticate(req, env)) return next === '/' ? signedInPage(req) : redirect(next)
      return prepareEmailBrowser(req, loginPage(req, next, turnstileSiteKey(env)))
    }
    case 'POST /login/email/verify': return verifyCode(req, env)
    case 'GET /login/email/link':
    case 'POST /login/email/link': return verifyLink(req, env)
    case 'POST /login/google': return startOAuth(req, env, 'google')
    case 'POST /login/apple': return startOAuth(req, env, 'apple')
    case 'GET /login/google/callback': return finishOAuth(req, env, 'google')
    case 'POST /login/apple/callback': return finishOAuth(req, env, 'apple')
    case 'POST /v1/auth/apple/native/challenge': return nativeChallenge(env)
    case 'POST /v1/auth/apple/native': return appleNative(req, env)
    case 'POST /v1/auth/apple/native/delete/challenge': return nativeDeleteChallenge(req, env)
    case 'POST /v1/auth/apple/native/delete': return appleNative(req, env, true)
    case 'GET /.well-known/jwks.json': return json({ keys: publicKeys(env) }, 200, { 'cache-control': 'public, max-age=300' })
    case 'POST /v1/token/refresh': return json(await refreshTokens(env, param(await fields(req), 'refresh_token', 64)))
    case 'POST /logout': {
      const session = await requireSession(req, env)
      await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(session.id).run()
      return redirect('/login', [clearSessionCookie()])
    }
    case 'POST /v1/logout': {
      const bearer = req.headers.has('authorization') ? await authenticate(req, env) : null
      if (req.body && (!bearer || req.headers.has('content-type'))) {
        const body = await fields(req).catch((err: unknown) => {
          if (!bearer) throw err
          return null
        })
        if (body && Object.hasOwn(body, 'refresh_token')) {
          await revokeRefreshSession(env, body.refresh_token)
          return new Response(null, { status: 204 })
        }
      }
      const session = bearer ?? await requireSession(req, env)
      await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(session.id).run()
      return new Response(null, { status: 204, headers: { 'set-cookie': clearSessionCookie() } })
    }
    case 'GET /v1/me': {
      const session = await requireSession(req, env)
      const account = await env.DB.prepare('SELECT id, email, created_at FROM accounts WHERE id = ?').bind(session.account_id).first()
      if (!account) throw new HttpError('unauthorized', 401)
      return json(account)
    }
    case 'DELETE /v1/me': return deleteAccount(req, env, ctx)
    case 'POST /v1/me/deletion-result': return deletionResult(req, env)
    case 'GET /activate':
    case 'POST /activate': return activate(req, env)
    case 'POST /v1/device/code': return deviceCode(req, env)
    case 'POST /v1/device/token': return deviceToken(req, env)
    case 'POST /v1/computers/join/challenge': return computerJoinChallenge(req, env)
    case 'POST /v1/computers/join': return joinComputer(req, env)
    case 'GET /v1/computers': return listComputers(req, env)
    default:
      if (req.method === 'DELETE' && path.startsWith('/v1/computers/')) return removeComputer(req, env, path.slice('/v1/computers/'.length))
      throw new HttpError('not_found', 404)
  }
}

function hasSameOriginReferer(req: Request, origin: string) {
  const referer = req.headers.get('referer')
  if (!referer) return false
  try { return new URL(referer).origin === origin } catch { return false }
}

export default {
  async fetch(req: Request, env: AccountEnv, ctx: ExecutionContext) {
    const url = new URL(req.url)
    let response: Response
    try {
      response = await route(req, env, url, ctx)
    } catch (error) {
      const { code, status } = error instanceof HttpError ? error : { code: 'internal_error', status: 500 }
      if (status >= 500) console.error(code)
      response = url.pathname.startsWith('/v1/') || url.pathname.startsWith('/.well-known/')
        ? json({ error: code }, status)
        : errorPage(req, code, status)
      if (status === 429) response.headers.set('retry-after', String(error instanceof HttpError ? error.retryAfter ?? 60 : 60))
    }
    if (!response.headers.has('cache-control')) response.headers.set('cache-control', 'no-store')
    // Strict origin keeps paths out of Referer without nulling the Origin on form posts.
    const html = response.headers.get('content-type')?.startsWith('text/html')
    response.headers.set('referrer-policy', html ? 'strict-origin' : 'no-referrer')
    response.headers.set('x-content-type-options', 'nosniff')
    const oauthOrigins = [env.GOOGLE_AUTHORIZE_URL, env.APPLE_AUTHORIZE_URL].map(value => new URL(value).origin).join(' ')
    const widgetPolicy = response.headers.get('content-security-policy')
    // Keep the widget directives in the same policy as default-src.
    response.headers.set('content-security-policy',
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${oauthOrigins}; frame-ancestors 'none'; base-uri 'none'` +
      (widgetPolicy ? `; ${widgetPolicy}` : ''))
    return response
  },

  async scheduled(_event, env) {
    const time = now()
    const expiry = ['oauth_requests', 'native_challenges', 'device_auth', 'device_activation_forms', 'sessions', 'mail_reservations', 'computer_join_challenges', 'provider_jwks_sets',
      'native_delete_challenges', 'deletion_grants', 'deletion_receipts', 'apple_revocations']
      .map(table => env.DB.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`).bind(time))
    await env.DB.batch([
      ...expiry,
      env.DB.prepare('DELETE FROM provider_jwks_refresh WHERE refresh_after <= ?').bind(time),
      env.DB.prepare('DELETE FROM mail_daily_usage WHERE day < ?').bind(new Date(time * 1000).toISOString().slice(0, 10)),
      env.DB.prepare('DELETE FROM email_codes WHERE created_at <= ?').bind(time - EMAIL_LIMIT_WINDOW),
      env.DB.prepare('DELETE FROM email_send_limits WHERE created_at <= ?').bind(time - EMAIL_LIMIT_WINDOW),
    ])
    await revokeAppleCredentials(env)
  },
} satisfies ExportedHandler<AccountEnv>
