import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { b64uEncode, relayIdFromPub } from '@wechat-cc/protocol'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src'
import { hash, hex, parseJwt, randomToken, sha256, utf8 } from '../src/crypto'
import type { AccountEnv } from '../src/env'
import { now } from '../src/http'
import { accountFor } from '../src/accounts'
import { providerKey } from '../src/jwks'
import { sendMail } from '../src/mail'
import {
  bearer, browserCookie, fakeServices, form, identityToken, ORIGIN, post, request, rsaJwk, setupProviders,
} from './helpers'
import type { Device, OAuth, Providers, TokenPair } from './helpers'

let providers: Providers
let config: AccountEnv
let fake: ReturnType<typeof fakeServices>

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.MIGRATIONS)
  providers = await setupProviders()
})
beforeEach(async () => {
  config = { ...providers.config }
  await env.DB.batch(['accounts', 'email_codes', 'email_send_limits', 'oauth_requests', 'native_challenges', 'device_auth',
    'mail_usage', 'mail_reservations', 'mail_daily_usage', 'provider_jwks_refresh', 'provider_jwks_sets', 'deletion_receipts', 'apple_revocations'].map(table => env.DB.prepare('DELETE FROM ' + table)))
  fake = fakeServices(providers, config)
})
afterEach(() => vi.restoreAllMocks())

async function emailLogin(email = 'owner@example.test', next = '/') {
  const res = await form(config, '/login/email', { email, next })
  expect(res.status).toBe(200)
  const browser = browserCookie(res, '__Host-account-email')
  const text = fake.deliveries.at(-1)!.text
  const challenge = (await res.text()).match(/name="challenge" value="([^"]+)"/)![1]!
  return { browser, challenge, code: text.match(/\b\d{6}\b/)![0], link: text.match(/https:\/\/\S+/)![0] }
}

function redeemLink(link: string, browser?: string, origin?: string) {
  return form(config, '/login/email/link', { t: new URL(link).searchParams.get('t')! }, browser, origin)
}

async function emailSession(email = 'owner@example.test') {
  const { code, challenge } = await emailLogin(email)
  const res = await form(config, '/login/email/verify', { email, code, challenge })
  expect(res.status).toBe(303)
  return browserCookie(res)
}

async function webOAuth(provider: OAuth, overrides: Record<string, unknown> = {}, badSignature = false, kid = 'provider-key') {
  const start = await form(config, '/login/' + provider, { next: '/activate' })
  expect(start.status).toBe(303)
  const auth = new URL(start.headers.get('location')!)
  const nonce = auth.searchParams.get('nonce')!
  const state = auth.searchParams.get('state')!
  const client = provider === 'google' ? config.GOOGLE_CLIENT_ID : config.APPLE_CLIENT_ID
  const cookie = browserCookie(start, '__Host-account-' + provider)
  fake.oauthResponse(await identityToken(providers, provider, nonce, client, overrides, badSignature, kid),
    auth.searchParams.get('code_challenge') ?? '')
  const path = '/login/' + provider + '/callback'
  if (provider === 'google') {
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256')
    return request(config, path + '?code=fake-auth-code&state=' + state, { headers: { cookie } })
  }
  expect(auth.searchParams.get('response_mode')).toBe('form_post')
  return form(config, path, { code: 'fake-auth-code', state }, cookie, 'https://apple.test')
}

async function native(overrides: Record<string, unknown> = {}, badSignature = false) {
  const { nonce } = await (await post(config, '/v1/auth/apple/native/challenge')).json<{ nonce: string }>()
  const identity = await identityToken(providers, 'apple', nonce, config.APPLE_BUNDLE_ID, overrides, badSignature)
  const body = { nonce, identityToken: identity }
  return { response: await post(config, '/v1/auth/apple/native', body), body }
}

async function nativeSession(subject = 'native-subject', email = 'owner@example.test') {
  const { response } = await native({ sub: subject, email })
  expect(response.status).toBe(200)
  return response.json<TokenPair>()
}

interface DeleteGrant { account_id: string; deletion_token: string; expires_in: number }
const nativeDeletePath = '/v1/auth/apple/native/delete'

async function nativeDeleteProof(headers: HeadersInit, subject = 'native-subject', code?: string) {
  const challenge = await post(config, nativeDeletePath + '/challenge', {}, headers)
  expect(challenge.status).toBe(200)
  const { nonce } = await challenge.json<{ nonce: string }>()
  return {
    nonce, identityToken: await identityToken(providers, 'apple', nonce, config.APPLE_BUNDLE_ID, { sub: subject }),
    authorizationCode: code,
  }
}

async function deleteGrant(headers: HeadersInit, subject = 'native-subject') {
  const response = await post(config, nativeDeletePath, await nativeDeleteProof(headers, subject), headers)
  expect(response.status).toBe(200)
  return response.json<DeleteGrant>()
}

function removeAccount(settings: AccountEnv, headers: HeadersInit, grant?: DeleteGrant) {
  const merged = new Headers(headers)
  if (grant) merged.set('content-type', 'application/json')
  return request(settings, '/v1/me', {
    method: 'DELETE', headers: merged, ...(grant ? { body: JSON.stringify({ deletion_token: grant.deletion_token }) } : {}),
  })
}

async function me(headers: HeadersInit) {
  const response = await request(config, '/v1/me', { headers })
  expect(response.status).toBe(200)
  return response.json<{ id: string; email: string }>()
}

describe('邮箱登录', () => {
  it('提供中英文登录页和无缓存、防嵌套的响应', async () => {
    const en = await SELF.fetch(ORIGIN + '/login', { headers: { 'accept-language': 'zh;q=0.2,en-US;q=0.9' } })
    expect(await en.text()).toContain('Sign in with Google')
    expect(en.headers.get('cache-control')).toBe('no-store')
    expect(en.headers.get('referrer-policy')).toBe('strict-origin')
    expect(en.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    const zh = await SELF.fetch(ORIGIN + '/login')
    expect(await zh.text()).toContain('用 Apple 登录')
  })

  it('发送纯文本及 HTML，另一浏览器可输入验证码，且数据库只留哈希', async () => {
    const email = 'owner@example.test'
    const { code, link, challenge } = await emailLogin(email)
    const delivery = fake.deliveries[0]!
    expect(delivery.to).toBe(email)
    expect(delivery.html).toContain(code)
    expect(delivery.subject).toContain('登录')
    const row = await env.DB.prepare('SELECT code_hash, link_hash FROM email_codes').first<{ code_hash: string; link_hash: string }>()
    expect(row?.code_hash).toMatch(/^[\w-]{43}$/)
    expect(row?.code_hash).not.toBe(await hash(code))
    expect(row?.link_hash).toBe(await hash(new URL(link).searchParams.get('t')!))
    const res = await form(config, '/login/email/verify', { email, code, challenge })
    expect(res.status).toBe(303)
    expect(res.headers.getSetCookie()[0]).toContain('HttpOnly; Secure; SameSite=Lax')
    expect((await me({ cookie: browserCookie(res) })).email).toBe(email)
    expect((await form(config, '/login/email/verify', { email, code, challenge })).status).toBe(401)
  })

  it('发第二封后，首次提交的表单仍能验证第一封', async () => {
    const email = 'owner@example.test'
    const first = await form(config, '/login/email', { email })
    const firstCode = fake.deliveries[0]!.text.match(/\b\d{6}\b/)![0]
    const challenge = (await first.text()).match(/name="challenge" value="([^"]+)"/)![1]!
    await emailLogin(email)
    expect((await form(config, '/login/email/verify', { email, code: firstCode, challenge })).status).toBe(303)
  })

  it('必须提交挑战 ID，缺失或无效时不占用任何猜测', async () => {
    const email = 'owner@example.test'
    const { code, challenge } = await emailLogin(email)
    expect((await form(config, '/login/email/verify', { email, code })).status).toBe(401)
    expect((await form(config, '/login/email/verify', { email, code, challenge: randomToken() })).status).toBe(401)
    expect(await env.DB.prepare('SELECT attempts FROM email_codes').first('attempts')).toBe(0)
    expect((await form(config, '/login/email/verify', { email, code, challenge })).status).toBe(303)
  })

  it('并发猜测先占位且最多比较五次，短码耗尽后链接仍有效', async () => {
    const email = 'owner@example.test'
    const { code, challenge, browser, link } = await emailLogin(email)
    const wrong = code === '000000' ? '000001' : '000000'
    const compare = vi.spyOn(crypto.subtle, 'timingSafeEqual')
    const wrongAttempts = await Promise.all(Array.from({ length: 8 }, () =>
      form(config, '/login/email/verify', { email, challenge, code: wrong })))
    expect(wrongAttempts.map(res => res.status)).toEqual(Array(8).fill(401))
    expect(compare).toHaveBeenCalledTimes(5)
    expect((await form(config, '/login/email/verify', { email, code, challenge })).status).toBe(401)
    expect(compare).toHaveBeenCalledTimes(5)
    expect(await env.DB.prepare('SELECT attempts FROM email_codes').first('attempts')).toBe(5)
    expect((await redeemLink(link, browser)).status).toBe(303)
  })

  it('HMAC 密钥缺失或签名失败时不占最后一次短码尝试，恢复后可兑换', async () => {
    const email = 'owner@example.test'
    const { challenge, code } = await emailLogin(email)
    await env.DB.prepare('UPDATE email_codes SET attempts = 4 WHERE id = ?').bind(challenge).run()
    const verify = (settings = config) => form(settings, '/login/email/verify', { email, challenge, code })
    expect((await verify({ ...config, EMAIL_CODE_SECRET: '' })).status).toBe(500)
    vi.spyOn(crypto.subtle, 'sign').mockRejectedValueOnce(new Error('fake HMAC failure'))
    expect((await verify()).status).toBe(500)
    expect(await env.DB.prepare('SELECT attempts FROM email_codes WHERE id = ?').bind(challenge).first('attempts')).toBe(4)
    expect((await verify()).status).toBe(303)
    expect(await env.DB.prepare('SELECT attempts FROM email_codes WHERE id = ?').bind(challenge).first('attempts')).toBe(5)
  })

  it('验证码和链接满十分钟失效', async () => {
    const email = 'other@example.test'
    const sent = await emailLogin(email)
    await env.DB.prepare('UPDATE email_codes SET expires_at = ? WHERE email = ?').bind(now(), email).run()
    expect((await form(config, '/login/email/verify', { email, code: sent.code, challenge: sent.challenge })).status).toBe(401)
    expect((await request(config, sent.link.slice(ORIGIN.length), { headers: { cookie: sent.browser } })).status).toBe(401)
    expect((await redeemLink(sent.link, sent.browser)).status).toBe(401)
  })

  it('同一邮箱和浏览器每小时五封，跨浏览器同邮箱合计十五封，并发也受限', async () => {
    const email = 'Owner@example.test'
    const { browser } = await emailLogin(email)
    const same = await Promise.all(Array.from({ length: 5 }, () => form(config, '/login/email', { email }, browser)))
    expect(same.map(res => res.status).sort()).toEqual([200, 200, 200, 200, 429])
    expect(same.find(res => res.status === 429)?.headers.get('retry-after')).toBe('3600')
    const other = await Promise.all(Array.from({ length: 11 }, () => form(config, '/login/email', { email })))
    expect(other.filter(res => res.status === 200)).toHaveLength(10)
    expect(other.filter(res => res.status === 429)).toHaveLength(1)
    expect(fake.deliveries).toHaveLength(15)
  })

  it('明确未发出不占小时限额，发满一小时后释放并清理限流记录', async () => {
    const email = 'owner@example.test'
    const start = Date.now()
    vi.setSystemTime(start)
    try {
      const { browser } = await emailLogin(email)
      const send = (settings = config) => form(settings, '/login/email', { email }, browser)
      expect((await send({ ...config, MAIL_PROVIDERS: '' })).status).toBe(503)
      for (let i = 1; i < 5; i++) expect((await send()).status).toBe(200)
      vi.setSystemTime(start + 3_599_000)
      await worker.scheduled({} as ScheduledController, config)
      expect((await send()).status).toBe(429)
      vi.setSystemTime(start + 3_600_000)
      expect((await send()).status).toBe(200)
      await worker.scheduled({} as ScheduledController, config)
      expect(await env.DB.prepare('SELECT count(*) AS n FROM email_send_limits').first('n')).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('链接 GET 可预取，只有原浏览器发起的同源 POST 能兑换一次', async () => {
    const email = 'owner@example.test'
    const { browser, code, challenge, link } = await emailLogin(email, '/activate')
    const path = link.slice(ORIGIN.length)
    expect((await request(config, path)).status).toBe(401)
    expect((await request(config, path, { headers: { cookie: '__Host-account-email=' + randomToken() } })).status).toBe(401)
    const page = await request(config, path, { headers: { cookie: browser } })
    expect(page.status).toBe(200)
    expect(page.headers.get('referrer-policy')).toBe('strict-origin')
    expect(page.headers.getSetCookie()).toHaveLength(0)
    expect(await page.text()).toContain('<form method="post" action="/login/email/link">')
    expect((await request(config, path, { headers: { cookie: browser } })).status).toBe(200)
    expect((await redeemLink(link, browser, 'https://other.test')).status).toBe(403)
    expect((await redeemLink(link, undefined)).status).toBe(401)
    const data = new URLSearchParams({ t: new URL(link).searchParams.get('t')! })
    expect((await request(config, '/login/email/link', {
      method: 'POST', body: data, headers: { cookie: browser, origin: 'null', 'sec-fetch-site': 'cross-site' },
    })).status).toBe(403)
    for (const referer of [undefined, 'https://other.test/', 'invalid']) {
      const headers = new Headers({ cookie: browser, origin: 'null', 'sec-fetch-site': 'same-origin' })
      if (referer) headers.set('referer', referer)
      expect((await request(config, '/login/email/link', { method: 'POST', body: data, headers })).status).toBe(403)
    }
    expect((await request(config, '/login/email/link', {
      method: 'POST', body: data, headers: { cookie: browser, origin: 'https://other.test', referer: ORIGIN + '/' },
    })).status).toBe(403)
    const res = await request(config, '/login/email/link', {
      method: 'POST', body: data, headers: { cookie: browser, origin: 'null', referer: ORIGIN + '/' },
    })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/activate')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect((await form(config, '/login/email/verify', { email, code, challenge })).status).toBe(401)
    expect((await redeemLink(link, browser)).status).toBe(401)
    expect((await request(config, path, { headers: { cookie: browser } })).status).toBe(401)
  })

  it('短码和链接并发兑换只成功一次', async () => {
    const email = 'owner@example.test'
    const { browser, code, challenge, link } = await emailLogin(email)
    const responses = await Promise.all([
      form(config, '/login/email/verify', { email, code, challenge }), redeemLink(link, browser),
    ])
    expect(responses.map(res => res.status).sort()).toEqual([303, 401])
  })

  it('限制同一 IP 的登录请求，并在用量前拦截跨站表单', async () => {
    // 本地限流按墙上时钟每 10 秒换一个窗口;跨过整点,第四次就又放行了。剩得不多就等下一个。
    const left = 10_000 - Date.now() % 10_000
    if (left < 3_000) await new Promise(resolve => setTimeout(resolve, left + 50))
    for (const expected of [200, 200, 200, 429]) {
      const res = await SELF.fetch(ORIGIN + '/login', { headers: { 'cf-connecting-ip': '192.0.2.10' } })
      expect(res.status).toBe(expected)
    }
    const email = 'owner@example.test'
    expect((await form(config, '/login/email', { email }, undefined, 'https://other.test')).status).toBe(403)
    expect((await post(config, '/login/email', { email })).status).toBe(403)
    expect(fake.deliveries).toHaveLength(0)
  })
})

describe('发码人机验证', () => {
  const ip = '192.0.2.41'
  const email = 'owner@example.test'
  const next = '/activate?code=ABCD-EFGH'
  const token = 'widget-generated-token'
  const script = 'https://challenges.cloudflare.com/turnstile/v0/api.js'
  const send = (settings: AccountEnv, response?: string, language = 'zh') => {
    const body = new URLSearchParams({ email, next })
    if (response !== undefined) body.set('cf-turnstile-response', response)
    return request(settings, '/login/email', {
      method: 'POST', body,
      headers: { origin: settings.ACCOUNT_ORIGIN, 'cf-connecting-ip': ip, 'accept-language': language },
    })
  }
  const limit = vi.fn(async (_options: { key: string }) => ({ success: true }))

  beforeEach(() => {
    limit.mockClear()
    config.IP_LIMIT = { limit }
  })

  async function expectUntouched() {
    expect(limit).not.toHaveBeenCalled()
    expect(fake.deliveries).toHaveLength(0)
    for (const table of ['email_codes', 'mail_usage', 'mail_daily_usage', 'mail_reservations']) {
      expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM ' + table).first('count')).toBe(0)
    }
  }

  it('登录页只允许 Turnstile 脚本，验证成功后才限流并发码，重发可取得新令牌', async () => {
    const page = await request(config, '/login', { headers: { 'accept-language': 'en' } })
    const html = await page.text()
    expect(html.match(/<script\b[^>]*>/g)).toEqual([`<script src="${script}" async defer>`])
    expect(html.match(/<form[^>]*action="\/login\/email">[\s\S]*?<\/form>/)?.[0])
      .toContain('class="cf-turnstile" data-sitekey="turnstile-test-site-key" data-action="login_email" data-language="en"')
    expect(page.headers.get('content-security-policy')?.split('; ').slice(-3)).toEqual([
      'script-src https://challenges.cloudflare.com', 'frame-src https://challenges.cloudflare.com', 'connect-src https://challenges.cloudflare.com',
    ])
    const response = await send(config, token)
    expect(response.status).toBe(200)
    expect(fake.turnstile.requests).toEqual([{
      method: 'POST', body: { secret: 'turnstile-test-secret', response: token, remoteip: ip },
    }])
    expect(fake.fetchFake.mock.invocationCallOrder[0]).toBeLessThan(limit.mock.invocationCallOrder[0]!)
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: ip })
    expect(fake.deliveries).toHaveLength(1)
    const sent = await response.text()
    expect(sent.match(/<form[^>]*action="\/login\/email">[\s\S]*?<\/form>/)?.[0]).toContain('class="cf-turnstile"')
    expect(sent.match(/<form[^>]*action="\/login\/email\/verify">[\s\S]*?<\/form>/)?.[0]).not.toContain('class="cf-turnstile"')
    const challenge = sent.match(/name="challenge" value="([^"]+)"/)![1]!
    const code = fake.deliveries[0]!.text.match(/\b\d{6}\b/)![0]
    const redeemed = await form(config, '/login/email/verify', { email, next, challenge, code })
    expect(redeemed.status).toBe(303)
    expect(redeemed.headers.get('content-security-policy')).not.toContain('challenges.cloudflare.com')
    expect(fake.turnstile.requests).toHaveLength(1)
  })

  it.each(['缺 token', 'success 为 false', 'hostname 不符', 'action 不符', 'HTTP 503', '网络错'])(
    '%s 时重显登录页，发信额度、验证码和限流计数不变', async reason => {
      if (reason === 'success 为 false') fake.turnstile.result.success = false
      if (reason === 'hostname 不符') fake.turnstile.result.hostname = 'wrong.test'
      if (reason === 'action 不符') fake.turnstile.result.action = 'another_action'
      if (reason === 'HTTP 503') fake.turnstile.status = 503
      if (reason === '网络错') fake.turnstile.status = 0
      const unavailable = reason === 'HTTP 503' || reason === '网络错'
      const response = await send(config, reason === '缺 token' ? undefined : token)
      expect(response.status).toBe(unavailable ? 503 : 400)
      const html = await response.text()
      expect(html).toContain('请先完成人机验证')
      if (unavailable) expect(html).toContain('过一会儿再试')
      expect(html).toContain(`value="${email}"`)
      expect(html).toContain(`name="next" value="${next}"`)
      expect(html).toContain('class="cf-turnstile"')
      expect(fake.turnstile.requests).toHaveLength(reason === '缺 token' ? 0 : 1)
      await expectUntouched()
    },
  )

  it.each([
    ['https://account-staging.tendhearth.com', undefined, 'secret'],
    ['https://account.tendhearth.com', 'site-key', undefined],
    ['https://account.tendhearth.com', 'TODO-turnstile-site-key', 'secret'],
  ])('%s 配置不全时返回邮件暂不可用页，即使误配了关闭开关', async (origin, key, secret) => {
    const response = await send({
      ...config, ACCOUNT_ORIGIN: origin, TURNSTILE_SITE_KEY: key, TURNSTILE_SECRET: secret, TURNSTILE_DISABLED: 'true',
    }, token, 'en')
    expect(response.status).toBe(503)
    expect(await response.text()).toContain('Email is temporarily unavailable. Please try again later.')
    expect(fake.fetchFake).not.toHaveBeenCalled()
    await expectUntouched()
  })

  it('本地 dev 可关闭验证，无需小部件或 Siteverify', async () => {
    const settings = {
      ...config, ACCOUNT_ORIGIN: 'http://localhost:8787', TURNSTILE_SITE_KEY: undefined,
      TURNSTILE_SECRET: undefined, TURNSTILE_DISABLED: 'true',
    }
    const response = await send(settings)
    expect(response.status).toBe(200)
    expect(await response.text()).not.toContain(script)
    expect(fake.turnstile.requests).toHaveLength(0)
    expect(fake.deliveries).toHaveLength(1)
  })
})

