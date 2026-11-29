import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { b64uEncode, relayIdFromPub } from '@wechat-cc/protocol'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src'
import { hash, parseJwt, randomToken, utf8 } from '../src/crypto'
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
    'mail_usage', 'mail_reservations'].map(table => env.DB.prepare('DELETE FROM ' + table)))
  fake = fakeServices(providers, config)
})
afterEach(() => vi.restoreAllMocks())

async function emailLogin(email = 'owner@example.test', next = '/') {
  const res = await form(config, '/login/email', { email, next })
  expect(res.status).toBe(200)
  const browser = browserCookie(res, '__Host-account-email')
  const text = fake.deliveries.at(-1)!.text
  return { browser, code: text.match(/\b\d{6}\b/)![0], link: text.match(/https:\/\/\S+/)![0] }
}

async function emailSession(email = 'owner@example.test') {
  const { code } = await emailLogin(email)
  const res = await form(config, '/login/email/verify', { email, code })
  expect(res.status).toBe(303)
  return browserCookie(res)
}

async function webOAuth(provider: OAuth, overrides: Record<string, unknown> = {}, badSignature = false) {
  const start = await form(config, '/login/' + provider, { next: '/activate' })
  expect(start.status).toBe(303)
  const auth = new URL(start.headers.get('location')!)
  const nonce = auth.searchParams.get('nonce')!
  const state = auth.searchParams.get('state')!
  const client = provider === 'google' ? config.GOOGLE_CLIENT_ID : config.APPLE_CLIENT_ID
  const cookie = browserCookie(start, '__Host-account-' + provider)
  fake.oauthResponse(await identityToken(providers, provider, nonce, client, overrides, badSignature),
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
    const { code, link } = await emailLogin(email)
    const delivery = fake.deliveries[0]!
    expect(delivery.to).toBe(email)
    expect(delivery.html).toContain(code)
    expect(delivery.subject).toContain('登录')
    const row = await env.DB.prepare('SELECT code_hash, link_hash FROM email_codes').first<{ code_hash: string; link_hash: string }>()
    expect(row?.code_hash).toMatch(/^[\w-]{43}$/)
    expect(row?.code_hash).not.toBe(await hash(code))
    expect(row?.link_hash).toBe(await hash(new URL(link).searchParams.get('t')!))
    const res = await form(config, '/login/email/verify', { email, code })
    expect(res.status).toBe(303)
    expect(res.headers.getSetCookie()[0]).toContain('HttpOnly; Secure; SameSite=Lax')
    expect((await me({ cookie: browserCookie(res) })).email).toBe(email)
    expect((await form(config, '/login/email/verify', { email, code })).status).toBe(401)
  })

  it('发第二封后，首次提交的表单仍能验证第一封', async () => {
    const email = 'owner@example.test'
    const first = await form(config, '/login/email', { email })
    const firstCode = fake.deliveries[0]!.text.match(/\b\d{6}\b/)![0]
    const challenge = (await first.text()).match(/name="challenge" value="([^"]+)"/)![1]!
    await emailLogin(email)
    expect((await form(config, '/login/email/verify', { email, code: firstCode, challenge })).status).toBe(303)
  })

  it('五次尝试后拒绝，验证码和链接满十分钟失效', async () => {
    const email = 'owner@example.test'
    const { code } = await emailLogin(email)
    const wrong = code === '000000' ? '000001' : '000000'
    for (let i = 0; i < 5; i++) expect((await form(config, '/login/email/verify', { email, code: wrong })).status).toBe(401)
    expect((await form(config, '/login/email/verify', { email, code })).status).toBe(401)
    expect(await env.DB.prepare('SELECT attempts FROM email_codes').first('attempts')).toBe(5)
    const other = 'other@example.test'
    const sent = await emailLogin(other)
    await env.DB.prepare('UPDATE email_codes SET expires_at = ? WHERE email = ?').bind(now(), other).run()
    expect((await form(config, '/login/email/verify', { email: other, code: sent.code })).status).toBe(401)
    expect((await request(config, sent.link.slice(ORIGIN.length), { headers: { cookie: sent.browser } })).status).toBe(401)
  })

  it('同一邮箱每小时五封，并发提交也只能发五封', async () => {
    const responses = await Promise.all(Array.from({ length: 6 }, () =>
      form(config, '/login/email', { email: 'Owner@example.test' })))
    expect(responses.map(res => res.status).sort()).toEqual([200, 200, 200, 200, 200, 429])
    expect(fake.deliveries).toHaveLength(5)
    expect(responses.find(res => res.status === 429)?.headers.get('retry-after')).toBe('3600')
  })

  it('链接只在原浏览器有效，并且和验证码共用一次机会', async () => {
    const email = 'owner@example.test'
    const { browser, code, link } = await emailLogin(email, '/activate')
    const path = link.slice(ORIGIN.length)
    expect((await request(config, path)).status).toBe(401)
    expect((await request(config, path, { headers: { cookie: '__Host-account-email=' + randomToken() } })).status).toBe(401)
    const res = await request(config, path, { headers: { cookie: browser } })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/activate')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect((await form(config, '/login/email/verify', { email, code })).status).toBe(401)
    expect((await request(config, path, { headers: { cookie: browser } })).status).toBe(401)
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

  it('合并三种方式的同一邮箱，Apple 私密转发地址按 subject 隔离', async () => {
    const cookie = await emailSession()
    const owner = await me({ cookie })
    for (const provider of ['google', 'apple'] as const) {
      const res = await webOAuth(provider, { email: 'OWNER@example.test' })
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
})

describe('会话和 JWKS', () => {
  it('刷新令牌每次轮换；并发重放撤销整条链和旧访问令牌', async () => {
    const original = await nativeSession()
    const refresh = (token: string) => post(config, '/v1/token/refresh', { refresh_token: token })
    const first = await refresh(original.refresh_token)
    expect(first.status).toBe(200)
    const next = await first.json<TokenPair>()
    expect(next.refresh_token).not.toBe(original.refresh_token)
    expect(await env.DB.prepare('SELECT count(*) AS count FROM refresh_tokens WHERE token_hash = ?')
      .bind(await hash(original.refresh_token)).first('count')).toBe(1)
    expect(await env.DB.prepare('SELECT count(*) AS count FROM refresh_tokens WHERE token_hash = ?')
      .bind(original.refresh_token).first('count')).toBe(0)
    const statuses = await Promise.all([refresh(next.refresh_token), refresh(next.refresh_token)])
    expect(statuses.some(res => res.status === 401)).toBe(true)
    for (const res of statuses) {
      if (res.status !== 200) continue
      const pair = await res.json<TokenPair>()
      expect((await refresh(pair.refresh_token)).status).toBe(401)
      expect((await request(config, '/v1/me', { headers: bearer(pair.access_token) })).status).toBe(401)
    }
    expect((await request(config, '/v1/me', { headers: bearer(original.access_token) })).status).toBe(401)
    expect(await env.DB.prepare('SELECT count(*) AS count FROM refresh_tokens').first('count')).toBe(0)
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

async function makeDevice() {
  return (await post(config, '/v1/device/code')).json<Device>()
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
    const results = await Promise.all([poll(), poll()])
    expect(results.map(res => res.status).sort()).toEqual([200, 400])
    const tokens = await results.find(res => res.ok)!.json<TokenPair>()
    expect((await me(bearer(tokens.access_token))).id).toBe((await me({ cookie })).id)
    expect(await (await poll()).json()).toEqual({ error: 'expired_token' })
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
    async claim(account: string, ts = now(), computerId = id) {
      const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', key.privateKey,
        utf8(`tendhearth/account/v1/join:${account}:${computerId}:${ts}`)))
      return { computerId, name: 'Office', pub: b64uEncode(pub), sig: b64uEncode(sig), ts }
    },
    id,
  }
}

describe('电脑与删除账号', () => {
  it('确认中继 id、签名、时间及归属，同一账号可重试和移除', async () => {
    const a = bearer((await nativeSession('a')).access_token)
    const b = bearer((await nativeSession('b', 'other@example.test')).access_token)
    const account = (await me(a)).id
    const other = (await me(b)).id
    const pc = await computer()
    const claim = await pc.claim(account)
    const join = (data: typeof claim, headers = a) => post(config, '/v1/computers/join', data, headers)
    expect((await join({ ...claim, sig: b64uEncode(new Uint8Array(64)) })).status).toBe(401)
    expect((await join(await pc.claim(account, now(), (await computer()).id))).status).toBe(401)
    expect(await (await join(await pc.claim(account, now() - 301))).json()).toEqual({ error: 'stale_signature' })
    expect(await (await join(await pc.claim(account, now() + 301))).json()).toEqual({ error: 'stale_signature' })
    const joined = await (await join(claim)).json<{ added_at: number }>()
    const updated = await (await join({ ...claim, name: 'Desk' })).json()
    expect(updated).toMatchObject({ computerId: pc.id, name: 'Desk', added_at: joined.added_at })
    expect((await join(await pc.claim(other), b)).status).toBe(409)
    const path = '/v1/computers/' + pc.id
    expect((await request(config, path, { method: 'DELETE', headers: b })).status).toBe(404)
    expect(await (await request(config, '/v1/computers', { headers: a })).json()).toMatchObject({ computers: [{ computerId: pc.id, name: 'Desk' }] })
    expect((await request(config, path, { method: 'DELETE', headers: a })).status).toBe(204)
    expect((await join(await pc.claim(other), b)).status).toBe(200)
  })

  it('删除账号级联清除各表，只保留全局发送计数', async () => {
    const cookie = await emailSession()
    const tokens = await nativeSession()
    const headers = bearer(tokens.access_token)
    const { id } = await me(headers)
    const pc = await computer()
    expect((await post(config, '/v1/computers/join', await pc.claim(id), headers)).status).toBe(200)
    await env.DB.prepare('INSERT INTO phones VALUES (?, ?, ?, ?)').bind(id, 'ab123456', 'Phone', now()).run()
    const device = await makeDevice()
    await form(config, '/activate', { user_code: device.user_code, decision: 'approve' }, cookie)
    expect((await request(config, '/v1/me', { method: 'DELETE', headers: { cookie } })).status).toBe(403)
    expect((await request(config, '/v1/me', { method: 'DELETE', headers })).status).toBe(204)
    for (const table of ['accounts', 'identities', 'phones', 'computers', 'sessions', 'refresh_tokens', 'email_codes', 'device_auth']) {
      expect(await env.DB.prepare('SELECT count(*) AS count FROM ' + table).first('count'), table).toBe(0)
    }
    expect(await env.DB.prepare('SELECT sent FROM mail_usage').first('sent')).toBe(1)
    expect((await request(config, '/v1/me', { headers })).status).toBe(401)
    expect((await request(config, '/v1/me', { headers: { cookie } })).status).toBe(401)
  })
})

it('删除后，已经领取的旧邮箱码也不能重建账号', async () => {
  const cookie = await emailSession()
  const email = 'owner@example.test'
  const codeId = await env.DB.prepare('SELECT id FROM email_codes WHERE used_at IS NOT NULL').first<string>('id')
  expect((await request(config, '/v1/me', { method: 'DELETE', headers: { origin: ORIGIN, cookie } })).status).toBe(204)
  await expect(accountFor(env.DB, 'email', email, email, codeId!)).rejects.toMatchObject({ code: 'invalid_code' })
  expect(await env.DB.prepare('SELECT count(*) AS count FROM accounts').first('count')).toBe(0)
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

  it.each([429, 503, 0])('Resend 出错 (%s) 自动换家，只有成功才计数', async status => {
    fake.status.resend = status
    await emailLogin()
    expect(fake.deliveries.map(delivery => delivery.provider)).toEqual(['resend', 'ses'])
    expect((await env.DB.prepare('SELECT provider, sent FROM mail_usage').all()).results).toEqual([{ provider: 'ses', sent: 1 }])
    expect(await env.DB.prepare('SELECT count(*) AS count FROM mail_reservations').first('count')).toBe(0)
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
