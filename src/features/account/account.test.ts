import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountStatusResponse } from '@wechat-cc/protocol/desktop-api'
import { readJsonFile } from '../../lib/read-json-file'
import {
  FAKE_ACCOUNT_EMAIL, FAKE_ACCOUNT_ID, FAKE_DEVICE_CODE, FAKE_NONCE, FAKE_REFRESH, FAKE_USER_CODE,
  fakeAccountCredentials, fakeDeviceCode, verifyFakeComputerJoin,
} from '../../test-support/fake-account-service'
import { makeAccount, type Account } from './account'
import { resolveAccountOrigin } from './client'

const ORIGIN = 'https://account.example.test'
const START = Date.UTC(2026, 10, 20)
const fault = (error: string, status = 400) => Response.json({ error }, { status })
let stateDir: string
let file: string
let accounts: Account[]

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'cc-account-'))
  file = join(stateDir, 'account-session.json')
  accounts = []
})
afterEach(async () => {
  await Promise.all(accounts.map(account => account.stop()))
  rmSync(stateDir, { recursive: true, force: true })
})

function setup(opts: {
  poll?: () => Response | Promise<Response>
  refresh?: () => Response | Promise<Response>
  join?: () => Response | Promise<Response>
  logout?: () => Response | Promise<Response>
  code?: (code: ReturnType<typeof fakeDeviceCode>) => Response | Promise<Response>
  profile?: () => Response
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
  lifetime?: number
} = {}) {
  let now = START
  let loginCount = 0
  const name = '书房 🌿'.repeat(20)
  const requests: string[] = []
  const waits: number[] = []
  const signed = vi.fn(verifyFakeComputerJoin)
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = url.slice(ORIGIN.length)
    const headers = new Headers(init.headers)
    const body = (init.body ? JSON.parse(String(init.body)) : {}) as Record<string, string>
    requests.push(path)
    switch (path) {
      case '/v1/device/code': {
        expect(body.client_name).toBe(Array.from(name).slice(0, 60).join('').trimEnd())
        const response = fakeDeviceCode(ORIGIN, 5, loginCount++ === 0 ? FAKE_USER_CODE : 'JKLM-NPQR')
        return opts.code?.(response) ?? Response.json({ ...response, expires_in: opts.lifetime ?? response.expires_in })
      }
      case '/v1/device/token':
        expect(body).toEqual({ device_code: FAKE_DEVICE_CODE })
        return opts.poll?.() ?? Response.json(fakeAccountCredentials(now))
      case '/v1/me':
        expect(headers.get('authorization')).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/)
        return opts.profile?.() ?? Response.json({ id: FAKE_ACCOUNT_ID, email: FAKE_ACCOUNT_EMAIL })
      case '/v1/computers/join/challenge':
        expect(body.computerId).toMatch(/^r[a-z2-7]{26}$/)
        expect(headers.has('authorization')).toBe(true)
        return Response.json({ nonce: FAKE_NONCE, expires_in: 300 })
      case '/v1/computers/join':
        expect(headers.has('authorization')).toBe(true)
        if (!await signed(body)) return fault('invalid_signature', 401)
        return opts.join?.() ?? Response.json({ computerId: body.computerId })
      case '/v1/token/refresh':
        expect(body.refresh_token).toBe(FAKE_REFRESH)
        expect(readJsonFile(file)).toEqual({ origin: ORIGIN, rotating: true })
        return opts.refresh?.() ?? Response.json(fakeAccountCredentials(now, 'S'.repeat(43)))
      case '/v1/logout':
        expect(headers.has('authorization')).toBe(false)
        expect(body).toEqual({ refresh_token: FAKE_REFRESH })
        expect(existsSync(file)).toBe(false)
        return opts.logout?.() ?? new Response(null, { status: 204 })
      default: throw new Error('unexpected fake-account route')
    }
  }) as typeof fetch
  const config = {
    stateDir, enabled: true, origin: ORIGIN, computerName: name, now: () => now, fetch: fetcher,
    wait: async (ms: number, signal: AbortSignal) => {
      waits.push(ms)
      if (opts.wait) await opts.wait(ms, signal)
      now += ms
    },
  }
  const start = () => {
    const account = makeAccount(config)
    accounts.push(account)
    return account
  }
  const account = start()
  return { account, requests, waits, signed, start, advance: (ms: number) => { now += ms } }
}

