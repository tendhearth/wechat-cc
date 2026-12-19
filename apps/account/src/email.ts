import { b64uEncode } from '@wechat-cc/protocol'
import { accountFor } from './accounts'
import { equal, hash, hmac, randomToken, TOKEN_RE, utf8 } from './crypto'
import { approveReauth, pendingReauth, requirePendingReauth } from './device'
import type { AccountEnv } from './env'
import { continuation, cookie, emailAddress, fields, HttpError, language, now, param, reauthTarget, setCookie, TTL } from './http'
import { loginMessage, sendMail } from './mail'
import { browserLogin } from './session'
import { turnstileSiteKey } from './turnstile'
import { codePage, linkPage } from './views'

const BROWSER = '__Host-account-email'
export const EMAIL_LIMIT_WINDOW = 3600

function existingBrowser(req: Request) {
  const browser = cookie(req, BROWSER)
  return browser && TOKEN_RE.test(browser) ? browser : undefined
}

export function prepareEmailBrowser(req: Request, response: Response) {
  if (!existingBrowser(req)) response.headers.append('set-cookie', setCookie(BROWSER, randomToken(), EMAIL_LIMIT_WINDOW))
  return response
}

function sixDigits(): string {
  const sample = new Uint32Array(1)
  do crypto.getRandomValues(sample)
  while (sample[0]! >= 4_294_000_000)
  return String(sample[0]! % 1_000_000).padStart(6, '0')
}

async function emailHmac(env: AccountEnv, value: string) {
  if (!env.EMAIL_CODE_SECRET) throw new Error('email_secret_missing')
  return b64uEncode(await hmac(utf8(env.EMAIL_CODE_SECRET), value))
}

function codeHash(env: AccountEnv, id: string, code: string) {
  return emailHmac(env, `email-code:${id}:${code}`)
}

export async function sendCode(req: Request, env: AccountEnv, body: Record<string, unknown>) {
  const email = emailAddress(param(body, 'email'))
  const next = continuation(body.next)
  await requirePendingReauth(env, next)
  const target = reauthTarget(next)
  const browser = existingBrowser(req) ?? randomToken()
  const id = randomToken()
  const code = sixDigits()
  const token = randomToken()
  const time = now()
  const db = env.DB
  const day = new Date(time * 1000).toISOString().slice(0, 10)
  const configured = env.MAIL_DAILY_BUDGET ?? ''
  const budget = /^\d+$/.test(configured) && Number.isSafeInteger(Number(configured)) ? Number(configured) : 500
  const browserHash = await hash(browser)
  const [codeDigest, linkDigest, emailHash] = await Promise.all([
    codeHash(env, id, code), hash(token), emailHmac(env, 'email-limit:' + email),
  ])
  const cutoff = time - EMAIL_LIMIT_WINDOW
  // UNION counts codes issued by older Workers while counting each new send only once.
  const [created, , , daily] = await db.batch<{ sent: number }>([
    db.prepare(`INSERT INTO email_codes
      (id, email, account_id, code_hash, link_hash, browser_hash, next, created_at, expires_at)
      SELECT ?, ?, (SELECT id FROM accounts WHERE merge_email = ?), ?, ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) < 15 AND COUNT(CASE WHEN browser_hash = ? THEN 1 END) < 5
        FROM (
          SELECT id, browser_hash FROM email_send_limits WHERE email_hash = ? AND created_at > ?
          UNION
          SELECT id, browser_hash FROM email_codes WHERE email = ? AND created_at > ?
        )) AND
        COALESCE((SELECT sent FROM mail_daily_usage WHERE day = ?), 0) < ?
        AND (? IS NULL OR EXISTS (${pendingReauth}))`)
      .bind(id, email, email, codeDigest, linkDigest, browserHash, next, time, time + TTL,
        browserHash, emailHash, cutoff, email, cutoff, day, budget, target ?? null, target ?? null),
    db.prepare(`INSERT INTO email_send_limits(id, email_hash, browser_hash, created_at)
      SELECT id, ?, browser_hash, created_at FROM email_codes WHERE id = ?`).bind(emailHash, id),
    db.prepare(`INSERT INTO mail_daily_usage(day, sent)
      SELECT ?, 1 WHERE EXISTS (SELECT 1 FROM email_codes WHERE id = ?)
      ON CONFLICT(day) DO UPDATE SET sent = sent + 1`).bind(day, id),
    db.prepare('SELECT sent FROM mail_daily_usage WHERE day = ?').bind(day),
  ])
  if (!created?.meta.changes) {
    await requirePendingReauth(env, next)
    if (Number(daily?.results[0]?.sent ?? 0) >= budget) throw new HttpError('mail_unavailable', 503)
    throw new HttpError('rate_limited', 429, EMAIL_LIMIT_WINDOW)
  }
  const link = new URL('/login/email/link', env.ACCOUNT_ORIGIN)
  link.searchParams.set('t', token)
  try {
    await sendMail(env, loginMessage(email, code, link.toString(), language(req)))
  } catch (error) {
    if (error instanceof HttpError && error.code === 'mail_unavailable') {
      await db.batch([
        db.prepare('DELETE FROM email_codes WHERE id = ?').bind(id),
        db.prepare('DELETE FROM email_send_limits WHERE id = ?').bind(id),
      ])
    }
    throw error
  }
  const response = codePage(req, email, next, false, id, turnstileSiteKey(env))
  response.headers.append('set-cookie', setCookie(BROWSER, browser, EMAIL_LIMIT_WINDOW))
  return response
}

