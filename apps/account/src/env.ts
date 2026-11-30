export interface AccountEnv {
  DB: D1Database
  IP_LIMIT?: { limit(options: { key: string }): Promise<{ success: boolean }> }
  ACCOUNT_ORIGIN: string
  JWT_ACTIVE_KID: string
  JWT_SIGNING_KEYS: string
  EMAIL_CODE_SECRET: string
  TURNSTILE_SITE_KEY?: string
  TURNSTILE_SECRET?: string
  TURNSTILE_VERIFY_URL?: string
  TURNSTILE_DISABLED?: string
  GOOGLE_CLIENT_ID: string
  GOOGLE_CLIENT_SECRET: string
  GOOGLE_AUTHORIZE_URL: string
  GOOGLE_TOKEN_URL: string
  GOOGLE_JWKS_URL: string
  APPLE_CLIENT_ID: string
  APPLE_BUNDLE_ID: string
  APPLE_TEAM_ID: string
  APPLE_KEY_ID: string
  ACCOUNT_REAUTH_DISABLED?: string
  APPLE_TOKEN_ENCRYPTION_KEY: string
  APPLE_REVOKE_URL: string
  APPLE_PRIVATE_KEY: string
  APPLE_AUTHORIZE_URL: string
  APPLE_TOKEN_URL: string
  APPLE_JWKS_URL: string
  MAIL_DAILY_BUDGET?: string
  MAIL_FROM: string
  MAIL_PROVIDERS: string
  RESEND_URL: string
  RESEND_API_KEY?: string
  SES_URL: string
  SES_REGION: string
  SES_ACCESS_KEY_ID?: string
  SES_SECRET_ACCESS_KEY?: string
  SES_SESSION_TOKEN?: string
}
