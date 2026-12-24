import { hex, hmac, randomToken, sha256, utf8 } from '../crypto'
import type { AccountEnv } from '../env'
import { escapeHtml, HttpError, now } from '../http'

interface Message {
  to: string
  subject: string
  text: string
  html: string
}

type MailOutcome = 'accepted' | 'rejected' | 'unknown' | 'not_sent'
type Send = () => Promise<MailOutcome>
const MAX_RESPONSE_BYTES = 65_536

function endpoint(value: string) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('mail_endpoint_invalid')
  return url
}

function preparePost(provider: Provider, url: URL, body: string, values: HeadersInit): Send {
  const headers = new Headers(values)
  return async () => {
    try {
      const response = await fetch(url.toString(), {
        method: 'POST', body, headers, redirect: 'manual', signal: AbortSignal.timeout(5000),
      })
      return await mailOutcome(provider, response)
    } catch {
      return 'unknown'
    }
  }
}

function resend(env: AccountEnv, message: Message, id: string): Send | 'not_sent' {
  if (!env.MAIL_FROM || !env.RESEND_API_KEY) return 'not_sent'
  return preparePost('resend', endpoint(env.RESEND_URL), JSON.stringify({ from: env.MAIL_FROM, ...message, to: [message.to] }), {
    'content-type': 'application/json',
    authorization: 'Bearer ' + env.RESEND_API_KEY,
    'idempotency-key': id,
  })
}

async function ses(env: AccountEnv, message: Message): Promise<Send | 'not_sent'> {
  if (!env.MAIL_FROM || !env.SES_ACCESS_KEY_ID || !env.SES_SECRET_ACCESS_KEY || !env.SES_REGION) return 'not_sent'
  const url = endpoint(env.SES_URL)
  if (url.pathname !== '/v2/email/outbound-emails' || url.search) throw new Error('ses_endpoint_invalid')
  const content = (Data: string) => ({ Data, Charset: 'UTF-8' })
  const body = JSON.stringify({
    FromEmailAddress: env.MAIL_FROM,
    Destination: { ToAddresses: [message.to] },
    Content: {
      Simple: { Subject: content(message.subject), Body: { Text: content(message.text), Html: content(message.html) } },
    },
  })
  const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
  const day = date.slice(0, 8)
  const payloadHash = hex(await sha256(body))
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'host': url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': date,
  }
  if (env.SES_SESSION_TOKEN) headers['x-amz-security-token'] = env.SES_SESSION_TOKEN
  const names = Object.keys(headers).sort()
  const signedHeaders = names.join(';')
  const canonicalHeaders = names.map(name => `${name}:${headers[name]}\n`).join('')
  const canonical = ['POST', url.pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${day}/${env.SES_REGION}/ses/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', date, scope, hex(await sha256(canonical))].join('\n')
  const dateKey = await hmac(utf8('AWS4' + env.SES_SECRET_ACCESS_KEY), day)
  const regionKey = await hmac(dateKey, env.SES_REGION)
  const serviceKey = await hmac(regionKey, 'ses')
  const signingKey = await hmac(serviceKey, 'aws4_request')
  const signature = hex(await hmac(signingKey, toSign))
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${env.SES_ACCESS_KEY_ID}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return preparePost('ses', url, body, headers)
}

const resendErrors: Record<number, string[]> = {
  400: ['invalid_idempotency_key', 'validation_error'],
  401: ['missing_api_key', 'restricted_api_key', 'validation_error'],
  403: ['invalid_api_key', 'invalid_permission', 'restricted_api_key', 'suspended_api_key', 'validation_error'],
  404: ['not_found'],
  405: ['method_not_allowed'],
  409: ['invalid_idempotent_request', 'concurrent_idempotent_requests'],
  422: ['validation_error', 'invalid_attachment', 'invalid_from_address', 'invalid_access', 'invalid_parameter',
    'invalid_region', 'missing_required_field', 'missing_required_parameter'],
  429: ['rate_limit_exceeded', 'daily_quota_exceeded', 'monthly_quota_exceeded'],
}

const sesErrors: Record<number, string[]> = {
  400: ['AccountSuspendedException', 'BadRequestException', 'LimitExceededException', 'MailFromDomainNotVerifiedException',
    'MessageRejected', 'SendingPausedException', 'IncompleteSignature', 'MissingAuthenticationToken', 'ValidationError'],
  403: ['AccessDeniedException', 'InvalidClientTokenId', 'InvalidSignatureException', 'UnrecognizedClientException', 'ExpiredTokenException'],
  404: ['NotFoundException'],
  429: ['TooManyRequestsException', 'ThrottlingException'],
}

