import { describe, expect, it, vi } from 'vitest'
import { FAKE_ACCOUNT_ID, makeFakeAccountIssuer } from '../../test-support/fake-account-service'
import { makePhoneJoinTokenVerifier, type PhoneJoinFetch } from './phone-join-jwks'

const old = makeFakeAccountIssuer('old')
const next = makeFakeAccountIssuer('next')
const production = 'https://account.tendhearth.com'
const staging = 'https://account-staging.tendhearth.com'
const at = 1800000000000
const seconds = at / 1000
const jwks = (keys: unknown[], cache = 'public, max-age=300', age = '0') =>
  Response.json({ keys }, { headers: { 'cache-control': cache, age } })

describe('phone join access token verification', () => {
  it('requires the configured source, type, audience, valid claim shapes and ten minutes remaining', async () => {
    const fetch = vi.fn<PhoneJoinFetch>(async () => jwks([old.jwk]))
    const verify = makePhoneJoinTokenVerifier({ now: () => at, fetch })
    const token = old.token(at)
    expect(await verify(staging, FAKE_ACCOUNT_ID, token)).toBe(seconds + 300)
    expect(fetch).toHaveBeenCalledWith(staging + '/.well-known/jwks.json', { redirect: 'error', signal: expect.any(AbortSignal) })
    const invalid = [
      old.token(at, { iss: staging }), old.token(at, { aud: ['tendhearth-cc'] }),
      old.token(at, { sub: 'u' + 'B'.repeat(24) }), old.token(at, { sid: 'A'.repeat(42) + 'B' }),
      old.token(at, { iat: seconds + 61 }), old.token(at, { exp: seconds - 1 }),
      old.token(at, { exp: seconds + 599 }), old.token(at, { exp: seconds + 900.5 }),
      old.token(at, { exp: seconds + 901 }), old.token(at, { nbf: seconds + 1 }),
      old.token(at, {}, { typ: 'phone-join+jwt' }), old.token(at, {}, { alg: 'none' }),
      old.token(at, {}, { jku: 'https://inert.invalid/keys' }), next.token(at, {}, { kid: 'old' }),
    ]
    for (const malformed of invalid) expect(await verify(staging, FAKE_ACCOUNT_ID, malformed)).toBeNull()
    expect(await verify(staging, FAKE_ACCOUNT_ID, old.token(at, { exp: seconds + 600 }))).toBe(seconds)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('coalesces refresh, limits unknown kids, preserves fresh known keys and scopes cache by source', async () => {
    let clock = at
    let keys = [old.jwk]
    let offline = false
    const fetch = vi.fn<PhoneJoinFetch>(async () => {
      if (offline) throw new Error('offline')
      return jwks(keys, 'max-age=600', '1')
    })
    const verify = makePhoneJoinTokenVerifier({ now: () => clock, fetch })
    expect(await Promise.all([verify(production, FAKE_ACCOUNT_ID, old.token(at)), verify(production, FAKE_ACCOUNT_ID, old.token(at))]))
      .toEqual([seconds + 300, seconds + 300])
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(await verify(production, FAKE_ACCOUNT_ID, next.token(at))).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
    clock += 30_000
    keys = [next.jwk]
    expect(await verify(production, FAKE_ACCOUNT_ID, next.token(clock))).not.toBeNull()
    expect(await verify(production, FAKE_ACCOUNT_ID, old.token(clock))).toBeNull()
    expect(await verify(staging, FAKE_ACCOUNT_ID, next.token(clock))).not.toBeNull()
    expect(fetch).toHaveBeenCalledTimes(3)
    clock += 30_000
    offline = true
    await expect(verify(staging, FAKE_ACCOUNT_ID, old.token(clock))).rejects.toMatchObject({ code: 'jwks_unavailable' })
    expect(await verify(staging, FAKE_ACCOUNT_ID, next.token(clock))).not.toBeNull()
    clock += 270_000
    await expect(verify(staging, FAKE_ACCOUNT_ID, next.token(clock))).rejects.toMatchObject({ code: 'jwks_unavailable' })
    expect(fetch).toHaveBeenCalledTimes(5)
  })

  it('honors remaining cache age and no-store, and rejects malformed or oversized key sets', async () => {
    let clock = at
    const fetch = vi.fn<PhoneJoinFetch>()
      .mockImplementationOnce(async () => jwks([old.jwk], 'max-age=300', '299'))
      .mockImplementationOnce(async () => jwks([old.jwk], 'no-store, max-age=300'))
      .mockImplementationOnce(async () => jwks([old.jwk, old.jwk]))
      .mockImplementationOnce(async () => jwks([{ ...old.jwk, x: 'A'.repeat(43) }]))
      .mockImplementationOnce(async () => new Response('x'.repeat(64 * 1024 + 1)))
      .mockImplementationOnce(async () => new Response(null, { status: 302, headers: { location: 'https://inert.invalid' } }))
    const verify = makePhoneJoinTokenVerifier({ now: () => clock, fetch })
    const check = () => verify(production, FAKE_ACCOUNT_ID, old.token(clock))
    await expect(check()).resolves.not.toBeNull()
    clock += 999
    await expect(check()).resolves.not.toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
    clock++
    await expect(check()).resolves.not.toBeNull()
    for (let i = 0; i < 4; i++) {
      await expect(check()).rejects.toMatchObject({ code: 'jwks_unavailable' })
      clock += 30_000
    }
    expect(fetch).toHaveBeenCalledTimes(6)
  })

  it.each(['timeout', '5xx', 'no-store'] as const)('backs off sequential cold-cache misses per source after %s', async failure => {
    let clock = at
    const fetch = vi.fn<PhoneJoinFetch>(async () => {
      if (failure === 'timeout') {
        clock += 3000
        throw new DOMException('timed out', 'TimeoutError')
      }
      if (failure === '5xx') return new Response(null, { status: 503 })
      return jwks([old.jwk], 'no-store')
    })
    const verify = makePhoneJoinTokenVerifier({ now: () => clock, fetch })
    const miss = (source = production, kid = 'unknown') => verify(source, FAKE_ACCOUNT_ID, next.token(clock, {}, { kid }))
    const first = (source?: string) => failure === 'no-store'
      ? expect(miss(source)).resolves.toBeNull()
      : expect(miss(source)).rejects.toMatchObject({ code: 'jwks_unavailable' })
    await first()
    const failedAt = clock
    expect(await miss(production, 'other')).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
    await first(staging)
    expect(fetch).toHaveBeenCalledTimes(2)
    clock = failedAt + 29_999
    expect(await miss()).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(2)
    clock++
    await first()
    expect(fetch).toHaveBeenCalledTimes(3)
  })

})