describe('Google 和 Apple', () => {
  it.each(['google', 'apple'] as const)('%s 网页登录、回跳及会话', async provider => {
    const res = await webOAuth(provider)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/activate')
    expect(fake.exchanges).toEqual([provider])
    expect((await me({ cookie: browserCookie(res) })).email).toBe('owner@example.test')
  })

  const badClaims = [
    ['签名', {}, true], ['aud', { aud: 'other-audience' }, false], ['过期', { exp: 1 }, false],
    ['nonce', { nonce: 'invalid-nonce' }, false], ['邮箱未验证', { email_verified: false }, false],
    ['iss', { iss: 'https://wrong.test' }, false],
    ['缺少 iat', { iat: undefined }, false], ['字符串 iat', { iat: '1' }, false],
    ['非有限 iat', { iat: null }, false], ['未来 iat', { iat: now() + 120 }, false],
    ['iat 晚于 exp', { iat: now() + 50, exp: now() + 30 }, false],
  ] as const
  for (const provider of ['google', 'apple', 'native'] as const) {
    it.each(badClaims)(provider + ' 拒绝错误的%s', async (_name, claims, signature) => {
      const res = provider === 'native' ? (await native(claims, signature)).response : await webOAuth(provider, claims, signature)
      expect(res.status).toBe(401)
      expect(await env.DB.prepare('SELECT count(*) AS count FROM accounts').first('count')).toBe(0)
    })
  }

  it('原生 Apple 换令牌，nonce 只能使用一次', async () => {
    const { response, body } = await native()
    expect(response.status).toBe(200)
    const tokens = await response.json<TokenPair>()
    expect((await me(bearer(tokens.access_token))).email).toBe('owner@example.test')
    expect((await post(config, '/v1/auth/apple/native', body)).status).toBe(401)
  })

  it('拒绝无 Cookie、外部 Origin 和重复使用的 OAuth state', async () => {
    const start = await form(config, '/login/apple', {})
    const cookie = browserCookie(start, '__Host-account-apple')
    const auth = new URL(start.headers.get('location')!)
    const path = '/login/apple/callback'
    const body = { state: auth.searchParams.get('state')!, code: 'fake-code' }
    expect((await form(config, path, body, undefined, 'https://apple.test')).status).toBe(401)
    expect((await form(config, path, body, cookie, 'https://attacker.test')).status).toBe(403)
    fake.oauthResponse(await identityToken(providers, 'apple', auth.searchParams.get('nonce')!, config.APPLE_CLIENT_ID), '')
    expect((await form(config, path, body, cookie, 'https://apple.test')).status).toBe(303)
    expect((await form(config, path, body, cookie, 'https://apple.test')).status).toBe(401)
    expect(fake.exchanges).toEqual(['apple'])
  })

  it('合并三种方式的同一 Workspace 邮箱，Apple 私密转发地址按 subject 隔离', async () => {
    const cookie = await emailSession()
    const owner = await me({ cookie })
    for (const provider of ['google', 'apple'] as const) {
      const res = await webOAuth(provider, { email: 'OWNER@example.test', hd: 'example.test' })
      expect((await me({ cookie: browserCookie(res) })).id).toBe(owner.id)
    }
    const email = 'private@privaterelay.appleid.com'
    const privateOne = await nativeSession('apple-private-one', email)
    const privateTwo = await nativeSession('apple-private-two', email)
    const google = await webOAuth('google', { sub: 'google-private', email })
    const ids = [await me(bearer(privateOne.access_token)), await me(bearer(privateTwo.access_token)),
      await me({ cookie: browserCookie(google) })].map(account => account.id)
    expect(new Set(ids).size).toBe(3)
    expect(await env.DB.prepare('SELECT count(*) AS count FROM accounts').first('count')).toBe(4)
  })
  it.each(['gmail.com', 'googlemail.com'])('Google 权威邮箱 %s 可以按邮箱合并', async domain => {
    const email = 'owner@' + domain
    const google = await webOAuth('google', { email })
    expect((await me({ cookie: browserCookie(google) })).id).toBe((await me({ cookie: await emailSession(email) })).id)
  })

  it.each(['邮箱码先登录', 'Google 先登录'] as const)('Google 第三方邮箱保持独立（%s）', async order => {
    const email = 'owner@example.test'
    const googleLogin = async () => browserCookie(await webOAuth('google', {
      email, ...(order === 'Google 先登录' ? { hd: 'unrelated.test' } : {}),
    }))
    const cookies = order === '邮箱码先登录'
      ? [await emailSession(email), await googleLogin()] : [await googleLogin(), await emailSession(email)]
    const accounts = await Promise.all(cookies.map(cookie => me({ cookie })))
    expect(accounts[0]!.id).not.toBe(accounts[1]!.id)
    expect(await env.DB.prepare("SELECT merge_email FROM accounts JOIN identities ON account_id = id WHERE provider = 'google'")
      .first('merge_email')).toBeNull()
    expect((await me({ cookie: await googleLogin() })).id).toBe(accounts[order === 'Google 先登录' ? 0 : 1]!.id)
  })

  it.each(['google', 'apple', 'native'] as const)('%s 拒绝可隐式转换成合法字符串的 iss', async provider => {
    const iss = [provider === 'google' ? 'https://accounts.google.com' : 'https://appleid.apple.com']
    const res = provider === 'native' ? (await native({ iss })).response : await webOAuth(provider, { iss })
    expect(res.status).toBe(401)
  })

  it('JWKS 缓存按提供方隔离；新 kid 刷新一次，交叠期旧钥可用，找不到仍拒绝', async () => {
    config.GOOGLE_JWKS_URL += '?case=rotation'
    config.APPLE_JWKS_URL += '?case=rotation'
    fake.jwks.cacheControl = 'public, max-age=600'
    expect((await webOAuth('google')).status).toBe(303)
    expect((await webOAuth('google')).status).toBe(303)
    expect((await native()).response.status).toBe(200)
    expect(fake.jwks.requests).toEqual(['google', 'apple'])
    expect(providers.providerKeys.google[0]!.kid).toBe(providers.providerKeys.apple[0]!.kid)
    expect(providers.providerKeys.google[0]!.n).not.toBe(providers.providerKeys.apple[0]!.n)
    fake.jwks.keys.google.push(await rsaJwk(providers.impostor, 'rotated-key'))
    expect((await webOAuth('google', {}, false, 'rotated-key')).status).toBe(303)
    expect((await webOAuth('google')).status).toBe(303)
    expect((await webOAuth('google', {}, false, 'unknown-key')).status).toBe(401)
    expect(fake.jwks.requests).toEqual(['google', 'apple', 'google'])
    // Simulate the shared claim expiring and advance the isolate clock past its local claim.
    await env.DB.prepare('UPDATE provider_jwks_refresh SET refresh_after = unixepoch()').run()
    vi.setSystemTime(Date.now() + 60_000)
    try {
      expect((await webOAuth('google', {}, false, 'another-unknown')).status).toBe(401)
      expect(fake.jwks.requests).toEqual(['google', 'apple', 'google', 'google'])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['empty', 'duplicate', 'invalid-rsa', 'oversized'])('JWKS 拒收坏响应 %s，旧集合仍能验签', async kind => {
    config.APPLE_JWKS_URL += '?case=' + kind
    fake.jwks.cacheControl = 'max-age=600'
    expect((await native()).response.status).toBe(200)
    const key = providers.providerKeys.apple[0]!
    const keys = { empty: [], duplicate: [key, key], 'invalid-rsa': [{ ...key, n: 'AQAB' }], oversized: [key] }
    fake.jwks.raw = JSON.stringify({ keys: keys[kind as keyof typeof keys] }) + (kind === 'oversized' ? ' '.repeat(65_537) : '')
    expect((await webOAuth('apple', {}, false, 'unknown-key')).status).toBe(503)
    expect((await native()).response.status).toBe(200)
    expect((await webOAuth('apple', {}, false, 'another-unknown')).status).toBe(401)
    expect(fake.jwks.requests).toEqual(['apple', 'apple'])
    const cache = await caches.open('account-provider-jwks-v1')
    const cached = await (await cache.match(sharedAppleCacheKey()))?.json<{ keys: JsonWebKey[] }>()
    expect(cached?.keys).toHaveLength(1)
    expect(cached?.keys[0]?.n).toBe(key.n)
  })

  it('并发首次验证合并同一提供方的 JWKS 请求', async () => {
    config.APPLE_JWKS_URL += '?case=coalesce'
    fake.jwks.cacheControl = 'max-age=600'
    const results = await Promise.all([native(), native()])
    expect(results.map(({ response }) => response.status)).toEqual([200, 200])
    expect(fake.jwks.requests).toEqual(['apple'])
  })

  function sharedAppleCacheKey() {
    const cacheKey = new URL('/.well-known/internal/oauth-jwks/apple', ORIGIN)
    cacheKey.searchParams.set('source', config.APPLE_JWKS_URL)
    return cacheKey.toString()
  }

  it('JWKS 初次读取可命中 Cache API，不必请求故障的上游', async () => {
    config.APPLE_JWKS_URL += '?case=shared-cache'
    fake.jwks.status = 503
    const key = sharedAppleCacheKey()
    const shared = { version: 1, key, keys: providers.providerKeys.apple, fetchedAt: Date.now(), expiresAt: now() + 600 }
    const cache = await caches.open('account-provider-jwks-v1')
    await cache.put(key, Response.json(shared, { headers: { 'cache-control': 'max-age=600' } }))
    expect((await native()).response.status).toBe(200)
    expect(fake.jwks.requests).toHaveLength(0)
  })

  it('JWKS 看到另一执行实例的刷新占位时不再为未知 kid 出站', async () => {
    config.APPLE_JWKS_URL += '?case=shared-refresh'
    const key = sharedAppleCacheKey()
    const cache = await caches.open('account-provider-jwks-v1')
    const shared = { version: 1, key, keys: providers.providerKeys.apple, fetchedAt: Date.now(), expiresAt: now() + 600 }
    await cache.put(key, Response.json(shared, { headers: { 'cache-control': 'max-age=600' } }))
    await env.DB.prepare('INSERT INTO provider_jwks_refresh(cache_key, refresh_after) VALUES (?, unixepoch() + 60)').bind(key).run()
    expect((await webOAuth('apple', {}, false, 'unknown-key')).status).toBe(401)
    expect((await native()).response.status).toBe(200)
    expect(fake.jwks.requests).toHaveLength(0)
  })

  it.each(['旧钥', '新钥'])('短 TTL 到期后绕过提前刷新失败，先用%s登录，持旧缓存的另一实例能验轮换新钥', async first => {
    config.APPLE_JWKS_URL += '?case=short-ttl-rotation-' + encodeURIComponent(first)
    fake.jwks.cacheControl = 'max-age=2'
    const start = Date.now()
    vi.setSystemTime(start)
    try {
      expect((await native()).response.status).toBe(200)
      const cache = await caches.open('account-provider-jwks-v1')
      const key = sharedAppleCacheKey()
      const old = (await cache.match(key))!
      vi.resetModules()
      const { providerKey: otherInstance } = await import('../src/jwks')
      expect(await otherInstance(config, 'apple', 'provider-key')).toMatchObject({ kid: 'provider-key' })

      fake.jwks.status = 503
      expect((await webOAuth('apple', {}, false, 'unknown-key')).status).toBe(503)
      expect((await webOAuth('apple', {}, false, 'another-unknown')).status).toBe(401)
      expect((await native()).response.status).toBe(200)
      expect(fake.jwks.requests).toEqual(['apple', 'apple'])

      vi.setSystemTime(start + 3_000)
      fake.jwks.status = 200
      fake.jwks.cacheControl = 'max-age=600'
      const rotated = await rsaJwk(providers.impostor, 'rotated-key')
      fake.jwks.keys.apple = [...providers.providerKeys.apple, rotated]
      if (first === '旧钥') {
        expect((await native()).response.status).toBe(200)
      } else {
        expect((await webOAuth('apple', {}, false, 'rotated-key')).status).toBe(303)
      }
      // This edge's Cache API still has the old response. It can read the published D1 snapshot.
      await cache.put(key, old)
      expect(await otherInstance(config, 'apple', 'rotated-key')).toMatchObject({ n: rotated.n })
      expect(fake.jwks.requests).toEqual(['apple', 'apple', 'apple'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('另一实例提前刷新完成后，仍新鲜的旧命名缓存和占位不挡新钥', async () => {
    config.APPLE_JWKS_URL += '?case=fresh-stale-edge'
    fake.jwks.cacheControl = 'max-age=600'
    expect((await native()).response.status).toBe(200)
    const cache = await caches.open('account-provider-jwks-v1')
    const key = sharedAppleCacheKey()
    const old = (await cache.match(key))!
    vi.resetModules()
    const { providerKey: otherInstance } = await import('../src/jwks')
    expect(await otherInstance(config, 'apple', 'provider-key')).toMatchObject({ kid: 'provider-key' })
    const rotated = await rsaJwk(providers.impostor, 'rotated-key')
    fake.jwks.keys.apple.push(rotated)
    expect((await webOAuth('apple', {}, false, 'rotated-key')).status).toBe(303)
    await cache.put(key, old)
    expect(await otherInstance(config, 'apple', 'rotated-key')).toMatchObject({ n: rotated.n })
    expect(fake.jwks.requests).toEqual(['apple', 'apple'])
  })

  it('短 TTL 提前刷新失败后，上游全量换钥，新钥在到期重取后登录', async () => {
    config.APPLE_JWKS_URL += '?case=failed-early-full-rotation'
    fake.jwks.cacheControl = 'max-age=2'
    const start = Date.now()
    vi.setSystemTime(start)
    try {
      expect((await native()).response.status).toBe(200)
      fake.jwks.status = 503
      expect((await webOAuth('apple', {}, false, 'rotated-key')).status).toBe(503)
      expect(fake.jwks.requests).toEqual(['apple', 'apple'])

      vi.setSystemTime(start + 3_000)
      fake.jwks.status = 200
      fake.jwks.cacheControl = 'max-age=600'
      fake.jwks.keys.apple = [await rsaJwk(providers.impostor, 'rotated-key')]
      expect((await webOAuth('apple', {}, false, 'rotated-key')).status).toBe(303)
      expect(fake.jwks.requests).toEqual(['apple', 'apple', 'apple'])
      const payload = await env.DB.prepare('SELECT payload FROM provider_jwks_sets WHERE cache_key = ?')
        .bind(sharedAppleCacheKey()).first<string>('payload')
      const snapshot = JSON.parse(payload!) as { keys: { kid: string }[] }
      expect(snapshot.keys.map(({ kid }) => kid)).toEqual(['rotated-key'])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['旧提前响应', '接管后出现的共享集合'])('到期取钥占位已拿到，%s 不能使新钥登录被限额挡住', async outcome => {
    config.APPLE_JWKS_URL += '?case=early-before-reread-' + encodeURIComponent(outcome)
    fake.jwks.cacheControl = 'max-age=2'
    const start = Date.now()
    vi.setSystemTime(start)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let early: ReturnType<typeof providerKey> | undefined
    try {
      expect((await native()).response.status).toBe(200)
      const key = sharedAppleCacheKey()
      const oldPayload = await config.DB.prepare('SELECT payload FROM provider_jwks_sets WHERE cache_key = ?')
        .bind(key).first<string>('payload')
      if (outcome === '旧提前响应') {
        fake.fetchFake.mockImplementationOnce(async () => {
          fake.jwks.requests.push('apple')
          started.resolve()
          await release.promise
          return Response.json({ keys: providers.providerKeys.apple }, { headers: { 'cache-control': 'max-age=600' } })
        })
        early = providerKey(config, 'apple', 'rotated-key')
        await started.promise
      }

      vi.setSystemTime(start + 3_000)
      fake.jwks.keys.apple = [await rsaJwk(providers.impostor, 'rotated-key')]
      fake.jwks.cacheControl = 'max-age=600'
      const prepare = config.DB.prepare.bind(config.DB)
      let intercepted = false
      const beforeReread = Promise.withResolvers<void>()
      const allowReread = Promise.withResolvers<void>()
      vi.spyOn(config.DB, 'prepare').mockImplementation(sql => {
        const statement = prepare(sql)
        if (intercepted || !sql.includes('RETURNING refresh_after, owner')) return statement
        intercepted = true
        const bind = statement.bind.bind(statement)
        vi.spyOn(statement, 'bind').mockImplementation((...args: unknown[]) => {
          const bound = bind(...args)
          const first = bound.first.bind(bound)
          vi.spyOn(bound, 'first').mockImplementation(async (column?: string) => {
            const result = column === undefined ? await first() : await first(column)
            beforeReread.resolve()
            await allowReread.promise
            return result
          })
          return bound
        })
        return statement
      })
      const login = webOAuth('apple', {}, false, 'rotated-key')
      await beforeReread.promise
      try {
        expect(await prepare('SELECT owner FROM provider_jwks_refresh WHERE cache_key = ?')
          .bind('fetch:' + key).first('owner')).toEqual(expect.any(String))
        if (early) {
          release.resolve()
          // Wait for the old response to attempt publication while the normal owner is paused.
          await vi.waitFor(async () => {
            expect(await prepare('SELECT owner FROM provider_jwks_refresh WHERE cache_key = ?')
              .bind('early-fetch:' + key).first('owner')).toBeNull()
          })
          expect.soft(await prepare('SELECT payload FROM provider_jwks_sets WHERE cache_key = ?')
            .bind(key).first('payload')).toBe(oldPayload)
          expect.soft(await prepare('SELECT refresh_after FROM provider_jwks_refresh WHERE cache_key = ?')
            .bind(key).first()).toBeNull()
        } else {
          const expiresAt = now() + 600
          const payload = JSON.stringify({
            version: 1, key, keys: providers.providerKeys.apple, fetchedAt: Date.now(), expiresAt,
          })
          await env.DB.batch([
            prepare('UPDATE provider_jwks_sets SET payload = ?, expires_at = ? WHERE cache_key = ?').bind(payload, expiresAt, key),
            prepare('INSERT INTO provider_jwks_refresh(cache_key, refresh_after) VALUES (?, unixepoch() + 60)').bind(key),
          ])
        }
      } finally {
        allowReread.resolve()
      }
      expect((await login).status).toBe(303)
      if (early) {
        await expect(early).resolves.toMatchObject({ kid: 'rotated-key' })
      }
      expect(fake.jwks.requests).toEqual(early ? ['apple', 'apple', 'apple'] : ['apple', 'apple'])
    } finally {
      release.resolve()
      await early
      vi.useRealTimers()
    }
  })

  it('提前刷新被到期取钥接管后迟到失败，原登录用已发布的新钥完成', async () => {
    config.APPLE_JWKS_URL += '?case=early-late-failure'
    fake.jwks.cacheControl = 'max-age=2'
    const start = Date.now()
    vi.setSystemTime(start)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let early: Promise<Response> | undefined
    try {
      expect((await native()).response.status).toBe(200)
      fake.jwks.beforeResponse = async () => {
        fake.jwks.beforeResponse = undefined
        started.resolve()
        await release.promise
        throw new Error('late JWKS network failure')
      }
      early = webOAuth('apple', {}, false, 'rotated-key')
      await started.promise

      vi.setSystemTime(start + 3_000)
      const rotated = await rsaJwk(providers.impostor, 'rotated-key')
      fake.jwks.keys.apple = [rotated]
      fake.jwks.cacheControl = 'max-age=600'
      vi.resetModules()
      const { providerKey: otherInstance } = await import('../src/jwks')
      expect(await otherInstance(config, 'apple', 'rotated-key')).toMatchObject({ n: rotated.n })
      release.resolve()
      expect((await early).status).toBe(303)
      expect(fake.jwks.requests).toEqual(['apple', 'apple', 'apple'])
    } finally {
      release.resolve()
      await early
      vi.useRealTimers()
    }
  })

  it('旧集合的 D1 发布回执迟到时，内存和 Cache API 保留已发布的新集合', async () => {
    config.APPLE_JWKS_URL += '?case=late-publish-receipt'
    fake.jwks.cacheControl = 'max-age=600'
    const start = Date.now()
    vi.setSystemTime(start)
    const committed = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const batch = config.DB.batch.bind(config.DB)
    const key = sharedAppleCacheKey()
    vi.spyOn(config.DB, 'batch').mockImplementationOnce(async statements => {
      const results = await batch(statements)
      committed.resolve()
      await release.promise
      return results
    })
    const old = providerKey(config, 'apple', 'provider-key')
    try {
      await committed.promise
      vi.setSystemTime(start + 11_000)
      await config.DB.prepare('UPDATE provider_jwks_refresh SET refresh_after = unixepoch() WHERE cache_key = ?')
        .bind('fetch:' + key).run()
      fake.jwks.keys.apple = [await rsaJwk(providers.impostor, 'rotated-key')]
      fake.jwks.cacheControl = 'max-age=60'
      expect(await providerKey(config, 'apple', 'rotated-key')).toMatchObject({ kid: 'rotated-key' })

      release.resolve()
      expect(await old).toMatchObject({ kid: 'provider-key' })
      const cache = await caches.open('account-provider-jwks-v1')
      const cached = await (await cache.match(key))?.json<{ keys: { kid: string }[] }>()
      expect.soft(cached?.keys.map(({ kid }) => kid)).toEqual(['rotated-key'])
      expect(await providerKey(config, 'apple', 'provider-key')).toBeUndefined()
      expect(fake.jwks.requests).toEqual(['apple', 'apple'])
    } finally {
      release.resolve()
      await old
      vi.useRealTimers()
    }
  })

  it('到期重取无需等在途的提前刷新，迟到的旧集合不能覆盖轮换结果', async () => {
    config.APPLE_JWKS_URL += '?case=early-in-flight'
    fake.jwks.cacheControl = 'max-age=2'
    const start = Date.now()
    vi.setSystemTime(start)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let early: ReturnType<typeof providerKey> | undefined
    try {
      expect((await native()).response.status).toBe(200)
      fake.fetchFake.mockImplementationOnce(async () => {
        started.resolve()
        await release.promise
        return Response.json({ keys: providers.providerKeys.apple }, { headers: { 'cache-control': 'max-age=600' } })
      })
      early = providerKey(config, 'apple', 'unknown-key')
      await started.promise

      vi.setSystemTime(start + 3_000)
      vi.resetModules()
      const { providerKey: otherInstance } = await import('../src/jwks')
      const rotated = await rsaJwk(providers.impostor, 'rotated-key')
      fake.jwks.keys.apple = [rotated]
      fake.jwks.cacheControl = 'max-age=600'
      expect(await otherInstance(config, 'apple', 'rotated-key')).toMatchObject({ n: rotated.n })
      release.resolve()
      await expect(early).resolves.toBeUndefined()
      // Read the result from a fresh isolate without the local Cache API entry.
      await (await caches.open('account-provider-jwks-v1')).delete(sharedAppleCacheKey())
      vi.resetModules()
      const { providerKey: coldInstance } = await import('../src/jwks')
      expect(await coldInstance(config, 'apple', 'rotated-key')).toMatchObject({ n: rotated.n })
      expect(fake.fetchFake).toHaveBeenCalledTimes(3)
    } finally {
      release.resolve()
      await early
      vi.useRealTimers()
    }
  })

  it('冷实例命名缓存为空时等待共享取钥占位，并用发布的集合验签', async () => {
    config.APPLE_JWKS_URL += '?case=cold-lease'
    fake.jwks.cacheControl = 'max-age=600'
    vi.resetModules()
    const { providerKey: coldInstance } = await import('../src/jwks')
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    fake.jwks.beforeResponse = async () => {
      started.resolve()
      await release.promise
    }
    const owner = providerKey(config, 'apple', 'provider-key')
    await started.promise
    const key = sharedAppleCacheKey()
    const cache = await caches.open('account-provider-jwks-v1')
    expect(await cache.match(key)).toBeUndefined()
    expect(await env.DB.prepare('SELECT refresh_after FROM provider_jwks_refresh WHERE cache_key = ?')
      .bind('fetch:' + key).first()).not.toBeNull()
    const prepare = vi.spyOn(config.DB, 'prepare')
    const waiter = coldInstance(config, 'apple', 'provider-key')
    try {
      await vi.waitFor(() => expect(prepare.mock.calls.some(([sql]) => sql.includes('RETURNING refresh_after'))).toBe(true))
      expect(fake.jwks.requests).toEqual(['apple'])
    } finally {
      release.resolve()
      const results = await Promise.all([owner, waiter])
      expect(results.map(result => result?.kid)).toEqual(['provider-key', 'provider-key'])
    }
    expect(fake.jwks.requests).toEqual(['apple'])
  })

  it('到期重取失败有自己的退避，重复请求只出站一次', async () => {
    config.APPLE_JWKS_URL += '?case=required-backoff'
    fake.jwks.status = 503
    for (let i = 0; i < 2; i++) expect((await native()).response.status).toBe(503)
    expect(fake.jwks.requests).toEqual(['apple'])
    await env.DB.prepare('UPDATE provider_jwks_refresh SET refresh_after = unixepoch()').run()
    fake.jwks.status = 200
    expect((await native()).response.status).toBe(200)
    expect(fake.jwks.requests).toEqual(['apple', 'apple'])
  })

  it('JWKS 回读忽略默认缓存和专属缓存中封装或签名钥无效的内容', async () => {
    const cache = await caches.open('account-provider-jwks-v1')
    const headers = { 'cache-control': 'max-age=600' }
    for (const kind of ['default', 'envelope', 'keys']) {
      config.APPLE_JWKS_URL += kind
      const key = sharedAppleCacheKey()
      const apple = providers.providerKeys.apple[0]!
      const shared = {
        version: 1, key: kind === 'envelope' ? ORIGIN + '/other' : key,
        keys: kind === 'keys' ? [apple, apple] : [apple], fetchedAt: Date.now(), expiresAt: now() + 600,
      }
      await (kind === 'default' ? caches.default : cache).put(key, Response.json(shared, { headers }))
      expect((await native()).response.status).toBe(200)
    }
    expect(fake.jwks.requests).toEqual(['apple', 'apple', 'apple'])
  })

  it.each([503, 0])('JWKS 上游失败 (%s) 返回 provider_unavailable', async status => {
    config.APPLE_JWKS_URL += '?case=unavailable-' + status
    fake.jwks.status = status
    const { response } = await native()
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'provider_unavailable' })
  })

  it.each([
    { control: 'max-age=7200', age: '', ttl: 3600 },
    { control: 'max-age=120', age: '90', ttl: 30 },
    { control: 'no-store, max-age=120', age: '', ttl: 0 },
    { control: 'no-cache, max-age=120', age: '', ttl: 0 },
  ])('JWKS 遵守上游缓存期限 $control（Age $age）', async ({ control, age, ttl }) => {
    config.APPLE_JWKS_URL += '?case=' + encodeURIComponent(control)
    fake.jwks.cacheControl = control
    fake.jwks.age = age
    const start = Date.now()
    vi.setSystemTime(start)
    try {
      expect((await native()).response.status).toBe(200)
      if (ttl) {
        vi.setSystemTime(start + (ttl - 1) * 1000)
        expect((await native()).response.status).toBe(200)
        expect(fake.jwks.requests).toHaveLength(1)
      }
      vi.setSystemTime(start + ttl * 1000)
      expect((await native()).response.status).toBe(200)
      expect(fake.jwks.requests).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

})

describe('会话和 JWKS', () => {
  it('刷新只轮换一次，60 秒内的重试及并发旧令牌不会撤销会话，之后重放才撤销', async () => {
    const original = await nativeSession()
    const refresh = (token: string) => post(config, '/v1/token/refresh', { refresh_token: token })
    const start = Date.now()
    vi.setSystemTime(start)
    try {
      const results = await Promise.all([refresh(original.refresh_token), refresh(original.refresh_token)])
      expect(results.map(res => res.status).sort()).toEqual([200, 401])
      const next = await results.find(res => res.ok)!.json<TokenPair>()
      expect(next.refresh_token).not.toBe(original.refresh_token)
      expect(await env.DB.prepare('SELECT count(*) AS count FROM refresh_tokens WHERE token_hash = ?')
        .bind(await hash(original.refresh_token)).first('count')).toBe(1)
      expect(await env.DB.prepare('SELECT count(*) AS count FROM refresh_tokens WHERE token_hash = ?')
        .bind(original.refresh_token).first('count')).toBe(0)
      vi.setSystemTime(start + 60_000)
      const retry = await refresh(original.refresh_token)
      expect(retry.status).toBe(401)
      expect(await retry.json()).toEqual({ error: 'invalid_grant' })
      const last = await refresh(next.refresh_token)
      expect(last.status).toBe(200)
      const pair = await last.json<TokenPair>()
      expect((await request(config, '/v1/me', { headers: bearer(pair.access_token) })).status).toBe(200)
      vi.setSystemTime(start + 61_000)
      expect((await refresh(original.refresh_token)).status).toBe(401)
      expect((await refresh(pair.refresh_token)).status).toBe(401)
      for (const token of [original.access_token, next.access_token, pair.access_token]) {
        expect((await request(config, '/v1/me', { headers: bearer(token) })).status).toBe(401)
      }
      expect(await env.DB.prepare('SELECT count(*) AS count FROM refresh_tokens').first('count')).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('用刷新令牌幂等撤销整条链，网页退出保留独立行为', async () => {
    const browser = await emailSession()
    const original = await nativeSession()
    const refresh = (token: string) => post(config, '/v1/token/refresh', { refresh_token: token })
    const rolled = await refresh(original.refresh_token)
    expect(rolled.status).toBe(200)
    const next = await rolled.json<TokenPair>()
    const logout = (token: string) => post(config, '/v1/logout', { refresh_token: token }, { 'cf-connecting-ip': '192.0.2.1' })
    config.IP_LIMIT = { limit: async () => ({ success: false }) }
    const limited = await logout(original.refresh_token)
    expect(limited.status).toBe(429)
    expect(await limited.json()).toEqual({ error: 'rate_limited' })
    expect((await request(config, '/v1/me', { headers: bearer(next.access_token) })).status).toBe(200)
    config.IP_LIMIT = { limit: async () => ({ success: true }) }
    for (const token of [original.refresh_token, original.refresh_token, next.refresh_token, randomToken()]) {
      const response = await logout(token)
      expect(response.status).toBe(204)
      expect(await response.text()).toBe('')
    }
    for (const token of [original.refresh_token, next.refresh_token]) {
      const response = await refresh(token)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'invalid_grant' })
    }
    expect((await request(config, '/v1/me', { headers: bearer(next.access_token) })).status).toBe(401)
    expect((await request(config, '/v1/me', { headers: { cookie: browser } })).status).toBe(200)
    const web = await form(config, '/logout', {}, browser)
    expect(web.status).toBe(303)
    expect(web.headers.get('location')).toBe('/login')
    expect(web.headers.get('set-cookie')).toContain('Max-Age=0')
    expect((await request(config, '/v1/me', { headers: { cookie: browser } })).status).toBe(401)
  })

  it('签名失败时刷新令牌不推进轮换，恢复签名后可重试', async () => {
    const original = await nativeSession()
    const kid = config.JWT_ACTIVE_KID
    const refresh = () => post(config, '/v1/token/refresh', { refresh_token: original.refresh_token })
    config.JWT_ACTIVE_KID = 'missing'
    expect((await refresh()).status).toBe(500)
    expect(await env.DB.prepare('SELECT used_at FROM refresh_tokens WHERE token_hash = ?')
      .bind(await hash(original.refresh_token)).first('used_at')).toBeNull()
    expect(await env.DB.prepare('SELECT count(*) AS count FROM refresh_tokens').first('count')).toBe(1)
    config.JWT_ACTIVE_KID = kid
    expect((await refresh()).status).toBe(200)
  })

  it('两把公钥验证旧、新 JWT，退出会使访问和刷新令牌失效', async () => {
    const original = await nativeSession()
    config.JWT_ACTIVE_KID = 'v2'
    const configured = JSON.parse(config.JWT_SIGNING_KEYS) as (JsonWebKey & { kid: string })[]
    delete configured[0]!.d
    config.JWT_SIGNING_KEYS = JSON.stringify(configured)
    const response = await post(config, '/v1/token/refresh', { refresh_token: original.refresh_token })
    expect(response.status).toBe(200)
    const next = await response.json<TokenPair>()
    const jwks = await request(config, '/.well-known/jwks.json')
    expect(jwks.headers.get('cache-control')).toBe('public, max-age=300')
    const { keys } = await jwks.json<{ keys: (JsonWebKey & { kid: string })[] }>()
    expect(keys.map(key => key.kid)).toEqual(['v1', 'v2'])
    for (const [token, kid] of [[original.access_token, 'v1'], [next.access_token, 'v2']] as const) {
      const { header, claims, signed, signature } = parseJwt(token)
      expect(header.kid).toBe(kid)
      expect(claims).toMatchObject({ iss: 'https://account.tendhearth.com', aud: 'tendhearth-cc' })
      expect(Number(claims.exp) - Number(claims.iat)).toBe(900)
      const jwk = keys.find(key => key.kid === kid)!
      expect(jwk.d).toBeUndefined()
      const key = await crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['verify'])
      expect(await crypto.subtle.verify('Ed25519', key, signature, signed)).toBe(true)
      expect((await me(bearer(token))).id).toBe(claims.sub)
    }
    expect((await post(config, '/v1/logout', {}, bearer(next.access_token))).status).toBe(204)
    expect((await post(config, '/v1/token/refresh', { refresh_token: next.refresh_token })).status).toBe(401)
    expect((await request(config, '/v1/me', { headers: bearer(original.access_token) })).status).toBe(401)
  })
})

async function makeDevice(client_name?: string) {
  return (await post(config, '/v1/device/code', { client_name })).json<Device>()
}

function activationToken(html: string) {
  return html.match(/name="activation_token" value="([^"]+)"/)![1]!
}

async function activationForm(device: Device, cookie: string) {
  const page = await request(config, device.verification_uri_complete.slice(ORIGIN.length), { headers: { cookie } })
  expect(page.status).toBe(200)
  return activationToken(await page.text())
}

async function submitActivation(device: Device, cookie: string, decision = 'approve') {
  return form(config, '/activate', {
    activation_token: await activationForm(device, cookie), user_code: device.user_code, decision,
  }, cookie)
}

describe('设备授权', () => {
  it('先登录再确认，轮询处理 pending、slow_down、批准和重复领取', async () => {
    const device = await makeDevice()
    expect(device).toMatchObject({ verification_uri: ORIGIN + '/activate', expires_in: 600, interval: 5 })
    expect(device.user_code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
    const poll = () => post(config, '/v1/device/token', { device_code: device.device_code })
    expect(await (await poll()).json()).toEqual({ error: 'authorization_pending' })
    expect(await (await poll()).json()).toEqual({ error: 'slow_down' })
    expect(await env.DB.prepare('SELECT interval FROM device_auth').first('interval')).toBe(10)
    const path = device.verification_uri_complete.slice(ORIGIN.length)
    const login = await request(config, path)
    expect(login.headers.get('location')).toBe('/login?next=' + encodeURIComponent(path))
    const cookie = await emailSession()
    const activation_token = await activationForm(device, cookie)
    const approval = { activation_token, user_code: device.user_code, decision: 'approve' }
    expect((await form(config, '/activate', approval, cookie, 'https://other.test')).status).toBe(403)
    expect((await form(config, '/activate', approval, cookie)).status).toBe(200)
    expect(await (await poll()).json()).toEqual({ error: 'slow_down' })
    await env.DB.prepare('UPDATE device_auth SET poll_after = ?').bind(now()).run()
    const results = await Promise.all([poll(), poll()])
    expect(results.map(res => res.status).sort()).toEqual([200, 400])
    const tokens = await results.find(res => res.ok)!.json<TokenPair>()
    expect((await me(bearer(tokens.access_token))).id).toBe((await me({ cookie })).id)
    expect(await (await poll()).json()).toEqual({ error: 'expired_token' })
  })

  it('领令牌事务重新检查 poll_after，签名期间推迟期限会阻止领取', async () => {
    const device = await makeDevice()
    const cookie = await emailSession()
    expect((await submitActivation(device, cookie)).status).toBe(200)
    const sign = crypto.subtle.sign.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'sign').mockImplementationOnce(async (...args) => {
      await env.DB.prepare('UPDATE device_auth SET poll_after = ? WHERE user_code = ?')
        .bind(now() + 30, device.user_code).run()
      return sign(...args)
    })
    const poll = () => post(config, '/v1/device/token', { device_code: device.device_code })
    expect(await (await poll()).json()).toEqual({ error: 'slow_down' })
    expect(await env.DB.prepare('SELECT status FROM device_auth').first('status')).toBe('approved')
    await env.DB.prepare('UPDATE device_auth SET poll_after = ?').bind(now()).run()
    expect((await poll()).status).toBe(200)
  })

  it('授权确认展示账号、请求方自述的客户端名、完整权限，短码留空且必须输入', async () => {
    const name = 'Tendhearth 桌面 · <MacBook>'
    expect((await post(config, '/v1/device/code', { client_name: '字'.repeat(61) })).status).toBe(400)
    expect((await post(config, '/v1/device/code', { client_name: 123 })).status).toBe(400)
    expect((await post(config, '/v1/device/code', { client_name: '𠮷'.repeat(60) })).status).toBe(200)
    const device = await makeDevice(name)
    const cookie = await emailSession()
    const res = await request(config, device.verification_uri_complete.slice(ORIGIN.length), { headers: { cookie } })
    const html = await res.text()
    expect(html).toContain('owner@example.test')
    expect(html).toContain('来自请求方自述')
    expect(html).toContain('Tendhearth 桌面 · &lt;MacBook&gt;')
    expect(html).toContain('能看你名下的电脑')
    expect(html).toContain('把这台电脑加进账号')
    expect(html).toContain('移除账号下的电脑')
    expect(html).toContain('<strong>请输入桌面上显示的码</strong>')
    expect(html).toContain('name="user_code"')
    expect(html).not.toContain(device.user_code)
    const activation_token = activationToken(html)
    expect((await form(config, '/activate', { activation_token, decision: 'approve' }, cookie)).status).toBe(400)
    expect((await post(config, '/v1/device/token', { device_code: device.device_code })).status).toBe(400)
    expect(await env.DB.prepare('SELECT status FROM device_auth WHERE user_code = ?').bind(device.user_code).first('status')).toBe('pending')
    expect((await form(config, '/activate', { activation_token, user_code: device.user_code, decision: 'approve' }, cookie)).status).toBe(200)
  })

  it('切换账号后旧表单被拒，重新确认发新凭证且只能用一次', async () => {
    const device = await makeDevice()
    const oldCookie = await emailSession()
    const oldToken = await activationForm(device, oldCookie)
    expect((await form(config, '/logout', {}, oldCookie)).status).toBe(303)
    const cookie = await emailSession('other@example.test')
    const submit = (activation_token: string) =>
      form(config, '/activate', { activation_token, user_code: device.user_code, decision: 'approve' }, cookie)
    const stale = await submit(oldToken)
    expect(stale.status).toBe(409)
    const html = await stale.text()
    expect(html).toContain('other@example.test')
    expect(html).not.toContain(device.user_code)
    expect(await env.DB.prepare('SELECT status FROM device_auth').first('status')).toBe('pending')
    const token = activationToken(html)
    expect(token).not.toBe(oldToken)
    const results = await Promise.all([submit(token), submit(token)])
    expect(results.map(res => res.status).sort()).toEqual([200, 409])
    const account = await me({ cookie })
    expect(await env.DB.prepare('SELECT account_id FROM device_auth').first('account_id')).toBe(account.id)
  })

  it('完整链接的确认凭证不能用于另一台电脑的短码', async () => {
    const device = await makeDevice()
    const other = await makeDevice()
    const cookie = await emailSession()
    const activation_token = await activationForm(device, cookie)
    expect((await form(config, '/activate', {
      activation_token, user_code: other.user_code, decision: 'approve',
    }, cookie)).status).toBe(400)
    expect((await env.DB.prepare('SELECT DISTINCT status FROM device_auth').all()).results).toEqual([{ status: 'pending' }])
  })

  it('手动输入短码先显示目标设备，再用该设备绑定的凭证批准', async () => {
    const device = await makeDevice('手动录入的电脑')
    const other = await makeDevice('另一台电脑')
    const cookie = await emailSession()
    const entry = await request(config, '/activate', { headers: { cookie } })
    const entryHtml = await entry.text()
    expect(entry.status).toBe(200)
    expect(entryHtml).toContain('method="get" action="/activate"')
    expect(entryHtml).toContain('name="user_code"')
    expect(entryHtml).not.toContain('activation_token')
    expect(entryHtml).not.toContain('确认授权')

    const review = await request(config, '/activate?user_code=' + device.user_code, { headers: { cookie } })
    const html = await review.text()
    expect(review.status).toBe(200)
    expect(html).toContain('手动录入的电脑')
    expect(html).toContain('确认授权')
    expect(html).toContain('type="hidden" name="user_code" value="' + device.user_code + '"')
    const submit = (user_code: string, activation_token: string) =>
      form(config, '/activate', { activation_token, user_code, decision: 'approve' }, cookie)
    expect((await submit(other.user_code, activationToken(html))).status).toBe(400)
    const fresh = await request(config, '/activate?user_code=' + device.user_code, { headers: { cookie } })
    expect((await submit(device.user_code, activationToken(await fresh.text()))).status).toBe(200)
    expect(await env.DB.prepare('SELECT status FROM device_auth WHERE user_code = ?')
      .bind(other.user_code).first('status')).toBe('pending')
  })

  it.each([
    ["UPDATE device_auth SET status = 'approved'", 409, '此设备已授权'],
    ['UPDATE device_auth SET expires_at = unixepoch()', 400, '设备代码无效或已过期'],
  ] as const)('生成确认凭证时设备状态已变：%s', async (mutation, status, message) => {
    const device = await makeDevice()
    const cookie = await emailSession()
    const db = env.DB
    config.DB = {
      prepare: db.prepare.bind(db),
      batch: async <T>(statements: D1PreparedStatement[]) => {
        await db.prepare(mutation).run()
        return db.batch<T>(statements)
      },
    } as D1Database
    const response = await request(config, device.verification_uri_complete.slice(ORIGIN.length), { headers: { cookie } })
    expect(response.status).toBe(status)
    expect(await response.text()).toContain(message)
    expect(await db.prepare('SELECT COUNT(*) AS count FROM device_activation_forms').first('count')).toBe(0)
  })

  it('授权 POST 读到会话后退出，写入事务返回 401 且保留设备原状态', async () => {
    const device = await makeDevice()
    const cookie = await emailSession()
    const token = await activationForm(device, cookie)
    const db = env.DB
    config.DB = {
      prepare: db.prepare.bind(db),
      batch: async <T>(statements: D1PreparedStatement[]) => {
        const logout = await form({ ...config, DB: db }, '/logout', {}, cookie)
        expect(logout.status).toBe(303)
        return db.batch<T>(statements)
      },
    } as D1Database
    const result = await form(config, '/activate', { activation_token: token, user_code: device.user_code, decision: 'approve' }, cookie)
    expect(result.status).toBe(401)
    expect(await db.prepare('SELECT status, account_id FROM device_auth').first()).toEqual({ status: 'pending', account_id: null })
    expect(await db.prepare('SELECT COUNT(*) AS count FROM device_activation_forms').first('count')).toBe(0)
  })

  it('设备领取的会话不能删号，需要近期直接登录', async () => {
    const device = await makeDevice()
    const cookie = await emailSession()
    expect((await submitActivation(device, cookie)).status).toBe(200)
    const res = await post(config, '/v1/device/token', { device_code: device.device_code })
    expect(res.status).toBe(200)
    const tokens = await res.json<TokenPair>()
    const deletion = await request(config, '/v1/me', { method: 'DELETE', headers: bearer(tokens.access_token) })
    expect(deletion.status).toBe(403)
    expect(await deletion.json()).toEqual({ error: 'reauth_required' })
    expect((await me(bearer(tokens.access_token))).id).toBe((await me({ cookie })).id)
  })

  it('拒绝设备返回 access_denied，过期或未知代码返回 expired_token', async () => {
    const cookie = await emailSession()
    const denied = await makeDevice()
    expect((await submitActivation(denied, cookie, 'deny')).status).toBe(200)
    const poll = (device_code: string) => post(config, '/v1/device/token', { device_code })
    expect(await (await poll(denied.device_code)).json()).toEqual({ error: 'access_denied' })
    const expired = await makeDevice()
    await env.DB.prepare('UPDATE device_auth SET expires_at = ? WHERE user_code = ?').bind(now(), expired.user_code).run()
    expect(await (await poll(expired.device_code)).json()).toEqual({ error: 'expired_token' })
    expect(await (await poll(randomToken())).json()).toEqual({ error: 'expired_token' })
  })
})

describe('设备重认证', () => {
  async function makeReauth(tokens: TokenPair) {
    const response = await post(config, '/v1/device/code', { purpose: 'reauth' }, bearer(tokens.access_token))
    expect(response.status).toBe(200)
    return response.json<Device>()
  }

  async function loginTarget(device: Device, cookie?: string) {
    const path = device.verification_uri_complete.slice(ORIGIN.length)
    const headers = cookie ? { cookie } : undefined
    const entry = await request(config, path, { headers })
    expect(await entry.text()).toContain('请输入 App 上显示的代码')
    const manual = await request(config, '/activate?user_code=' + device.user_code, { headers })
    expect(manual.status).toBe(303)
    const login = new URL(manual.headers.get('location')!, ORIGIN)
    const page = await request(config, login.pathname + login.search, { headers })
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('请用要删除的同一个账号重新登录')
    return login.searchParams.get('next')!
  }

  const poll = (device: Device, tokens?: TokenPair) => post(config, '/v1/device/token',
    { device_code: device.device_code, ...(tokens ? { purpose: 'reauth' } : {}) }, tokens ? bearer(tokens.access_token) : undefined)

  it('只给有效 Bearer 发重认证码，已有网页 Cookie 也不能代替访问令牌', async () => {
    const body = { purpose: 'reauth' }
    const tokens = await nativeSession()
    const cookie = await emailSession()
    const attempts: HeadersInit[] = [{}, { cookie, origin: ORIGIN }, bearer('invalid')]
    for (const headers of attempts) {
      const response = await post(config, '/v1/device/code', body, headers)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'unauthorized' })
    }
    await makeReauth(tokens)
    await post(config, '/v1/logout', {}, bearer(tokens.access_token))
    expect((await post(config, '/v1/device/code', body, bearer(tokens.access_token))).status).toBe(401)
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM device_auth').first('count')).toBe(0)
  })

  it('跳过已有网页 Cookie，必须重新验证绑定邮件，兑换一次后才能删号', async () => {
    const tokens = await nativeSession()
    const cookie = await emailSession()
    const ordinary = await makeDevice()
    const ordinaryForm = await activationForm(ordinary, cookie)
    const reauth = await makeReauth(tokens)
    const next = await loginTarget(reauth, cookie)
    const approveWithCookie = await form(config, '/activate', {
      activation_token: ordinaryForm, user_code: reauth.user_code, decision: 'approve',
    }, cookie)
    expect(approveWithCookie.ok).toBe(false)
    const email = 'owner@example.test'
    const unrelated = await emailLogin(email)
    expect((await form(config, '/login/email/verify', { email, code: unrelated.code, challenge: unrelated.challenge, next }, cookie)).status).toBe(401)
    expect(await (await poll(reauth)).json()).toEqual({ error: 'expired_token' })
    expect(await (await poll(reauth, tokens)).json()).toEqual({ error: 'authorization_pending' })
    const fresh = await emailLogin(email, next)
    const proof = { email, code: fresh.code, challenge: fresh.challenge, next }
    const confirmed = await form(config, '/login/email/verify', proof, cookie)
    expect(await confirmed.text()).toContain('身份已验证')
    expect((await form(config, '/login/email/verify', proof, cookie)).status).toBe(401)
    await env.DB.prepare('UPDATE device_auth SET poll_after = unixepoch() WHERE user_code = ?').bind(reauth.user_code).run()
    expect(await (await poll(reauth)).json()).toEqual({ error: 'expired_token' })
    const redeemed = await Promise.all([poll(reauth, tokens), poll(reauth, tokens)])
    expect(redeemed.map(result => result.status).sort()).toEqual([200, 400])
    const grant = await redeemed.find(result => result.ok)!.json<DeleteGrant>()
    const headers = bearer(tokens.access_token)
    expect(grant).toEqual({ account_id: (await me(headers)).id, deletion_token: expect.any(String), expires_in: expect.any(Number) })
    expect(grant.expires_in).toBeLessThanOrEqual(600)
    expect(await env.DB.prepare('SELECT count(*) AS count FROM sessions').first('count')).toBe(2)
    expect(await (await poll(reauth, tokens)).json()).toEqual({ error: 'expired_token' })
    expect((await removeAccount(config, headers, grant)).status).toBe(204)
  })

  it('拒绝另一个账号的直接登录，浏览器和轮询均报告账号不一致', async () => {
    const original = await nativeSession()
    const otherCookie = await emailSession('other@example.test')
    const reauth = await makeReauth(original)
    const next = await loginTarget(reauth)
    const email = 'other@example.test'
    const proof = await emailLogin(email, next)
    const result = await redeemLink(proof.link, proof.browser)
    expect(result.status).toBe(403)
    expect(await result.text()).toContain('你验证的账号与 App 上的账号不同')
    expect(await (await poll(reauth, original)).json()).toEqual({ error: 'reauth_account_mismatch' })
    expect((await me(bearer(original.access_token))).email).toBe('owner@example.test')
    expect((await me({ cookie: otherCookie })).email).toBe(email)
  })

  it('Google 回调绑定本次请求，要求选择账号，并拒绝重放', async () => {
    const login = await webOAuth('google')
    const owner = await me({ cookie: browserCookie(login) })
    const device = await makeDevice()
    expect((await submitActivation(device, browserCookie(login))).status).toBe(200)
    const tokens = await (await poll(device)).json<TokenPair>()
    const reauth = await makeReauth(tokens)
    const next = await loginTarget(reauth)
    const start = await form(config, '/login/google', { next })
    const authorization = new URL(start.headers.get('location')!)
    expect(authorization.searchParams.get('prompt')).toBe('select_account')
    fake.oauthResponse(await identityToken(providers, 'google', authorization.searchParams.get('nonce')!, config.GOOGLE_CLIENT_ID),
      authorization.searchParams.get('code_challenge')!)
    const callback = '/login/google/callback?code=fake-auth-code&state=' + authorization.searchParams.get('state')
    const headers = { cookie: browserCookie(start, '__Host-account-google') }
    expect(await (await request(config, callback, { headers })).text()).toContain('身份已验证')
    expect((await request(config, callback, { headers })).status).toBe(401)
    const fresh = await (await poll(reauth, tokens)).json<DeleteGrant>()
    expect(fresh.account_id).toBe(owner.id)
  })

  it.each(['过期', '登出', '删号'])('%s清理重认证后仍受每小时发码限额约束', async reason => {
    const tokens = await nativeSession()
    const headers = bearer(tokens.access_token)
    const next = await loginTarget(await makeReauth(tokens))
    const email = 'other@example.test'
    const { browser, link } = await emailLogin(email, next)
    for (let i = 1; i < 5; i++) {
      expect((await form(config, '/login/email', { email, next }, browser)).status).toBe(200)
    }
    const send = (cookie?: string) => form(config, '/login/email', { email }, cookie)
    expect((await send(browser)).status).toBe(429)

    if (reason === '过期') {
      await env.DB.prepare('UPDATE device_auth SET expires_at = unixepoch()').run()
      await worker.scheduled({} as ScheduledController, config)
    } else if (reason === '登出') {
      expect((await post(config, '/v1/logout', {}, headers)).status).toBe(204)
    } else {
      expect((await removeAccount(config, headers, await deleteGrant(headers))).status).toBe(204)
    }
    expect((await redeemLink(link, browser)).status).toBe(401)
    expect.soft((await send(browser)).status).toBe(429)
    for (let i = 5; i < 15; i++) expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(429)
    expect(fake.deliveries).toHaveLength(15)
  })

  it.each(['过期', '发起会话撤销'])('%s后，已发送的验证邮件和设备码都不能再使用', async reason => {
    const original = await nativeSession()
    const headers = bearer(original.access_token)
    await emailSession()
    const reauth = await makeReauth(original)
    const next = await loginTarget(reauth)
    const proof = await emailLogin('owner@example.test', next)
    if (reason === '过期') await env.DB.prepare('UPDATE device_auth SET expires_at = unixepoch()').run()
    else await post(config, '/v1/logout', {}, headers)
    expect((await redeemLink(proof.link, proof.browser)).status).toBe(reason === '过期' ? 400 : 401)
    expect(await (await poll(reauth, original)).json()).toEqual({
      error: reason === '过期' ? 'expired_token' : 'unauthorized',
    })
  })
})

async function computer() {
  const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey) as ArrayBuffer)
  const id = relayIdFromPub(pub)
  return {
    async claim(account: string, nonce: string, name = 'Office', computerId = id) {
      const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', key.privateKey,
        utf8(`tendhearth/account/v1/join:${account}:${computerId}:${nonce}:${hex(await sha256(name))}`)))
      return { computerId, name, pub: b64uEncode(pub), sig: b64uEncode(sig), nonce }
    },
    id,
  }
}

async function joinChallenge(computerId: string, headers: HeadersInit) {
  const res = await post(config, '/v1/computers/join/challenge', { computerId }, headers)
  expect(res.status).toBe(200)
  const challenge = await res.json<{ nonce: string; expires_in: number }>()
  expect(challenge.expires_in).toBe(300)
  return challenge.nonce
}

describe('电脑与删除账号', () => {
  it('校验中继 ID、签名与名称，并原子兑换绑定账号及电脑的五分钟 nonce', async () => {
    config.IP_LIMIT = { limit: async () => ({ success: true }) }
    const a = bearer((await nativeSession('a')).access_token)
    const b = bearer((await nativeSession('b', 'other@example.test')).access_token)
    const account = (await me(a)).id
    const other = (await me(b)).id
    const pc = await computer()
    const another = await computer()
    expect((await post(config, '/v1/computers/join/challenge', { computerId: pc.id })).status).toBe(401)
    const nonce = await joinChallenge(pc.id, a)
    const claim = await pc.claim(account, nonce)
    const join = (data: typeof claim, headers = a) => post(config, '/v1/computers/join', data, headers)
    expect((await join({ ...claim, sig: b64uEncode(new Uint8Array(64)) })).status).toBe(401)
    expect((await join(await pc.claim(account, nonce, 'Office', another.id))).status).toBe(401)
    expect((await join(await another.claim(account, nonce))).status).toBe(401)
    expect((await join({ ...claim, name: 'Desk' })).status).toBe(401)
    expect((await join(await pc.claim(other, nonce), b)).status).toBe(401)
    const expired = await joinChallenge(pc.id, a)
    const clock = Date.now()
    vi.setSystemTime(clock + 300_000)
    try {
      expect((await join(await pc.claim(account, expired))).status).toBe(401)
    } finally {
      vi.useRealTimers()
    }
    const results = await Promise.all([join(claim), join(claim)])
    expect(results.map(res => res.status).sort()).toEqual([200, 401])
    const joined = await results.find(res => res.ok)!.json<{ added_at: number }>()
    const updated = await (await join(await pc.claim(account, await joinChallenge(pc.id, a), 'Desk'))).json()
    expect(updated).toMatchObject({ computerId: pc.id, name: 'Desk', added_at: joined.added_at })
    expect((await join(await pc.claim(other, await joinChallenge(pc.id, b)), b)).status).toBe(409)
    const path = '/v1/computers/' + pc.id
    expect((await request(config, path, { method: 'DELETE', headers: b })).status).toBe(404)
    expect(await (await request(config, '/v1/computers', { headers: a })).json()).toMatchObject({ computers: [{ computerId: pc.id, name: 'Desk' }] })
    const outstanding = await pc.claim(account, await joinChallenge(pc.id, a))
    const otherOutstanding = await pc.claim(other, await joinChallenge(pc.id, b))
    const unrelated = await another.claim(account, await joinChallenge(another.id, a))
    expect((await request(config, path, { method: 'DELETE', headers: a })).status).toBe(204)
    expect((await join(claim)).status).toBe(401)
    expect((await join(outstanding)).status).toBe(401)
    expect((await join(otherOutstanding, b)).status).toBe(401)
    expect((await join(unrelated)).status).toBe(200)
    expect((await join(await pc.claim(other, await joinChallenge(pc.id, b)), b)).status).toBe(200)
  })

  it('电脑挑战分别按账号、IP 限流，且另一账号和另一 IP 有独立额度', async () => {
    const a = bearer((await nativeSession('a')).access_token)
    const b = bearer((await nativeSession('b', 'b@example.test')).access_token)
    const c = bearer((await nativeSession('c', 'c@example.test')).access_token)
    const { id: computerId } = await computer()
    const issue = (auth: typeof a, ip: string) =>
      post(config, '/v1/computers/join/challenge', { computerId }, { ...auth, 'cf-connecting-ip': ip })
    for (const i of [1, 2, 3]) expect((await issue(a, '192.0.2.' + i)).status).toBe(200)
    expect((await issue(a, '192.0.2.4')).status).toBe(429)
    for (const auth of [b, c]) expect((await issue(auth, '192.0.2.1')).status).toBe(200)
    expect((await issue(b, '192.0.2.1')).status).toBe(429)
    expect((await issue(b, '192.0.2.2')).status).toBe(200)
  })

  it('并发签发最多留下十个有效电脑挑战，过期后可以补发', async () => {
    config.IP_LIMIT = { limit: async () => ({ success: true }) }
    const headers = bearer((await nativeSession()).access_token)
    const { id: computerId } = await computer()
    const issue = () => post(config, '/v1/computers/join/challenge', { computerId }, headers)
    const results = await Promise.all(Array.from({ length: 12 }, issue))
    expect(results.filter(res => res.status === 200)).toHaveLength(10)
    const limited = results.filter(res => res.status === 429)
    expect(limited).toHaveLength(2)
    expect(await limited[0]!.json()).toEqual({ error: 'rate_limited' })
    await env.DB.prepare(`UPDATE computer_join_challenges SET expires_at = unixepoch() WHERE nonce_hash = (
      SELECT nonce_hash FROM computer_join_challenges LIMIT 1
    )`).run()
    expect((await issue()).status).toBe(200)
    expect((await issue()).status).toBe(429)
  })

  it.each(['退出', '删号', '会话到期'])('电脑挑战签发事务提交前%s，返回 401 且不新增挑战', async action => {
    const headers = bearer((await nativeSession()).access_token)
    const { id } = await computer()
    const grant = action === '删号' ? await deleteGrant(headers) : undefined
    const db = env.DB
    config.DB = {
      prepare: db.prepare.bind(db),
      batch: async <T>(statements: D1PreparedStatement[]) => {
        const active = { ...config, DB: db }
        if (action === '会话到期') {
          await db.prepare('UPDATE sessions SET expires_at = unixepoch()').run()
        } else {
          const response = action === '退出'
            ? await post(active, '/v1/logout', {}, headers)
            : await removeAccount(active, headers, grant)
          expect(response.status).toBe(204)
        }
        return db.batch<T>(statements)
      },
    } as D1Database
    const response = await post(config, '/v1/computers/join/challenge', { computerId: id }, headers)
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'unauthorized' })
    expect(await db.prepare('SELECT COUNT(*) AS count FROM computer_join_challenges').first('count')).toBe(0)
  })

  it('普通登录及刷新都不能删号，必须单独重新认证', async () => {
    const cookie = await emailSession()
    const tokens = await nativeSession()
    await env.DB.prepare('UPDATE sessions SET authenticated_at = unixepoch() - 600').run()
    const headers = bearer(tokens.access_token)
    const stale = await request(config, '/v1/me', { method: 'DELETE', headers })
    expect(stale.status).toBe(403)
    expect(await stale.json()).toEqual({ error: 'reauth_required' })
    const refreshed = await post(config, '/v1/token/refresh', { refresh_token: tokens.refresh_token })
    expect(refreshed.status).toBe(200)
    const pair = await refreshed.json<TokenPair>()
    expect((await request(config, '/v1/me', { method: 'DELETE', headers: bearer(pair.access_token) })).status).toBe(403)
    expect((await request(config, '/v1/me', { method: 'DELETE', headers: { cookie, origin: ORIGIN } })).status).toBe(403)
    const fresh = bearer((await nativeSession()).access_token)
    expect((await removeAccount(config, fresh)).status).toBe(403)
    expect((await removeAccount(config, fresh, await deleteGrant(fresh))).status).toBe(204)
  })

  it.each([
    ['DELETE FROM sessions', 401, 'unauthorized'],
    ['UPDATE sessions SET expires_at = unixepoch()', 401, 'unauthorized'],
    ['UPDATE deletion_grants SET expires_at = unixepoch()', 403, 'reauth_required'],
  ] as const)('删号事务重查会话状态（%s）', async (mutation, status, error) => {
    const headers = bearer((await nativeSession()).access_token)
    const grant = await deleteGrant(headers)
    const db = env.DB
    config.DB = {
      prepare: db.prepare.bind(db),
      batch: async <T>(statements: D1PreparedStatement[]) => {
        // The HTTP request already authenticated before submitting the delete transaction.
        await db.prepare(mutation).run()
        return db.batch<T>(statements)
      },
    } as D1Database
    const res = await removeAccount(config, headers, grant)
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ error })
    expect(await db.prepare('SELECT count(*) AS count FROM accounts').first('count')).toBe(1)
  })

  it('A 的删号响应最后到达时，B 的浏览器 Cookie 仍有效', async () => {
    const owner = await emailSession()
    const headers = bearer((await nativeSession()).access_token)
    const late = await removeAccount(config, headers, await deleteGrant(headers))
    expect(late.status).toBe(204)
    let cookie = await emailSession('other@example.test')
    const incoming = late.headers.getSetCookie().find(value => value.startsWith('__Host-account='))
    if (incoming) cookie = incoming.split(';')[0]!
    expect(incoming).toBeUndefined()
    expect((await me({ cookie })).email).toBe('other@example.test')
    expect((await request(config, '/v1/me', { headers: { cookie: owner } })).status).toBe(401)
  })

  it('两个删号请求在验证会话后并发写入，只删除目标账号', async () => {
    const a = bearer((await nativeSession()).access_token)
    const b = bearer((await nativeSession()).access_token)
    const grants = [await deleteGrant(a), await deleteGrant(b)]
    const other = await emailSession('other@example.test')
    const db = env.DB
    const ready = Promise.withResolvers<void>()
    let arrived = 0
    config.DB = {
      prepare: db.prepare.bind(db),
      batch: async <T>(statements: D1PreparedStatement[]) => {
        if (++arrived === 2) ready.resolve()
        await ready.promise
        return db.batch<T>(statements)
      },
    } as D1Database
    const results = await Promise.all([removeAccount(config, a, grants[0]), removeAccount(config, b, grants[1])])
    expect(results.map(response => response.status).sort()).toEqual([204, 401])
    expect(await results.find(response => response.status === 401)!.json()).toEqual({ error: 'unauthorized' })
    expect((await db.prepare('SELECT email FROM accounts').all()).results).toEqual([{ email: 'other@example.test' }])
    expect((await me({ cookie: other })).email).toBe('other@example.test')
  })

  it('删除账号级联清除各表，只保留全局发送计数', async () => {
    const cookie = await emailSession()
    const tokens = await nativeSession()
    const headers = bearer(tokens.access_token)
    const { id } = await me(headers)
    const pc = await computer()
    expect((await post(config, '/v1/computers/join', await pc.claim(id, await joinChallenge(pc.id, headers)), headers)).status).toBe(200)
    await joinChallenge(pc.id, headers)
    await env.DB.prepare('INSERT INTO phones VALUES (?, ?, ?, ?)').bind(id, 'ab123456', 'Phone', now()).run()
    const device = await makeDevice()
    await activationForm(device, cookie)
    expect((await submitActivation(device, cookie)).status).toBe(200)
    expect((await request(config, '/activate', { headers: { cookie } })).status).toBe(200)
    expect(await env.DB.prepare('SELECT count(*) AS count FROM device_activation_forms').first('count')).toBe(1)
    expect((await request(config, '/v1/me', { method: 'DELETE', headers: { cookie } })).status).toBe(403)
    expect((await removeAccount(config, headers, await deleteGrant(headers))).status).toBe(204)
    for (const table of ['accounts', 'identities', 'phones', 'computers', 'sessions', 'refresh_tokens',
      'email_codes', 'device_auth', 'device_activation_forms', 'computer_join_challenges']) {
      expect(await env.DB.prepare('SELECT count(*) AS count FROM ' + table).first('count'), table).toBe(0)
    }
    expect(await env.DB.prepare('SELECT sent FROM mail_usage').first('sent')).toBe(1)
    expect(await env.DB.prepare('SELECT sent FROM mail_daily_usage').first('sent')).toBe(1)
    expect((await request(config, '/v1/me', { headers })).status).toBe(401)
    expect((await request(config, '/v1/me', { headers: { cookie } })).status).toBe(401)
  })
})

