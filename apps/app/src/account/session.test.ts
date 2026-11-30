import { b64uEncode } from '@wechat-cc/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeComputerPairings } from '../net/computer-pairings'
import { testPairing } from '../net/computer-pairings.test-support'
import { makeCredentialStore } from '../net/credentials'
import { ACCOUNT_ORIGIN, makeAccountClient, type AccountFetch } from './client'
import { AccountSession, SESSION_KEY, formatCodeRemaining } from './session'

const origin = ACCOUNT_ORIGIN
const accountId = 'u_test'
const refreshToken = 'r'.repeat(43)
const nextRefresh = 's'.repeat(43)
const nonce = 'n'.repeat(43)
const code = 'ABCD-EFGH'
const computerId = 'r' + 'a'.repeat(26)
const stored = { v: 1, origin, accountId, refreshToken }
const directory = [{ computerId, name: 'Home', added_at: 1, last_seen_at: 2 }]
const jwt = (payload: object) => 'a.' + b64uEncode(new TextEncoder().encode(JSON.stringify(payload))) + '.b'
const credentials = (token = refreshToken, sub = accountId, proof?: string) => Response.json({
  access_token: jwt({ sub, exp: Math.floor(Date.now() / 1000) + 900, proof }), refresh_token: token,
  token_type: 'Bearer', expires_in: 900,
})
const deletionToken = 't'.repeat(43)
const deletionGrant = (sub = accountId) => Response.json({ account_id: sub, deletion_token: deletionToken, expires_in: 300 })
const problem = (error: string, status = 400, after?: string) => Response.json({ error }, {
  status, headers: after === undefined ? undefined : { 'retry-after': after },
})
const challenge = () => Response.json({ nonce, expires_in: 300 })
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const pendingResponse = () => {
  let release!: (response: Response) => void
  const reply = new Promise<Response>(resolve => { release = resolve })
  return { reply, release }
}

type Handler = (init: RequestInit) => Response | Promise<Response>
function fixture(options: { initial?: object | string; origin?: string; expiry?: number; routes?: Record<string, Handler> } = {}) {
  const records = new Map<string, string>()
  if (options.initial !== undefined) records.set(SESSION_KEY, typeof options.initial === 'string' ? options.initial : JSON.stringify(options.initial))
  const serviceOrigin = options.origin ?? origin
  const storage = {
    getItemAsync: vi.fn(async (key: string) => records.get(key) ?? null),
    setItemAsync: vi.fn(async (key: string, value: string) => { records.set(key, value) }),
    deleteItemAsync: vi.fn(async (key: string) => { records.delete(key) }),
  }
  const routes: Record<string, Handler> = {
    '/v1/auth/apple/native/challenge': challenge,
    '/v1/auth/apple/native': () => credentials(),
    '/v1/auth/apple/native/delete/challenge': challenge,
    '/v1/auth/apple/native/delete': () => deletionGrant(),
    '/v1/me/deletion-result': () => problem('deletion_unconfirmed', 404),
    '/v1/device/code': () => Response.json({
      device_code: 'd'.repeat(43), user_code: code, verification_uri_complete: serviceOrigin + '/activate?code=' + code,
      interval: 5, expires_in: options.expiry ?? 300,
    }),
    '/v1/device/token': () => credentials(),
    '/v1/token/refresh': () => credentials(nextRefresh),
    '/v1/me': () => Response.json({ id: accountId, email: 'hello@example.test' }),
    '/v1/computers': () => Response.json({ computers: directory }),
    '/v1/logout': () => new Response(null, { status: 204 }),
    ...options.routes,
  }
  const fetch = vi.fn<AccountFetch>(async (url, init) => {
    expect(new URL(url).origin).toBe(serviceOrigin)
    const path = new URL(url).pathname
    if (!routes[path]) throw new Error('Unexpected route ' + path)
    return routes[path](init)
  })
  const calls = (path: string) => fetch.mock.calls.filter(([url]) => new URL(url).pathname === path)
  const session = new AccountSession(makeAccountClient(serviceOrigin, fetch), storage, { keychainAccessible: 'device-only' })
  return { session, storage, fetch, calls, saved: () => JSON.parse(records.get(SESSION_KEY) ?? 'null') }
}

