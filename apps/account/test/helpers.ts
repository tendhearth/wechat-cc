import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { expect, vi } from 'vitest'
import worker from '../src'
import { hash, parseJwt, signJwt } from '../src/crypto'
import type { AccountEnv } from '../src/env'
import { now } from '../src/http'

export const ORIGIN = 'https://account.test'
const RSA = 'RSASSA-PKCS1-v1_5'
export const rsaPair = () => crypto.subtle.generateKey({
  name: RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
}, true, ['sign', 'verify']) as Promise<CryptoKeyPair>

export async function rsaJwk(pair: CryptoKeyPair, kid = 'provider-key') {
  const key = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey
  return { ...key, kid, alg: 'RS256' }
}

export async function setupProviders() {
  const [google, apple, impostor, appleKey, first, next] = await Promise.all([
    rsaPair(), rsaPair(), rsaPair(),
    crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as Promise<CryptoKeyPair>,
    crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as Promise<CryptoKeyPair>,
    crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as Promise<CryptoKeyPair>,
  ])
  const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', appleKey.privateKey) as ArrayBuffer)
  const privatePem = '-----BEGIN PRIVATE KEY-----\n' + btoa(String.fromCharCode(...der)) + '\n-----END PRIVATE KEY-----'
  const keys = await Promise.all([first, next].map(async ({ privateKey }, i) => ({
    ...await crypto.subtle.exportKey('jwk', privateKey), kid: 'v' + (i + 1),
  })))
  const providerKeys = { google: [await rsaJwk(google)], apple: [await rsaJwk(apple)] }
  const config: AccountEnv = Object.assign({}, env, {
    ACCOUNT_ORIGIN: ORIGIN,
    JWT_ACTIVE_KID: 'v1',
    JWT_SIGNING_KEYS: JSON.stringify(keys),
    EMAIL_CODE_SECRET: 'workerd-test-pepper',
    TURNSTILE_SITE_KEY: 'turnstile-test-site-key',
    TURNSTILE_SECRET: 'turnstile-test-secret',
    GOOGLE_CLIENT_ID: 'google-client',
    GOOGLE_CLIENT_SECRET: 'google-test-secret',
    APPLE_CLIENT_ID: 'apple-web',
    APPLE_BUNDLE_ID: 'com.example.app',
    APPLE_TEAM_ID: 'apple-team',
    APPLE_KEY_ID: 'apple-key',
    APPLE_TOKEN_ENCRYPTION_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    APPLE_PRIVATE_KEY: privatePem,
    MAIL_FROM: 'account@example.test',
    MAIL_PROVIDERS: 'resend:10,ses:0',
    RESEND_API_KEY: 'resend-test',
    SES_ACCESS_KEY_ID: 'ses-test',
    SES_SECRET_ACCESS_KEY: 'ses-test-secret',
    SES_SESSION_TOKEN: 'ses-test-session',
  })
  return { google, apple, impostor, appleKey, config, providerKeys }
}

export type Providers = Awaited<ReturnType<typeof setupProviders>>
export type OAuth = 'google' | 'apple'
export interface TokenPair { access_token: string; refresh_token: string }
export interface Device { device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string; interval: number; expires_in: number }

export async function request(config: AccountEnv, path: string, init?: RequestInit) {
  const context = createExecutionContext()
  const response = await worker.fetch(new Request(config.ACCOUNT_ORIGIN + path, init), config, context)
  await waitOnExecutionContext(context)
  return response
}

export function post(config: AccountEnv, path: string, body: Record<string, unknown> = {}, headers?: HeadersInit) {
  const merged = new Headers(headers)
  merged.set('content-type', 'application/json')
  return request(config, path, { method: 'POST', body: JSON.stringify(body), headers: merged })
}

