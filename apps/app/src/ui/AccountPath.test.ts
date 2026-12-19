// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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

const route = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), dismissAll: vi.fn(), dismissTo: vi.fn() }))
vi.mock('expo-router', async () => ({
  ...await (await import('./native-motion.test-support')).routerBoundary(),
  useRouter: () => route, useIsFocused: () => true,
}))
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: { accountEnabled: true, e2eBuild: true } } } }))
vi.mock('expo-secure-store', () => ({}))
vi.mock('expo-localization', () => ({ getLocales: () => [] }))
vi.mock('react-native-safe-area-context', async () => ({ SafeAreaView: (await import('./native-motion.test-support')).View }))
vi.mock('react-native', async () => ({
  ...(await import('./native-motion.test-support')).nativeBoundary(), ActivityIndicator: () => null,
}))

beforeEach(() => { resetHost(); vi.useFakeTimers() })
afterEach(async () => { await cleanup(); vi.clearAllMocks() })

async function screen(surface: AccountSurface, node: ReactNode = createElement(Welcome)) {
  installAccountFixture(surface)
  const { ss } = memSecureStore()
  const store = makeCredentialStore(ss)
  const multi = makeComputerPairings(ss)
  const backend = makeDemoBackend({ lang: 'zh-Hans' })
  const ui = await mount(createElement(SessionProvider, {
    store, multi, push: { clear: async () => {} }, children: withProviders(node, { backend }),
  }))
  const click = (id: string) => act(async () => ui.byId(id).click())
  const login = async () => {
    await click('account-browser-login')
    await click('account-open-browser')
    await advance(1000)
  }
  return { ...ui, click, login }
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
