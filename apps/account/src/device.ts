import type { Provider } from './accounts'
import { hash, randomToken, TOKEN_RE } from './crypto'
import { deviceDeletionGrant, requireReauthEnabled } from './deletion'
import type { AccountEnv } from './env'
import { fields, HttpError, json, now, param, reauthTarget, redirect, TTL } from './http'
import { authenticate, issueTokens, requireBearer, requireSession, type SessionIdentity } from './session'
import { activationDone, activationEntry, activationPage, reauthActivationEntry, reauthDone } from './views'

const INTERVAL = 5
const CHARACTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const USER_CODE_RE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/

export async function deviceCode(req: Request, env: AccountEnv) {
  const body = req.body ? await fields(req) : {}
  if (body.purpose !== undefined && body.purpose !== 'reauth') throw new HttpError('invalid_request')
  const reauth = body.purpose === 'reauth'
  if (reauth) requireReauthEnabled(env)
  const originSession = reauth ? (await requireBearer(req, env)).id : null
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
    const created = await env.DB.prepare(`INSERT INTO device_auth
      (device_hash, user_code, expires_at, poll_after, interval, client_name, reauth_session_id)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE ? IS NULL OR EXISTS (
        SELECT 1 FROM sessions WHERE id = ? AND expires_at > unixepoch()
      ) ON CONFLICT(user_code) DO NOTHING RETURNING user_code`)
      .bind(digest, code, time + TTL, time, INTERVAL, clientName, originSession, originSession, originSession).first()
    if (created) return json({
      device_code: device, user_code: code, verification_uri: uri,
      verification_uri_complete: uri + '?code=' + code, expires_in: TTL, interval: INTERVAL,
    })
  }
  throw new HttpError('device_unavailable', 503)
}

export async function activate(req: Request, env: AccountEnv) {
  if (req.method === 'GET') {
    const query = new URL(req.url).searchParams
    const manual = query.get('user_code')
    const value = manual ?? query.get('code')
    const code = value?.trim().toUpperCase() ?? ''
    if (value !== null && !USER_CODE_RE.test(code)) throw new HttpError('invalid_user_code')
    if (code) {
      const target = await env.DB.prepare(`SELECT device_hash, status, expires_at <= unixepoch() AS expired
        FROM device_auth WHERE user_code = ? AND reauth_session_id IS NOT NULL`)
        .bind(code).first<ActivationTarget & { device_hash: string }>()
      if (target) {
        requireReauthEnabled(env)
        if (target.expired || target.status !== 'pending') throw activationError(target)
        if (manual === null) return reauthActivationEntry(req)
        return redirect('/login?next=' + encodeURIComponent('/activate?reauth=' + target.device_hash))
      }
    }
    const session = await authenticate(req, env)
    if (!session) {
      return redirect('/login?next=' + encodeURIComponent(code ? '/activate?code=' + code : '/activate'))
    }
    return newActivationForm(req, env, session, code, { entered: manual !== null })
  }
  const session = await requireSession(req, env)
  const body = await fields(req)
  const code = param(body, 'user_code', 9).toUpperCase()
  const decision = param(body, 'decision', 7)
  if (!USER_CODE_RE.test(code)) throw new HttpError('invalid_user_code')
  if (decision !== 'approve' && decision !== 'deny') throw new HttpError('invalid_request')
  const token = param(body, 'activation_token', 43)
  if (!TOKEN_RE.test(token)) throw new HttpError('invalid_request')
  const approved = decision === 'approve'
  const db = env.DB
  const digest = await hash(token)
  const validForm = `token_hash = ? AND session_id = ? AND expires_at > unixepoch()
    AND EXISTS (SELECT 1 FROM sessions
      WHERE id = device_activation_forms.session_id AND account_id = ? AND expires_at > unixepoch())`
  const form = [digest, session.id, session.account_id]
  const [updated, consumed, snapshot] = await db.batch<ActivationDetails>([
    db.prepare(`UPDATE device_auth SET status = ?, account_id = ?
      WHERE user_code = ? AND reauth_session_id IS NULL AND status = 'pending' AND expires_at > unixepoch()
        AND EXISTS (SELECT 1 FROM device_activation_forms WHERE ${validForm}
          AND device_activation_forms.device_hash = device_auth.device_hash)`)
      .bind(approved ? 'approved' : 'denied', session.account_id, code, ...form),
    db.prepare(`DELETE FROM device_activation_forms WHERE ${validForm}`).bind(...form),
    activationDetails(db, code, session),
  ])
  if (!updated?.meta.changes) {
    const target = snapshot?.results[0]
    if (!target) throw new HttpError('unauthorized', 401)
    if (!consumed?.meta.changes && target.status === 'pending' && !target.expired) {
      return newActivationForm(req, env, session, code, { stale: true })
    }
    throw activationError(target)
  }
  return activationDone(req, approved)
}