export function form(config: AccountEnv, path: string, body: Record<string, string>, browser?: string, origin = ORIGIN) {
  const headers = new Headers({ origin })
  if (browser) headers.set('cookie', browser)
  if (path === '/login/email') body = { 'cf-turnstile-response': 'fake-turnstile-token', ...body }
  return request(config, path, { method: 'POST', body: new URLSearchParams(body), headers })
}

export function browserCookie(response: Response, name = '__Host-account') {
  const result = response.headers.getSetCookie().find(value => value.startsWith(name + '='))
  expect(Boolean(result)).toBe(true)
  return result!.split(';')[0]!
}

export const bearer = (token: string) => ({ authorization: 'Bearer ' + token })

export async function identityToken(p: Providers, provider: OAuth, nonce: string, audience: string,
  overrides: Record<string, unknown> = {}, badSignature = false, kid = 'provider-key') {
  return signJwt({ alg: 'RS256', kid }, {
    sub: provider + '-subject',
    iss: provider === 'google' ? 'https://accounts.google.com' : 'https://appleid.apple.com',
    aud: audience, nonce, email: 'owner@example.test', email_verified: provider === 'apple' ? 'true' : true,
    iat: now(), exp: now() + 300, ...overrides,
  }, (badSignature || kid === 'rotated-key' ? p.impostor : p[provider]).privateKey, RSA)
}

