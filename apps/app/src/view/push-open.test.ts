// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { derivePushKey, sealPush } from '@wechat-cc/protocol'
import { makeLiveBackend } from '../backend/live'
import { makeComputerPairings } from '../net/computer-pairings'
import { testPairing } from '../net/computer-pairings.test-support'
import { makeCredentialStore } from '../net/credentials'
import { testTunnel } from '../net/tunnel.test-support'
import { DELIVERY_FILE } from '../push/delivery'
import { memSecureStore } from '../push/mem-secure-store'
import { BackendProvider } from '../state/BackendProvider'
import { SessionProvider, useSession } from '../state/session'
import { cleanup, mount } from '../ui/native-motion.test-support'
import PushOpen from '../app/push-open'

const host = vi.hoisted(() => ({
  router: { push: vi.fn(), dismissTo: vi.fn(), canGoBack: () => false, back: vi.fn() },
  params: { deliveryId: 'bfcf5a46-50be-494a-b1d8-7072ab3d6809' }, deliveryFile: '',
}))
vi.mock('react-native', async () => (await import('../ui/native-motion.test-support')).nativeBoundary())
vi.mock('react-native-safe-area-context', async () => ({ SafeAreaView: (await import('../ui/native-motion.test-support')).View }))
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: { accountEnabled: true, pushDeliveryGroup: 'test' } } } }))
vi.mock('expo-localization', () => ({ getLocales: () => [] }))
vi.mock('expo-notifications', () => ({ setNotificationHandler() {} }))
vi.mock('expo-secure-store', async () => ({
  AFTER_FIRST_UNLOCK: 'test', ...(await import('../push/mem-secure-store')).memSecureStore().ss,
}))
vi.mock('expo-file-system', () => ({
  Paths: { appleSharedContainers: { test: {} } },
  File: class {
    constructor(_: unknown, name: string) { if (name !== DELIVERY_FILE) throw new Error('unexpected file') }
    get exists() { return true }
    get size() { return host.deliveryFile.length }
    async text() { return host.deliveryFile }
  },
}))
vi.mock('expo-router', () => ({
  useRouter: () => host.router, useIsFocused: () => true, useLocalSearchParams: () => host.params,
}))
Object.assign(globalThis, { __DEV__: false })
afterEach(async () => { await cleanup(); vi.clearAllMocks() })

it('waits in ComputerPushOpen for the target v2 snapshot before consuming an authenticated delivery', async () => {
  const a = testPairing('a'), b = testPairing('b')
  const { ss } = memSecureStore()
  const multi = makeComputerPairings(ss)
  await multi.save(b)
  await multi.save(a)
  const now = Date.now()
  host.deliveryFile = JSON.stringify({ [host.params.deliveryId]: {
    computerId: b.daemonId, deviceId: b.deviceId, receivedAt: now,
    proof: JSON.stringify(sealPush(derivePushKey(b.deviceToken), {
      ts: now, kind: 'phone_join', title: '', body: '', requestId: 'A'.repeat(22),
    })),
  } })
  const peers: ReturnType<typeof testTunnel>[] = []
  let targetBackend: ReturnType<typeof makeLiveBackend>
  const backendFor = (record: typeof a) => {
    const target = record.daemonId === b.daemonId
    const backend = makeLiveBackend({ token: record.deviceToken, deferStart: true, open: () => {
      const peer = testTunnel(record.deviceToken)
      if (target) peers.push(peer)
      return peer.socket
    } })
    if (target) targetBackend = backend
    return backend
  }
  let session: ReturnType<typeof useSession>
  function Screen({ open }: { open: boolean }) {
    session = useSession()
    if (!session.ready) return null
    return createElement(BackendProvider, {
      backendFactory: backendFor, lang: 'zh-Hans', pairing: session.pairing,
      pairingEpoch: session.pairingEpoch, pairingTransition: session.pairingTransition,
      bindStop: session.bindStop, isCurrent: session.isCurrent, onRevoked: session.dropStoredPairing,
      children: open ? createElement(PushOpen) : null,
    })
  }
  const store = makeCredentialStore(ss)
  const push = { clear: async () => {} }
  const app = (open: boolean) => createElement(SessionProvider, { store, multi, push, children: createElement(Screen, { open }) })
  const page = await mount(app(true))
  expect(session!.pairing?.daemonId).toBe(b.daemonId)
  expect(page.byId('push-opening')).toBeTruthy()
  expect(host.router.push).not.toHaveBeenCalled()
  // Close and re-open the same delivery after a cold/offline wait.
  await page.render(app(false))
  await page.render(app(true))
  expect(host.router.dismissTo).not.toHaveBeenCalled()
  const peer = peers.at(-1)!
  await act(() => peer.hello())
  expect(host.router.push).not.toHaveBeenCalled()
  const sub = peer.messages.find(message => message.t === 'sub' && message.topic === 'phone-joins')
  if (sub?.t !== 'sub') throw new Error('missing phone-joins subscription')
  await act(() => peer.plain({ t: 'ev', sid: sub.sid, epoch: 'boot', seq: 1, data: { items: [] } }))
  expect(host.router.push).not.toHaveBeenCalled()
  await act(() => {
    peer.sealed({ t: 'ev', sid: sub.sid, epoch: 'boot', seq: 1, data: { items: [] } })
    targetBackend.setActive(false)
  })
  expect(host.router.push).not.toHaveBeenCalled()
  await act(() => targetBackend.setActive(true))
  const reconnected = peers.at(-1)!
  expect(reconnected).not.toBe(peer)
  await act(() => reconnected.hello())
  expect(host.router.push).not.toHaveBeenCalled()
  const fresh = reconnected.messages.find(message => message.t === 'sub' && message.topic === 'phone-joins')
  if (fresh?.t !== 'sub') throw new Error('missing phone-joins subscription on reconnect')
  await act(() => reconnected.sealed({ t: 'ev', sid: fresh.sid, epoch: 'boot', seq: 1, data: { items: [] } }))
  expect(host.router.dismissTo).toHaveBeenCalledExactlyOnceWith('/')
  expect(host.router.push).toHaveBeenCalledExactlyOnceWith('/phone-joins')
})
