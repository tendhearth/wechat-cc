import { b64uDecode, b64uEncode } from '@wechat-cc/protocol'

export const utf8 = (value: string) => new TextEncoder().encode(value)
export const randomToken = (size = 32) => b64uEncode(crypto.getRandomValues(new Uint8Array(size)))
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

export async function sha256(value: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(value)))
}

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function hash(value: string): Promise<string> {
  return b64uEncode(await sha256(value))
}

export async function hmac(key: BufferSource, value: string): Promise<Uint8Array<ArrayBuffer>> {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, utf8(value)))
}

// The compared hashes always have the same encoded length.
export function equal(a: string, b: string): boolean {
  const left = utf8(a)
  const right = utf8(b)
  return left.byteLength === right.byteLength && crypto.subtle.timingSafeEqual(left, right)
}

export async function signJwt(
  header: object, claims: object, key: CryptoKey, algorithm: Parameters<SubtleCrypto['sign']>[0],
): Promise<string> {
  const signed = [header, claims].map(value => b64uEncode(utf8(JSON.stringify(value)))).join('.')
  const signature = await crypto.subtle.sign(algorithm, key, utf8(signed))
  return signed + '.' + b64uEncode(new Uint8Array(signature))
}

export function parseJwt(token: string) {
  const [header, claims, sig, extra] = token.split('.')
  if (!header || !claims || !sig || extra !== undefined || token.length > 12_000) throw new Error('invalid_jwt')
  const decode = (encoded: string): Record<string, unknown> => {
    const value: unknown = JSON.parse(new TextDecoder().decode(b64uDecode(encoded)))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_jwt')
    return value as Record<string, unknown>
  }
  return {
    header: decode(header),
    claims: decode(claims),
    signed: utf8(header + '.' + claims),
    signature: new Uint8Array(b64uDecode(sig)),
  }
}
