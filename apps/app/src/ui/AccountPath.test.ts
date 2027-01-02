// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { phoneJoinDeviceId, phoneJoinRequestHash, type JoinHello, type PhoneJoinReply, type PhoneJoinRequest } from '@wechat-cc/protocol'
import { PhoneJoinClient } from '../account/join-client'
import { makeJoinStorage } from '../account/join-storage'
import { JOIN_FIXTURE_COMPUTER, joinFixtureSocket } from '../account/join-fixture'
import AccountJoin from '../app/account-join'
import { testPairing } from '../net/computer-pairings.test-support'
import { AccountPanel } from './AccountPanel'
import { makeAccountFixture } from '../account/e2e'
import { installAccountFixture, type AccountSurface } from '../account/native'
import Settings from '../app/settings'
import { PushProvider } from '../push/PushProvider'
import Welcome from '../app/welcome'
import { makeDemoBackend } from '../backend/demo'
import type { Lang } from '../i18n'
import { makeComputerPairings } from '../net/computer-pairings'
import { makeCredentialStore } from '../net/credentials'
import { memSecureStore } from '../push/mem-secure-store'
import { withProviders } from '../state/providers.test-support'
import { SessionProvider } from '../state/session'
import { advance, background, cleanup, host, mount, resetHost } from './native-motion.test-support'

const route = vi.hoisted(() => ({ params: {} as { computerId?: string }, push: vi.fn(), replace: vi.fn(), back: vi.fn(), dismissAll: vi.fn(), dismissTo: vi.fn() }))
vi.mock('expo-router', async () => ({
  ...await (await import('./native-motion.test-support')).routerBoundary(),
  useRouter: () => route, useLocalSearchParams: () => route.params, useIsFocused: () => host.focused,
}))
vi.mock('expo-updates', () => ({ isEnabled: false, useUpdates: () => ({ isUpdatePending: false, currentlyRunning: { isEmbeddedLaunch: true } }) }))
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: { accountEnabled: true, e2eBuild: true } } } }))
vi.mock('expo-secure-store', () => ({ AFTER_FIRST_UNLOCK: 'after-first-unlock' }))
vi.mock('expo-notifications', () => ({ setNotificationHandler: () => {} }))
vi.mock('expo-localization', () => ({ getLocales: () => [] }))
vi.mock('react-native-safe-area-context', async () => ({ SafeAreaView: (await import('./native-motion.test-support')).View }))
vi.mock('react-native', async () => {
  const native = (await import('./native-motion.test-support')).nativeBoundary()
  return {
    ...native, ActivityIndicator: () => null,
    ScrollView: ({ children, refreshControl, ...props }: { children: ReactNode; refreshControl?: ReactNode }) =>
      // React Native iOS 有 refreshControl 时会在内容前插入控件，切换结构会重挂内容。
      refreshControl == null ? createElement(native.View, props, createElement(native.View, null, children))
        : createElement(native.View, props, refreshControl, createElement(native.View, null, children)),
    RefreshControl: ({ onRefresh, enabled }: { onRefresh(): void; enabled?: boolean }) =>
      createElement('button', { 'data-testid': 'pull', disabled: enabled === false, onClick: onRefresh }),
  }
})

beforeEach(() => { resetHost(); route.params = {}; vi.useFakeTimers() })
afterEach(async () => { await cleanup(); vi.clearAllMocks() })

