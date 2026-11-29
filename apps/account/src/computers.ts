import { b64uDecode, relayIdFromPub, RELAY_ID_RE } from '@wechat-cc/protocol'
import { utf8 } from './crypto'
import type { AccountEnv } from './env'
import { fields, HttpError, json, now, param } from './http'
import { requireSession } from './session'

const columns = 'computer_id AS computerId, name, added_at, last_seen_at'

export async function joinComputer(req: Request, env: AccountEnv) {
  if (!req.headers.get('authorization')?.startsWith('Bearer ')) throw new HttpError('unauthorized', 401)
  const { account_id: account } = await requireSession(req, env)
  const body = await fields(req)
  const id = param(body, 'computerId', 27)
  const name = param(body, 'name', 120).trim()
  const pub = param(body, 'pub', 43)
  const sig = param(body, 'sig', 86)
  const ts = body.ts
  const time = now()
  if (!RELAY_ID_RE.test(id) || !name || typeof ts !== 'number' || !Number.isSafeInteger(ts)) {
    throw new HttpError('invalid_request')
  }
  if (Math.abs(time - ts) > 300) throw new HttpError('stale_signature', 401)
  let valid = false
  try {
    const bytes = new Uint8Array(b64uDecode(pub))
    if (relayIdFromPub(bytes) === id) {
      const key = await crypto.subtle.importKey('raw', bytes, 'Ed25519', false, ['verify'])
      valid = await crypto.subtle.verify('Ed25519', key, new Uint8Array(b64uDecode(sig)),
        utf8(`tendhearth/account/v1/join:${account}:${id}:${ts}`))
    }
  } catch { /* Invalid key or signature. */ }
  if (!valid) throw new HttpError('invalid_signature', 401)
  const row = await env.DB.prepare(`INSERT INTO computers(computer_id, account_id, name, added_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(computer_id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at
    WHERE computers.account_id = excluded.account_id RETURNING ${columns}`).bind(id, account, name, time, time).first()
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
