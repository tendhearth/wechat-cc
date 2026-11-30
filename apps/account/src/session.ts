import type { AccountEnv } from './env'
import { hash, parseJwt, randomToken, signJwt, TOKEN_RE } from './crypto'
import { cookie, HttpError, now, redirect, setCookie, TTL } from './http'

const ISSUER = 'https://account.tendhearth.com'
export const AUDIENCE = 'tendhearth-cc'
const ACCESS_TTL = 15 * 60
const SESSION_TTL = 30 * 86400
const SESSION_COOKIE = '__Host-account'
export interface SessionIdentity { id: string; account_id: string }

function signingKeys(env: AccountEnv): (JsonWebKey & { kid: string })[] {
  const keys: (JsonWebKey & { kid: string })[] = JSON.parse(env.JWT_SIGNING_KEYS)
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 2 ||
      new Set(keys.map(key => key.kid)).size !== keys.length ||
      keys.some(key => key.kty !== 'OKP' || key.crv !== 'Ed25519' ||
        typeof key.kid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(key.kid) || !key.x) ||
      !keys.some(key => key.kid === env.JWT_ACTIVE_KID && key.d)) throw new Error('signing_keys_invalid')
  return keys
}

export function publicKeys(env: AccountEnv) {
  return signingKeys(env).map(({ kty, crv, x, kid }) => ({ kty, crv, x, kid, alg: 'EdDSA', use: 'sig' }))
}

async function credentials(env: AccountEnv, session: SessionIdentity, refresh: string) {
  const { x, d, kid } = signingKeys(env).find(key => key.kid === env.JWT_ACTIVE_KID)!
  const key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x, d }, 'Ed25519', false, ['sign'])
  const issued = now()
  const access = await signJwt({ alg: 'EdDSA', kid, typ: 'JWT' }, {
    iss: ISSUER, aud: AUDIENCE, sub: session.account_id, sid: session.id, iat: issued, exp: issued + ACCESS_TTL,
  }, key, 'Ed25519')
  return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: ACCESS_TTL }
}

export async function browserLogin(env: AccountEnv, accountId: string, next: string) {
  const token = randomToken()
  const time = now()
  await env.DB.prepare('INSERT INTO sessions(id, account_id, expires_at, browser_hash, authenticated_at) VALUES (?, ?, ?, ?, ?)')
    .bind(randomToken(), accountId, time + SESSION_TTL, await hash(token), time).run()
  return redirect(next, [setCookie(SESSION_COOKIE, token, SESSION_TTL)])
}

export async function issueTokens(env: AccountEnv, accountId: string, deviceHash?: string) {
  const session = { id: randomToken(), account_id: accountId }
  const refresh = randomToken()
  const tokens = await credentials(env, session, refresh)
  const refreshHash = await hash(refresh)
  const time = now()
  const db = env.DB
  const insert = deviceHash
    ? db.prepare(`INSERT INTO sessions(id, account_id, expires_at, authenticated_at)
        SELECT ?, account_id, ?, reauthenticated_at FROM device_auth
        WHERE device_hash = ? AND account_id = ? AND status = 'approved' AND expires_at > ? AND poll_after <= ?
          AND (reauth_session_id IS NULL OR EXISTS (
            SELECT 1 FROM sessions s WHERE s.id = reauth_session_id AND s.account_id = device_auth.account_id
              AND s.expires_at > unixepoch()
          ))`)
      .bind(session.id, time + SESSION_TTL, deviceHash, accountId, time, time)
    : db.prepare('INSERT INTO sessions(id, account_id, expires_at, authenticated_at) VALUES (?, ?, ?, ?)')
      .bind(session.id, accountId, time + SESSION_TTL, time)
  const statements = [
    insert,
    db.prepare('INSERT INTO refresh_tokens(token_hash, session_id) SELECT ?, id FROM sessions WHERE id = ?')
      .bind(refreshHash, session.id),
  ]
  if (deviceHash) statements.push(db.prepare(`UPDATE device_auth SET status = 'consumed'
    WHERE device_hash = ? AND EXISTS (SELECT 1 FROM sessions WHERE id = ?)`).bind(deviceHash, session.id))
  const [created] = await db.batch(statements)
  if (!created?.meta.changes && deviceHash) {
    const waiting = await db.prepare(`SELECT 1 FROM device_auth
      WHERE device_hash = ? AND status = 'approved' AND expires_at > ? AND poll_after > ?`)
      .bind(deviceHash, time, time).first()
    throw new HttpError(waiting ? 'slow_down' : 'expired_token')
  }
  return tokens
}

