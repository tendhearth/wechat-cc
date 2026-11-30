import { describe, expect, it, vi } from 'vitest'
import { derivePushKey, sealPush } from '@wechat-cc/protocol'
import { testPairing } from '../net/computer-pairings.test-support'
import { authenticateDelivery, computerNotification, deliveryProof } from './computer-target'
import { makeComputerPushKeys, COMPUTER_PUSH_KEY_ITEM, PUSH_KEY_ITEM, pushKeyRecord } from './key-store'
import { memSecureStore } from './mem-secure-store'
import { rewriteSystemPath } from './open'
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

  it('preserves the native delivery proof while sanitizing external navigation', () => {
    const proof = JSON.stringify(sealed(b))
    const params = new URLSearchParams({ computerId: b.daemonId, deviceId: b.deviceId, receivedAt: String(now), proof, kind: 'task_done', taskId })
    const href = rewriteSystemPath(`tendhearth://push-open?${params}`, false, undefined, false, true)
    expect(deliveryProof(new URL(href, 'https://example.test').searchParams)).toEqual({ computerId: b.daemonId, deviceId: b.deviceId, receivedAt: now, proof })
    expect(new URL(href, 'https://example.test').searchParams.has('taskId')).toBe(false)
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
