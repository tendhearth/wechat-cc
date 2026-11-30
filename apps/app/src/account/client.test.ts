import { b64uEncode } from '@wechat-cc/protocol'
import { describe, expect, it, vi } from 'vitest'
import { ACCOUNT_ORIGIN, accountRelayHost, alignComputers, makeAccountClient, resolveAccountOrigin, type AccountFetch } from './client'

const now = () => 1_700_000_000_000
const nonce = 'n'.repeat(43)
const userCode = 'ABCD-EFGH'
const jwt = (payload: object) => 'a.' + b64uEncode(new TextEncoder().encode(JSON.stringify(payload))) + '.b'
const credentials = {
  access_token: jwt({ sub: 'u_test', exp: now() / 1000 + 900 }),
  refresh_token: 'r'.repeat(43), token_type: 'Bearer', expires_in: 900,
}
const signal = new AbortController().signal
const makeClient = (fetch: AccountFetch, time = now) => makeAccountClient(ACCOUNT_ORIGIN, fetch, time)

describe('App account service contract', () => {
  it('only permits production by default, adding staging and loopback in test builds', () => {
    expect(resolveAccountOrigin(undefined, false)).toBe(ACCOUNT_ORIGIN)
    expect(resolveAccountOrigin(ACCOUNT_ORIGIN, false)).toBe(ACCOUNT_ORIGIN)
    expect(resolveAccountOrigin('https://account-staging.tendhearth.com', true)).toBe('https://account-staging.tendhearth.com')
    for (const origin of ['http://127.0.0.1:8787', 'http://localhost:8787', 'http://[::1]:8787']) {
      expect(resolveAccountOrigin(origin, true)).toBe(origin)
      expect(() => resolveAccountOrigin(origin, false)).toThrow()
    }
    expect(() => resolveAccountOrigin('https://account-staging.tendhearth.com', false)).toThrow()
    for (const origin of [
      'https://account.tendhearth.com.evil.test', 'http://account.tendhearth.com', 'https://account.tendhearth.com:1244',
      'https://account.tendhearth.com/activate', 'http://127.0.0.1:8787?test', 'http://other@127.0.0.1:8787',
      'http://127.0.0.1.example.test', 'http://192.168.1.5:8787', null,
    ]) expect(() => resolveAccountOrigin(origin, true)).toThrow()
  })

  it('passes the challenge unchanged to Apple and exchanges the matching signed identity', async () => {
    const identityToken = jwt({ nonce })
    const signIn = vi.fn(async () => identityToken)
    const fetch = vi.fn<AccountFetch>(async url => url.endsWith('/challenge')
      ? Response.json({ nonce, expires_in: 300 }) : Response.json(credentials))
    expect(await makeClient(fetch).apple(signIn, signal)).toMatchObject({ accountId: 'u_test', refreshToken: credentials.refresh_token })
    expect(signIn).toHaveBeenCalledExactlyOnceWith(nonce)
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/v1/auth/apple/native/challenge', '/v1/auth/apple/native'])
    expect(JSON.parse(String(fetch.mock.calls[1]![1].body))).toEqual({ nonce, identityToken })
    expect(fetch.mock.calls[1]![1]).toMatchObject({ credentials: 'omit', redirect: 'error' })
  })

  it.each([null, 'bad', jwt({}), jwt({ nonce: 'm'.repeat(43) })])('rejects a missing, invalid or mismatched Apple identity', async identity => {
    const fetch = vi.fn<AccountFetch>(async () => Response.json({ nonce, expires_in: 300 }))
    await expect(makeClient(fetch).apple(async () => identity, signal)).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects a malformed challenge and an identity returned after the challenge expires', async () => {
    let time = now()
    const fetch = vi.fn<AccountFetch>().mockResolvedValueOnce(Response.json({ nonce: 'short', expires_in: 1 }))
      .mockResolvedValueOnce(Response.json({ nonce, expires_in: 1 }))
    const signIn = vi.fn(async () => { time += 1000; return jwt({ nonce }) })
    const api = makeClient(fetch, () => time)
    await expect(api.apple(signIn, signal)).rejects.toThrow()
    expect(signIn).not.toHaveBeenCalled()
    await expect(api.apple(signIn, signal)).rejects.toMatchObject({ code: 'expired_token' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  const activation = (url: string) => Response.json({
    device_code: 'd'.repeat(43), user_code: userCode, verification_uri_complete: url, interval: 5, expires_in: 300,
  })

  it('rebuilds the browser URL using only the public code and exchanges the private code over POST', async () => {
    const fetch = vi.fn<AccountFetch>().mockResolvedValueOnce(activation(ACCOUNT_ORIGIN + '/activate?next=extra&code=' + userCode + '#fragment'))
      .mockResolvedValueOnce(Response.json(credentials))
    const api = makeClient(fetch)
    const code = await api.deviceCode(signal)
    expect(code.url).toBe(ACCOUNT_ORIGIN + '/activate?code=' + userCode)
    await api.poll(code.deviceCode, signal)
    expect(JSON.parse(String(fetch.mock.calls[1]![1].body))).toEqual({
      device_code: 'd'.repeat(43), grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    })
  })

  it.each([
    'https://example.test/activate?code=' + userCode,
    ACCOUNT_ORIGIN + '/login?code=' + userCode,
    ACCOUNT_ORIGIN + '/activate?code=ZZZZ-ZZZZ',
    ACCOUNT_ORIGIN + '/activate?code=' + userCode + '&code=' + userCode,
    'https://other@account.tendhearth.com/activate?code=' + userCode,
  ])('rejects untrusted activation link %s', async url => {
    await expect(makeClient(async () => activation(url)).deviceCode(signal)).rejects.toThrow('account_activation_url_invalid')
  })

  it('only marks a computer paired when its ID matches, and rejects an invalid directory identity', async () => {
    const id = 'r' + 'a'.repeat(26)
    const computers = [
      { computerId: id, name: 'Computer', added_at: 1, last_seen_at: 2 },
      { computerId: 'r' + 'b'.repeat(26), name: 'Computer', added_at: 1, last_seen_at: 2 },
    ]
    const fetch = vi.fn<AccountFetch>().mockResolvedValueOnce(Response.json({ computers }))
      .mockResolvedValueOnce(Response.json({ computers: [{ ...computers[0], computerId: 'foreign' }] }))
    const api = makeClient(fetch)
    const directory = await api.computers(credentials.access_token, signal)
    expect(alignComputers(directory, id).map(c => c.paired)).toEqual([true, false])
    expect(alignComputers(directory, undefined).map(c => c.paired)).toEqual([false, false])
    expect(fetch.mock.calls[0]).toMatchObject([ACCOUNT_ORIGIN + '/v1/computers', {
      method: 'GET', headers: { authorization: 'Bearer ' + credentials.access_token },
    }])
    await expect(api.computers(credentials.access_token, signal)).rejects.toThrow()
  })
})


it('uses only the corresponding official relay for each hosted account origin', () => {
  expect(accountRelayHost(ACCOUNT_ORIGIN)).toBe('relay.tendhearth.com')
  expect(accountRelayHost('https://account-staging.tendhearth.com')).toBe('relay-staging.tendhearth.com')
  expect(accountRelayHost('http://127.0.0.1')).toBeUndefined()
  expect(accountRelayHost('https://account.example.test')).toBeUndefined()
})
