import type { AccountEnv } from './env'
import { HttpError } from './http'

export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com'
export const TURNSTILE_SCRIPT = TURNSTILE_ORIGIN + '/turnstile/v0/api.js'
export const TURNSTILE_ACTION = 'login_email'

export type TurnstileError = 'turnstile_required' | 'turnstile_unavailable'

function disabled(env: AccountEnv) {
  if (env.TURNSTILE_DISABLED !== 'true') return false
  const origin = new URL(env.ACCOUNT_ORIGIN)
  return origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
}

export function turnstileSiteKey(env: AccountEnv) {
  const key = env.TURNSTILE_SITE_KEY?.trim()
  return disabled(env) || key === 'TODO-turnstile-site-key' ? undefined : key
}

export async function verifyTurnstile(env: AccountEnv, token: unknown, ip: string | null): Promise<TurnstileError | undefined> {
  if (disabled(env)) return
  const secret = env.TURNSTILE_SECRET?.trim()
  const url = env.TURNSTILE_VERIFY_URL?.trim()
  if (!turnstileSiteKey(env) || !secret || !url) throw new HttpError('mail_unavailable', 503)
  if (typeof token !== 'string' || !token.trim() || token.length > 2048) return 'turnstile_required'

  const body = new URLSearchParams({ secret, response: token })
  if (ip) body.set('remoteip', ip)
  try {
    const response = await fetch(url, {
      method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) return 'turnstile_unavailable'
    const result = await response.json<{ success?: unknown; hostname?: unknown; action?: unknown } | null>()
    if (result?.success === true && result.hostname === new URL(env.ACCOUNT_ORIGIN).hostname &&
        result.action === TURNSTILE_ACTION) return
    return 'turnstile_required'
  } catch {
    return 'turnstile_unavailable'
  }
}