it('删除后，已经领取的旧邮箱码也不能重建账号', async () => {
  await emailSession()
  const headers = bearer((await nativeSession()).access_token)
  const email = 'owner@example.test'
  const codeId = await env.DB.prepare('SELECT id FROM email_codes WHERE used_at IS NOT NULL').first<string>('id')
  expect((await removeAccount(config, headers, await deleteGrant(headers))).status).toBe(204)
  await expect(accountFor(env.DB, 'email', email, email, { emailCodeId: codeId })).rejects.toMatchObject({ code: 'invalid_code' })
  expect(await env.DB.prepare('SELECT count(*) AS count FROM accounts').first('count')).toBe(0)
})

it('删号前启动的 Apple 登录回调仍会建立新账号，旧电脑不会复现', async () => {
  const previous = bearer((await nativeSession()).access_token)
  const { id } = await me(previous)
  await env.DB.prepare('INSERT INTO computers VALUES (?, ?, ?, ?, ?)').bind((await computer()).id, id, 'Office', now(), now()).run()
  const { nonce } = await (await post(config, '/v1/auth/apple/native/challenge')).json<{ nonce: string }>()
  const identity = await identityToken(providers, 'apple', nonce, config.APPLE_BUNDLE_ID, { sub: 'native-subject' })
  expect((await removeAccount(config, previous, await deleteGrant(previous))).status).toBe(204)
  const res = await post(config, '/v1/auth/apple/native', { nonce, identityToken: identity })
  expect(res.status).toBe(200)
  const current = bearer((await res.json<TokenPair>()).access_token)
  expect((await me(current)).id).not.toBe(id)
  expect(await (await request(config, '/v1/computers', { headers: current })).json()).toEqual({ computers: [] })
})

