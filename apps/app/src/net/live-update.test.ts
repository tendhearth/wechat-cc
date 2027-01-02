import { beforeEach, expect, it, vi } from 'vitest'

const host = vi.hoisted(() => ({ isEnabled: true, calls: [] as string[], check: vi.fn(), fetch: vi.fn() }))
vi.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove() {} }) } }))
vi.mock('expo-notifications', () => ({ clearLastNotificationResponse: () => { host.calls.push('忘掉旧通知') } }))
vi.mock('expo-updates', () => ({ get isEnabled() { return host.isEnabled }, checkForUpdateAsync: host.check, fetchUpdateAsync: host.fetch, reloadAsync: async () => { host.calls.push('换') }, useUpdates: () => ({}) }))
import { lookForUpdate, switchToUpdate, versionLine } from './live-update'

let now = 1e12
beforeEach(() => { now += 1e9; host.isEnabled = true; host.calls = []; host.check.mockReset().mockResolvedValue({ isAvailable: true }); host.fetch.mockReset().mockResolvedValue({}) })

it('有新的就下好;刚查过不再查;没有就不下', async () => {
  await lookForUpdate(now); await lookForUpdate(now + 60_000)
  expect([host.check.mock.calls.length, host.fetch.mock.calls.length]).toEqual([1, 1])
  host.check.mockResolvedValue({ isAvailable: false })
  await lookForUpdate(now + 11 * 60_000)
  expect([host.check.mock.calls.length, host.fetch.mock.calls.length]).toEqual([2, 1])
})
it('没网、签名不对:不抛错,切回来就能再试;没打开热更新的包不联网', async () => {
  host.fetch.mockRejectedValueOnce(new Error('signature'))
  await lookForUpdate(now); await lookForUpdate(now + 1)
  expect(host.fetch).toHaveBeenCalledTimes(2)
  host.isEnabled = false; await lookForUpdate(now + 1e8)
  expect(host.check).toHaveBeenCalledTimes(2)
})
it('换上之前先忘掉上一次点开的通知,不然换完又打开一遍', async () => {
  await switchToUpdate()
  expect(host.calls).toEqual(['忘掉旧通知', '换'])
})
it('版本那一行:装的包,和换上的是哪一份', () => {
  expect(versionLine('1.0.0', '15', { isEmbeddedLaunch: true, manifest: {} })).toBe('1.0.0 (15)')
  expect(versionLine('1.0.0', '15', { isEmbeddedLaunch: false, manifest: { extra: { commit: 'abc123def' } } as never })).toBe('1.0.0 (15) · abc123def')
  expect(versionLine(undefined, null, { isEmbeddedLaunch: true, manifest: undefined })).toBe('—')
})
