import { b64uDecode, relayIdFromPub, RELAY_ID_RE } from '@wechat-cc/protocol'
import { hash, hex, randomToken, sha256, TOKEN_RE, utf8 } from './crypto'
import type { AccountEnv } from './env'
import { fields, HttpError, json, now, param } from './http'
import { requireSession } from './session'

const columns = 'computer_id AS computerId, name, added_at, last_seen_at'

const CHALLENGE_TTL = 300
const MAX_ACTIVE_CHALLENGES = 10

async function joinSession(req: Request, env: AccountEnv) {
  if (!req.headers.get('authorization')?.startsWith('Bearer ')) throw new HttpError('unauthorized', 401)
  return requireSession(req, env)
}

export async function computerJoinChallenge(req: Request, env: AccountEnv) {
  const ip = req.headers.get('cf-connecting-ip')
  if (ip && env.IP_LIMIT && !(await env.IP_LIMIT.limit({ key: 'join-ip:' + ip })).success) {
    throw new HttpError('rate_limited', 429)
  }
  const session = await joinSession(req, env)
  const account = session.account_id
  const id = param(await fields(req), 'computerId', 27)
  if (!RELAY_ID_RE.test(id)) throw new HttpError('invalid_request')
  if (env.IP_LIMIT && !(await env.IP_LIMIT.limit({ key: 'join-account:' + account })).success) {
    throw new HttpError('rate_limited', 429)
  }
  const nonce = randomToken()
  const db = env.DB
  const active = `FROM sessions JOIN accounts ON accounts.id = sessions.account_id
    WHERE sessions.id = ? AND sessions.account_id = ? AND sessions.expires_at > unixepoch()`
  const [inserted, authorized] = await db.batch([
    db.prepare(`INSERT INTO computer_join_challenges(nonce_hash, account_id, computer_id, expires_at)
      SELECT ?, sessions.account_id, ?, unixepoch() + ? ${active} AND (
        SELECT COUNT(*) FROM computer_join_challenges
        WHERE account_id = sessions.account_id AND expires_at > unixepoch()
      ) < ?`).bind(await hash(nonce), id, CHALLENGE_TTL, session.id, account, MAX_ACTIVE_CHALLENGES),
    db.prepare(`SELECT 1 ${active}`).bind(session.id, account),
  ])
  if (!inserted?.meta.changes) {
    if (!authorized?.results.length) throw new HttpError('unauthorized', 401)
    throw new HttpError('rate_limited', 429)
  }
  return json({ nonce, expires_in: CHALLENGE_TTL })
}

export async function joinComputer(req: Request, env: AccountEnv) {
  const { account_id: account } = await joinSession(req, env)
  const body = await fields(req)
  const id = param(body, 'computerId', 27)
  const suppliedName = param(body, 'name', 120)
  const name = suppliedName.trim()
  const pub = param(body, 'pub', 43)
  const sig = param(body, 'sig', 86)
  const nonce = param(body, 'nonce', 64)
  if (!RELAY_ID_RE.test(id) || !name || !TOKEN_RE.test(nonce)) throw new HttpError('invalid_request')
  let valid = false
  try {
    const bytes = new Uint8Array(b64uDecode(pub))
    if (relayIdFromPub(bytes) === id) {
      const key = await crypto.subtle.importKey('raw', bytes, 'Ed25519', false, ['verify'])
      valid = await crypto.subtle.verify('Ed25519', key, new Uint8Array(b64uDecode(sig)),
        utf8(`tendhearth/account/v1/join:${account}:${id}:${nonce}:${hex(await sha256(suppliedName))}`))
    }
  } catch { /* Invalid key or signature. */ }
  if (!valid) throw new HttpError('invalid_signature', 401)
  const db = env.DB
  const nonceHash = await hash(nonce)
  const claim = randomToken()
  const time = now()
  // Mark this request's challenge so later statements in the same transaction can use it.
  const [consumed, joined] = await db.batch([
    db.prepare(`UPDATE computer_join_challenges SET claim_id = ?
      WHERE nonce_hash = ? AND account_id = ? AND computer_id = ? AND expires_at > ? AND claim_id IS NULL`)
      .bind(claim, nonceHash, account, id, time),
    db.prepare(`INSERT INTO computers(computer_id, account_id, name, added_at, last_seen_at)
      SELECT computer_id, account_id, ?, ?, ? FROM computer_join_challenges WHERE nonce_hash = ? AND claim_id = ?
      ON CONFLICT(computer_id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at
      WHERE computers.account_id = excluded.account_id RETURNING ${columns}`).bind(name, time, time, nonceHash, claim),
    db.prepare('DELETE FROM computer_join_challenges WHERE nonce_hash = ? AND claim_id = ?').bind(nonceHash, claim),
  ])
  if (!consumed?.meta.changes) throw new HttpError('invalid_nonce', 401)
  const row = joined?.results[0]
  if (!row) throw new HttpError('computer_already_joined', 409)
  return json(row)
}

export async function listComputers(req: Request, env: AccountEnv) {
  const session = await requireSession(req, env)
  const { results } = await env.DB.prepare(`SELECT ${columns} FROM computers WHERE account_id = ? ORDER BY added_at, computer_id`)
    .bind(session.account_id).all()
  return json({ computers: results })
}

export async function removeComputer(req: Request, env: AccountEnv, id: string) {
  const session = await requireSession(req, env)
  if (!RELAY_ID_RE.test(id)) throw new HttpError('not_found', 404)
  const { meta } = await env.DB.prepare('DELETE FROM computers WHERE account_id = ? AND computer_id = ?')
    .bind(session.account_id, id).run()
  if (!meta.changes) throw new HttpError('not_found', 404)
  return new Response(null, { status: 204 })
}
