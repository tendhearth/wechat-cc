import { computerJoinChallenge, joinComputer, listComputers, removeComputer } from './computers'
import { activate, deviceCode, deviceToken } from './device'
import { prepareEmailBrowser, sendCode, verifyCode, verifyLink } from './email'
import type { AccountEnv } from './env'
import { continuation, fields, HttpError, json, now, param, redirect, TTL } from './http'
import { appleNative, finishOAuth, nativeChallenge, startOAuth } from './oauth'
import { authenticate, clearSessionCookie, publicKeys, refreshTokens, requireSession } from './session'
import { errorPage, loginPage, signedInPage } from './views'

async function route(req: Request, env: AccountEnv, url: URL) {
  const path = url.pathname
  const key = req.method + ' ' + path
  if (url.origin !== env.ACCOUNT_ORIGIN) throw new HttpError('invalid_origin', 403)
  if (['POST', 'DELETE'].includes(req.method) && key !== 'POST /login/apple/callback') {
    const origin = req.headers.get('origin')
    const mustHaveOrigin = !path.startsWith('/v1/') || req.headers.has('cookie') ||
      req.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded') && req.headers.has('sec-fetch-site')
    // A no-referrer document can submit a form with an opaque Origin. Fetch Metadata
    // still distinguishes our own document from cross-origin and sandboxed forms.
    const sameOriginLinkForm = key === 'POST /login/email/link' && origin === 'null' &&
      req.headers.get('sec-fetch-site') === 'same-origin'
    if (!sameOriginLinkForm && (origin !== null ? origin !== env.ACCOUNT_ORIGIN : mustHaveOrigin)) {
      throw new HttpError('invalid_origin', 403)
    }
  }
  const ip = req.headers.get('cf-connecting-ip')
  if (ip && env.IP_LIMIT && (path === '/login' || path.startsWith('/login/') || path === '/activate' ||
      path.startsWith('/v1/auth/') || path.startsWith('/v1/device/') || path === '/v1/token/refresh')) {
    const { success } = await env.IP_LIMIT.limit({ key: ip })
    if (!success) throw new HttpError('rate_limited', 429)
  }

  switch (key) {
    case 'GET /':
    case 'GET /login': {
      const next = continuation(url.searchParams.get('next'))
      if (await authenticate(req, env)) return next === '/' ? signedInPage(req) : redirect(next)
      return prepareEmailBrowser(req, loginPage(req, next))
    }
    case 'POST /login/email': return sendCode(req, env)
    case 'POST /login/email/verify': return verifyCode(req, env)
    case 'GET /login/email/link':
    case 'POST /login/email/link': return verifyLink(req, env)
    case 'POST /login/google': return startOAuth(req, env, 'google')
    case 'POST /login/apple': return startOAuth(req, env, 'apple')
    case 'GET /login/google/callback': return finishOAuth(req, env, 'google')
    case 'POST /login/apple/callback': return finishOAuth(req, env, 'apple')
    case 'POST /v1/auth/apple/native/challenge': return nativeChallenge(env)
    case 'POST /v1/auth/apple/native': return appleNative(req, env)
    case 'GET /.well-known/jwks.json': return json({ keys: publicKeys(env) })
    case 'POST /v1/token/refresh': return json(await refreshTokens(env, param(await fields(req), 'refresh_token', 64)))
    case 'POST /logout':
    case 'POST /v1/logout': {
      const session = await requireSession(req, env)
      await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(session.id).run()
      const clear = clearSessionCookie()
      return path === '/logout' ? redirect('/login', [clear]) : new Response(null, { status: 204, headers: { 'set-cookie': clear } })
    }
    case 'GET /v1/me': {
      const session = await requireSession(req, env)
      const account = await env.DB.prepare('SELECT id, email, created_at FROM accounts WHERE id = ?').bind(session.account_id).first()
      if (!account) throw new HttpError('unauthorized', 401)
      return json(account)
    }
    case 'DELETE /v1/me': {
      const session = await requireSession(req, env)
      if (session.authenticated_at === null || session.authenticated_at <= now() - TTL) {
        throw new HttpError('reauth_required', 403)
      }
      await env.DB.prepare('DELETE FROM accounts WHERE id = ?').bind(session.account_id).run()
      return new Response(null, { status: 204, headers: { 'set-cookie': clearSessionCookie() } })
    }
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

export default {
  async fetch(req: Request, env: AccountEnv) {
    const url = new URL(req.url)
    let response: Response
    try {
      response = await route(req, env, url)
    } catch (error) {
      const { code, status } = error instanceof HttpError ? error : { code: 'internal_error', status: 500 }
      if (status >= 500) console.error(code)
      response = url.pathname.startsWith('/v1/') || url.pathname.startsWith('/.well-known/')
        ? json({ error: code }, status)
        : errorPage(req, code, status)
      if (status === 429) response.headers.set('retry-after', String(error instanceof HttpError ? error.retryAfter ?? 60 : 60))
    }
    response.headers.set('cache-control', 'no-store')
    // Strict origin keeps paths out of Referer without nulling the Origin on form posts.
    const html = response.headers.get('content-type')?.startsWith('text/html')
    response.headers.set('referrer-policy', html && url.pathname !== '/login/email/link' ? 'strict-origin' : 'no-referrer')
    response.headers.set('x-content-type-options', 'nosniff')
    const oauthOrigins = [env.GOOGLE_AUTHORIZE_URL, env.APPLE_AUTHORIZE_URL].map(value => new URL(value).origin).join(' ')
    response.headers.set('content-security-policy',
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${oauthOrigins}; frame-ancestors 'none'; base-uri 'none'`)
    return response
  },

  async scheduled(_event, env) {
    const time = now()
    const expiry = ['oauth_requests', 'native_challenges', 'device_auth', 'sessions', 'mail_reservations', 'computer_join_challenges']
      .map(table => env.DB.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`).bind(time))
    await env.DB.batch([
      ...expiry,
      env.DB.prepare('DELETE FROM mail_daily_usage WHERE day < ?').bind(new Date(time * 1000).toISOString().slice(0, 10)),
      env.DB.prepare('DELETE FROM email_codes WHERE created_at <= ?').bind(time - 3600),
    ])
  },
} satisfies ExportedHandler<AccountEnv>
