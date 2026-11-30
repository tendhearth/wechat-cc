export class HttpError extends Error {
  constructor(readonly code: string, readonly status = 400, readonly retryAfter?: number) {
    super(code)
  }
}

export const now = () => Math.floor(Date.now() / 1000)
export const TTL = 600

export function json(body: object, status = 200, headers?: HeadersInit): Response {
  return Response.json(body, { status, headers })
}

export function redirect(path: string, cookies: string[] = []): Response {
  const headers = new Headers({ location: path })
  for (const cookie of cookies) headers.append('set-cookie', cookie)
  return new Response(null, { status: 303, headers })
}

export function cookie(req: Request, name: string): string | undefined {
  return req.headers.get('cookie')?.split(';').map(item => item.trim())
    .find(item => item.startsWith(name + '='))?.slice(name.length + 1)
}

export function setCookie(name: string, value: string, age: number, sameSite = 'Lax'): string {
  return `${name}=${value}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=${sameSite}`
}

export async function fields(req: Request): Promise<Record<string, unknown>> {
  const type = req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (type !== 'application/json' && type !== 'application/x-www-form-urlencoded') {
    throw new HttpError('unsupported_media_type', 415)
  }
  const reader = req.body?.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let body = ''
  if (reader) {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > 16_384) {
        await reader.cancel()
        throw new HttpError('request_too_large', 413)
      }
      body += decoder.decode(value, { stream: true })
    }
    body += decoder.decode()
  }
  if (type === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(body))
  try {
    const value: unknown = JSON.parse(body)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* invalid body */ }
  throw new HttpError('invalid_request')
}

export function param(body: Record<string, unknown>, key: string, max = 256): string {
  const value = body[key]
  if (typeof value !== 'string' || !value || value.length > max) throw new HttpError('invalid_request')
  return value
}

export function emailAddress(value: string): string {
  const email = value.trim().toLowerCase()
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError('invalid_email')
  return email
}

/** Only carry the activation code across login, never an arbitrary redirect. */
export function continuation(value: unknown): string {
  if (typeof value !== 'string') return '/'
  if (reauthTarget(value)) return value
  return /^\/activate(?:\?code=[A-Z2-9]{4}-[A-Z2-9]{4})?$/.exec(value)?.[0] ?? '/'
}

export function reauthTarget(next: string): string | undefined {
  const match = /^\/activate\?reauth=([\w-]{43})$/.exec(next)
  return match?.[0] === next ? match[1] : undefined
}

export function language(req: Request): 'zh' | 'en' {
  const ranges = (req.headers.get('accept-language') ?? '').split(',').map(part => {
    const [tag, quality] = part.trim().toLowerCase().split(';')
    return { tag: tag?.split('-')[0], q: quality ? Number(quality.trim().replace(/^q=/, '')) : 1 }
  }).sort((a, b) => b.q - a.q)
  return ranges.find(({ tag, q }) => q > 0 && (tag === 'zh' || tag === 'en' || tag === '*'))?.tag === 'en' ? 'en' : 'zh'
}

export function escapeHtml(value: string): string {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  return value.replace(/[&<>"']/g, char => entities[char]!)
}