const settle = async (account: Account, state = 'signed_in') =>
  expect.poll(() => {
    const view = account.status()
    return view.state === 'signed_in' && view.joining ? 'joining' : view.state
  }).toBe(state)

describe('desktop account', () => {
  it.each([undefined, false])('keeps the existing session inactive when enabled is %s', async enabled => {
    // An origin change would discard this session if account initialization ran.
    const original = JSON.stringify({ origin: ORIGIN, ...fakeAccountCredentials(START) })
    writeFileSync(file, original)
    const fetcher = vi.fn<typeof fetch>()
    const account = makeAccount({ stateDir, enabled, origin: 'https://another.example.test', fetch: fetcher })
    accounts.push(account)
    const status = { state: 'disabled' }
    expect(account.status()).toEqual(status)
    expect(account.joinedBinding()).toBeNull()
    for (const operation of [account.login, account.join, account.logout, account.cancel]) {
      expect(await operation()).toEqual({ ok: false, status, error: 'account_disabled' })
    }
    expect(fetcher).not.toHaveBeenCalled()
    expect(readFileSync(file, 'utf8')).toBe(original)
  })

  it('reports only the joined binding, keeps its generation through refresh, and fails closed on disk errors', async () => {
    let profiles = 0
    const { account, advance, requests } = setup({
      profile: () => ++profiles === 1 ? fault('internal_error', 500) : Response.json({ id: FAKE_ACCOUNT_ID, email: FAKE_ACCOUNT_EMAIL }),
    })
    const changed = vi.fn()
    const off = account.onJoinedBindingChange(changed)
    expect(account.joinedBinding()).toBeNull()
    await account.login()
    await settle(account)
    const binding = account.joinedBinding()
    expect(binding).toEqual({ accountId: FAKE_ACCOUNT_ID, accountOrigin: ORIGIN, generation: expect.any(Number) })
    expect(changed).toHaveBeenCalledExactlyOnceWith(binding)
    advance(850_000)
    expect((await account.join()).ok).toBe(true)
    expect(requests.filter(p => p === '/v1/token/refresh')).toHaveLength(1)
    expect(await account.withJoinedBinding(value => value)).toEqual(binding)
    expect(changed).toHaveBeenCalledTimes(1)
    const original = readFileSync(file, 'utf8')
    writeFileSync(file, '{')
    expect(account.joinedBinding()).toBeNull()
    expect(changed).toHaveBeenLastCalledWith(null)
    writeFileSync(file, original)
    expect(account.joinedBinding()?.generation).toBeGreaterThan(binding!.generation)
    off()
  })

  it('waits through pending and repeated slow_down, signs the join and persists only the session', async () => {
    const errors = ['authorization_pending', 'slow_down', 'slow_down']
    const { account, requests, waits, signed, start } = setup({
      poll: () => errors.length ? fault(errors.shift()!) : Response.json(fakeAccountCredentials(START + 35_000)),
    })
    expect(await account.status()).toEqual({ state: 'signed_out' })
    expect(await account.login()).toEqual({ ok: true, status: { state: 'pending', attemptId: expect.any(String), userCode: FAKE_USER_CODE,
      verificationUri: ORIGIN + '/activate?code=' + FAKE_USER_CODE, expiresAt: START + 600_000 } })
    await settle(account)
    const view = { state: 'signed_in', email: FAKE_ACCOUNT_EMAIL, joined: true, remoteEnabled: false }
    expect(await account.status()).toEqual(view)
    expect(waits).toEqual([5000, 5000, 10_000, 15_000])
    expect(requests).toEqual(['/v1/device/code', ...Array(4).fill('/v1/device/token'),
      '/v1/computers/join/challenge', '/v1/computers/join', '/v1/me'])
    expect(await signed.mock.results[0]!.value).toBe(true)
    expect(await verifyFakeComputerJoin({ ...signed.mock.calls[0]![0], name: 'different name' })).toBe(false)
    expect(Object.keys(readJsonFile<object>(file)).sort()).toEqual(['accessToken', 'accountId', 'email', 'expiresAt', 'joined', 'origin', 'refreshToken'])
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    await account.stop()
    expect(await start().status()).toEqual(view)
  })

  it('只读当前手机连接配置', async () => {
    const { account } = setup()
    const config = join(stateDir, 'agent-config.json')
    await account.login()
    await settle(account)
    expect(account.status()).toMatchObject({ joined: true, remoteEnabled: false })
    expect(existsSync(config)).toBe(false)

    for (const [remote_tunnel, relay_v2_url, remoteEnabled] of [
      [false, 'wss://custom.example', false],
      [true, '   ', false],
      [true, 'wss://custom.example', true],
      [false, 'wss://custom.example', false],
    ] as const) {
      const saved = JSON.stringify({ remote_tunnel, relay_v2_url })
      writeFileSync(config, saved)
      expect(AccountStatusResponse.parse(account.status())).toEqual({
        state: 'signed_in', email: FAKE_ACCOUNT_EMAIL, joined: true, remoteEnabled,
      })
      expect(readFileSync(config, 'utf8')).toBe(saved)
    }
  })

  it.each([
    ['expired_token', 'account_login_expired'],
    ['access_denied', 'account_login_denied'],
  ])('ends polling on %s', async (remote, error) => {
    const { account, waits } = setup({ poll: () => fault(remote) })
    await account.login()
    await settle(account, 'signed_out')
    expect(await account.status()).toEqual({ state: 'signed_out', error })
    expect(waits).toEqual([5000])
    expect(existsSync(file)).toBe(false)
  })

  it('expires locally without polling outside the authorization window', async () => {
    const { account, requests, waits } = setup({ lifetime: 4 })
    await account.login()
    await settle(account, 'signed_out')
    expect(await account.status()).toEqual({ state: 'signed_out', error: 'account_login_expired' })
    expect(waits).toEqual([4000])
    expect(requests).toEqual(['/v1/device/code'])
  })

  it('supersedes an in-flight poll and cancels its replacement', async () => {
    const oldPoll = Promise.withResolvers<Response>()
    const newWait = Promise.withResolvers<void>()
    let second = false
    const { account, requests } = setup({
      poll: () => oldPoll.promise, wait: async () => { if (second) await newWait.promise },
    })
    await account.login()
    await expect.poll(() => requests.includes('/v1/device/token')).toBe(true)
    second = true
    expect(await account.login()).toMatchObject({ ok: true, status: { state: 'pending', userCode: 'JKLM-NPQR' } })
    oldPoll.resolve(Response.json(fakeAccountCredentials(START)))
    await new Promise(resolve => setImmediate(resolve))
    expect(requests).not.toContain('/v1/computers/join/challenge')
    expect(existsSync(file)).toBe(false)
    expect(account.cancel()).toEqual({ ok: true, status: { state: 'signed_out' } })
    newWait.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(requests.filter(path => path === '/v1/device/token')).toHaveLength(1)
  })

  it('keeps the login after a failed join and gets a fresh challenge on retry', async () => {
    let attempts = 0
    const { account, requests } = setup({ join: () => ++attempts === 1 ? fault('computer_already_joined', 409) : Response.json({}) })
    await account.login()
    await settle(account)
    expect(await account.status()).toEqual({ state: 'signed_in', email: FAKE_ACCOUNT_EMAIL, joined: false, error: 'account_join_failed' })
    expect(await account.join()).toEqual({ ok: true, status: { state: 'signed_in', email: FAKE_ACCOUNT_EMAIL, joined: true, remoteEnabled: false } })
    expect(requests.filter(p => p.endsWith('/challenge'))).toHaveLength(2)
  })

  it('retains the join and recovers the email after a transient profile failure', async () => {
    let attempts = 0
    const { account, advance } = setup({
      profile: () => ++attempts === 1 ? fault('internal_error', 500)
        : Response.json({ id: FAKE_ACCOUNT_ID, email: FAKE_ACCOUNT_EMAIL }),
    })
    await account.login()
    await settle(account)
    expect(await account.status()).toMatchObject({ state: 'signed_in', joined: true, email: undefined })
    expect(attempts).toBe(1)
    advance(60_000)
    expect(await account.status()).toMatchObject({ state: 'signed_in', joined: true, email: undefined })
    expect(attempts).toBe(1)
    expect(await account.join()).toEqual({ ok: true, status: { state: 'signed_in', joined: true, email: FAKE_ACCOUNT_EMAIL, remoteEnabled: false } })
    expect(attempts).toBe(2)
  })

  it('coalesces concurrent refreshes and saves the replacement', async () => {
    let joinAttempts = 0
    const { account, advance, requests } = setup({ join: () => ++joinAttempts === 1 ? fault('conflict', 409) : Response.json({}) })
    await account.login()
    await settle(account)
    advance(850_000)
    const before = requests.length
    expect(account.status().state).toBe('signed_in')
    expect(account.status().state).toBe('signed_in')
    expect(requests).toHaveLength(before)
    const [a, b] = await Promise.all([account.join(), account.join()])
    expect(a).toEqual(b)
    expect(a).toMatchObject({ ok: true, status: { state: 'signed_in', joined: true } })
    expect(requests.filter(p => p === '/v1/token/refresh')).toHaveLength(1)
    expect(readJsonFile<{ refreshToken: string }>(file).refreshToken).toBe('S'.repeat(43))
  })

  it.each([
    ['invalid_grant', () => fault('invalid_grant', 401)],
    ['unknown result', () => { throw new Error('connection closed before response') }],
    ['timeout', () => { throw new DOMException('timed out', 'TimeoutError') }],
    ['5xx', () => fault('internal_error', 500)],
    ['malformed response', () => new Response('invalid JSON')],
    ['other 429', () => fault('other_error', 429)],
    ['wrong status', () => fault('rate_limited', 503)],
  ] as const)('requires sign-in again after refresh returns %s', async (_label, refresh) => {
    const { account, advance, requests, start } = setup({ refresh, join: () => fault('conflict', 409) })
    await account.login()
    await settle(account)
    advance(850_000)
    expect(await account.join()).toEqual({ ok: false, error: 'account_reauth_required', status: { state: 'reauth_required' } })
    expect(await account.status()).toEqual({ state: 'reauth_required' })
    expect(account.joinedBinding()).toBeNull()
    expect(await start().status()).toEqual({ state: 'reauth_required' })
    expect(await account.join()).toMatchObject({ ok: false, error: 'account_reauth_required' })
    expect(requests.filter(p => p === '/v1/token/refresh')).toHaveLength(1)
    expect(readJsonFile(file)).toEqual({ origin: ORIGIN, rotating: true })
    expect(await account.logout()).toEqual({ ok: false, status: { state: 'signed_out' }, error: 'account_logout_unconfirmed' })
    expect(requests).not.toContain('/v1/logout')
  })

  it.each([
    () => fault('internal_error', 500),
    () => { throw new Error('offline') },
  ])('clears the local session before logout, reports unconfirmed revocation and never refreshes', async (logout) => {
    const { account, requests, advance } = setup({ logout })
    await account.login()
    await settle(account)
    advance(1_000_000)
    expect(await account.logout()).toEqual({ ok: false, error: 'account_logout_unconfirmed', status: { state: 'signed_out' } })
    expect(requests).not.toContain('/v1/token/refresh')
    expect(requests.at(-1)).toBe('/v1/logout')
    expect(existsSync(file)).toBe(false)
    expect(await account.status()).toEqual({ state: 'signed_out' })
  })

  it.each([undefined, 'https://old.example.test'])('discards a session from origin %s without sending it', async (oldOrigin) => {
    const { account } = setup()
    await account.login()
    await settle(account)
    await account.stop()
    writeFileSync(file, JSON.stringify({ ...readJsonFile<object>(file), origin: oldOrigin }))
    const fetcher = vi.fn()
    const restarted = makeAccount({ stateDir, enabled: true, origin: ORIGIN, fetch: fetcher as unknown as typeof fetch })
    accounts.push(restarted)
    expect(restarted.status()).toEqual({ state: 'signed_out' })
    expect(await restarted.join()).toMatchObject({ ok: false })
    expect(await restarted.logout()).toEqual({ ok: true, status: { state: 'signed_out' } })
    expect(fetcher).not.toHaveBeenCalled()
    expect(existsSync(file)).toBe(false)
  })

  it('restores the original session on confirmed 429 and backs off until Retry-After', async () => {
    let joins = 0
    let refreshes = 0
    const { account, advance, start, requests } = setup({
      join: () => ++joins === 1 ? fault('conflict', 409) : Response.json({}),
      refresh: () => ++refreshes === 1
        ? Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': '90' } })
        : Response.json(fakeAccountCredentials(START + 950_000, 'S'.repeat(43))),
    })
    await account.login()
    await settle(account)
    const stored = readJsonFile(file)
    const status = account.status()
    advance(850_000)
    const failed = { ok: false, status, error: 'account_unavailable' }
    expect(await account.join()).toEqual(failed)
    expect(readJsonFile(file)).toEqual(stored)
    expect(account.status()).toEqual(status)
    expect(start().status()).toMatchObject({ state: 'signed_in', joined: false, email: FAKE_ACCOUNT_EMAIL })
    advance(89_999)
    expect(await account.join()).toEqual(failed)
    expect(requests.filter(p => p === '/v1/token/refresh')).toHaveLength(1)
    advance(1)
    expect(await account.join()).toMatchObject({ ok: true, status: { state: 'signed_in', joined: true } })
    expect(refreshes).toBe(2)
  })

  it('treats a restart during rotation as reauth even before the response arrives', async () => {
    const reply = Promise.withResolvers<Response>()
    const { account, advance, requests, start } = setup({ refresh: () => reply.promise, join: () => fault('conflict', 409) })
    await account.login()
    await settle(account)
    advance(850_000)
    const joinRetry = account.join()
    try {
      await expect.poll(() => requests.includes('/v1/token/refresh')).toBe(true)
      const restarted = start()
      expect(restarted.status()).toEqual({ state: 'reauth_required' })
      expect(await restarted.join()).toMatchObject({ ok: false, error: 'account_reauth_required' })
      expect(requests.filter(p => p === '/v1/token/refresh')).toHaveLength(1)
    } finally {
      reply.resolve(fault('invalid_grant', 401))
      await joinRetry
    }
  })

  it.each([
    ['network', () => { throw new Error('offline') }, 20_000],
    ['timeout', () => { throw new DOMException('timeout', 'TimeoutError') }, 20_000],
    ['5xx', () => new Response('bad gateway', { status: 502 }), 20_000],
    ['429', () => Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': '30' } }), 30_000],
  ] as const)('keeps polling after a %s failure and accepts later approval', async (_kind, transient, delay) => {
    const replies = [() => fault('slow_down'), transient, () => fault('authorization_pending'),
      () => Response.json(fakeAccountCredentials(START + 100_000))]
    const { account, waits } = setup({ poll: () => replies.shift()!() })
    expect(await account.login()).toMatchObject({ ok: true })
    await settle(account)
    expect(account.status()).toMatchObject({ state: 'signed_in', joined: true })
    expect(waits).toEqual([5000, 10_000, delay, 10_000])
  })

  it('rebuilds a verified activation link from the displayed code', async () => {
    const { account } = setup({
      code: data => Response.json({ ...data, verification_uri_complete: data.verification_uri_complete + '&user_code=JKLM-NPQR#fragment' }),
      poll: () => fault('expired_token'),
    })
    expect(await account.login()).toMatchObject({ ok: true, status: { userCode: FAKE_USER_CODE,
      verificationUri: ORIGIN + '/activate?code=' + FAKE_USER_CODE } })
  })

  it.each(['&code=JKLM-NPQR', '&code=' + FAKE_USER_CODE, 'wrong-code'])('rejects an activation code with suffix %s', async suffix => {
    const { account, requests } = setup({
      code: data => Response.json({ ...data, verification_uri_complete: data.verification_uri_complete + suffix }),
    })
    expect(await account.login()).toMatchObject({ ok: false, error: 'account_unavailable' })
    expect(requests).toEqual(['/v1/device/code'])
  })

  it('leaves pending as soon as credentials are saved, while the join is still running', async () => {
    const reply = Promise.withResolvers<Response>()
    const { account, requests } = setup({ join: () => reply.promise })
    const login = await account.login()
    if (!login.ok || login.status.state !== 'pending') throw new Error('expected pending login')
    const { attemptId } = login.status
    try {
      await expect.poll(() => requests.includes('/v1/computers/join')).toBe(true)
      expect(existsSync(file)).toBe(true)
      const joining = { state: 'signed_in', joined: false, joining: true }
      expect(account.status()).toMatchObject(joining)
      expect(account.status(attemptId)).toEqual(joining)
      expect(account.cancel(attemptId)).toMatchObject({ ok: false, status: joining })
    } finally { reply.resolve(Response.json({})) }
    await settle(account)
    expect(account.status(attemptId)).toEqual({ state: 'signed_in', joined: true, email: FAKE_ACCOUNT_EMAIL, remoteEnabled: false })
  })

  it('returns the result of each login, logout, join and cancel when flows overlap', async () => {
    const logoutReply = Promise.withResolvers<Response>()
    const replacedCode = Promise.withResolvers<Response>()
    const newPoll = Promise.withResolvers<Response>()
    let codes = 0
    let approved = false
    const { account, requests } = setup({
      code: data => ++codes === 2 ? replacedCode.promise : Response.json(data),
      poll: () => approved ? newPoll.promise : Response.json(fakeAccountCredentials(START)),
      logout: () => logoutReply.promise,
    })
    const first = await account.login()
    if (!first.ok || first.status.state !== 'pending') throw new Error('expected pending login')
    await settle(account)
    const logout = account.logout()
    try {
      await expect.poll(() => requests.includes('/v1/logout')).toBe(true)
      approved = true
      const replaced = account.login()
      const current = await account.login()
      if (!current.ok || current.status.state !== 'pending') throw new Error('expected replacement login')
      replacedCode.resolve(Response.json(fakeDeviceCode(ORIGIN)))
      expect(await replaced).toMatchObject({ ok: false, error: 'account_login_cancelled' })
      expect(account.cancel(first.status.attemptId)).toMatchObject({ ok: false, status: current.status })
      logoutReply.resolve(new Response(null, { status: 204 }))
      expect(await logout).toEqual({ ok: true, status: { state: 'signed_out' } })
      expect(await account.join()).toMatchObject({ ok: false, error: 'account_reauth_required', status: current.status })
      expect(account.status(first.status.attemptId)).toMatchObject({ state: 'signed_in', joined: true })
      expect(account.cancel(current.status.attemptId)).toEqual({ ok: true, status: { state: 'signed_out' } })
      expect(account.status(current.status.attemptId)).toEqual({ state: 'signed_out', error: 'account_login_cancelled' })
    } finally {
      logoutReply.resolve(new Response(null, { status: 204 }))
      replacedCode.resolve(Response.json(fakeDeviceCode(ORIGIN)))
      newPoll.resolve(fault('expired_token'))
    }
  })

  it('accepts HTTPS origins and allows HTTP only for loopback tests', () => {
    expect(resolveAccountOrigin(undefined)).toBe('https://account.tendhearth.com')
    expect(resolveAccountOrigin(ORIGIN + '/')).toBe(ORIGIN)
    expect(resolveAccountOrigin('http://127.0.0.1:3000', true)).toBe('http://127.0.0.1:3000')
    for (const origin of ['http://127.0.0.1', 'http://example.test', 'https://user@example.test',
      'https://example.test/path', 'https://example.test/?secret=1', 'https://example.test/#fragment']) {
      expect(() => resolveAccountOrigin(origin)).toThrow()
    }
    expect(() => resolveAccountOrigin('http://example.test', true)).toThrow()
  })
})