async function openDevice(session: AccountSession) {
  await session.initialize()
  session.setForeground(true)
  await session.startDeviceLogin()
  await session.openBrowser(async () => {})
}

beforeEach(() => vi.useFakeTimers({ now: 1_700_000_000_000 }))
afterEach(() => vi.useRealTimers())

describe('设备短码倒计时', () => {
  it('publishes the code deadline with the device phase and formats the remaining time', async () => {
    const { session } = fixture()
    await session.initialize()
    session.setForeground(true)
    await session.startDeviceLogin()
    const shown = session.getSnapshot()
    expect(shown.phase).toBe('device')
    expect(shown.codeExpiresAt).toBeGreaterThan(Date.now())
    await session.openBrowser(async () => {})
    expect(session.getSnapshot().codeExpiresAt).toBe(shown.codeExpiresAt)
    expect(formatCodeRemaining(299_001)).toBe('5:00')
    expect(formatCodeRemaining(61_000)).toBe('1:01')
    expect(formatCodeRemaining(-5)).toBe('0:00')
  })
})

describe('foreground device authorization', () => {
  it('waits for browser sign-in and the next eligible foreground poll', async () => {
    const { session, calls, saved } = fixture()
    await session.initialize()
    session.setForeground(true)
    await session.startDeviceLogin()
    expect(session.getSnapshot()).toMatchObject({ phase: 'device', userCode: code })
    await tick(10_000)
    expect(calls('/v1/device/token')).toHaveLength(0)
    const open = vi.fn(async () => { session.setForeground(false) })
    await session.openBrowser(open)
    expect(open).toHaveBeenCalledExactlyOnceWith(origin + '/activate?code=' + code)
    await tick(10_000)
    expect(calls('/v1/device/token')).toHaveLength(0)
    session.setForeground(true)
    expect(calls('/v1/device/token')).toHaveLength(0)
    await tick()
    expect(calls('/v1/device/token')).toHaveLength(1)
    expect(session.getSnapshot()).toEqual({ phase: 'signedIn', email: 'hello@example.test', computers: directory })
    expect(saved()).toEqual(stored)
    expect(calls('/v1/me')).toHaveLength(1)
  })

  it('retains the cumulative slow-down interval and honors Retry-After in seconds and as a date', async () => {
    let poll = 0
    const { session, calls } = fixture({ routes: {
      '/v1/device/token': () => {
        switch (poll++) {
          case 0: return problem('authorization_pending')
          case 1: case 2: return problem('slow_down')
          case 3: return problem('rate_limited', 429, '42')
          case 4: return problem('rate_limited', 429, new Date(Date.now() + 70_000).toUTCString())
          case 5: return problem('authorization_pending')
          default: return credentials()
        }
      },
    } })
    await openDevice(session)
    for (const [index, interval] of [5000, 5000, 10_000, 15_000, 42_000, 70_000, 15_000].entries()) {
      await tick(interval - 1)
      expect(calls('/v1/device/token')).toHaveLength(index)
      await tick(1)
      expect(calls('/v1/device/token')).toHaveLength(index + 1)
    }
    expect(session.getSnapshot().phase).toBe('signedIn')
  })

  it('backs off after network and server errors while the short code is still valid', async () => {
    let polls = 0
    const { session, calls } = fixture({ routes: {
      '/v1/device/token': () => {
        if (polls++ === 0) throw new Error('offline')
        if (polls === 2) return problem('unavailable', 503)
        return credentials()
      },
    } })
    await openDevice(session)
    for (const [index, interval] of [5000, 10_000, 20_000].entries()) {
      await tick(interval - 1)
      expect(calls('/v1/device/token')).toHaveLength(index)
      await tick(1)
    }
    expect(session.getSnapshot().phase).toBe('signedIn')
  })

  it.each([
    ['access_denied', 'denied'], ['expired_token', 'expired'], ['invalid_request', 'loginFailed'],
  ])('stops polling on %s', async (error, notice) => {
    const { session, calls } = fixture({ routes: { '/v1/device/token': () => problem(error) } })
    await openDevice(session)
    await tick(60_000)
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice })
    expect(calls('/v1/device/token')).toHaveLength(1)
  })

  it('ignores a second browser launch that finishes after the account is signed in', async () => {
    const held = pendingResponse()
    const browser = pendingResponse()
    const { session, saved } = fixture({ routes: { '/v1/device/token': () => held.reply } })
    await openDevice(session)
    await tick(5000)
    const reopening = session.openBrowser(() => browser.reply)
    held.release(credentials())
    await tick()
    browser.release(new Response())
    await reopening
    expect(session.getSnapshot()).toEqual({ phase: 'signedIn', email: 'hello@example.test', computers: directory })
    expect(saved()).toEqual(stored)
  })

  it('ends the attempt when the browser cannot open', async () => {
    const { session, calls } = fixture()
    await session.initialize()
    session.setForeground(true)
    await session.startDeviceLogin()
    await session.openBrowser(async () => { throw new Error('could not open') })
    await tick(60_000)
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'loginFailed' })
    expect(calls('/v1/device/token')).toHaveLength(0)
  })

  it('backs off after a poll timeout and retries on the next eligible interval', async () => {
    let polls = 0
    const { session, calls } = fixture({ routes: {
      '/v1/device/token': init => polls++ === 0 ? new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('timeout')))
      }) : credentials(),
    } })
    await openDevice(session)
    await tick(5000 + 8000 + 9999)
    expect(calls('/v1/device/token')).toHaveLength(1)
    await tick(1)
    expect(calls('/v1/device/token')).toHaveLength(2)
    expect(session.getSnapshot().phase).toBe('signedIn')
  })

  it('requires a new code after an unusable successful exchange', async () => {
    const { session, calls } = fixture({ routes: { '/v1/device/token': () => Response.json({}) } })
    await openDevice(session)
    await tick(60_000)
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'loginFailed' })
    expect(calls('/v1/device/token')).toHaveLength(1)
  })

  it('expires locally while paused in the browser and never polls with an expired code', async () => {
    const { session, calls } = fixture({ expiry: 6 })
    await openDevice(session)
    session.setForeground(false)
    await tick(7000)
    session.setForeground(true)
    expect(session.getSnapshot()).toMatchObject({ phase: 'signedOut', notice: 'expired' })
    expect(calls('/v1/device/token')).toHaveLength(0)
  })

  it.each(['/v1/device/token', '/v1/me'])('discards a successful %s reply that arrives after the device code expires', async path => {
    const held = pendingResponse()
    const { session, calls, storage } = fixture({ expiry: 6, routes: { [path]: () => held.reply } })
    await openDevice(session)
    await tick(5000)
    expect(calls(path)).toHaveLength(1)
    await tick(1000)
    held.release(path === '/v1/device/token' ? credentials() : Response.json({ id: accountId, email: 'hello@example.test' }))
    await tick()
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'expired' })
    expect(storage.setItemAsync).not.toHaveBeenCalled()
    expect(calls('/v1/computers')).toHaveLength(0)
  })

  it('discards a delayed approval after cancellation and a different account signs in', async () => {
    const late = pendingResponse()
    const other = 'u_other'
    const { session, calls, saved } = fixture({ routes: {
      '/v1/device/token': () => late.reply,
      '/v1/auth/apple/native': () => credentials(nextRefresh, other),
      '/v1/me': () => Response.json({ id: other, email: 'other@example.test' }),
    } })
    await openDevice(session)
    await tick(5000)
    expect(calls('/v1/device/token')).toHaveLength(1)
    session.cancelLogin()
    await session.signInWithApple(async n => jwt({ nonce: n }))
    late.release(credentials())
    await tick()
    expect(saved()).toEqual({ ...stored, accountId: other, refreshToken: nextRefresh })
    expect(session.getSnapshot().email).toBe('other@example.test')
    expect(calls('/v1/me')).toHaveLength(1)
  })

  it('ends an Apple authorization cancelled by the system', async () => {
    const { session, calls } = fixture()
    await session.initialize()
    await session.signInWithApple(async () => { throw { code: 'ERR_REQUEST_CANCELED' } })
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: undefined })
    expect(calls('/v1/auth/apple/native')).toHaveLength(0)
  })

  it('reports an expired Apple sign-in when the service rejects the challenge nonce', async () => {
    const { session, calls, storage } = fixture({ routes: {
      '/v1/auth/apple/native': () => problem('invalid_nonce', 401),
    } })
    await session.initialize()
    await session.signInWithApple(async nonce => jwt({ nonce }))
    expect(calls('/v1/auth/apple/native')).toHaveLength(1)
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'appleExpired' })
    expect(storage.setItemAsync).not.toHaveBeenCalled()
  })

  it('keeps the generic Apple failure for a locally mismatched nonce', async () => {
    const { session, calls } = fixture()
    await session.initialize()
    await session.signInWithApple(async () => jwt({ nonce: 'x'.repeat(43) }))
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'loginFailed' })
    expect(calls('/v1/auth/apple/native')).toHaveLength(0)
  })
})