interface EmailCode { id: string; email: string; next: string }

async function consume(req: Request, env: AccountEnv, row: EmailCode, next: string, error: 'invalid_code' | 'invalid_link') {
  const time = now()
  const updated = await env.DB.prepare(`UPDATE email_codes SET used_at = ?
    WHERE id = ? AND used_at IS NULL AND expires_at > ? RETURNING id`).bind(time, row.id, time).first()
  if (!updated) throw new HttpError(error, 401)
  const target = reauthTarget(next)
  if (target) return approveReauth(req, env, target, 'email', row.email)
  const account = await accountFor(env.DB, 'email', row.email, row.email, { emailCodeId: row.id })
  return browserLogin(env, account.id, next)
}

export async function verifyCode(req: Request, env: AccountEnv) {
  const body = await fields(req)
  const email = emailAddress(param(body, 'email'))
  const code = param(body, 'code', 6)
  const next = continuation(body.next)
  const challenge = typeof body.challenge === 'string' && TOKEN_RE.test(body.challenge) ? body.challenge : ''
  const invalid = () => codePage(req, email, next, true, challenge, turnstileSiteKey(env))
  if (!challenge || !/^\d{6}$/.test(code)) return invalid()
  // Finish the HMAC before charging an attempt. Compare only after the atomic update succeeds.
  const digest = await codeHash(env, challenge, code)
  const row = await env.DB.prepare(`UPDATE email_codes SET attempts = attempts + 1
    WHERE id = ? AND email = ? AND used_at IS NULL AND expires_at > ? AND attempts < 5
    RETURNING id, email, next, code_hash`).bind(challenge, email, now()).first<EmailCode & { code_hash: string }>()
  if (!row || !equal(digest, row.code_hash)) return invalid()
  if (row.next !== next && (reauthTarget(row.next) || reauthTarget(next))) return invalid()
  try {
    return await consume(req, env, row, next, 'invalid_code')
  } catch (error) {
    if (error instanceof HttpError && error.code === 'invalid_code') return invalid()
    throw error
  }
}

export async function verifyLink(req: Request, env: AccountEnv) {
  const confirm = req.method === 'POST'
  const token = confirm ? (await fields(req)).t : new URL(req.url).searchParams.get('t')
  const browser = existingBrowser(req)
  if (typeof token !== 'string' || !TOKEN_RE.test(token) || !browser) throw new HttpError('invalid_link', 401)
  const row = await env.DB.prepare(`SELECT id, email, next FROM email_codes
    WHERE link_hash = ? AND browser_hash = ? AND used_at IS NULL AND expires_at > ?`)
    .bind(await hash(token), await hash(browser), now()).first<EmailCode>()
  if (!row) throw new HttpError('invalid_link', 401)
  return confirm ? consume(req, env, row, row.next, 'invalid_link') : linkPage(req, token)
}
