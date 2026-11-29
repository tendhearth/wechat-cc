import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  join?: () => Response
  logout?: () => Response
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
        return Response.json({ ...response, expires_in: opts.lifetime ?? response.expires_in })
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
        expect(existsSync(file)).toBe(false)
        return opts.refresh?.() ?? Response.json(fakeAccountCredentials(now, 'S'.repeat(43)))
      case '/v1/logout':
        expect(headers.has('authorization')).toBe(true)
        expect(existsSync(file)).toBe(false)
        return opts.logout?.() ?? new Response(null, { status: 204 })
      default: throw new Error('unexpected fake-account route')
    }
  }) as typeof fetch
  const config = {
    stateDir, origin: ORIGIN, computerName: name, now: () => now, fetch: fetcher,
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
  expect.poll(async () => (await account.status()).state).toBe(state)

describe('desktop account', () => {
  it('waits through pending and repeated slow_down, signs the join and persists only the session', async () => {
    const errors = ['authorization_pending', 'slow_down', 'slow_down']
    const { account, requests, waits, signed, start } = setup({
      poll: () => errors.length ? fault(errors.shift()!) : Response.json(fakeAccountCredentials(START + 35_000)),
    })
    expect(await account.status()).toEqual({ state: 'signed_out' })
    expect(await account.login()).toEqual({ state: 'pending', userCode: FAKE_USER_CODE,
      verificationUri: ORIGIN + '/activate?code=' + FAKE_USER_CODE, expiresAt: START + 600_000 })
    await settle(account)
    const view = { state: 'signed_in', email: FAKE_ACCOUNT_EMAIL, joined: true }
    expect(await account.status()).toEqual(view)
    expect(waits).toEqual([5000, 5000, 10_000, 15_000])
    expect(requests).toEqual(['/v1/device/code', ...Array(4).fill('/v1/device/token'),
      '/v1/computers/join/challenge', '/v1/computers/join', '/v1/me'])
    expect(await signed.mock.results[0]!.value).toBe(true)
    expect(await verifyFakeComputerJoin({ ...signed.mock.calls[0]![0], name: 'different name' })).toBe(false)
    expect(Object.keys(readJsonFile<object>(file)).sort()).toEqual(['accessToken', 'accountId', 'email', 'expiresAt', 'joined', 'refreshToken'])
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    await account.stop()
    expect(await start().status()).toEqual(view)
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
    expect(await account.login()).toMatchObject({ state: 'pending', userCode: 'JKLM-NPQR' })
    oldPoll.resolve(Response.json(fakeAccountCredentials(START)))
    await new Promise(resolve => setImmediate(resolve))
    expect(requests).not.toContain('/v1/computers/join/challenge')
    expect(existsSync(file)).toBe(false)
    expect(account.cancel()).toEqual({ state: 'signed_out' })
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
    expect(await account.join()).toEqual({ state: 'signed_in', email: FAKE_ACCOUNT_EMAIL, joined: true })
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
    expect(await account.status()).toEqual({ state: 'signed_in', joined: true, email: FAKE_ACCOUNT_EMAIL })
  })

  it('coalesces concurrent refreshes and saves the replacement', async () => {
    const { account, advance, requests } = setup()
    await account.login()
    await settle(account)
    advance(850_000)
    const [a, b] = await Promise.all([account.status(), account.status()])
    expect(a).toEqual(b)
    expect(a.state).toBe('signed_in')
    expect(requests.filter(p => p === '/v1/token/refresh')).toHaveLength(1)
    expect(readJsonFile<{ refreshToken: string }>(file).refreshToken).toBe('S'.repeat(43))
  })

  it.each([
    ['invalid_grant', () => fault('invalid_grant', 401)],
    ['unknown result', () => { throw new Error('connection closed before response') }],
  ] as const)('requires sign-in again after refresh returns %s', async (_label, refresh) => {
    const { account, advance, requests } = setup({ refresh })
    await account.login()
    await settle(account)
    advance(850_000)
    expect(await account.status()).toEqual({ state: 'reauth_required' })
    expect(await account.status()).toEqual({ state: 'reauth_required' })
    expect(requests.filter(p => p === '/v1/token/refresh')).toHaveLength(1)
    expect(existsSync(file)).toBe(false)
  })

  it('clears the local session before attempting logout even if the service fails', async () => {
    const { account, requests } = setup({ logout: () => fault('internal_error', 500) })
    await account.login()
    await settle(account)
    expect(await account.logout()).toEqual({ state: 'signed_out' })
    expect(requests.at(-1)).toBe('/v1/logout')
    expect(existsSync(file)).toBe(false)
    expect(await account.status()).toEqual({ state: 'signed_out' })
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