export function fakeServices(p: Providers, config: AccountEnv) {
  const deliveries: { provider: 'resend' | 'ses'; to: string; text: string; html: string; subject: string }[] = []
  const status = { resend: 200, ses: 200 }
  let emptyResendError = false
  const mailResponses: Partial<Record<'resend' | 'ses', Response>> = {}
  let token = ''
  let challenge = ''
  const apple = {
    refreshToken: undefined as string | undefined,
    nativeIdentity: undefined as string | undefined,
    exchangeStatus: 200,
    revokeStatus: 200,
    revocations: [] as { client: string; token: string }[],
  }
  async function assertAppleSecret(secret: string, client: string) {
    const { header, claims, signed, signature } = parseJwt(secret)
    expect(header).toEqual({ alg: 'ES256', kid: config.APPLE_KEY_ID })
    expect(claims).toMatchObject({ iss: config.APPLE_TEAM_ID, sub: client, aud: 'https://appleid.apple.com' })
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, p.appleKey.publicKey, signature, signed)).toBe(true)
  }
  const exchanges: OAuth[] = []
  const jwks = {
    keys: { google: [...p.providerKeys.google], apple: [...p.providerKeys.apple] },
    status: 200, cacheControl: '', age: '', requests: [] as OAuth[], raw: undefined as string | undefined,
    beforeResponse: undefined as (() => Promise<void>) | undefined,
  }
  const sesRequests: { body: string; headers: Headers }[] = []
  const turnstile = {
    requests: [] as { method?: string; body: Record<string, string> }[],
    status: 200,
    result: { success: true, hostname: new URL(config.ACCOUNT_ORIGIN).hostname, action: 'login_email' },
  }
  const fetchFake = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    // 先让真运行时按同样的参数建一次请求:运行时不认的选项(2026-12-20 的 redirect: 'error')在这里就抛,
    // 不会因为 fetch 是假的而在测试里一路绿、到生产才挂。
    new Request(input, init)
    const url = String(input)
    if (url === config.TURNSTILE_VERIFY_URL) {
      turnstile.requests.push({ method: init?.method, body: Object.fromEntries(new URLSearchParams(String(init?.body))) })
      if (turnstile.status === 0) throw new Error('fake Siteverify network failure')
      return Response.json(turnstile.result, { status: turnstile.status })
    }
    if (url === config.GOOGLE_JWKS_URL || url === config.APPLE_JWKS_URL) {
      const provider = url === config.GOOGLE_JWKS_URL ? 'google' : 'apple'
      jwks.requests.push(provider)
      if (jwks.beforeResponse) await jwks.beforeResponse()
      if (jwks.status === 0) throw new Error('fake JWKS network failure')
      return new Response(jwks.raw ?? JSON.stringify({ keys: jwks.keys[provider] }), {
        status: jwks.status, headers: { 'cache-control': jwks.cacheControl, age: jwks.age },
      })
    }
    if (url === config.GOOGLE_TOKEN_URL || url === config.APPLE_TOKEN_URL) {
      const provider = url === config.GOOGLE_TOKEN_URL ? 'google' : 'apple'
      exchanges.push(provider)
      const form = new URLSearchParams(String(init?.body))
      const native = provider === 'apple' && form.get('client_id') === config.APPLE_BUNDLE_ID
      const client = provider === 'google' ? config.GOOGLE_CLIENT_ID : native ? config.APPLE_BUNDLE_ID : config.APPLE_CLIENT_ID
      expect(form.get('client_id')).toBe(client)
      expect(form.get('redirect_uri')).toBe(native ? null : ORIGIN + '/login/' + provider + '/callback')
      expect(form.get('grant_type')).toBe('authorization_code')
      if (provider === 'google') {
        expect(await hash(form.get('code_verifier')!)).toBe(challenge)
        expect(form.get('client_secret') === config.GOOGLE_CLIENT_SECRET).toBe(true)
        return Response.json({ id_token: token })
      }
      await assertAppleSecret(form.get('client_secret')!, client)
      if (native) expect(form.get('code')).toBe('native-authorization-code')
      return Response.json({ id_token: native ? apple.nativeIdentity : token, refresh_token: apple.refreshToken }, { status: apple.exchangeStatus })
    }
    if (url === config.APPLE_REVOKE_URL) {
      const form = new URLSearchParams(String(init?.body))
      const client = form.get('client_id')!
      expect([config.APPLE_BUNDLE_ID, config.APPLE_CLIENT_ID]).toContain(client)
      expect(form.get('token_type_hint')).toBe('refresh_token')
      await assertAppleSecret(form.get('client_secret')!, client)
      apple.revocations.push({ client, token: form.get('token')! })
      return new Response(null, { status: apple.revokeStatus })
    }
    if (url === config.RESEND_URL) {
      const { to, text, html, subject } = JSON.parse(String(init?.body))
      deliveries.push({ provider: 'resend', to: to[0], text, html, subject })
      if (mailResponses.resend) return mailResponses.resend
      if (status.resend === 0) throw new Error('fake network failure')
      if (status.resend >= 400 && status.resend < 500) {
        const name = status.resend === 429 ? 'rate_limit_exceeded' : 'validation_error'
        return Response.json({ statusCode: status.resend, name, message: 'fake rejection' }, { status: status.resend })
      }
      return new Response(status.resend >= 500 && !emptyResendError ? 'fake rejection' : null, { status: status.resend })
    }
    if (url === config.SES_URL) {
      const body = String(init?.body)
      const { Destination, Content } = JSON.parse(body)
      deliveries.push({ provider: 'ses', to: Destination.ToAddresses[0], text: Content.Simple.Body.Text.Data,
        html: Content.Simple.Body.Html.Data, subject: Content.Simple.Subject.Data })
      sesRequests.push({ body, headers: new Headers(init?.headers) })
      if (mailResponses.ses) return mailResponses.ses
      if (status.ses >= 400 && status.ses < 500) {
        const type = status.ses === 429 ? 'TooManyRequestsException' : 'BadRequestException'
        return Response.json({ message: 'fake rejection' }, { status: status.ses, headers: { 'x-amzn-errortype': type } })
      }
      return new Response(status.ses >= 500 ? 'fake rejection' : null, { status: status.ses })
    }
    throw new Error('unexpected outbound request in offline test')
  })
  return {
    deliveries, status, exchanges, sesRequests, fetchFake, jwks, turnstile, apple,
    emptyResendError() { emptyResendError = true },
    overrideMailResponse(provider: 'resend' | 'ses', response: Response) { mailResponses[provider] = response },
    oauthResponse(value: string, pkce: string) { token = value; challenge = pkce },
  }
}
