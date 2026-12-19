// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { JOIN_FIXTURE_COMPUTER } from '../account/join-fixture'
import AccountJoin from '../app/account-join'
import { testPairing } from '../net/computer-pairings.test-support'
import { AccountPanel } from './AccountPanel'
import { makeAccountFixture } from '../account/e2e'
import { installAccountFixture, type AccountSurface } from '../account/native'
import Welcome from '../app/welcome'
import { makeDemoBackend } from '../backend/demo'
import { makeComputerPairings } from '../net/computer-pairings'
import { makeCredentialStore } from '../net/credentials'
import { memSecureStore } from '../push/mem-secure-store'
import { withProviders } from '../state/providers.test-support'
import { SessionProvider } from '../state/session'
import { advance, cleanup, mount, resetHost } from './native-motion.test-support'

const route = vi.hoisted(() => ({ params: {} as { computerId?: string }, push: vi.fn(), replace: vi.fn(), back: vi.fn(), dismissAll: vi.fn(), dismissTo: vi.fn() }))
vi.mock('expo-router', async () => ({
  ...await (await import('./native-motion.test-support')).routerBoundary(),
  useRouter: () => route, useLocalSearchParams: () => route.params, useIsFocused: () => true,
}))
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: { accountEnabled: true, e2eBuild: true } } } }))
vi.mock('expo-secure-store', () => ({}))
vi.mock('expo-localization', () => ({ getLocales: () => [] }))
vi.mock('react-native-safe-area-context', async () => ({ SafeAreaView: (await import('./native-motion.test-support')).View }))
vi.mock('react-native', async () => ({
  ...(await import('./native-motion.test-support')).nativeBoundary(), ActivityIndicator: () => null,
}))

beforeEach(() => { resetHost(); route.params = {}; vi.useFakeTimers() })
afterEach(async () => { await cleanup(); vi.clearAllMocks() })

async function screen(surface: AccountSurface, node: ReactNode = createElement(Welcome), paired: string[] = []) {
  installAccountFixture(surface)
  const { ss } = memSecureStore()
  const store = makeCredentialStore(ss)
  const multi = makeComputerPairings(ss)
  for (const letter of paired) await multi.save(testPairing(letter))
  const backend = makeDemoBackend({ lang: 'zh-Hans' })
  const wrap = (page: ReactNode) => createElement(SessionProvider, {
    store, multi, push: { clear: async () => {} }, children: withProviders(page, { backend }),
  })
  const ui = await mount(wrap(node))
  const click = (id: string) => act(async () => ui.byId(id).click())
  const login = async () => {
    await click('account-browser-login')
    await click('account-open-browser')
    await advance(1000)
  }
  const openJoin = async () => {
    route.params = route.push.mock.lastCall?.[0]?.params ?? {}
    await ui.render(wrap(createElement(AccountJoin)))
    await advance(0)
  }
  return { ...ui, click, login, openJoin, multi, show: (page: ReactNode) => ui.render(wrap(page)) }
}

it('欢迎直达登录和目录', async () => {
  const ui = await screen(makeAccountFixture('account-list'))
  expect(ui.byId('welcome-account')?.textContent).toBe('用账号登录')
  expect(ui.style('welcome-account')).toEqual(ui.style('welcome-pair'))
  await ui.click('welcome-pair')
  expect(route.push).toHaveBeenCalledExactlyOnceWith('/pair')
  route.push.mockClear()
  await ui.click('welcome-account')
  await ui.login()
  expect(ui.container.textContent).toContain('你的电脑')
  expect(ui.container.textContent).toContain('Mac mini')
  expect(route.push).not.toHaveBeenCalled()
  expect(route.replace).not.toHaveBeenCalled()
  await ui.click('topbar-back')
  expect(ui.byId('welcome-pair')).not.toBeNull()
})

const home = { computerId: JOIN_FIXTURE_COMPUTER, name: 'Home', added_at: 1, last_seen_at: 1 }
const studio = { ...home, computerId: testPairing('a').daemonId, name: 'Studio' }
const toHome = { pathname: '/account-join', params: { computerId: home.computerId } }

it('单台只申请一次', async () => {
  const surface = makeAccountFixture('account-join-waiting', () => [home])
  const ui = await screen(surface)
  await ui.click('welcome-account')
  await ui.login()
  expect(route.push).toHaveBeenCalledExactlyOnceWith(toHome)
  await act(async () => surface.session!.reload())
  expect(route.push).toHaveBeenCalledTimes(1)
  await ui.openJoin()
  expect(ui.byId('account-join-code')?.textContent).toBe('PAB2CD')
})

it('多台手选', async () => {
  const ui = await screen(makeAccountFixture('account-join-waiting', () => [studio, home]))
  await ui.click('welcome-account')
  await ui.login()
  expect(route.push).not.toHaveBeenCalled()
  expect(ui.container.textContent).toContain('Studio')
  await ui.click(`account-computer-${home.computerId}`)
  expect(route.push).not.toHaveBeenCalled()
  await ui.click('account-connect-computer')
  expect(route.push).toHaveBeenCalledExactlyOnceWith(toHome)
})

it('已配对不重申', async () => {
  const surface = makeAccountFixture('account-join-waiting', () => [studio])
  const ui = await screen(surface, createElement(AccountPanel), ['a', 'b'])
  await ui.login()
  expect(route.push).not.toHaveBeenCalled()
  await ui.click(`account-computer-${studio.computerId}`)
  expect((await ui.multi.load()).active?.daemonId).toBe(studio.computerId)
  expect(route.dismissTo).toHaveBeenCalledWith('/')
})

it('设置只在登录后申请', async () => {
  const surface = makeAccountFixture('account-join-waiting', () => [home])
  const ui = await screen(surface, createElement(AccountPanel))
  await ui.login()
  expect(route.push).toHaveBeenCalledExactlyOnceWith(toHome)
  await ui.show(null)
  // 重新展开设置时，已有登录状态不应再次触发连接。
  await ui.show(createElement(AccountPanel))
  expect(route.push).toHaveBeenCalledTimes(1)
})
