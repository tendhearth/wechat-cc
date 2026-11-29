import { hash, randomToken, TOKEN_RE } from './crypto'
import type { AccountEnv } from './env'
import { fields, HttpError, json, now, param, redirect, TTL } from './http'
import { authenticate, issueTokens, requireSession } from './session'
import { activationDone, activationPage } from './views'

const INTERVAL = 5
const CHARACTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const USER_CODE_RE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/

export async function deviceCode(req: Request, env: AccountEnv) {
  const body = req.body ? await fields(req) : {}
  const name = body.client_name
  if (name !== undefined && (typeof name !== 'string' || Array.from(name).length > 60)) {
    throw new HttpError('invalid_request')
  }
  const clientName = typeof name === 'string' ? name.trim() || null : null
  const device = randomToken()
  const digest = await hash(device)
  const time = now()
  const uri = env.ACCOUNT_ORIGIN + '/activate'
  for (let i = 0; i < 3; i++) {
    const raw = Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => CHARACTERS[byte & 31]).join('')
    const code = raw.slice(0, 4) + '-' + raw.slice(4)
    const created = await env.DB.prepare(`INSERT INTO device_auth(device_hash, user_code, expires_at, poll_after, interval, client_name)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_code) DO NOTHING RETURNING user_code`)
      .bind(digest, code, time + TTL, time, INTERVAL, clientName).first()
    if (created) return json({
      device_code: device, user_code: code, verification_uri: uri,
      verification_uri_complete: uri + '?code=' + code, expires_in: TTL, interval: INTERVAL,
    })
  }
  throw new HttpError('device_unavailable', 503)
}

export async function activate(req: Request, env: AccountEnv) {
  if (req.method === 'GET') {
    const value = new URL(req.url).searchParams.get('code')
    const code = value?.trim().toUpperCase() ?? ''
    if (value !== null && !USER_CODE_RE.test(code)) throw new HttpError('invalid_user_code')
    const session = await authenticate(req, env)
    if (!session) {
      return redirect('/login?next=' + encodeURIComponent(code ? '/activate?code=' + code : '/activate'))
    }
    if (!code) return activationPage(req)
    const detail = await env.DB.prepare(`SELECT a.email, d.client_name FROM device_auth d JOIN accounts a ON a.id = ?
      WHERE d.user_code = ? AND d.status = 'pending' AND d.expires_at > ?`)
      .bind(session.account_id, code, now()).first<{ email: string; client_name: string | null }>()
    if (!detail) throw new HttpError('invalid_user_code')
    return activationPage(req, { code, email: detail.email, clientName: detail.client_name })
  }
  const session = await requireSession(req, env)
  const body = await fields(req)
  const code = param(body, 'user_code', 9).toUpperCase()
  const decision = param(body, 'decision', 7)
  if (!USER_CODE_RE.test(code)) throw new HttpError('invalid_user_code')
  if (decision !== 'approve' && decision !== 'deny') throw new HttpError('invalid_request')
  const approved = decision === 'approve'
  const updated = await env.DB.prepare(`UPDATE device_auth SET status = ?, account_id = ?
    WHERE user_code = ? AND status = 'pending' AND expires_at > ? RETURNING user_code`)
    .bind(approved ? 'approved' : 'denied', session.account_id, code, now()).first()
  if (!updated) throw new HttpError('invalid_user_code')
  return activationDone(req, approved)
}

interface Poll { status: string; expires_at: number; poll_after: number; account_id: string | null }

export async function deviceToken(req: Request, env: AccountEnv) {
  const body = await fields(req)
  const device = param(body, 'device_code', 64)
  if (body.grant_type !== undefined && body.grant_type !== 'urn:ietf:params:oauth:grant-type:device_code') {
    throw new HttpError('unsupported_grant_type')
  }
  if (!TOKEN_RE.test(device)) throw new HttpError('expired_token')
  const digest = await hash(device)
  const time = now()
  const db = env.DB
  // Read the previous poll deadline and update it in the same D1 transaction.
  const [prior] = await db.batch<Poll>([
    db.prepare('SELECT status, expires_at, poll_after, account_id FROM device_auth WHERE device_hash = ?').bind(digest),
    db.prepare(`UPDATE device_auth SET poll_after = ? + interval + CASE WHEN poll_after > ? THEN 5 ELSE 0 END,
      interval = interval + CASE WHEN poll_after > ? THEN 5 ELSE 0 END
      WHERE device_hash = ? AND expires_at > ? AND (status = 'pending' OR (status = 'approved' AND poll_after > ?))`)
      .bind(time, time, time, digest, time, time),
  ])
  const row = prior?.results[0]
  if (!row || row.expires_at <= time || row.status === 'consumed') throw new HttpError('expired_token')
  if (row.status === 'denied') throw new HttpError('access_denied')
  if (row.poll_after > time) throw new HttpError('slow_down')
  if (row.status === 'approved' && row.account_id) return json(await issueTokens(env, row.account_id, digest))
  throw new HttpError('authorization_pending')
}