describe('App refresh and logout', () => {
  it('marks rotation before sending, accepts only the durable new value, and shares concurrent reloads', async () => {
    const held = pendingResponse()
    const { session, storage, calls, saved } = fixture({ initial: stored, routes: { '/v1/token/refresh': () => held.reply } })
    await session.initialize()
    const first = session.reload()
    const second = session.reload()
    await tick()
    expect(first).toBe(second)
    expect(calls('/v1/token/refresh')).toHaveLength(1)
    expect(saved()).toEqual({ v: 1, origin, accountId, rotating: true })
    expect(calls('/v1/computers')).toHaveLength(0)
    held.release(credentials(nextRefresh))
    await first
    expect(saved()).toEqual({ ...stored, refreshToken: nextRefresh })
    expect(storage.setItemAsync).toHaveBeenLastCalledWith(SESSION_KEY, JSON.stringify(saved()), { keychainAccessible: 'device-only' })
    expect(session.getSnapshot().computers).toEqual(directory)
  })

  it('restores a session on explicit rate limiting and allows rotation after the specified delay', async () => {
    let attempt = 0
    const { session, calls, saved } = fixture({ initial: stored, routes: {
      '/v1/token/refresh': () => attempt++ === 0 ? problem('rate_limited', 429, '30') : credentials(nextRefresh),
    } })
    await session.initialize()
    await session.reload()
    expect(saved()).toEqual(stored)
    expect(session.getSnapshot()).toMatchObject({ phase: 'signedIn', notice: 'tryLater' })
    await tick(29_999)
    await session.reload()
    expect(calls('/v1/token/refresh')).toHaveLength(1)
    await tick(1)
    await session.reload()
    expect(saved()).toEqual({ ...stored, refreshToken: nextRefresh })
    expect(calls('/v1/token/refresh')).toHaveLength(2)
  })

  it.each([
    ['network loss', () => { throw new Error('offline') }],
    ['unknown 429', () => problem('unknown', 429)],
    ['server error', () => problem('unavailable', 503)],
    ['rejected credential', () => problem('invalid_grant')],
    ['malformed success', () => Response.json({})],
    ['other account', () => credentials(nextRefresh, 'u_other')],
    ['reused credential', () => credentials()],
  ])('requires a new login after %s', async (_, handler) => {
    const { session, saved, calls } = fixture({ initial: stored, routes: { '/v1/token/refresh': handler } })
    await session.initialize()
    await session.reload()
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'relogin' })
    expect(saved()).toBeNull()
    expect(calls('/v1/computers')).toHaveLength(0)
  })

  it.each([
    ['another origin', { ...stored, origin: 'https://account-staging.tendhearth.com' }],
    ['interrupted rotation', { v: 1, origin, accountId, rotating: true }],
    ['legacy data missing its origin', { v: 1, accountId, refreshToken }],
    ['corrupt storage', '{'],
  ])('drops %s on startup without a service request', async (_, initial) => {
    const { session, saved, fetch } = fixture({ initial })
    await session.initialize()
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'relogin' })
    expect(saved()).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('requests new login after the new credential fails to persist', async () => {
    const held = pendingResponse()
    const { session, storage, saved, calls } = fixture({ initial: stored, routes: { '/v1/token/refresh': () => held.reply } })
    await session.initialize()
    const syncing = session.reload()
    await tick()
    storage.setItemAsync.mockRejectedValueOnce(new Error('storage unavailable'))
    held.release(credentials(nextRefresh))
    await syncing
    expect(session.getSnapshot()).toMatchObject({ phase: 'signedOut', notice: 'relogin' })
    expect(saved()).toBeNull()
    expect(calls('/v1/computers')).toHaveLength(0)
  })

  it('reloads the computer list on foreground return with a valid session', async () => {
    const { session, calls } = fixture()
    await session.initialize()
    session.setForeground(true)
    await session.signInWithApple(async n => jwt({ nonce: n }))
    await session.reload()
    expect(calls('/v1/computers')).toHaveLength(1)
    session.setForeground(false)
    session.setForeground(true)
    await session.reload()
    expect(calls('/v1/computers')).toHaveLength(2)
    expect(calls('/v1/token/refresh')).toHaveLength(0)
  })

  it('clears local storage even when remote revocation fails and reports the unconfirmed logout', async () => {
    const { session, calls, saved, storage } = fixture({ initial: stored, routes: {
      '/v1/logout': () => problem('rate_limited', 429),
    } })
    await session.initialize()
    await session.logout()
    const request = calls('/v1/logout')[0]![1]
    expect(request.method).toBe('POST')
    expect(JSON.parse(String(request.body))).toEqual({ refresh_token: refreshToken })
    expect(calls('/v1/token/refresh')).toHaveLength(0)
    expect(storage.deleteItemAsync).toHaveBeenCalledExactlyOnceWith(SESSION_KEY, { keychainAccessible: 'device-only' })
    expect(saved()).toBeNull()
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'logoutUnconfirmed' })
  })

  it('restores as signed out when deletion throws but the logout marker was written', async () => {
    const { session, storage, fetch, saved } = fixture({ initial: stored, routes: {
      '/v1/logout': () => problem('rate_limited', 429),
    } })
    storage.deleteItemAsync.mockRejectedValue(new Error('storage unavailable'))
    await session.initialize()
    await session.logout()
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'logoutUnconfirmed' })
    expect(saved()).toEqual({ v: 1, signedOut: true })
    expect(storage.setItemAsync.mock.invocationCallOrder[0]).toBeLessThan(storage.deleteItemAsync.mock.invocationCallOrder[0]!)
    fetch.mockClear()

    const restarted = new AccountSession(makeAccountClient(origin, fetch), storage, { keychainAccessible: 'device-only' })
    restarted.setForeground(true)
    await restarted.initialize()
    expect(restarted.getSnapshot()).toEqual({ phase: 'signedOut' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['throws', 'reports success'])('allows retry when writing the logout marker fails and deletion %s without removing the item', async failure => {
    const { session, storage, calls, saved } = fixture({ initial: stored, routes: {
      '/v1/logout': () => problem('rate_limited', 429),
    } })
    storage.setItemAsync.mockRejectedValueOnce(new Error('storage unavailable'))
    if (failure === 'throws') storage.deleteItemAsync.mockRejectedValueOnce(new Error('storage unavailable'))
    else storage.deleteItemAsync.mockResolvedValueOnce(undefined)
    await session.initialize()
    await session.logout()
    expect(session.getSnapshot()).toEqual({ phase: 'logoutFailed', notice: 'storageFailed', logoutUnconfirmed: true })
    expect(saved()).toEqual(stored)
    expect(calls('/v1/logout')).toHaveLength(1)

    await session.reload()
    await session.startDeviceLogin()
    expect(calls('/v1/token/refresh')).toHaveLength(0)
    expect(calls('/v1/device/code')).toHaveLength(0)
    await session.logout()
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'logoutUnconfirmed' })
    expect(saved()).toBeNull()
    expect(calls('/v1/logout')).toHaveLength(2)
    expect(JSON.parse(String(calls('/v1/logout')[1]![1].body))).toEqual({ refresh_token: refreshToken })
  })

  it('completes logout after a failed marker write when readback confirms deletion', async () => {
    const { session, storage, saved } = fixture({ initial: stored })
    storage.setItemAsync.mockRejectedValueOnce(new Error('storage unavailable'))
    await session.initialize()
    await session.logout()
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: undefined })
    expect(storage.getItemAsync).toHaveBeenCalledTimes(2)
    expect(saved()).toBeNull()
  })

  it('keeps logout retryable after a failed deletion even if an immediate read would find no item', async () => {
    const { session, storage, calls, saved } = fixture({ initial: stored })
    await session.initialize()
    storage.setItemAsync.mockRejectedValueOnce(new Error('write failed'))
    storage.deleteItemAsync.mockRejectedValueOnce(new Error('delete failed'))
    storage.getItemAsync.mockResolvedValueOnce(null)
    await session.logout()
    expect(session.getSnapshot()).toEqual({ phase: 'logoutFailed', notice: 'storageFailed', logoutUnconfirmed: false })
    expect(saved()).toEqual(stored)
    expect(calls('/v1/logout')).toHaveLength(1)
    await session.logout()
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: undefined })
    expect(saved()).toBeNull()
    expect(calls('/v1/logout')).toHaveLength(1)
  })

  it('ignores a refresh reply arriving after logout and revokes using the previous credential', async () => {
    const held = pendingResponse()
    const { session, saved, calls } = fixture({ initial: stored, routes: { '/v1/token/refresh': () => held.reply } })
    await session.initialize()
    const fetching = session.reload()
    await tick()
    await session.logout()
    held.release(credentials(nextRefresh))
    await fetching
    expect(saved()).toBeNull()
    expect(calls('/v1/computers')).toHaveLength(0)
    expect(JSON.parse(String(calls('/v1/logout')[0]![1].body))).toEqual({ refresh_token: refreshToken })
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: undefined })
  })

  it('drops a late directory reply on logout before signing in with a different account', async () => {
    const held = pendingResponse()
    let requests = 0
    const other = 'u_other'
    const { session, saved } = fixture({ initial: stored, routes: {
      '/v1/auth/apple/native': () => credentials('x'.repeat(43), other),
      '/v1/me': init => {
        const usesSecondAccount = (init.headers as Record<string, string>).authorization === 'Bearer ' + jwt({ sub: other, exp: Math.floor(Date.now() / 1000) + 900 })
        return Response.json(usesSecondAccount ? { id: other, email: 'other@example.test' } : { id: accountId, email: 'hello@example.test' })
      },
      '/v1/computers': () => requests++ === 0 ? held.reply : Response.json({ computers: [] }),
    } })
    await session.initialize()
    const oldDirectory = session.reload()
    await tick()
    await session.logout()
    await session.signInWithApple(async n => jwt({ nonce: n }))
    await session.reload()
    held.release(Response.json({ computers: directory }))
    await oldDirectory
    expect(session.getSnapshot()).toEqual({ phase: 'signedIn', email: 'other@example.test', computers: [] })
    expect(saved()).toMatchObject({ accountId: other })
  })
})