describe('删号审查回归', () => {
  it('原生挑战只认原 Bearer 和已关联 Apple subject，迟到回调不能重建账号', async () => {
    const original = bearer((await nativeSession()).access_token)
    const sameAccount = bearer((await nativeSession()).access_token)
    const cookie = await emailSession()
    expect((await post(config, nativeDeletePath + '/challenge', {}, { cookie, origin: ORIGIN })).status).toBe(401)
    const wrong = await nativeDeleteProof(original, 'unlinked-apple')
    expect((await post(config, nativeDeletePath, wrong, sameAccount)).status).toBe(401)
    expect((await post(config, nativeDeletePath, wrong, original)).status).toBe(403)
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM identities WHERE provider = 'apple'").first('n')).toBe(1)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM accounts').first('n')).toBe(1)
    const late = await nativeDeleteProof(original)
    const grant = await deleteGrant(sameAccount)
    expect((await removeAccount(config, original, grant)).status).toBe(403)
    expect((await removeAccount(config, sameAccount, grant)).status).toBe(204)
    expect((await post(config, nativeDeletePath, late, original)).status).toBe(401)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM accounts').first('n')).toBe(0)
  })

  it('删号已提交但响应丢失，可查短期回执并幂等重试', async () => {
    const headers = bearer((await nativeSession()).access_token)
    const grant = await deleteGrant(headers)
    const result = (deletion_token: string) => post(config, '/v1/me/deletion-result', { deletion_token })
    expect((await result(grant.deletion_token)).status).toBe(404)
    // The App loses the response after the worker commits. Even the original bearer is now revoked.
    await removeAccount(config, headers, grant)
    expect((await request(config, '/v1/me', { headers })).status).toBe(401)
    expect((await result(randomToken())).status).toBe(404)
    const receipt = await result(grant.deletion_token)
    expect(receipt.status).toBe(204)
    expect(receipt.headers.get('x-account-apple-manual')).toBe('1')
    expect((await removeAccount(config, headers, grant)).status).toBe(204)
    expect(await env.DB.prepare('SELECT count(*) AS n FROM deletion_grants').first('n')).toBe(0)
    expect(await env.DB.prepare('SELECT expires_at - unixepoch() AS ttl FROM deletion_receipts').first('ttl')).toBeGreaterThan(590)
    await env.DB.prepare('UPDATE deletion_receipts SET expires_at = unixepoch()').run()
    expect((await result(grant.deletion_token)).status).toBe(404)
  })

  it('旧 Worker 的普通批准 SQL 无法批准重认证码，关闭签发后也不能完成未决重认证', async () => {
    const tokens = await nativeSession()
    const headers = bearer(tokens.access_token)
    const owner = await me(headers)
    const { user_code } = await (await post(config, '/v1/device/code', { purpose: 'reauth' }, headers)).json<Device>()
    await expect(env.DB.prepare(`UPDATE device_auth SET status = 'approved', account_id = ?
      WHERE user_code = ? AND status = 'pending' AND expires_at > unixepoch()`).bind(owner.id, user_code).run())
      .rejects.toThrow('reauth_required')
    const native = await nativeDeleteProof(headers)
    const next = '/activate?reauth=' + await env.DB.prepare('SELECT device_hash FROM device_auth').first('device_hash')
    const mail = await emailLogin(owner.email, next)
    config.ACCOUNT_REAUTH_DISABLED = 'true'
    expect((await post(config, '/v1/device/code', { purpose: 'reauth' }, headers)).status).toBe(503)
    expect((await post(config, nativeDeletePath + '/challenge', {}, headers)).status).toBe(503)
    expect((await post(config, nativeDeletePath, native, headers)).status).toBe(503)
    expect((await redeemLink(mail.link, mail.browser)).status).toBe(503)
    expect((await post(config, '/v1/device/code')).status).toBe(200)
  })

  it('删号移除浏览器重认证的 OAuth 和其他邮箱验证记录，保留普通 OAuth 请求', async () => {
    const headers = bearer((await nativeSession()).access_token)
    await post(config, '/v1/device/code', { purpose: 'reauth' }, headers)
    const next = '/activate?reauth=' + await env.DB.prepare('SELECT device_hash FROM device_auth').first('device_hash')
    const proof = await emailLogin('other@example.test', next)
    expect((await form(config, '/login/google', { next })).status).toBe(303)
    expect((await form(config, '/login/google', { next: '/activate' })).status).toBe(303)
    expect(await env.DB.prepare('SELECT count(*) AS n FROM oauth_requests').first('n')).toBe(2)
    expect(await env.DB.prepare('SELECT account_id FROM email_codes').first()).toEqual({ account_id: null })
    expect((await removeAccount(config, headers, await deleteGrant(headers))).status).toBe(204)
    expect((await env.DB.prepare('SELECT next FROM oauth_requests').all()).results).toEqual([{ next: '/activate' }])
    expect(await env.DB.prepare('SELECT count(*) AS n FROM email_codes').first('n')).toBe(0)
    expect((await redeemLink(proof.link, proof.browser)).status).toBe(401)
  })

  it.each(['Google', '邮件'])('Apple 网页和原生新登录加密保存，走%s重认证后用各自 client 撤销', async method => {
    fake.apple.refreshToken = 'web-refresh'
    const login = await webOAuth('apple', { sub: 'native-subject' })
    expect(login.status).toBe(303)
    const cookie = browserCookie(login)
    const nonce = (await (await post(config, '/v1/auth/apple/native/challenge')).json<{ nonce: string }>()).nonce
    const identity = await identityToken(providers, 'apple', nonce, config.APPLE_BUNDLE_ID, { sub: 'native-subject' })
    fake.apple.nativeIdentity = identity
    fake.apple.refreshToken = 'native-refresh'
    const native = await post(config, '/v1/auth/apple/native', {
      nonce, identityToken: identity, authorizationCode: 'native-authorization-code',
    })
    expect(native.status).toBe(200)
    const headers = bearer((await native.json<TokenPair>()).access_token)
    const rows = await env.DB.prepare('SELECT client_id, sealed FROM apple_credentials ORDER BY client_id').all<{ client_id: string; sealed: string }>()
    expect(rows.results).toHaveLength(2)
    for (const row of rows.results) expect(row.sealed).toMatch(/^[\w-]+\.[\w-]+$/)
    expect(JSON.stringify(rows.results)).not.toMatch(/native-refresh|web-refresh/)
    await emailSession()
    if (method === 'Google') {
      expect((await webOAuth('google', { email: 'owner@example.test', hd: 'example.test' })).status).toBe(303)
    }
    const { device_code } = await (await post(config, '/v1/device/code', { purpose: 'reauth' }, headers)).json<Device>()
    const next = '/activate?reauth=' + await hash(device_code)
    if (method === 'Google') {
      const start = await form(config, '/login/google', { next }, cookie)
      const auth = new URL(start.headers.get('location')!)
      fake.oauthResponse(await identityToken(providers, 'google', auth.searchParams.get('nonce')!, config.GOOGLE_CLIENT_ID),
        auth.searchParams.get('code_challenge')!)
      expect((await request(config, '/login/google/callback?code=fake-auth-code&state=' + auth.searchParams.get('state'),
        { headers: { cookie: browserCookie(start, '__Host-account-google') } })).status).toBe(200)
    } else {
      const proof = await emailLogin('owner@example.test', next)
      expect((await redeemLink(proof.link, proof.browser)).status).toBe(200)
    }
    const grant = await (await post(config, '/v1/device/token', { device_code, purpose: 'reauth' }, headers)).json<DeleteGrant>()
    fake.apple.revokeStatus = 503
    const removed = await removeAccount(config, headers, grant)
    expect(removed.status).toBe(204)
    expect(removed.headers.get('x-account-apple-manual')).toBe('0')
    expect(await env.DB.prepare('SELECT count(*) AS n FROM apple_credentials').first('n')).toBe(0)
    expect(await env.DB.prepare('SELECT count(*) AS n FROM apple_revocations').first('n')).toBe(2)
    expect(await env.DB.prepare('SELECT min(expires_at - retry_at) AS remaining FROM apple_revocations').first<number>('remaining')).toBeGreaterThan(85495)
    fake.apple.revokeStatus = 200
    await env.DB.prepare('UPDATE apple_revocations SET retry_at = unixepoch()').run()
    await worker.scheduled({} as ScheduledController, config)
    const revocations = [
      { client: config.APPLE_CLIENT_ID, token: 'web-refresh' },
      { client: config.APPLE_BUNDLE_ID, token: 'native-refresh' },
    ]
    expect(fake.apple.revocations).toHaveLength(4)
    expect(fake.apple.revocations.slice(0, 2)).toEqual(expect.arrayContaining(revocations))
    expect(fake.apple.revocations.slice(2)).toEqual(expect.arrayContaining(revocations))
    expect(await env.DB.prepare('SELECT count(*) AS n FROM apple_revocations').first('n')).toBe(0)
  })

  it.each([200, 503])('网页 Apple 重认证独立验签，换码返回 %s 仍可删号', async status => {
    const headers = bearer((await nativeSession()).access_token)
    const { device_code } = await (await post(config, '/v1/device/code', { purpose: 'reauth' }, headers)).json<Device>()
    const next = '/activate?reauth=' + await hash(device_code)
    const start = await form(config, '/login/apple', { next })
    const authorization = new URL(start.headers.get('location')!)
    expect(authorization.searchParams.get('response_type')).toBe('code id_token')
    const token = await identityToken(providers, 'apple', authorization.searchParams.get('nonce')!, config.APPLE_CLIENT_ID,
      { sub: 'native-subject' })
    fake.oauthResponse(token, '')
    fake.apple.refreshToken = 'web-reauth-refresh'
    fake.apple.exchangeStatus = status
    const response = await form(config, '/login/apple/callback', {
      code: 'fake-auth-code', state: authorization.searchParams.get('state')!, id_token: token,
    }, browserCookie(start, '__Host-account-apple'), 'https://apple.test')
    expect(response.status).toBe(200)
    const grant = await (await post(config, '/v1/device/token', { device_code, purpose: 'reauth' }, headers)).json<DeleteGrant>()
    const deleted = await removeAccount(config, headers, grant)
    expect(deleted.status).toBe(204)
    expect(deleted.headers.get('x-account-apple-manual')).toBe(status === 200 ? '0' : '1')
    expect(fake.apple.revocations).toEqual(status === 200
      ? [{ client: config.APPLE_CLIENT_ID, token: 'web-reauth-refresh' }] : [])
  })

  it.each(['matched', 'mismatch', 'unavailable'])('原生 Apple 删号换码 %s，只有同 subject 可撤销，删号始终完成', async result => {
    const headers = bearer((await nativeSession()).access_token)
    const proof = await nativeDeleteProof(headers, 'native-subject', 'native-authorization-code')
    fake.apple.nativeIdentity = await identityToken(providers, 'apple', proof.nonce, config.APPLE_BUNDLE_ID, {
      sub: result === 'mismatch' ? 'another-subject' : 'native-subject',
    })
    fake.apple.refreshToken = 'native-reauth-refresh'
    if (result === 'unavailable') fake.apple.exchangeStatus = 503
    const auth = await post(config, nativeDeletePath, proof, headers)
    expect(auth.status).toBe(200)
    const grant = await auth.json<DeleteGrant>()
    expect(grant).toEqual({ account_id: (await me(headers)).id, deletion_token: expect.any(String), expires_in: expect.any(Number) })
    expect(grant.expires_in).toBeLessThanOrEqual(600)
    expect(await env.DB.prepare('SELECT count(*) AS n FROM sessions').first('n')).toBe(1)
    const response = await removeAccount(config, headers, grant)
    expect(response.status).toBe(204)
    expect(response.headers.get('x-account-apple-manual')).toBe(result === 'matched' ? '0' : '1')
    expect(fake.apple.revocations).toEqual(result === 'matched'
      ? [{ client: config.APPLE_BUNDLE_ID, token: 'native-reauth-refresh' }] : [])
  })
})

