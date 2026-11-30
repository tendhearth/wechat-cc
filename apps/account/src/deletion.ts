import { revokeAppleCredentials } from './apple'
import { hash, randomToken, TOKEN_RE } from './crypto'
import type { AccountEnv } from './env'
import { fields, HttpError, json, param, TTL } from './http'
import { requireBearer, type SessionIdentity } from './session'

export function requireReauthEnabled(env: AccountEnv) {
  if (env.ACCOUNT_REAUTH_DISABLED === 'true') throw new HttpError('reauth_unavailable', 503)
}

const RECEIPT_TTL = 600

export async function deviceDeletionGrant(env: AccountEnv, digest: string, session: SessionIdentity) {
  requireReauthEnabled(env)
  const token = randomToken()
  const tokenHash = await hash('account-deletion:' + token)
  const [, , grant] = await env.DB.batch<{ expires_in: number }>([
    env.DB.prepare(`INSERT INTO deletion_grants(token_hash, session_id, expires_at)
      SELECT ?, s.id, MIN(d.expires_at, d.reauthenticated_at + ?, s.expires_at)
      FROM device_auth d JOIN sessions s ON s.id = d.reauth_session_id AND s.account_id = d.account_id
      WHERE d.device_hash = ? AND s.id = ? AND s.account_id = ? AND d.status = 'pending'
        AND d.expires_at > unixepoch() AND d.reauthenticated_at > unixepoch() - ?
        AND d.poll_after <= unixepoch() AND s.expires_at > unixepoch()
      ON CONFLICT(token_hash) DO NOTHING`)
      .bind(tokenHash, TTL, digest, session.id, session.account_id, TTL),
    env.DB.prepare(`UPDATE device_auth SET status = 'consumed' WHERE device_hash = ? AND reauth_session_id = ?
      AND EXISTS (SELECT 1 FROM deletion_grants WHERE token_hash = ? AND session_id = ?)`)
      .bind(digest, session.id, tokenHash, session.id),
    env.DB.prepare(`SELECT expires_at - unixepoch() AS expires_in FROM deletion_grants
      WHERE token_hash = ? AND session_id = ? AND expires_at > unixepoch()`).bind(tokenHash, session.id),
  ])
  if (!grant?.results[0]) {
    const waiting = await env.DB.prepare(`SELECT 1 FROM device_auth WHERE device_hash = ? AND reauth_session_id = ?
      AND status = 'pending' AND reauthenticated_at IS NOT NULL AND expires_at > unixepoch() AND poll_after > unixepoch()`).bind(digest, session.id).first()
    throw new HttpError(waiting ? 'slow_down' : 'expired_token')
  }
  return json({ account_id: session.account_id, deletion_token: token, expires_in: grant.results[0].expires_in })
}

export async function nativeDeletionGrant(env: AccountEnv, session: SessionIdentity, subject: string) {
  requireReauthEnabled(env)
  const token = randomToken()
  const grant = await env.DB.prepare(`INSERT INTO deletion_grants(token_hash, session_id, expires_at)
    SELECT ?, s.id, MIN(s.expires_at, unixepoch() + ?) FROM sessions s JOIN identities i ON i.account_id = s.account_id
    WHERE s.id = ? AND s.account_id = ? AND s.expires_at > unixepoch() AND i.provider = 'apple' AND i.subject = ?
    RETURNING expires_at - unixepoch() AS expires_in`)
    .bind(await hash('account-deletion:' + token), TTL, session.id, session.account_id, subject).first<{ expires_in: number }>()
  if (!grant) throw new HttpError('unauthorized', 401)
  return json({ account_id: session.account_id, deletion_token: token, expires_in: grant.expires_in })
}

async function operationHash(req: Request) {
  const token = req.body ? param(await fields(req), 'deletion_token', 43) : ''
  if (!TOKEN_RE.test(token)) throw new HttpError('reauth_required', 403)
  return hash('account-deletion:' + token)
}

function confirmed(appleManual: number) {
  return new Response(null, { status: 204, headers: { 'x-account-apple-manual': String(appleManual) } })
}

async function receipt(env: AccountEnv, digest: string) {
  return env.DB.prepare('SELECT apple_manual FROM deletion_receipts WHERE token_hash = ? AND expires_at > unixepoch()')
    .bind(digest).first<number>('apple_manual')
}

export async function deletionResult(req: Request, env: AccountEnv) {
  const manual = await receipt(env, await operationHash(req))
  if (manual === null) throw new HttpError('deletion_unconfirmed', 404)
  return confirmed(manual)
}

export async function deleteAccount(req: Request, env: AccountEnv, ctx: ExecutionContext) {
  const digest = await operationHash(req)
  const prior = await receipt(env, digest)
  if (prior !== null) return confirmed(prior)
  let session: SessionIdentity
  try {
    session = await requireBearer(req, env)
  } catch (error) {
    // A concurrent retry may have committed between the receipt and session reads.
    const completed = await receipt(env, digest)
    if (completed !== null) return confirmed(completed)
    throw error
  }
  const db = env.DB
  const commit = randomToken()
  const [, , deleted, result, active] = await db.batch<{ apple_manual: number }>([
    db.prepare(`INSERT INTO deletion_receipts(token_hash, commit_id, apple_manual, expires_at)
      SELECT ?, ?, EXISTS (
        SELECT 1 FROM identities i WHERE i.account_id = s.account_id AND i.provider = 'apple'
          AND NOT EXISTS (SELECT 1 FROM apple_credentials a WHERE a.account_id = i.account_id AND a.subject = i.subject)
      ), unixepoch() + ?
      FROM deletion_grants g JOIN sessions s ON s.id = g.session_id
      WHERE g.token_hash = ? AND g.expires_at > unixepoch()
        AND s.id = ? AND s.account_id = ? AND s.expires_at > unixepoch()
      ON CONFLICT(token_hash) DO NOTHING`).bind(digest, commit, RECEIPT_TTL, digest, session.id, session.account_id),
    db.prepare(`INSERT INTO apple_revocations(operation_hash, client_id, sealed, retry_at, expires_at)
      SELECT ?, a.client_id, a.sealed, unixepoch(), unixepoch() + 86400
      FROM apple_credentials a JOIN identities i ON i.provider = 'apple' AND i.subject = a.subject AND i.account_id = a.account_id
      WHERE a.account_id = ? AND EXISTS (SELECT 1 FROM deletion_receipts WHERE token_hash = ? AND commit_id = ?)`)
      .bind(digest, session.account_id, digest, commit),
    db.prepare(`DELETE FROM accounts WHERE id = ? AND EXISTS (SELECT 1 FROM deletion_receipts WHERE token_hash = ? AND commit_id = ?)`)
      .bind(session.account_id, digest, commit),
    db.prepare('SELECT apple_manual FROM deletion_receipts WHERE token_hash = ? AND expires_at > unixepoch()').bind(digest),
    db.prepare('SELECT 1 FROM sessions WHERE id = ? AND account_id = ? AND expires_at > unixepoch()').bind(session.id, session.account_id),
  ])
  if (deleted?.meta.changes) ctx.waitUntil(revokeAppleCredentials(env, digest).catch(() => console.error('apple_revocation_failed')))
  if (result?.results[0]) return confirmed(result.results[0].apple_manual)
  if (active?.results.length) throw new HttpError('reauth_required', 403)
  throw new HttpError('unauthorized', 401)
}