describe('account access for phone join', () => {
  it('refreshes before sending a bearer with less than eleven minutes and shares the rotation', async () => {
    const { session, calls } = fixture()
    await session.initialize()
    await session.signInWithApple(async () => jwt({ nonce }))
    const join = session.joinScope()!
    const first = await join.accessToken()
    await tick(240_000)
    expect(await join.accessToken()).toBe(first)
    expect(calls('/v1/token/refresh')).toHaveLength(0)
    await tick(1)
    const pair = await Promise.all([join.accessToken(), join.accessToken()])
    expect(pair[0]).toBe(pair[1])
    expect(pair[0]).not.toBe(first)
    expect(calls('/v1/token/refresh')).toHaveLength(1)
    await session.logout()
    await expect(join.accessToken()).rejects.toThrow('account_changed')
  })
})

describe('App account deletion', () => {
  it('waits for browser reauthentication, deletes with the original bearer and a deletion grant, and clears only the account session', async () => {
    const { session, calls, saved, storage, fetch } = fixture({ initial: stored, routes: {
      '/v1/device/token': () => deletionGrant(),
      '/v1/me': init => init.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : Response.json({ id: accountId, email: 'hello@example.test' }),
    } })
    const legacy = makeCredentialStore(storage)
    const catalog = makeComputerPairings(storage)
    const pair = testPairing('a')
    await legacy.save(pair)
    const paired = await catalog.load()
    expect(paired.computers).toEqual([expect.objectContaining(pair)])
    storage.setItemAsync.mockClear()
    storage.deleteItemAsync.mockClear()

    await session.initialize()
    session.setForeground(true)
    await session.reload()
    const oldScope = session.joinScope()!
    await session.startDeletion()
    expect(calls('/v1/device/code')[0]?.[1]).toMatchObject({
      body: JSON.stringify({ client_name: 'Tendhearth CC', purpose: 'reauth' }),
      headers: { authorization: 'Bearer ' + jwt({ sub: accountId, exp: 1_700_000_900 }) },
    })
    const deletions = () => calls('/v1/me').filter(([, request]) => request.method === 'DELETE')
    await tick(5000)
    expect(deletions()).toHaveLength(0)
    await session.openBrowser(async () => { session.setForeground(false) })
    await tick(5000)
    expect(deletions()).toHaveLength(0)
    session.setForeground(true)
    await tick()
    expect(deletions()).toHaveLength(1)
    expect(deletions()[0]?.[1]).toMatchObject({
      headers: { authorization: 'Bearer ' + jwt({ sub: accountId, exp: 1_700_000_900 }) },
      body: JSON.stringify({ deletion_token: deletionToken }),
    })
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'deleted' })
    expect(saved()).toBeNull()
    expect(oldScope.signal.aborted).toBe(true)
    expect(storage.setItemAsync.mock.calls.every(([key]) => key === SESSION_KEY)).toBe(true)
    expect(storage.deleteItemAsync.mock.calls.map(([key]) => key)).toEqual([SESSION_KEY])
    expect(await catalog.load()).toEqual(paired)
    expect(await legacy.load()).toEqual(pair)

    const restarted = new AccountSession(makeAccountClient(origin, fetch), storage, {})
    await restarted.initialize()
    expect(restarted.getSnapshot()).toEqual({ phase: 'signedOut' })
  })

  it.each(['Apple', 'browser', 'browser refusal'])('keeps the original session and never deletes on a different %s account', async method => {
    const other = () => deletionGrant('u_other')
    const { session, calls, saved } = fixture({ initial: stored, routes: {
      '/v1/auth/apple/native/delete': other,
      '/v1/device/token': method === 'browser refusal' ? () => problem('reauth_account_mismatch') : other,
    } })
    await session.initialize()
    if (method === 'Apple') await session.startDeletion(async nonce => jwt({ nonce }))
    else {
      session.setForeground(true)
      await session.reload()
      await session.startDeletion()
      await session.openBrowser(async () => {})
      await tick(5000)
    }
    expect(session.getSnapshot()).toMatchObject({ phase: 'signedIn', deleteNotice: 'deleteMismatch' })
    expect(calls('/v1/me').some(([, request]) => request.method === 'DELETE')).toBe(false)
    expect(saved()).toEqual({ ...stored, refreshToken: nextRefresh })
  })

  it.each([
    ['reauth_required', 'deleteReauthRequired'], ['offline', 'deleteNetworkFailed'], ['internal_error', 'deleteFailed'],
  ])('reports %s and retries according to the deletion outcome', async (error, notice) => {
    let calls = 0
    const f = fixture({ initial: stored, routes: {
      '/v1/me': init => {
        expect(init.method).toBe('DELETE')
        if (calls++ > 0) return new Response(null, { status: 204 })
        if (error === 'offline') throw new Error('network lost')
        return problem(error, error === 'reauth_required' ? 403 : 500)
      },
    } })
    await f.session.initialize()
    const apple = async (nonce: string) => jwt({ nonce })
    await f.session.startDeletion(apple)
    expect(f.saved()).toEqual({ ...stored, refreshToken: nextRefresh })
    expect(f.session.getSnapshot()).toMatchObject({ phase: 'signedIn', deleteNotice: notice })
    await f.session.startDeletion(apple)
    expect(f.calls('/v1/auth/apple/native/delete')).toHaveLength(error === 'reauth_required' ? 2 : 1)
    expect(f.calls('/v1/me/deletion-result').length).toBeGreaterThan(0)
    expect(f.calls('/v1/me').map(([, init]) => JSON.parse(String(init.body)).deletion_token)).toEqual([deletionToken, deletionToken])
    expect(f.saved()).toBeNull()
    expect(f.session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'deleted' })
  })

  it.each([false, true])('recovers a committed delete whose response was lost (receipt initially offline: %s)', async later => {
    let committed = false
    let receiptOffline = later
    const f = fixture({ initial: stored, routes: {
      '/v1/me': init => {
        expect(init.method).toBe('DELETE')
        expect(committed).toBe(false)
        committed = true
        throw new Error('response lost after commit')
      },
      '/v1/me/deletion-result': init => {
        expect(JSON.parse(String(init.body))).toEqual({ deletion_token: deletionToken })
        if (receiptOffline) throw new Error('receipt request offline')
        expect(committed).toBe(true)
        return new Response(null, { status: 204, headers: { 'x-account-apple-manual': '1' } })
      },
    } })
    await f.session.initialize()
    await f.session.startDeletion(async nonce => ({ identityToken: jwt({ nonce }), authorizationCode: 'apple-auth-code' }))
    const auth = f.calls('/v1/auth/apple/native/delete')[0]?.[1]
    expect(JSON.parse(String(auth?.body))).toEqual({ nonce, identityToken: jwt({ nonce }), authorizationCode: 'apple-auth-code' })
    expect(new Headers(auth?.headers).get('authorization')).toMatch(/^Bearer /)
    expect(f.calls('/v1/auth/apple/native/delete/challenge')[0]?.[1].headers).toEqual(auth?.headers)
    if (later) {
      expect(f.session.getSnapshot()).toMatchObject({ phase: 'signedIn', deleteNotice: 'deleteNetworkFailed', deletionUnconfirmed: true })
      receiptOffline = false
      await f.session.startDeletion()
    }
    expect(f.session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'deleted', appleManual: true })
    expect(f.saved()).toBeNull()
    expect(f.calls('/v1/auth/apple/native/delete')).toHaveLength(1)
    expect(f.calls('/v1/me').filter(([, init]) => init.method === 'DELETE')).toHaveLength(1)
  })

  it('retries SecureStore cleanup without deleting a second time', async () => {
    const { session, calls, saved, storage } = fixture({ initial: stored, routes: {
      '/v1/me': init => init.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : Response.json({ id: accountId, email: 'hello@example.test' }),
    } })
    await session.initialize()
    session.setForeground(true)
    await session.reload()
    storage.setItemAsync.mockRejectedValueOnce(new Error('write failed'))
    storage.deleteItemAsync.mockRejectedValueOnce(new Error('delete failed'))
    await session.startDeletion(async nonce => jwt({ nonce }))
    expect(session.getSnapshot()).toMatchObject({ phase: 'deleteCleanupFailed', notice: 'deleteStorageFailed' })
    expect(saved()).toEqual({ ...stored, refreshToken: nextRefresh })
    await session.retryDeletedSessionCleanup()
    expect(saved()).toBeNull()
    expect(session.getSnapshot()).toEqual({ phase: 'signedOut', notice: 'deleted' })
    expect(calls('/v1/me').filter(([, init]) => init.method === 'DELETE')).toHaveLength(1)
  })
})