interface ActivationTarget { status: string | null; expired: number | null }
interface ActivationDetails extends ActivationTarget {
  email: string
  client_name: string | null
}

function activationError(target: ActivationTarget) {
  if (!target.expired && (target.status === 'approved' || target.status === 'consumed')) {
    return new HttpError('device_already_approved', 409)
  }
  if (target.status && target.status !== 'pending' && !target.expired) {
    return new HttpError('device_already_handled', 409)
  }
  return new HttpError('invalid_user_code')
}

function activationDetails(db: D1Database, code: string, session: SessionIdentity) {
  return db.prepare(`SELECT accounts.email, device_auth.client_name, device_auth.status,
      device_auth.expires_at <= unixepoch() AS expired
    FROM sessions JOIN accounts ON accounts.id = sessions.account_id
    LEFT JOIN device_auth ON device_auth.user_code = ?
    WHERE sessions.id = ? AND sessions.account_id = ? AND sessions.expires_at > unixepoch()`)
    .bind(code, session.id, session.account_id)
}

async function newActivationForm(req: Request, env: AccountEnv, session: SessionIdentity, code: string,
  options: { entered?: boolean; stale?: boolean }) {
  const db = env.DB
  const details = activationDetails(db, code, session)
  if (!code) {
    const account = await details.first<ActivationDetails>()
    if (!account) throw new HttpError('unauthorized', 401)
    return activationEntry(req, account.email)
  }

  const token = randomToken()
  const [created, snapshot] = await db.batch<ActivationDetails>([
    db.prepare(`INSERT INTO device_activation_forms(token_hash, session_id, device_hash, expires_at)
      SELECT ?, sessions.id, device_auth.device_hash, MIN(sessions.expires_at, unixepoch() + ?)
      FROM sessions JOIN accounts ON accounts.id = sessions.account_id
      JOIN device_auth ON device_auth.user_code = ? AND device_auth.reauth_session_id IS NULL
        AND device_auth.status = 'pending' AND device_auth.expires_at > unixepoch()
      WHERE sessions.id = ? AND sessions.account_id = ? AND sessions.expires_at > unixepoch()`)
      .bind(await hash(token), TTL, code, session.id, session.account_id),
    details,
  ])
  const account = snapshot?.results[0]
  if (!account) throw new HttpError('unauthorized', 401)
  if (!created?.meta.changes) throw activationError(account)
  return activationPage(req, {
    email: account.email, clientName: account.client_name, token,
    enteredCode: options.entered ? code : undefined, stale: Boolean(options.stale),
  })
}

export const pendingReauth = `SELECT 1 FROM device_auth d JOIN sessions s ON s.id = d.reauth_session_id
  WHERE d.device_hash = ? AND d.status = 'pending' AND d.reauthenticated_at IS NULL
    AND d.expires_at > unixepoch() AND s.expires_at > unixepoch()`

export function requirePendingReauth(env: AccountEnv, next: string) {
  const target = reauthTarget(next)
  return target ? requireReauthTarget(env, target) : undefined
}

