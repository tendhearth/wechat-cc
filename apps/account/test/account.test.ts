import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { b64uEncode, relayIdFromPub } from '@wechat-cc/protocol'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src'
import { hash, hex, parseJwt, randomToken, sha256, utf8 } from '../src/crypto'
import type { AccountEnv } from '../src/env'
import { now } from '../src/http'
import { accountFor } from '../src/accounts'
import { sendMail } from '../src/mail'
import {
  bearer, browserCookie, fakeServices, form, identityToken, ORIGIN, post, request, setupProviders,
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
  await env.DB.batch(['accounts', 'email_codes', 'oauth_requests', 'native_challenges', 'device_auth',
    'mail_usage', 'mail_reservations', 'mail_daily_usage'].map(table => env.DB.prepare('DELETE FROM ' + table)))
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
    const sign = vi.spyOn(crypto.subtle, 'sign')
    const wrongAttempts = await Promise.all(Array.from({ length: 8 }, () =>
      form(config, '/login/email/verify', { email, challenge, code: wrong })))
    expect(wrongAttempts.map(res => res.status)).toEqual(Array(8).fill(401))
    expect(sign).toHaveBeenCalledTimes(5)
    expect((await form(config, '/login/email/verify', { email, code, challenge })).status).toBe(401)
    expect(sign).toHaveBeenCalledTimes(5)
    expect(await env.DB.prepare('SELECT attempts FROM email_codes').first('attempts')).toBe(5)
    expect((await redeemLink(link, browser)).status).toBe(303)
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

  it('链接 GET 可预取，只有原浏览器发起的同源 POST 能兑换一次', async () => {
    const email = 'owner@example.test'
    const { browser, code, challenge, link } = await emailLogin(email, '/activate')
    const path = link.slice(ORIGIN.length)
    expect((await request(config, path)).status).toBe(401)
    expect((await request(config, path, { headers: { cookie: '__Host-account-email=' + randomToken() } })).status).toBe(401)
    const page = await request(config, path, { headers: { cookie: browser } })
    expect(page.status).toBe(200)
    expect(page.headers.get('referrer-policy')).toBe('no-referrer')
    expect(page.headers.getSetCookie()).toHaveLength(0)
    expect(await page.text()).toContain('<form method="post" action="/login/email/link">')
    expect((await request(config, path, { headers: { cookie: browser } })).status).toBe(200)
    expect((await redeemLink(link, browser, 'https://other.test')).status).toBe(403)
    expect((await redeemLink(link, undefined)).status).toBe(401)
    const data = new URLSearchParams({ t: new URL(link).searchParams.get('t')! })
    expect((await request(config, '/login/email/link', {
      method: 'POST', body: data, headers: { cookie: browser, origin: 'null', 'sec-fetch-site': 'cross-site' },
    })).status).toBe(403)
    const res = await request(config, '/login/email/link', {
      method: 'POST', body: data, headers: { cookie: browser, origin: 'null', 'sec-fetch-site': 'same-origin' },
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
    fake.jwks.keys.push({ ...await crypto.subtle.exportKey('jwk', providers.impostor.publicKey), kid: 'rotated-key', alg: 'RS256' })
    expect((await webOAuth('google', {}, false, 'rotated-key')).status).toBe(303)
    expect((await webOAuth('google')).status).toBe(303)
    expect((await webOAuth('google', {}, false, 'unknown-key')).status).toBe(401)
    expect(fake.jwks.requests).toEqual(['google', 'apple', 'google', 'google'])
  })

  it('并发首次验证合并同一提供方的 JWKS 请求', async () => {
    config.APPLE_JWKS_URL += '?case=coalesce'
    fake.jwks.cacheControl = 'max-age=600'
    const results = await Promise.all([native(), native()])
    expect(results.map(({ response }) => response.status)).toEqual([200, 200])
    expect(fake.jwks.requests).toEqual(['apple'])
  })

  it('JWKS 初次读取可命中 Cache API，不必请求故障的上游', async () => {
    config.APPLE_JWKS_URL += '?case=shared-cache'
    fake.jwks.status = 503
    const cacheKey = new URL('/.well-known/internal/oauth-jwks/apple', ORIGIN)
    cacheKey.searchParams.set('source', config.APPLE_JWKS_URL)
    const shared = { keys: [providers.jwk], expiresAt: now() + 600 }
    await caches.default.put(cacheKey.toString(), Response.json(shared, { headers: { 'cache-control': 'max-age=600' } }))
    expect((await native()).response.status).toBe(200)
    expect(fake.jwks.requests).toHaveLength(0)
  })

  it.each([503, 0])('JWKS 上游失败 (%s) 返回 provider_unavailable', async status => {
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
    const { keys } = await (await request(config, '/.well-known/jwks.json')).json<{ keys: (JsonWebKey & { kid: string })[] }>()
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
    expect(await (await request(config, path, { headers: { cookie } })).text()).toContain(device.user_code)
    expect((await form(config, '/activate', { user_code: device.user_code, decision: 'approve' },
      cookie, 'https://other.test')).status).toBe(403)
    expect((await form(config, '/activate', { user_code: device.user_code, decision: 'approve' }, cookie)).status).toBe(200)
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
    await form(config, '/activate', { user_code: device.user_code, decision: 'approve' }, cookie)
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

  it('授权确认展示账号、请求方自述的客户端名、权限和醒目核对码', async () => {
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
    expect(html).toContain('<strong>核对这串码和你电脑屏幕上的一样：' + device.user_code + '</strong>')
  })

  it('设备领取的会话不能删号，需要近期直接登录', async () => {
    const device = await makeDevice()
    const cookie = await emailSession()
    await form(config, '/activate', { user_code: device.user_code, decision: 'approve' }, cookie)
    const res = await post(config, '/v1/device/token', { device_code: device.device_code })
    expect(res.status).toBe(200)
    const tokens = await res.json<TokenPair>()
    const deletion = await request(config, '/v1/me', { method: 'DELETE', headers: bearer(tokens.access_token) })
    expect(deletion.status).toBe(403)
    expect(await deletion.json()).toEqual({ error: 'reauth_required' })
  })

  it('拒绝设备返回 access_denied，过期或未知代码返回 expired_token', async () => {
    const cookie = await emailSession()
    const denied = await makeDevice()
    expect((await form(config, '/activate', { user_code: denied.user_code, decision: 'deny' }, cookie)).status).toBe(200)
    const poll = (device_code: string) => post(config, '/v1/device/token', { device_code })
    expect(await (await poll(denied.device_code)).json()).toEqual({ error: 'access_denied' })
    const expired = await makeDevice()
    await env.DB.prepare('UPDATE device_auth SET expires_at = ? WHERE user_code = ?').bind(now(), expired.user_code).run()
    expect(await (await poll(expired.device_code)).json()).toEqual({ error: 'expired_token' })
    expect(await (await poll(randomToken())).json()).toEqual({ error: 'expired_token' })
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

  it('过期登录会话删号返回 reauth_required，刷新不延长重新认证时限', async () => {
    const cookie = await emailSession()
    const tokens = await nativeSession()
    const start = Date.now()
    vi.setSystemTime(start + 600_000)
    try {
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
      expect((await request(config, '/v1/me', { method: 'DELETE', headers: fresh })).status).toBe(204)
    } finally {
      vi.useRealTimers()
    }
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
    await form(config, '/activate', { user_code: device.user_code, decision: 'approve' }, cookie)
    expect((await request(config, '/v1/me', { method: 'DELETE', headers: { cookie } })).status).toBe(403)
    expect((await request(config, '/v1/me', { method: 'DELETE', headers })).status).toBe(204)
    for (const table of ['accounts', 'identities', 'phones', 'computers', 'sessions', 'refresh_tokens', 'email_codes', 'device_auth', 'computer_join_challenges']) {
      expect(await env.DB.prepare('SELECT count(*) AS count FROM ' + table).first('count'), table).toBe(0)
    }
    expect(await env.DB.prepare('SELECT sent FROM mail_usage').first('sent')).toBe(1)
    expect(await env.DB.prepare('SELECT sent FROM mail_daily_usage').first('sent')).toBe(1)
    expect((await request(config, '/v1/me', { headers })).status).toBe(401)
    expect((await request(config, '/v1/me', { headers: { cookie } })).status).toBe(401)
  })
})

it('删除后，已经领取的旧邮箱码也不能重建账号', async () => {
  const cookie = await emailSession()
  const email = 'owner@example.test'
  const codeId = await env.DB.prepare('SELECT id FROM email_codes WHERE used_at IS NOT NULL').first<string>('id')
  expect((await request(config, '/v1/me', { method: 'DELETE', headers: { origin: ORIGIN, cookie } })).status).toBe(204)
  await expect(accountFor(env.DB, 'email', email, email, { emailCodeId: codeId })).rejects.toMatchObject({ code: 'invalid_code' })
  expect(await env.DB.prepare('SELECT count(*) AS count FROM accounts').first('count')).toBe(0)
})

it('删号前启动的 Apple 登录回调仍会建立新账号，旧电脑不会复现', async () => {
  const previous = bearer((await nativeSession()).access_token)
  const { id } = await me(previous)
  await env.DB.prepare('INSERT INTO computers VALUES (?, ?, ?, ?, ?)').bind((await computer()).id, id, 'Office', now(), now()).run()
  const { nonce } = await (await post(config, '/v1/auth/apple/native/challenge')).json<{ nonce: string }>()
  const identity = await identityToken(providers, 'apple', nonce, config.APPLE_BUNDLE_ID, { sub: 'native-subject' })
  expect((await request(config, '/v1/me', { method: 'DELETE', headers: previous })).status).toBe(204)
  const res = await post(config, '/v1/auth/apple/native', { nonce, identityToken: identity })
  expect(res.status).toBe(200)
  const current = bearer((await res.json<TokenPair>()).access_token)
  expect((await me(current)).id).not.toBe(id)
  expect(await (await request(config, '/v1/computers', { headers: current })).json()).toEqual({ computers: [] })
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

  it.each([400, 429, 503])('Resend 明确拒绝 (%s) 自动换家，只有接受的服务商才计数', async status => {
    fake.status.resend = status
    await emailLogin()
    expect(fake.deliveries.map(delivery => delivery.provider)).toEqual(['resend', 'ses'])
    expect((await env.DB.prepare('SELECT provider, sent FROM mail_usage').all()).results).toEqual([{ provider: 'ses', sent: 1 }])
    expect(await env.DB.prepare('SELECT count(*) AS count FROM mail_reservations').first('count')).toBe(0)
  })

  it.each([0, 503])('发信结果不明 (%s) 不换家，计入额度且保留可兑换的验证码', async status => {
    fake.status.resend = status
    fake.emptyResendError()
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

  it('全失败返回本地化错误，取消发送限额占位', async () => {
    fake.status.resend = 429
    fake.status.ses = 503
    const res = await form(config, '/login/email', { email: 'owner@example.test' })
    expect(res.status).toBe(503)
    expect(await res.text()).toContain('邮件暂时发不出去')
    for (const table of ['email_codes', 'mail_reservations', 'mail_usage']) {
      expect(await env.DB.prepare('SELECT count(*) AS count FROM ' + table).first('count')).toBe(0)
    }
  })
})

it('定时清理保留一小时发送记录，删除过期挑战和会话', async () => {
  const { response } = await native()
  expect(response.status).toBe(200)
  await emailLogin()
  const device = await makeDevice()
  await post(config, '/v1/auth/apple/native/challenge')
  await form(config, '/login/google', {})
  const db = env.DB
  await db.batch(['device_auth', 'oauth_requests', 'native_challenges', 'sessions']
    .map(table => db.prepare(`UPDATE ${table} SET expires_at = ?`).bind(now())))
  await db.prepare('UPDATE email_codes SET expires_at = ?').bind(now()).run()
  await worker.scheduled({} as ScheduledController, config)
  for (const table of ['device_auth', 'oauth_requests', 'native_challenges', 'sessions', 'refresh_tokens']) {
    expect(await db.prepare('SELECT count(*) AS count FROM ' + table).first('count'), table).toBe(0)
  }
  expect(await (await post(config, '/v1/device/token', { device_code: device.device_code })).json()).toEqual({ error: 'expired_token' })
  expect(await db.prepare('SELECT count(*) AS count FROM email_codes').first('count')).toBe(1)
})
