import { createHash } from 'node:crypto'
import { relayIdFromPub } from '@wechat-cc/protocol'

export const FAKE_ACCOUNT_ID = 'u-fake-account'
export const FAKE_ACCOUNT_EMAIL = 'sandbox@example.invalid'
export const FAKE_USER_CODE = 'ABCD-EFGH'
export const FAKE_DEVICE_CODE = 'D'.repeat(43)
export const FAKE_NONCE = 'N'.repeat(43)
export const FAKE_REFRESH = 'R'.repeat(43)

export function fakeAccountCredentials(now: number, refresh = FAKE_REFRESH) {
  const claims = { sub: FAKE_ACCOUNT_ID, exp: Math.floor(now / 1000) + 900 }
  return { access_token: `eyJhbGciOiJFZERTQSJ9.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fake-signature`,
    refresh_token: refresh, token_type: 'Bearer', expires_in: 900 }
}

export function fakeDeviceCode(origin: string, interval = 5, userCode = FAKE_USER_CODE) {
  return { device_code: FAKE_DEVICE_CODE, user_code: userCode, verification_uri_complete: `${origin}/activate?code=${userCode}`,
    interval, expires_in: 600 }
}

// Same message construction, encodings, identity binding, and WebCrypto verification as apps/account/src/computers.ts.
export async function verifyFakeComputerJoin(body: Record<string, string>, accountId = FAKE_ACCOUNT_ID) {
  const { computerId, name, nonce, pub, sig } = body
  if (!name || nonce !== FAKE_NONCE || !pub || !sig || !/^[\w-]{43}$/.test(pub) || !/^[\w-]{86}$/.test(sig)) return false
  const raw = Uint8Array.from(Buffer.from(pub, 'base64url'))
  if (relayIdFromPub(raw) !== computerId) return false
  const key = await crypto.subtle.importKey('raw', raw, 'Ed25519', false, ['verify'])
  const digest = createHash('sha256').update(name, 'utf8').digest('hex')
  const message = new TextEncoder().encode(`tendhearth/account/v1/join:${accountId}:${computerId}:${nonce}:${digest}`)
  return crypto.subtle.verify('Ed25519', key, Uint8Array.from(Buffer.from(sig, 'base64url')), message)
}
