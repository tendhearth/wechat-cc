import { describe, expect, it, vi } from 'vitest'
import { b64uDecode, derivePushKey, openPush, PUSH_DEDUPE_TTL_MS, PUSH_MAX_AGE_MS, sealPush } from '@wechat-cc/protocol'
import { makeComputerPairings } from '../net/computer-pairings'
import { testPairing } from '../net/computer-pairings.test-support'
import { authenticateDelivery, computerNotification } from './computer-target'
import { makeComputerPushKeys, makePushKeyStore, COMPUTER_PUSH_KEY_ITEM, PUSH_KEY_ITEM, pushKeyRecord } from './key-store'
import { memSecureStore } from './mem-secure-store'
import { makeSeenOnce, rewriteSystemPath } from './open'
import { authenticateStoredDelivery, notificationDeliveryId, readDelivery } from './delivery'
import { hrefFor, resolvePushRoute } from './route'
import { syncComputerPush } from './computer-register'

const a = testPairing('a'), b = testPairing('b')
const now = 1_700_000_000_000
const taskId = 'deadbeef'
const sealed = (p: typeof a, ts = now) => sealPush(derivePushKey(p.deviceToken), { ts, taskId, kind: 'task_done', title: 'Demo', body: 'Done' })

describe('multi-computer push', () => {
  it('authenticates the computer before routing a shared task id, with no fallback to the active pairing', () => {
    const proof = sealed(b)
    const hint = { computerId: b.daemonId, deviceId: b.deviceId }
    expect(authenticateDelivery([a, b], proof, now)?.target).toMatchObject({ kind: 'task_done', taskId, ...hint })
    expect(authenticateDelivery([a, b], proof, now, { computerId: a.daemonId, deviceId: a.deviceId })).toBeNull()
    expect(authenticateDelivery([a], proof, now, hint)).toBeNull()
    expect(authenticateDelivery([a, b], sealed(b, now - 3_660_000), now)).toBeNull()
    const notification = { request: { content: { data: { wcc: proof, tendhearth: { kind: 'task_done', taskId, ...hint } } } } }
    expect(computerNotification(notification, [a], now)).toEqual({ target: null, missing: true })
    expect(computerNotification(notification, [a, b], now).target?.computerId).toBe(b.daemonId)
  })

  it('routes only an opaque native ID and rejects a caller-supplied proof or timestamp', () => {
    const proof = JSON.stringify(sealed(b))
    const id = 'bfcf5a46-50be-494a-b1d8-7072ab3d6809'
    const params = new URLSearchParams({ computerId: b.daemonId, deviceId: b.deviceId, receivedAt: String(now), proof, kind: 'task_done', taskId })
    expect(rewriteSystemPath(`tendhearth://push-open?${params}`, false, undefined, false, true)).toBe('/')
    params.set('deliveryId', id)
    expect(rewriteSystemPath(`tendhearth://push-open?${params}`, false, undefined, false, true)).toBe(`/push-open?deliveryId=${id}`)
    expect(rewriteSystemPath(`tendhearth://push-open?${params}`, false)).toBe('/')
    expect(notificationDeliveryId({ request: { trigger: { payload: { tendhearthDeliveryId: id } } } })).toBe(id)
    expect(readDelivery('{}', id)).toBeNull()
  })

  it('checks native receipt retention and sealed timestamp and dedupes by authenticated ciphertext', () => {
    const id = 'bfcf5a46-50be-494a-b1d8-7072ab3d6809'
    const ciphertext = sealed(b)
    const native = { computerId: b.daemonId, deviceId: b.deviceId, proof: JSON.stringify(ciphertext), receivedAt: now }
    const record = readDelivery(JSON.stringify({ [id]: native }), id)!
    expect(record).toEqual(native)
    const first = authenticateStoredDelivery([a, b], record, now)!
    expect(first.target).toMatchObject({ computerId: b.daemonId, taskId })
    const seen = makeSeenOnce()
    expect(seen.first(first.delivery)).toBe(true)
    const redelivery = { ...record, receivedAt: now + 5, proof: JSON.stringify({ ct: ciphertext.ct + '=', iv: ciphertext.iv, v: 1 }) }
    expect(seen.first(authenticateStoredDelivery([b], redelivery, now + 5)!.delivery)).toBe(false)
    expect(authenticateStoredDelivery([a, b], { ...record, receivedAt: now - PUSH_DEDUPE_TTL_MS - 1 }, now)).toBeNull()
    expect(authenticateStoredDelivery([a, b], record, now + PUSH_MAX_AGE_MS + 1)).toBeNull()
    const replacement = { ...b, deviceToken: a.deviceToken }
    expect(authenticateStoredDelivery([replacement], record, now)).toBeNull()
    expect(authenticateStoredDelivery([replacement], { ...record, proof: JSON.stringify(sealed(replacement)) }, now)?.delivery).not.toBe(first.delivery)
  })

  it.each([false, true])('writes a decryptable v1 key with multi disabled after prior use = %s', async wasEnabled => {
    const { ss, m } = memSecureStore()
    const opts = { shared: {}, local: {} }
    if (wasEnabled) await makeComputerPushKeys(ss, opts).ensure(async () => [a], null)
    const oldPath = makePushKeyStore(ss, opts)
    const scanned = wasEnabled ? testPairing('a', 'c') : a
    let finishOldWrite!: () => void
    const firstWrite = new Promise<void>(resolve => { finishOldWrite = resolve })
    const write = ss.setItemAsync.getMockImplementation()!
    const first = oldPath.ensure(a.deviceToken, null)
    ss.setItemAsync.mockImplementationOnce(async (...args) => { await firstWrite; await write(...args) })
    const rescan = oldPath.ensure(scanned.deviceToken, 'en')
    // Release the older write after giving the newer one a chance to start.
    await new Promise(resolve => setTimeout(resolve, 0))
    finishOldWrite()
    await Promise.all([first, rescan])
    expect(m.has('app/' + COMPUTER_PUSH_KEY_ITEM)).toBe(false)
    const raw = JSON.parse(m.get('app/' + PUSH_KEY_ITEM)!)
    expect(raw).toEqual(pushKeyRecord(scanned.deviceToken, 'en'))
    expect(openPush(b64uDecode(raw.key), sealed(scanned), now)).toMatchObject({ taskId })
    if (wasEnabled) expect(() => openPush(derivePushKey(a.deviceToken), sealed(scanned), now)).toThrow()
  })

  it('retries retired push keys and registration after interruption and a cold restart', async () => {
    const { ss, m } = memSecureStore()
    const opts = { shared: {}, local: {} }
    const catalog = makeComputerPairings(ss)
    await catalog.save(a); await catalog.save(b)
    const keys = makeComputerPushKeys(ss, opts)
    await keys.ensure(async () => [a, b], null)
    const regA = keys.registration(a, async () => true)
    const regB = keys.registration(b, async () => true)
    await regA.saveReg({ fp: 'a', at: now }); await regB.saveReg({ fp: 'b', at: now })
    await catalog.remove(a)
    const del = ss.deleteItemAsync.getMockImplementation()!
    ss.deleteItemAsync.mockImplementation((key, options) => key.startsWith(`tendhearth.pushreg.v2.${a.daemonId}`)
      ? Promise.reject(new Error('interrupted after deleting shared key')) : del(key, options))
    await expect(catalog.drainPush(keys.remove)).rejects.toThrow('interrupted')
    expect(JSON.parse(m.get('app/' + COMPUTER_PUSH_KEY_ITEM)!).entries.map((entry: { computerId: string }) => entry.computerId)).toEqual([b.daemonId])
    expect(await regA.loadReg()).not.toBeNull()
    ss.deleteItemAsync.mockImplementation(del)
    const restarted = makeComputerPairings(ss)
    const reopenedKeys = makeComputerPushKeys(ss, opts)
    await restarted.drainPush(reopenedKeys.remove)
    await restarted.drainPush(reopenedKeys.remove)
    expect(await regA.loadReg()).toBeNull()
    expect(await regB.loadReg()).toEqual({ fp: 'b', at: now })
    expect((await restarted.load()).computers).toEqual([b])
    expect([...m.keys()].filter(key => key.includes('.credential.'))).toHaveLength(1)
  })

  it('opens the full phone approval list only after a computer-scoped delivery', async () => {
    const proof = sealPush(derivePushKey(b.deviceToken), { ts: now, kind: 'phone_join', title: '', body: '', requestId: 'A'.repeat(22) })
    const id = 'bfcf5a46-50be-494a-b1d8-7072ab3d6809'
    const href = rewriteSystemPath(`tendhearth://push-open?deliveryId=${id}`, false, undefined, false, true)
    expect(href).toBe(`/push-open?deliveryId=${id}`)
    const record = readDelivery(JSON.stringify({
      [id]: { computerId: b.daemonId, deviceId: b.deviceId, proof: JSON.stringify(proof), receivedAt: now },
    }), id)!
    const target = authenticateStoredDelivery([a, b], record, now)?.target ?? null
    expect(target?.computerId).toBe(b.daemonId)
    const fetch = vi.fn()
    expect(hrefFor(await resolvePushRoute(target, fetch, undefined, true))).toBe('/phone-joins')
    expect(hrefFor(await resolvePushRoute(target, fetch))).toBe('/')
    expect(fetch).not.toHaveBeenCalled()
    expect(authenticateStoredDelivery([a], record, now)).toBeNull()
    expect(rewriteSystemPath('tendhearth://push-open?kind=phone_join', false, undefined, false, true)).toBe('/')
  })

  it('writes shared v2 before clearing v1 and removes only the captured generation', async () => {
    const { ss, m } = memSecureStore()
    const keys = makeComputerPushKeys(ss, { shared: {}, local: {} })
    await ss.setItemAsync(PUSH_KEY_ITEM, JSON.stringify(pushKeyRecord(a.deviceToken, null)))
    ss.setItemAsync.mockRejectedValueOnce(new Error('write failed'))
    await expect(keys.ensure(async () => [a, b], null)).rejects.toThrow()
    expect(m.has('app/' + PUSH_KEY_ITEM)).toBe(true)
    await keys.ensure(async () => [a, b], null)
    expect(m.has('app/' + PUSH_KEY_ITEM)).toBe(false)
    const replacement = testPairing('a', 'c')
    await keys.ensure(async () => [replacement, b], 'en')
    await keys.remove(a)
    expect(JSON.parse(m.get('app/' + COMPUTER_PUSH_KEY_ITEM)!).entries.map((e: { deviceId: string }) => e.deviceId)).toEqual([replacement.deviceId, b.deviceId])
  })

  it('registers each credential once per native token and never rewrites a revoked registration', async () => {
    const { ss } = memSecureStore()
    const keys = makeComputerPushKeys(ss, { shared: {}, local: {} })
    let token = '1'.repeat(64)
    let live = [a, b]
    const register = vi.fn()
    const deps = { os: 'ios' as const, apnsEnv: 'production' as const, permission: async () => 'granted' as const,
      requestPermission: async () => 'granted' as const, lang: null, nativeToken: vi.fn(async () => token), now: () => now, log: () => {} }
    const run = () => syncComputerPush(live, deps, p => ({
      keys: keys.registration(p, async () => live.includes(p)),
      register: async (platform, value) => { register(p.daemonId, platform, value) },
    }), new AbortController().signal)
    await run(); await run()
    expect(register.mock.calls.map(call => call[0])).toEqual([a.daemonId, b.daemonId])
    token = '2'.repeat(64)
    await run()
    expect(register.mock.calls.map(call => call[0])).toEqual([a.daemonId, b.daemonId, a.daemonId, b.daemonId])
    expect(deps.nativeToken).toHaveBeenCalledTimes(3)
    const dead = keys.registration(a, async () => live.includes(a))
    live = [b]
    await keys.remove(a)
    await dead.saveReg({ fp: 'late', at: now })
    expect(await dead.loadReg()).toBeNull()
    expect(await keys.registration(b, async () => true).loadReg()).not.toBeNull()
  })
})
