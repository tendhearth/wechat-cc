import { randomToken } from './crypto'
import { HttpError, now } from './http'

export type Provider = 'apple' | 'google' | 'email'
export interface Account {
  id: string
  email: string
  created_at: number
}

export async function accountFor(
  db: D1Database, provider: Provider, subject: string, email: string,
  { emailCodeId = null, googleAuthoritative = false }: { emailCodeId?: string | null; googleAuthoritative?: boolean } = {},
): Promise<Account> {
  const candidate = 'u' + randomToken(18)
  const isolated = provider === 'google' && !googleAuthoritative ||
    provider === 'apple' && email.endsWith('@privaterelay.appleid.com')
  const mergeEmail = isolated ? null : email
  // Deletion removes old codes, including a code redeemed just before a concurrent deletion.
  const codeStillExists = '(? IS NULL OR EXISTS (SELECT 1 FROM email_codes WHERE id = ? AND used_at IS NOT NULL))'
  // Resolve and link within one D1 transaction, including concurrent first logins.
  const [, , result] = await db.batch<Account>([
    db.prepare(`INSERT INTO accounts(id, email, merge_email, created_at)
      SELECT ?, ?, ?, ? WHERE ${codeStillExists} AND NOT EXISTS (SELECT 1 FROM identities WHERE provider = ? AND subject = ?)
      ON CONFLICT(merge_email) DO NOTHING`).bind(candidate, email, mergeEmail, now(), emailCodeId, emailCodeId, provider, subject),
    db.prepare(`INSERT INTO identities(provider, subject, account_id)
      SELECT ?, ?, id FROM accounts WHERE (id = ? OR merge_email = ?) AND ${codeStillExists}
      ON CONFLICT(provider, subject) DO NOTHING`).bind(provider, subject, candidate, mergeEmail, emailCodeId, emailCodeId),
    db.prepare(`SELECT a.id, a.email, a.created_at FROM accounts a JOIN identities i ON i.account_id = a.id
      WHERE i.provider = ? AND i.subject = ? AND ${codeStillExists}`).bind(provider, subject, emailCodeId, emailCodeId),
  ])
  const account = result?.results[0]
  if (!account) throw new HttpError(emailCodeId ? 'invalid_code' : 'account_missing', emailCodeId ? 401 : 500)
  return account
}