async function screen(surface: AccountSurface, node: ReactNode = createElement(Welcome), paired: string[] = [], lang: Lang = 'zh-Hans') {
  installAccountFixture(surface)
  const { ss } = memSecureStore()
  const store = makeCredentialStore(ss)
  const multi = makeComputerPairings(ss)
  for (const letter of paired) await multi.save(testPairing(letter))
  const backend = makeDemoBackend({ lang })
  const wrap = (page: ReactNode) => createElement(SessionProvider, {
    store, multi, offlineFixture: true, push: { clear: async () => {} }, children: withProviders(page, { backend, lang }),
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

it.each(['zh-Hans', 'en'] as const)('电脑和微信批准指引 %s', async lang => {
  const ui = await screen(makeAccountFixture('account-join-waiting', () => [home]), createElement(Welcome), [], lang)
  await ui.click('welcome-account')
  await ui.login()
  await ui.openJoin()
  const code = ui.byId('account-join-code').textContent
  expect(code).toBe('PAB2CD')
  expect(ui.byId('account-join-pending').textContent).toMatch(lang === 'en' ? /Allow.*prompt.*computer/ : /电脑上弹出的提示.*点「允许」/)
  const message = ui.byId('account-join-wechat').textContent
  expect(message).toContain(lang === 'en' ? 'to CC in WeChat' : '微信里给 CC 发')
  expect(message).toContain(`允许 ${code}`)
})

type Application = {
  request: Extract<PhoneJoinRequest, { type: 'begin' }>
  reply: (message: PhoneJoinReply) => void
  hello: JoinHello
  expiresAt: number
}

async function waiting() {
  const applications: Application[] = []
  const surface = makeAccountFixture('account-join-waiting', () => [home])
  surface.join = new PhoneJoinClient({
    relayOrigin: 'wss://offline.example.test', storage: makeJoinStorage(memSecureStore().ss, {}),
    authenticate: async () => 'accepted',
    open: () => joinFixtureSocket({
      onRequest(request, reply, hello) {
        if (request.type === 'ping') return reply({ type: 'pong' })
        if (request.type !== 'begin') return
        const expiresAt = Math.floor(Date.now() / 1000) + 600
        applications.push({ request, reply, hello, expiresAt })
        reply({ type: 'status', requestId: request.requestId, state: 'pending', expiresAt,
          checkCode: applications.length === 1 ? 'PAB2CD' : 'PXY3EF' })
      },
    }).socket,
  })
  const ui = await screen(surface)
  await ui.click('welcome-account')
  await ui.login()
  await ui.openJoin()
  expect(ui.byId('account-join-code')?.textContent).toBe('PAB2CD')
  return { ...ui, applications }
}

it('批准后进目标聊天', async () => {
  const ui = await waiting()
  const { request: { requestId, phoneName }, reply, hello, expiresAt } = ui.applications[0]!
  const deviceToken = 'd' + 'a'.repeat(48)
  reply({ type: 'offer', requestId, expiresAt, deviceToken, deviceId: phoneJoinDeviceId(deviceToken),
    requestHash: phoneJoinRequestHash({ ...hello, accountId: 'u_example', requestId, phoneName }) })
  await advance(0)
  expect(ui.byId('account-join-saving')).not.toBeNull()
  expect(route.replace).not.toHaveBeenCalled()
  reply({ type: 'status', requestId, state: 'paired' })
  await advance(0)
  expect((await ui.multi.load()).active?.daemonId).toBe(home.computerId)
  expect(route.dismissAll).toHaveBeenCalledOnce()
  expect(route.replace).toHaveBeenCalledExactlyOnceWith('/')
  expect(ui.container.textContent).not.toContain('回到 CC')
  await ui.show(null)
  await ui.show(createElement(AccountJoin))
  expect(route.replace).toHaveBeenCalledTimes(1)
})

it('恢复时切回目标电脑', async () => {
  const surface = makeAccountFixture('account-join-waiting', () => [home, studio])
  const storage = makeJoinStorage(memSecureStore().ss, {})
  const { relayUrl, deviceToken } = testPairing('a')
  await storage.save({ pending: [{
    computerId: studio.computerId, label: studio.name, origin: 'http://127.0.0.1', accountId: 'u_example',
    relayUrl, deviceToken, deviceId: phoneJoinDeviceId(deviceToken), paired: true,
  }] })
  surface.join = new PhoneJoinClient({ relayOrigin: 'wss://example.test', storage,
    authenticate: async () => 'accepted', open: () => { throw new Error('unexpected connection') } })
  const ui = await screen(surface, createElement(AccountPanel), ['a', 'b'])
  await ui.login()
  await ui.click('account-resume-join')
  await ui.openJoin()
  expect((await ui.multi.load()).active?.daemonId).toBe(studio.computerId)
  expect(route.replace).toHaveBeenCalledExactlyOnceWith('/')
})

it.each(['expired', 'denied', 'gone', 'cancelled'] as const)('原地重申 %s', async problem => {
  const ui = await waiting()
  const { request: { requestId }, reply } = ui.applications[0]!
  if (problem === 'expired') await advance(600_000)
  else {
    reply(problem === 'gone'
      ? { type: 'status', requestId, state: 'failed', error: 'request_gone' }
      : { type: 'status', requestId, state: problem })
    await advance(0)
  }
  expect(ui.byId('account-join-code')).toBeNull()
  expect(ui.byId('account-join-reapply')?.textContent).toBe('重新申请')
  expect(ui.applications).toHaveLength(1)
  await ui.click('account-join-reapply')
  await advance(0)
  expect(ui.applications).toHaveLength(2)
  expect(ui.applications[1]!.request.requestId).not.toBe(requestId)
  expect(ui.applications[1]!.hello.computerId).toBe(home.computerId)
  expect(ui.byId('account-join-code').textContent).toBe('PXY3EF')
  expect(ui.byId('account-join-wechat').textContent).toContain('允许 PXY3EF')
  expect(route.back).not.toHaveBeenCalled()
  expect(route.push).toHaveBeenCalledTimes(1)
})

it('切回页面不重申', async () => {
  const ui = await waiting()
  const { request: { requestId }, reply } = ui.applications[0]!
  reply({ type: 'status', requestId, state: 'denied' })
  await advance(0)
  host.focused = false
  await ui.show(createElement(AccountJoin))
  host.focused = true
  await ui.show(createElement(AccountJoin))
  await advance(0)
  expect(ui.applications).toHaveLength(1)
  expect(ui.byId('account-join-reapply')).not.toBeNull()
})

it.each(['zh-Hans', 'en'] as const)('空目录登录指引 %s', async lang => {
  const ui = await screen(makeAccountFixture('account-empty'), createElement(Welcome), [], lang)
  await ui.click('welcome-account')
  await ui.login()
  expect(ui.byId('account-computers-empty').textContent).toMatch(lang === 'en'
    ? /Tendhearth CC.*Settings.*Tendhearth account.*Sign in.*same account/
    : /电脑上的 Tendhearth CC.*设置.*Tendhearth 账号.*登录.*同一个账号/)
})

it('空目录每15秒刷新', async () => {
  const directory = vi.fn(() => [] as typeof home[])
  const ui = await screen(makeAccountFixture('account-join-waiting', directory))
  await ui.click('welcome-account')
  await ui.login()
  await advance(14_999)
  expect(directory).toHaveBeenCalledTimes(1)
  await advance(1)
  expect(directory).toHaveBeenCalledTimes(2)
  directory.mockReturnValue([home])
  await advance(15_000)
  expect(route.push).toHaveBeenCalledExactlyOnceWith(toHome)
  expect(ui.byId('account-computers-empty')).toBeNull()
  await advance(30_000)
  expect(directory).toHaveBeenCalledTimes(3)
})

it.each(['欢迎', '设置'])('%s下拉刷新', async source => {
  const directory = vi.fn(() => [] as typeof home[])
  const ui = await screen(makeAccountFixture('account-join-waiting', directory), source === '欢迎'
    ? createElement(Welcome)
    : createElement(PushProvider, { children: createElement(Settings) }))
  await ui.click(source === '欢迎' ? 'welcome-account' : 'settings-account-toggle')
  await ui.login()
  expect(ui.container.textContent).toContain('同一个账号')
  expect(ui.byId('pull')).not.toBeNull()
  directory.mockReturnValue([home, studio])
  await ui.click('pull')
  expect(ui.byId('account-computers-empty')).toBeNull()
  expect(ui.container.textContent).toContain('Studio')
  expect(route.push).not.toHaveBeenCalled()
})

it('离页和后台停刷', async () => {
  const directory = vi.fn(() => [])
  const ui = await screen(makeAccountFixture('account-empty', directory))
  await ui.click('welcome-account')
  await ui.login()
  await background('background')
  await advance(30_000)
  expect(directory).toHaveBeenCalledTimes(1)
  await act(async () => { await background('active') })
  await advance(15_000)
  expect(directory).toHaveBeenCalledTimes(3)
  host.focused = false
  await ui.show(createElement(Welcome))
  await advance(30_000)
  expect(directory).toHaveBeenCalledTimes(3)
  host.focused = true
  await ui.show(createElement(Welcome))
  await ui.click('topbar-back')
  const calls = directory.mock.calls.length
  await advance(30_000)
  expect(directory).toHaveBeenCalledTimes(calls)
})

it('下拉控件不打断注销确认', async () => {
  const ui = await screen(makeAccountFixture('account-delete'), createElement(PushProvider, { children: createElement(Settings) }))
  await ui.click('settings-account-toggle')
  await ui.login()
  await ui.click('account-delete')
  await ui.click('account-delete-browser')
  expect(ui.byId('account-device-code')?.textContent).toBe('JKLM-NPQR')
  expect(ui.byId('pull')).toBeNull()
})

it('设置登录直连', async () => {
  const surface = makeAccountFixture('account-join-waiting', () => [home])
  const ui = await screen(surface, createElement(PushProvider, { children: createElement(Settings) }))
  await ui.click('settings-account-toggle')
  await ui.login()
  expect(route.push).toHaveBeenCalledExactlyOnceWith(toHome)
})