async function requireReauthTarget(env: AccountEnv, target: string) {
  requireReauthEnabled(env)
  if (!await env.DB.prepare(pendingReauth).bind(target).first()) throw new HttpError('invalid_user_code')
}

export async function approveReauth(req: Request, env: AccountEnv, target: string, provider: Provider, subject: string) {
  requireReauthEnabled(env)
  // Only the dedicated exchange recognizes reauthenticated_at. Old Workers see a pending device code.
  const approved = await env.DB.prepare(`WITH owner AS (
      SELECT account_id FROM sessions WHERE id = device_auth.reauth_session_id AND expires_at > unixepoch()
    ), matched AS (
      SELECT account_id FROM identities WHERE provider = ? AND subject = ? AND account_id = (SELECT account_id FROM owner)
    )
    UPDATE device_auth SET status = CASE WHEN EXISTS (SELECT 1 FROM matched) THEN 'pending' ELSE 'denied' END,
      account_id = (SELECT account_id FROM matched),
      reauthenticated_at = CASE WHEN EXISTS (SELECT 1 FROM matched) THEN unixepoch() END
    WHERE device_hash = ? AND status = 'pending' AND reauthenticated_at IS NULL
      AND expires_at > unixepoch() AND EXISTS (SELECT 1 FROM owner)
    RETURNING reauthenticated_at`).bind(provider, subject, target).first<{ reauthenticated_at: number | null }>()
  if (!approved) throw new HttpError('invalid_user_code')
  if (approved.reauthenticated_at === null) throw new HttpError('reauth_account_mismatch', 403)
  return reauthDone(req)
}

interface Poll { status: string; expires_at: number; poll_after: number; account_id: string | null; reauthenticated_at: number | null }

export async function deviceToken(req: Request, env: AccountEnv) {
  const body = await fields(req)
  const device = param(body, 'device_code', 64)
  if (body.grant_type !== undefined && body.grant_type !== 'urn:ietf:params:oauth:grant-type:device_code') {
    throw new HttpError('unsupported_grant_type')
  }
  if (!TOKEN_RE.test(device)) throw new HttpError('expired_token')
  if (body.purpose !== undefined && body.purpose !== 'reauth') throw new HttpError('invalid_request')
  const reauth = body.purpose === 'reauth'
  if (reauth) requireReauthEnabled(env)
  const session = reauth ? await requireBearer(req, env) : undefined
  const scope = session?.id ?? null
  const digest = await hash(device)
  const time = now()
  const db = env.DB
  // Read the previous poll deadline and update it in the same D1 transaction.
  const [prior] = await db.batch<Poll>([
    db.prepare('SELECT status, expires_at, poll_after, account_id, reauthenticated_at FROM device_auth WHERE device_hash = ? AND reauth_session_id IS ?').bind(digest, scope),
    db.prepare(`UPDATE device_auth SET poll_after = ? + interval + CASE WHEN poll_after > ? THEN 5 ELSE 0 END,
      interval = interval + CASE WHEN poll_after > ? THEN 5 ELSE 0 END
      WHERE device_hash = ? AND reauth_session_id IS ? AND expires_at > ? AND (
        (status = 'pending' AND reauthenticated_at IS NULL) OR
        ((status = 'approved' OR reauthenticated_at IS NOT NULL) AND status <> 'consumed' AND poll_after > ?)
      )`)
      .bind(time, time, time, digest, scope, time, time),
  ])
  const row = prior?.results[0]
  if (!row || row.expires_at <= time || row.status === 'consumed') throw new HttpError('expired_token')
  if (row.status === 'denied') throw new HttpError(session ? 'reauth_account_mismatch' : 'access_denied')
  if (row.poll_after > time) throw new HttpError('slow_down')
  if (session && row.reauthenticated_at !== null) return deviceDeletionGrant(env, digest, session)
  if (row.status === 'approved' && row.account_id) return json(await issueTokens(env, row.account_id, digest))
  throw new HttpError('authorization_pending')
}
