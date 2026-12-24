import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { openSqlite } from '../src/lib/runtime/sqlite'

const privacyCategoryByColumn = {
  'accounts.id': 'account',
  'accounts.email': 'account',
  'accounts.merge_email': 'account',
  'accounts.created_at': 'account',
  'identities.provider': 'account',
  'identities.subject': 'account',
  'identities.account_id': 'account',
  'computers.computer_id': 'computers',
  'computers.account_id': 'computers',
  'computers.name': 'computers',
  'computers.added_at': 'computers',
  'computers.last_seen_at': 'computers',
  'sessions.id': 'sessions',
  'sessions.account_id': 'sessions',
  'sessions.browser_hash': 'sessions',
  'sessions.expires_at': 'sessions',
  'sessions.authenticated_at': 'sessions',
  'refresh_tokens.token_hash': 'sessions',
  'refresh_tokens.session_id': 'sessions',
  'refresh_tokens.used_at': 'sessions',
  // 预留的手机目录归入配对类别，目前不写入手机配对记录。
  'phones.account_id': 'pairing',
  'phones.device_id': 'pairing',
  'phones.name': 'pairing',
  'phones.added_at': 'pairing',
  'email_codes.id': 'shortLived',
  'email_codes.email': 'shortLived',
  'email_codes.account_id': 'shortLived',
  'email_codes.code_hash': 'shortLived',
  'email_codes.link_hash': 'shortLived',
  'email_codes.browser_hash': 'shortLived',
  'email_codes.next': 'shortLived',
  'email_codes.created_at': 'shortLived',
  'email_codes.expires_at': 'shortLived',
  'email_codes.attempts': 'shortLived',
  'email_codes.used_at': 'shortLived',
  'email_send_limits.id': 'shortLived',
  'email_send_limits.email_hash': 'shortLived',
  'email_send_limits.browser_hash': 'shortLived',
  'email_send_limits.created_at': 'shortLived',
  'oauth_requests.state_hash': 'shortLived',
  'oauth_requests.provider': 'shortLived',
  'oauth_requests.browser_hash': 'shortLived',
  'oauth_requests.nonce': 'shortLived',
  'oauth_requests.verifier': 'shortLived',
  'oauth_requests.next': 'shortLived',
  'oauth_requests.expires_at': 'shortLived',
  'native_challenges.nonce_hash': 'shortLived',
  'native_challenges.expires_at': 'shortLived',
  'device_auth.device_hash': 'shortLived',
  'device_auth.user_code': 'shortLived',
  'device_auth.account_id': 'shortLived',
  'device_auth.status': 'shortLived',
  'device_auth.expires_at': 'shortLived',
  'device_auth.poll_after': 'shortLived',
  'device_auth.interval': 'shortLived',
  'device_auth.client_name': 'shortLived',
  'device_activation_forms.token_hash': 'shortLived',
  'device_activation_forms.session_id': 'shortLived',
  'device_activation_forms.device_hash': 'shortLived',
  'device_activation_forms.expires_at': 'shortLived',
  'computer_join_challenges.nonce_hash': 'shortLived',
  'computer_join_challenges.account_id': 'shortLived',
  'computer_join_challenges.computer_id': 'shortLived',
  'computer_join_challenges.expires_at': 'shortLived',
  'computer_join_challenges.claim_id': 'shortLived',
  'mail_usage.provider': 'mailCounts',
  'mail_usage.month': 'mailCounts',
  'mail_usage.sent': 'mailCounts',
  'mail_reservations.id': 'mailCounts',
  'mail_reservations.provider': 'mailCounts',
  'mail_reservations.month': 'mailCounts',
  'mail_reservations.expires_at': 'mailCounts',
  'mail_daily_usage.day': 'mailCounts',
  'mail_daily_usage.sent': 'mailCounts',
  'provider_jwks_sets.cache_key': 'providerKeys',
  'provider_jwks_sets.payload': 'providerKeys',
  'provider_jwks_sets.expires_at': 'providerKeys',
  'provider_jwks_refresh.cache_key': 'providerKeys',
  'provider_jwks_refresh.refresh_after': 'providerKeys',
  'provider_jwks_refresh.owner': 'providerKeys',
  'device_auth.reauth_session_id': 'shortLived',
  'device_auth.reauthenticated_at': 'shortLived',
  'native_delete_challenges.nonce_hash': 'shortLived',
  'native_delete_challenges.session_id': 'shortLived',
  'native_delete_challenges.expires_at': 'shortLived',
  'deletion_grants.token_hash': 'shortLived',
  'deletion_grants.session_id': 'shortLived',
  'deletion_grants.expires_at': 'shortLived',
  'deletion_receipts.token_hash': 'shortLived',
  'deletion_receipts.commit_id': 'shortLived',
  'deletion_receipts.apple_manual': 'shortLived',
  'deletion_receipts.expires_at': 'shortLived',
  // 用 Apple 登录时加密保存的授权凭据，只为删号时撤销 Apple 授权；删号后的撤销任务最多留 1 天。
  'apple_credentials.account_id': 'appleRevoke',
  'apple_credentials.subject': 'appleRevoke',
  'apple_credentials.client_id': 'appleRevoke',
  'apple_credentials.sealed': 'appleRevoke',
  'apple_revocations.id': 'appleRevoke',
  'apple_revocations.operation_hash': 'appleRevoke',
  'apple_revocations.client_id': 'appleRevoke',
  'apple_revocations.sealed': 'appleRevoke',
  'apple_revocations.retry_at': 'appleRevoke',
  'apple_revocations.expires_at': 'appleRevoke',
}

it('账号服务 D1 的每一列都已归入隐私类别', () => {
  const migrations = new URL('../apps/account/migrations/', import.meta.url)
  const db = openSqlite(':memory:')
  let columns: string[]
  try {
    for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
      db.exec(readFileSync(new URL(file, migrations), 'utf8'))
    }
    columns = db.query<{ field: string }, []>(`
      SELECT s.name || '.' || c.name AS field
      FROM sqlite_schema AS s, pragma_table_xinfo(s.name) AS c
      WHERE s.type = 'table' AND s.name NOT GLOB 'sqlite_*'
    `).all().map(row => row.field).sort()
  } finally {
    db.close()
  }
  expect(columns, '新增或删除 D1 列时，请更新隐私类别映射并核对文案').toEqual(
    Object.keys(privacyCategoryByColumn).sort(),
  )
})

it.each(['zh-Hans', 'en'])('%s 账号服务说明覆盖所有隐私类别', lang => {
  const privacy = readFileSync(new URL('../apps/app/web/privacy/index.html', import.meta.url), 'utf8')
  const section = privacy.match(new RegExp(`<section lang="${lang}" data-account-privacy>([\\s\\S]*?)</section>`))
  expect(section, `${lang} 缺少账号服务说明`).not.toBeNull()
  const anchors = new Map(
    [...(section?.[1] ?? '').matchAll(/<(p|span) data-privacy="([^"]+)">([^<]+)<\/\1>/g)]
      .map(([, , category, description]) => [category, description?.trim()]),
  )
  for (const category of new Set(Object.values(privacyCategoryByColumn))) {
    expect(anchors.get(category), `${lang} 缺少隐私类别 ${category} 的说明`).toBeTruthy()
  }
})