function providerRejected(provider: Provider, response: Response, body: string) {
  const error: unknown = JSON.parse(body)
  if (!error || typeof error !== 'object' || Array.isArray(error)) return false
  const { name, statusCode, message, Message, __type, code } = error as Record<string, unknown>
  if (provider === 'resend') {
    return typeof message === 'string' && Boolean(message.trim()) && statusCode === response.status &&
      typeof name === 'string' && resendErrors[response.status]?.includes(name)
  }
  const description = message ?? Message
  const type = response.headers.get('x-amzn-errortype') ?? __type ?? code
  return typeof description === 'string' && Boolean(description.trim()) && typeof type === 'string' &&
    sesErrors[response.status]?.includes(type.split(':', 1)[0]!.split('#').at(-1)!)
}

async function mailOutcome(provider: Provider, response: Response): Promise<MailOutcome> {
  const rejected = response.status >= 400 && response.status < 500
  if (!response.ok && !rejected) {
    void response.body?.cancel().catch(() => {})
    return 'unknown'
  }
  const body = response.body?.getReader()
  try {
    let bytes = 0
    let text = ''
    const decoder = rejected ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }) : undefined
    if (body) {
      for (;;) {
        const { value, done } = await body.read()
        if (done) break
        bytes += value.length
        if (bytes > MAX_RESPONSE_BYTES) return 'unknown'
        if (decoder) text += decoder.decode(value, { stream: true })
      }
    }
    const length = response.headers.get('content-length')
    const encoding = response.headers.get('content-encoding')
    if (length !== null && (!encoding || encoding === 'identity') && Number(length) !== bytes) return 'unknown'
    if (!decoder) return 'accepted'
    return providerRejected(provider, response, text + decoder.decode()) ? 'rejected' : 'unknown'
  } finally {
    void body?.cancel().catch(() => {})
  }
}

const adapters = { resend, ses }
type Provider = keyof typeof adapters

async function prepareSend(env: AccountEnv, provider: Provider, message: Message, id: string) {
  try {
    return await adapters[provider](env, message, id)
  } catch {
    return 'not_sent' as const
  }
}

export async function sendMail(env: AccountEnv, message: Message): Promise<void> {
  const db = env.DB
  const id = randomToken()
  const seen = new Set<Provider>()
  for (const entry of env.MAIL_PROVIDERS.split(',')) {
    const match = /^(resend|ses):(\d+)$/.exec(entry.trim())
    if (!match || !Number.isSafeInteger(Number(match[2]))) continue
    const provider = match[1] as Provider
    if (seen.has(provider)) continue
    seen.add(provider)
    const send = await prepareSend(env, provider, message, id)
    if (send === 'not_sent') continue
    const cap = Math.ceil(Number(match[2]) * 0.9)
    const time = now()
    const month = new Date(time * 1000).toISOString().slice(0, 7)
    // Charge before calling the provider so an interrupted request still counts.
    const slot = await db.prepare(`INSERT INTO mail_usage(provider, month, sent)
      SELECT ?, ?, 1 WHERE ? = 0 OR
        COALESCE((SELECT sent FROM mail_usage WHERE provider = ? AND month = ?), 0)
        + (SELECT COUNT(*) FROM mail_reservations WHERE provider = ? AND month = ? AND expires_at > ?) < ?
      ON CONFLICT(provider, month) DO UPDATE SET sent = sent + 1 RETURNING sent`)
      .bind(provider, month, cap, provider, month, provider, month, time, cap).first()
    if (!slot) continue
    const outcome = await send()
    if (outcome === 'accepted' || outcome === 'unknown') return
    await db.batch([
      db.prepare('UPDATE mail_usage SET sent = sent - 1 WHERE provider = ? AND month = ?').bind(provider, month),
      db.prepare('DELETE FROM mail_usage WHERE provider = ? AND month = ? AND sent = 0').bind(provider, month),
    ])
  }
  throw new HttpError('mail_unavailable', 503)
}

export function loginMessage(to: string, code: string, link: string, lang: 'zh' | 'en'): Message {
  const [subject, intro, action, expiry] = lang === 'zh'
    ? ['Tendhearth 登录验证码', '你的登录验证码是', '在请求验证码的浏览器中打开链接登录', '验证码和登录链接在 10 分钟内有效。']
    : ['Your Tendhearth sign-in code', 'Your sign-in code is', 'Open this link in the browser where you requested the code', 'The code and link expire in 10 minutes.']
  return {
    to, subject,
    text: `${intro} ${code}\n\n${action}\n${link}\n\n${expiry}`,
    html: `<p>${intro} <strong>${code}</strong></p><p><a href="${escapeHtml(link)}">${action}</a></p><p>${expiry}</p>`,
  }
}