export async function refreshTokens(env: AccountEnv, token: string) {
  if (!TOKEN_RE.test(token)) throw new HttpError('invalid_grant', 401)
  const old = await hash(token)
  const db = env.DB
  const session = await db.prepare(`SELECT s.id, s.account_id, r.used_at FROM refresh_tokens r
    JOIN sessions s ON s.id = r.session_id WHERE r.token_hash = ? AND s.expires_at > ?`)
    .bind(old, now()).first<SessionIdentity & { used_at: number | null }>()
  if (!session) throw new HttpError('invalid_grant', 401)
  if (session.used_at !== null) {
    // A retry after a dropped response gets the same error without revoking its family.
    const cutoff = now() - 60
    if (session.used_at < cutoff) {
      await db.prepare(`DELETE FROM sessions WHERE id = (
        SELECT session_id FROM refresh_tokens WHERE token_hash = ? AND used_at < ?
      )`).bind(old, cutoff).run()
    }
    throw new HttpError('invalid_grant', 401)
  }
  const refresh = randomToken()
  const replacement = await hash(refresh)
  const tokens = await credentials(env, session, refresh)
  const time = now()
  const [inserted] = await db.batch([
    db.prepare(`INSERT INTO refresh_tokens(token_hash, session_id)
      SELECT ?, s.id FROM refresh_tokens r JOIN sessions s ON s.id = r.session_id
      WHERE r.token_hash = ? AND r.used_at IS NULL AND s.expires_at > ?`)
      .bind(replacement, old, time),
    db.prepare('UPDATE refresh_tokens SET used_at = ? WHERE token_hash = ? AND EXISTS (SELECT 1 FROM refresh_tokens WHERE token_hash = ?)')
      .bind(time, old, replacement),
  ])
  if (!inserted?.meta.changes) throw new HttpError('invalid_grant', 401)
  return tokens
}

export async function revokeRefreshSession(env: AccountEnv, token: unknown) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return
  await env.DB.prepare(`DELETE FROM sessions WHERE id = (
    SELECT session_id FROM refresh_tokens WHERE token_hash = ?
  )`).bind(await hash(token)).run()
}

export async function authenticate(req: Request, env: AccountEnv): Promise<SessionIdentity | null> {
  const authorization = req.headers.get('authorization')
  if (authorization !== null) {
    try {
      if (!authorization.startsWith('Bearer ')) return null
      const { header, claims, signed, signature } = parseJwt(authorization.slice(7))
      const jwk = publicKeys(env).find(key => key.kid === header.kid)
      if (header.alg !== 'EdDSA' || !jwk || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
          typeof claims.exp !== 'number' || claims.exp <= now() ||
          typeof claims.sid !== 'string' || typeof claims.sub !== 'string') return null
      const key = await crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['verify'])
      if (!await crypto.subtle.verify('Ed25519', key, signature, signed)) return null
      return env.DB.prepare('SELECT id, account_id FROM sessions WHERE id = ? AND account_id = ? AND expires_at > ?')
        .bind(claims.sid, claims.sub, now()).first<SessionIdentity>()
    } catch {
      return null
    }
  }
  const browser = cookie(req, SESSION_COOKIE)
  if (!browser || !TOKEN_RE.test(browser)) return null
  return env.DB.prepare('SELECT id, account_id FROM sessions WHERE browser_hash = ? AND expires_at > ?')
    .bind(await hash(browser), now()).first<SessionIdentity>()
}

export async function requireSession(req: Request, env: AccountEnv) {
  const session = await authenticate(req, env)
  if (!session) throw new HttpError('unauthorized', 401)
  return session
}

export async function deleteAccount(env: AccountEnv, session: SessionIdentity) {
  const db = env.DB
  const active = 'account_id = ? AND id = ? AND expires_at > unixepoch()'
  const identity = [session.account_id, session.id]
  const [deleted, activeSession] = await db.batch([
    db.prepare(`DELETE FROM accounts WHERE id = ? AND EXISTS (
      SELECT 1 FROM sessions WHERE ${active} AND authenticated_at > unixepoch() - ?
    )`).bind(session.account_id, ...identity, TTL),
    db.prepare(`SELECT 1 FROM sessions WHERE ${active}`).bind(...identity),
  ])
  if (deleted?.meta.changes) return
  if (activeSession?.results.length) throw new HttpError('reauth_required', 403)
  throw new HttpError('unauthorized', 401)
}

export function clearSessionCookie() {
  return setCookie(SESSION_COOKIE, '', 0)
}
