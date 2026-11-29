import { b64uEncode } from '@wechat-cc/protocol'
import { accountFor } from './accounts'
import { equal, hash, hmac, randomToken, TOKEN_RE, utf8 } from './crypto'
import type { AccountEnv } from './env'
import { continuation, cookie, emailAddress, fields, HttpError, language, now, param, setCookie, TTL } from './http'
import { loginMessage, sendMail } from './mail'
import { browserLogin } from './session'
import { codePage } from './views'

const BROWSER = '__Host-account-email'

function sixDigits(): string {
  const sample = new Uint32Array(1)
  do crypto.getRandomValues(sample)
  while (sample[0]! >= 4_294_000_000)
  return String(sample[0]! % 1_000_000).padStart(6, '0')
}

async function codeHash(env: AccountEnv, id: string, code: string) {
  if (!env.EMAIL_CODE_SECRET) throw new Error('email_secret_missing')
  return b64uEncode(await hmac(utf8(env.EMAIL_CODE_SECRET), `email-code:${id}:${code}`))
}

export async function sendCode(req: Request, env: AccountEnv) {
  const body = await fields(req)
  const email = emailAddress(param(body, 'email'))
  const next = continuation(body.next)
  const prior = cookie(req, BROWSER)
  const browser = prior && TOKEN_RE.test(prior) ? prior : randomToken()
  const id = randomToken()
  const code = sixDigits()
  const token = randomToken()
  const time = now()
  const db = env.DB
  const row = await db.prepare(`INSERT INTO email_codes
    (id, email, account_id, code_hash, link_hash, browser_hash, next, created_at, expires_at)
    SELECT ?, ?, (SELECT id FROM accounts WHERE merge_email = ?), ?, ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM email_codes WHERE email = ? AND created_at > ?) < 5 RETURNING id`)
    .bind(id, email, email, await codeHash(env, id, code), await hash(token), await hash(browser),
      next, time, time + TTL, email, time - 3600).first()
  if (!row) throw new HttpError('rate_limited', 429, 3600)
  const link = new URL('/login/email/link', env.ACCOUNT_ORIGIN)
  link.searchParams.set('t', token)
  try {
    await sendMail(env, loginMessage(email, code, link.toString(), language(req)))
  } catch (error) {
    if (error instanceof HttpError && error.code === 'mail_unavailable') {
      await db.prepare('DELETE FROM email_codes WHERE id = ?').bind(id).run()
    }
    throw error
  }
  const response = codePage(req, email, next, false, id)
  response.headers.append('set-cookie', setCookie(BROWSER, browser, TTL))
  return response
}

interface EmailCode { id: string; email: string; next: string; code_hash: string; link_hash: string; browser_hash: string }

async function consume(env: AccountEnv, row: EmailCode, next: string, byCode: boolean) {
  const updated = await env.DB.prepare(`UPDATE email_codes SET used_at = ?, attempts = attempts + ?
    WHERE id = ? AND used_at IS NULL AND expires_at > ? AND attempts < 5 RETURNING email`)
    .bind(now(), Number(byCode), row.id, now()).first()
  if (!updated) throw new HttpError(byCode ? 'invalid_code' : 'invalid_link', 401)
  const account = await accountFor(env.DB, 'email', row.email, row.email, row.id)
  return browserLogin(env, account.id, next)
}

export async function verifyCode(req: Request, env: AccountEnv) {
  const body = await fields(req)
  const email = emailAddress(param(body, 'email'))
  const code = param(body, 'code', 6)
  const next = continuation(body.next)
  const challenge = typeof body.challenge === 'string' && TOKEN_RE.test(body.challenge) ? body.challenge : ''
  const invalid = () => codePage(req, email, next, true, challenge)
  if (!/^\d{6}$/.test(code)) return invalid()
  // The browser form selects its own message. Clients with only the address and code use the latest one.
  const row = challenge
    ? await env.DB.prepare('SELECT * FROM email_codes WHERE id = ? AND email = ?').bind(challenge, email).first<EmailCode>()
    : await env.DB.prepare('SELECT * FROM email_codes WHERE email = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .bind(email).first<EmailCode>()
  if (!row) return invalid()
  if (!equal(await codeHash(env, row.id, code), row.code_hash)) {
    await env.DB.prepare(`UPDATE email_codes SET attempts = attempts + 1
      WHERE id = ? AND used_at IS NULL AND expires_at > ? AND attempts < 5`).bind(row.id, now()).run()
    return invalid()
  }
  try {
    return await consume(env, row, next, true)
  } catch (error) {
    if (error instanceof HttpError && error.code === 'invalid_code') return invalid()
    throw error
  }
}

export async function verifyLink(req: Request, env: AccountEnv) {
  const token = new URL(req.url).searchParams.get('t')
  const browser = cookie(req, BROWSER)
  if (!token || !TOKEN_RE.test(token) || !browser || !TOKEN_RE.test(browser)) throw new HttpError('invalid_link', 401)
  const digest = await hash(token)
  const row = await env.DB.prepare('SELECT * FROM email_codes WHERE link_hash = ?').bind(digest).first<EmailCode>()
  if (!row || !equal(row.link_hash, digest) || !equal(row.browser_hash, await hash(browser))) throw new HttpError('invalid_link', 401)
  return consume(env, row, row.next, false)
}
