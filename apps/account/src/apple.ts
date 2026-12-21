import { b64uDecode, b64uEncode } from '@wechat-cc/protocol'
import { signJwt, utf8 } from './crypto'
import type { AccountEnv } from './env'
import { now } from './http'

export const APPLE_ISSUER = 'https://appleid.apple.com'

export async function appleSecret(env: AccountEnv, clientId: string): Promise<string> {
  const pem = env.APPLE_PRIVATE_KEY.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '')
  const key = await crypto.subtle.importKey('pkcs8', new Uint8Array(b64uDecode(pem.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''))),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const issued = now()
  return signJwt({ alg: 'ES256', kid: env.APPLE_KEY_ID }, {
    iss: env.APPLE_TEAM_ID, sub: clientId, aud: APPLE_ISSUER, iat: issued, exp: issued + 300,
  }, key, { name: 'ECDSA', hash: 'SHA-256' })
}

async function vaultKey(env: AccountEnv) {
  const key = new Uint8Array(b64uDecode(env.APPLE_TOKEN_ENCRYPTION_KEY))
  if (key.length !== 32) throw new Error('apple_token_encryption_key_invalid')
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export async function saveAppleCredential(env: AccountEnv, accountId: string, subject: string, clientId: string, token: unknown) {
  if (typeof token !== 'string' || !token || token.length > 8192) return
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(clientId) },
    await vaultKey(env), utf8(token))
  const sealed = b64uEncode(iv) + '.' + b64uEncode(new Uint8Array(ciphertext))
  await env.DB.prepare(`INSERT INTO apple_credentials(account_id, subject, client_id, sealed)
    SELECT account_id, subject, ?, ? FROM identities WHERE provider = 'apple' AND subject = ? AND account_id = ?
    ON CONFLICT(account_id, subject, client_id) DO UPDATE SET sealed = excluded.sealed`).bind(clientId, sealed, subject, accountId).run()
}

interface Revocation { id: number; client_id: string; sealed: string }

async function revoke(env: AccountEnv, job: Revocation) {
  const [iv, ciphertext] = job.sealed.split('.')
  if (!iv || !ciphertext) throw new Error('apple_token_invalid')
  const client = job.client_id
  const token = await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: new Uint8Array(b64uDecode(iv)), additionalData: utf8(client),
  }, await vaultKey(env), new Uint8Array(b64uDecode(ciphertext)))
  const response = await fetch(env.APPLE_REVOKE_URL, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: client, client_secret: await appleSecret(env, client),
      token: new TextDecoder().decode(token), token_type_hint: 'refresh_token',
    }),
    redirect: 'manual', signal: AbortSignal.timeout(5000),
  })
  return response.ok
}

export async function revokeAppleCredentials(env: AccountEnv, operation?: string) {
  const db = env.DB
  const due = 'retry_at <= unixepoch() AND expires_at > unixepoch()'
  const jobs = await db.prepare(`SELECT id FROM apple_revocations WHERE ${due}` +
    (operation ? ' AND operation_hash = ?' : '') + ' ORDER BY retry_at, id LIMIT 20').bind(...(operation ? [operation] : [])).all<{ id: number }>()
  for (const { id } of jobs.results) {
    // Claim before the network call so the deletion request and cron can safely overlap.
    const job = await db.prepare(`UPDATE apple_revocations SET retry_at = unixepoch() + 900
      WHERE id = ? AND ${due} RETURNING id, client_id, sealed`).bind(id).first<Revocation>()
    if (job && await revoke(env, job).catch(() => false)) {
      await db.prepare('DELETE FROM apple_revocations WHERE id = ?').bind(id).run()
    }
  }
}