describe('发邮件', () => {
  it('SES SigV4 的签名匹配独立计算的固定向量', async () => {
    config.MAIL_PROVIDERS = 'ses:0'
    vi.setSystemTime(new Date('2026-11-28T18:00:00.000Z'))
    try {
      await sendMail(config, { to: 'owner@example.test', subject: 'Test', text: 'plain', html: '<p>plain</p>' })
    } finally {
      vi.useRealTimers()
    }
    const { headers } = fake.sesRequests[0]!
    expect(headers.get('x-amz-content-sha256')).toBe('4a7e1e218dc17e8096699a075f51585107e97d1139c1d4c06fe0d86caf506fd1')
    expect(headers.get('authorization')).toMatch(/Signature=72b1ff18007daab6ac2460793017017ba3ff1df0c86c3c1bf7d3b3fb108ab33c$/)
  })

  it('Resend 到月额九成后跳过，SES 记录收件和 SigV4 头', async () => {
    const month = new Date().toISOString().slice(0, 7)
    await env.DB.prepare("INSERT INTO mail_usage VALUES ('resend', ?, 9)").bind(month).run()
    await emailLogin()
    expect(fake.deliveries.map(delivery => delivery.provider)).toEqual(['ses'])
    const { headers, body } = fake.sesRequests[0]!
    expect(headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=ses-test\/\d{8}\/us-east-1\/ses\/aws4_request, .*Signature=[0-9a-f]{64}$/)
    expect(headers.get('x-amz-security-token')).toBe('ses-test-session')
    expect(headers.get('x-amz-content-sha256')).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.parse(body).Destination.ToAddresses).toEqual(['owner@example.test'])
    expect(await env.DB.prepare("SELECT sent FROM mail_usage WHERE provider = 'ses'").first('sent')).toBe(1)
    expect(await env.DB.prepare("SELECT sent FROM mail_usage WHERE provider = 'resend'").first('sent')).toBe(9)
  })

  it.each([400, 429])('Resend 明确拒绝 (%s) 自动换家，只有接受的服务商才计数', async status => {
    fake.status.resend = status
    await emailLogin()
    expect(fake.deliveries.map(delivery => delivery.provider)).toEqual(['resend', 'ses'])
    expect((await env.DB.prepare('SELECT provider, sent FROM mail_usage').all()).results).toEqual([{ provider: 'ses', sent: 1 }])
    expect(await env.DB.prepare('SELECT count(*) AS count FROM mail_reservations').first('count')).toBe(0)
  })

  it.each([0, 502, 503])('发信结果不明 (%s) 不换家，计入额度且保留可兑换的验证码', async status => {
    fake.status.resend = status
    if (status === 503) fake.emptyResendError()
    const email = 'owner@example.test'
    const res = await form(config, '/login/email', { email })
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('已发送，收不到可以再发一次')
    const challenge = html.match(/name="challenge" value="([^"]+)"/)![1]!
    expect(fake.deliveries.map(delivery => delivery.provider)).toEqual(['resend'])
    expect((await env.DB.prepare('SELECT provider, sent FROM mail_usage').all()).results).toEqual([{ provider: 'resend', sent: 1 }])
    const code = fake.deliveries[0]!.text.match(/\b\d{6}\b/)![0]
    expect((await form(config, '/login/email/verify', { email, code, challenge })).status).toBe(303)
  })

  it.each(['invalid-ses-path', 'missing-ses-secret'])('前置配置出错 %s 时跳过 SES，且不占月度额度', async kind => {
    config.MAIL_PROVIDERS = 'ses:0,resend:0'
    if (kind === 'invalid-ses-path') config.SES_URL += '/invalid'
    else delete config.SES_SECRET_ACCESS_KEY
    await emailLogin()
    expect(fake.deliveries.map(delivery => delivery.provider)).toEqual(['resend'])
    expect(fake.fetchFake.mock.calls.map(([url]) => url)).toEqual([config.TURNSTILE_VERIFY_URL, config.RESEND_URL])
    expect((await env.DB.prepare('SELECT provider, sent FROM mail_usage').all()).results).toEqual([{ provider: 'resend', sent: 1 }])
  })

  it('截断的发送响应按结果不明处理，保留后续可兑换的挑战', async () => {
    fake.overrideMailResponse('resend', new Response('{', { status: 429, headers: { 'content-length': '12' } }))
    const email = 'owner@example.test'
    const res = await form(config, '/login/email', { email })
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('已发送')
    expect(fake.fetchFake.mock.calls.map(([url]) => url)).toEqual([config.TURNSTILE_VERIFY_URL, config.RESEND_URL])
    expect(await env.DB.prepare('SELECT sent FROM mail_usage').first('sent')).toBe(1)
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM email_codes').first('count')).toBe(1)
    const challenge = html.match(/name="challenge" value="([^"]+)"/)![1]!
    const code = fake.deliveries[0]!.text.match(/\b\d{6}\b/)![0]
    expect((await form(config, '/login/email/verify', { email, code, challenge })).status).toBe(303)
  })

  it.each(['长度匹配的残缺 JSON', '首块后流报错', '其他服务商的错误体'])('4xx %s 按结果不明处理', async kind => {
    const partial = '{"statusCode":429,"name":"rate_limit_exceeded","message":'
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(partial + '"fake rejection"}'))
      },
      pull(controller) { controller.error(new Error('mail response interrupted')) },
    }, { highWaterMark: 0 })
    const response = kind === '首块后流报错' ? new Response(broken, { status: 429 })
      : kind === '其他服务商的错误体'
        ? Response.json({ __type: 'TooManyRequestsException', message: 'fake rejection' }, { status: 429 })
        : new Response(partial, { status: 429, headers: { 'content-length': String(partial.length), 'content-type': 'application/json' } })
    fake.overrideMailResponse('resend', response)
    const email = 'owner@example.test'
    const { code, challenge } = await emailLogin(email)
    expect(fake.fetchFake.mock.calls.map(([url]) => url)).toEqual([config.TURNSTILE_VERIFY_URL, config.RESEND_URL])
    expect(fake.deliveries.map(delivery => delivery.provider)).toEqual(['resend'])
    expect((await env.DB.prepare('SELECT provider, sent FROM mail_usage').all()).results).toEqual([{ provider: 'resend', sent: 1 }])
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM email_codes').first('count')).toBe(1)
    expect((await form(config, '/login/email/verify', { email, code, challenge })).status).toBe(303)
  })

  it('SES 429 的错误类型头正确但 JSON 残缺时保留计数和可兑换挑战', async () => {
    config.MAIL_PROVIDERS = 'ses:0,resend:0'
    const partial = '{"message":'
    fake.overrideMailResponse('ses', new Response(partial, {
      status: 429,
      headers: { 'content-type': 'application/json', 'content-length': String(partial.length), 'x-amzn-errortype': 'TooManyRequestsException' },
    }))
    const email = 'owner@example.test'
    const { code, challenge } = await emailLogin(email)
    expect(fake.fetchFake.mock.calls.map(([url]) => url)).toEqual([config.TURNSTILE_VERIFY_URL, config.SES_URL])
    expect((await env.DB.prepare('SELECT provider, sent FROM mail_usage').all()).results).toEqual([{ provider: 'ses', sent: 1 }])
    expect((await form(config, '/login/email/verify', { email, code, challenge })).status).toBe(303)
  })

  it('SES 的正常 429 匹配 SES 合同并换到 Resend', async () => {
    config.MAIL_PROVIDERS = 'ses:0,resend:0'
    fake.status.ses = 429
    await emailLogin()
    expect(fake.deliveries.map(delivery => delivery.provider)).toEqual(['ses', 'resend'])
    expect((await env.DB.prepare('SELECT provider, sent FROM mail_usage').all()).results).toEqual([{ provider: 'resend', sent: 1 }])
  })

  it('全局 UTC 日预算跨邮箱原子限制发码，次日恢复', async () => {
    config.MAIL_DAILY_BUDGET = '2'
    vi.setSystemTime(new Date('2026-11-28T23:59:59Z'))
    try {
      const responses = await Promise.all(Array.from({ length: 3 }, (_, i) =>
        form(config, '/login/email', { email: `owner${i}@example.test` })))
      expect(responses.map(res => res.status).sort()).toEqual([200, 200, 503])
      expect(await responses.find(res => res.status === 503)!.text()).toContain('邮件暂时发不出去')
      expect(fake.deliveries).toHaveLength(2)
      vi.setSystemTime(new Date('2026-11-29T00:00:00Z'))
      await emailLogin('next-day@example.test')
      expect(fake.deliveries).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('默认每日预算是 500，结果不明同样扣 1 次', async () => {
    delete config.MAIL_DAILY_BUDGET
    const day = new Date().toISOString().slice(0, 10)
    await env.DB.prepare('INSERT INTO mail_daily_usage VALUES (?, 499)').bind(day).run()
    fake.status.resend = 0
    await emailLogin('last-slot@example.test')
    expect((await form(config, '/login/email', { email: 'over-budget@example.test' })).status).toBe(503)
    expect(fake.deliveries).toHaveLength(1)
    expect(await env.DB.prepare('SELECT sent FROM mail_daily_usage').first('sent')).toBe(500)
  })

  it.each(['全部拒绝', '拒绝与未出站'])('%s 返回本地化错误，取消发送限额占位', async outcome => {
    fake.status.resend = 429
    fake.status.ses = 400
    if (outcome === '拒绝与未出站') delete config.SES_SECRET_ACCESS_KEY
    const res = await form(config, '/login/email', { email: 'owner@example.test' })
    expect(res.status).toBe(503)
    expect(await res.text()).toContain('邮件暂时发不出去')
    expect(await env.DB.prepare('SELECT sent FROM mail_daily_usage').first('sent')).toBe(1)
    for (const table of ['email_codes', 'mail_reservations', 'mail_usage']) {
      expect(await env.DB.prepare('SELECT count(*) AS count FROM ' + table).first('count')).toBe(0)
    }
  })
})

it('定时清理保留一小时发送记录，删除过期挑战和会话', async () => {
  const { response } = await native()
  expect(response.status).toBe(200)
  const device = await makeDevice()
  const cookie = await emailSession()
  await activationForm(device, cookie)
  const tokens = await response.json<TokenPair>()
  await joinChallenge((await computer()).id, bearer(tokens.access_token))
  await post(config, '/v1/auth/apple/native/challenge')
  await form(config, '/login/google', {})
  const db = env.DB
  await db.batch(['device_auth', 'oauth_requests', 'native_challenges', 'device_activation_forms', 'computer_join_challenges', 'sessions']
    .map(table => db.prepare(`UPDATE ${table} SET expires_at = ?`).bind(now())))
  await db.prepare('UPDATE email_codes SET expires_at = ?').bind(now()).run()
  await worker.scheduled({} as ScheduledController, config)
  for (const table of ['device_auth', 'oauth_requests', 'native_challenges', 'device_activation_forms',
    'computer_join_challenges', 'sessions', 'refresh_tokens']) {
    expect(await db.prepare('SELECT count(*) AS count FROM ' + table).first('count'), table).toBe(0)
  }
  expect(await (await post(config, '/v1/device/token', { device_code: device.device_code })).json()).toEqual({ error: 'expired_token' })
  expect(await db.prepare('SELECT count(*) AS count FROM email_codes').first('count')).toBe(1)
})
