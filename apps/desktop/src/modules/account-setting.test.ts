import { Window, type HTMLButtonElement } from 'happy-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mountAccountSetting } from './account-setting.js'
import type { LinkResult } from './phone-connect.js'
import type { AccountAction, AccountStatus } from '@wechat-cc/protocol/desktop-api'

let window: Window
beforeEach(() => {
  window = new Window()
  vi.useFakeTimers()
})
afterEach(async () => {
  vi.useRealTimers()
  await window.happyDOM.close()
})

const code = 'ABCD-EFGH'
const uri = 'https://account.example.test/activate?code=' + code
const pending: AccountStatus = { state: 'pending', attemptId: 'login-attempt', userCode: code, verificationUri: uri, expiresAt: 1_800_000_000_000 }
const signedIn: AccountStatus = { state: 'signed_in', email: 'me@example.test', joined: true }

function setup(initial: AccountStatus, language = 'zh-CN') {
  const host = window.document.createElement('section')
  let status = initial
  let visible = true
  const call = vi.fn(async (_method: string, path: string, _body?: unknown): Promise<AccountAction | AccountStatus | LinkResult> => {
    switch (path.split('?')[0]) {
      case '/v1/account/login': status = pending; break
      case '/v1/account/login/cancel':
      case '/v1/account/logout': status = { state: 'signed_out' }; break
      case '/v1/account/join': status = signedIn; break
    }
    return _method === 'GET' ? status : { ok: true, status }
  })
  const openUrl = vi.fn(async (_url: string) => {})
  const writeClipboard = vi.fn(async (_value: string) => {})
  const refresh = mountAccountSetting({ host: host as unknown as HTMLElement, call, openUrl, writeClipboard,
    ...{ language }, isOpen: () => visible })
  const click = async (action: string) => {
    const button = host.querySelector<HTMLButtonElement>(`[data-account-action="${action}"]`)
    expect(button).toBeTruthy()
    button!.click()
    await vi.advanceTimersByTimeAsync(0)
  }
  return { host, refresh, click, call, openUrl, writeClipboard,
    setStatus: (next: AccountStatus) => { status = next }, close: () => { visible = false } }
}

it('keeps the account section hidden and empty until an enabled status arrives', async () => {
  const { host, refresh, setStatus, call } = setup({ state: 'disabled' })
  expect(host.hidden).toBe(true)
  expect(host.querySelector('h3')).toBeNull()
  await refresh()
  expect(host.hidden).toBe(true)
  expect(host.textContent).toBe('')
  expect(host.querySelector('h3, button')).toBeNull()
  await vi.advanceTimersByTimeAsync(6000)
  expect(call).toHaveBeenCalledExactlyOnceWith('GET', '/v1/account')

  setStatus(signedIn)
  await refresh()
  expect(host.hidden).toBe(false)
  expect(host.querySelector('h3')?.textContent).toBe('账号')
  expect(host.querySelector('h3 .settings-label')?.textContent).toBe('账号')
  expect(host.querySelector('h3 .settings-ic svg')).not.toBeNull()

  setStatus({ state: 'disabled' })
  await refresh()
  expect(host.hidden).toBe(true)
  expect(host.querySelector('h3, button')).toBeNull()
  expect(host.textContent).toBe('')
})

it('starts login from signed out, shows the code, opens the browser, copies and cancels', async () => {
  const { host, refresh, click, call, openUrl, writeClipboard } = setup({ state: 'signed_out' })
  await refresh()
  expect(host.textContent).toContain('登录 Tendhearth 账号')
  await click('login')
  expect(call).toHaveBeenCalledWith('POST', '/v1/account/login')
  expect(host.querySelector('code')?.textContent).toBe(code)
  expect(host.textContent).toContain('手动输入这个码确认')
  expect(openUrl).toHaveBeenCalledExactlyOnceWith(uri)
  await click('browser')
  expect(openUrl).toHaveBeenNthCalledWith(2, uri)
  await click('copy')
  expect(writeClipboard).toHaveBeenCalledWith(code)
  expect(host.textContent).toContain('已复制')
  await click('cancel')
  expect(call).toHaveBeenCalledWith('POST', '/v1/account/login/cancel?attempt=login-attempt')
  expect(host.querySelector('code')).toBeNull()
})

it('polls pending progress and stops polling after the drawer closes', async () => {
  const { host, refresh, setStatus, close, call } = setup(pending)
  await refresh()
  setStatus(signedIn)
  await vi.advanceTimersByTimeAsync(1000)
  expect(host.textContent).toContain('这台电脑已加入')
  const count = call.mock.calls.length
  close()
  await vi.advanceTimersByTimeAsync(6000)
  expect(call).toHaveBeenCalledTimes(count)
})

it('仅加入后且手机连接关闭时提示', async () => {
  const { host, refresh, setStatus, call } = setup({ state: 'signed_out' })
  const off = { ...signedIn, remoteEnabled: false }
  const hint = '手机要靠它找到这台电脑。'
  for (const status of [{ state: 'signed_out' }, pending, { ...off, joined: false }, { ...off, joining: true },
    signedIn, { ...signedIn, remoteEnabled: true }] as const) {
    setStatus(status)
    await refresh()
    expect(host.textContent).not.toContain(hint)
    expect(host.querySelector('[data-account-action="phone"]')).toBeNull()
  }
  setStatus(off)
  await vi.advanceTimersByTimeAsync(5000)
  const button = host.querySelector('[data-account-action="phone"]')
  expect(button?.textContent).toBe('打开')
  expect(button?.closest('.drawer-row')?.textContent).toContain(hint)
  setStatus({ ...signedIn, remoteEnabled: true })
  await vi.advanceTimersByTimeAsync(5000)
  expect(host.textContent).not.toContain(hint)
  expect(call.mock.calls.every(([method, path]) => method === 'GET' && path === '/v1/account')).toBe(true)
})

it('点击才开通，重启时收起提示', async () => {
  const { host, refresh, click, call, setStatus } = setup({ ...signedIn, remoteEnabled: false })
  await refresh()
  expect(call).toHaveBeenCalledExactlyOnceWith('GET', '/v1/account')
  call.mockResolvedValueOnce({ ok: false, state: 'relay_not_configured' })
    .mockResolvedValueOnce({ ok: false, state: 'starting' })
  await click('phone')
  expect(call.mock.calls.slice(1)).toEqual([
    ['POST', '/v1/phone/link', { enable_remote: true }],
    ['POST', '/v1/phone/enable-relay'],
  ])
  expect(host.textContent).not.toContain('手机要靠它找到这台电脑。')
  expect(host.querySelector('[data-account-action="phone"]')).toBeNull()
  expect(host.textContent).toContain('这台电脑已加入')
  expect(host.textContent).toContain('CC 会重启一下')

  call.mockRejectedValueOnce(new Error('restarting'))
  await vi.advanceTimersByTimeAsync(5000)
  expect(host.textContent).toContain('CC 会重启一下')
  expect(host.textContent).not.toContain('暂时读不到账号状态')
  setStatus({ ...signedIn, remoteEnabled: true })
  await vi.advanceTimersByTimeAsync(5000)
  expect(host.textContent).toContain('这台电脑已加入')
  expect(host.textContent).not.toContain('CC 会重启一下')
  expect(host.textContent).not.toContain('手机要靠它找到这台电脑。')
  expect(call.mock.calls.slice(3)).toEqual([['GET', '/v1/account'], ['GET', '/v1/account']])
})

it('未打开可重试，就绪后收起提示', async () => {
  const { host, refresh, click, call } = setup({ ...signedIn, remoteEnabled: false })
  await refresh()
  call.mockResolvedValueOnce({ ok: false, state: 'no_owner' })
  await click('phone')
  expect(host.textContent).toContain('先用微信扫码登录')
  expect(host.textContent).toContain('手机要靠它找到这台电脑。')
  call.mockResolvedValueOnce({ ok: true, state: 'ready', url: 'https://example.test/pset/', expires_at: 1_800_000_000_000 })
  await click('phone')
  expect(call.mock.calls.slice(1)).toEqual([
    ['POST', '/v1/phone/link', { enable_remote: true }],
    ['POST', '/v1/phone/link', { enable_remote: true }],
  ])
  expect(host.textContent).not.toContain('先用微信扫码登录')
  expect(host.textContent).not.toContain('手机要靠它找到这台电脑。')
})

it('shows the email and join retry, then lets the operator sign out', async () => {
  const { host, refresh, click, call } = setup({ ...signedIn, joined: false, error: 'account_join_failed' })
  await refresh()
  expect(host.textContent).toContain('me@example.test')
  expect(host.textContent).toContain('这台电脑还没加入')
  await click('join')
  expect(call).toHaveBeenCalledWith('POST', '/v1/account/join')
  expect(host.textContent).toContain('这台电脑已加入')
  await click('logout')
  expect(call).toHaveBeenCalledWith('POST', '/v1/account/logout')
  expect(host.textContent).not.toContain('me@example.test')
})

it('asks for sign-in again in Chinese and starts a new login', async () => {
  const host = window.document.createElement('section')
  const call = vi.fn(async (method: string) => method === 'GET' ? { state: 'reauth_required' } : { ok: true, status: pending })
  const refresh = mountAccountSetting({ host: host as unknown as HTMLElement, call, isOpen: () => true,
    openUrl: async () => {}, writeClipboard: async () => {} })
  await refresh()
  expect(host.textContent).toContain('请重新登录 Tendhearth 账号。')
  host.querySelector<HTMLButtonElement>('[data-account-action="login"]')!.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(call).toHaveBeenCalledWith('POST', '/v1/account/login')
  expect(host.textContent).toContain('手动输入这个码确认')
})

it('shows joining as soon as approval is received and removes cancel', async () => {
  const { host, refresh, setStatus } = setup(pending)
  await refresh()
  expect(host.querySelector('[data-account-action="cancel"]')).toBeTruthy()
  setStatus({ state: 'signed_in', joined: false, joining: true })
  await vi.advanceTimersByTimeAsync(1000)
  expect(host.textContent).toContain('正在加入…')
  expect(host.querySelector('[data-account-action="cancel"]')).toBeNull()
  expect(host.querySelector('[data-account-action="join"]')).toBeNull()
})

it('renders tags in a short code and an email as literal text', async () => {
  const { host, refresh, setStatus } = setup({ ...pending, userCode: '<b>CODE</b>' })
  await refresh()
  expect(host.querySelector('code')?.textContent).toBe('<b>CODE</b>')
  expect(host.querySelector('b')).toBeNull()
  setStatus({ ...signedIn, email: '<b>owner</b>@example.test' })
  await refresh()
  expect(host.textContent).toContain('<b>owner</b>@example.test')
  expect(host.querySelector('b')).toBeNull()
})

it('keeps the unconfirmed sign-out message visible on the signed-out view', async () => {
  const { host, refresh, click, call, setStatus } = setup(signedIn)
  await refresh()
  const status = { state: 'signed_out' } as const
  call.mockResolvedValueOnce({ ok: false, status, error: 'account_logout_unconfirmed' })
  await click('logout')
  setStatus(status)
  await refresh()
  expect(host.textContent).toContain('本机已退出，服务端没确认。')
  expect(host.querySelector('[data-account-action="login"]')).toBeTruthy()
})

it('offers a profile retry after the computer has joined without an email', async () => {
  const { host, refresh, click, call } = setup({ state: 'signed_in', joined: true })
  await refresh()
  expect(host.querySelector('[data-account-action="join"]')?.textContent).toBe('重试读取邮箱')
  await click('join')
  expect(call).toHaveBeenCalledWith('POST', '/v1/account/join')
  expect(host.querySelector('[data-account-action="join"]')).toBeNull()
  expect(host.textContent).toContain('me@example.test')
})

it('uses Chinese for the account heading and read failure under an English system language', async () => {
  const { host, refresh, call } = setup({ state: 'signed_out' }, 'en-US')
  await refresh()
  call.mockRejectedValueOnce(new Error('offline'))
  await refresh()
  expect(host.lang).toBe('zh')
  expect(host.querySelector('h3')?.textContent).toBe('账号')
  expect(host.textContent).toContain('暂时读不到账号状态。')
  expect(host.querySelectorAll('.drawer-section-help')).toHaveLength(1)
})

it('recovers from an initial failed read without showing an unconfirmed account section', async () => {
  const { host, setStatus, refresh, call } = setup({ state: 'disabled' })
  call.mockRejectedValueOnce(new Error('offline'))
  await refresh()
  expect(host.hidden).toBe(true)
  expect(host.textContent).toBe('')
  await vi.advanceTimersByTimeAsync(5000)
  expect(call).toHaveBeenCalledTimes(2)
  expect(host.hidden).toBe(true)

  setStatus(signedIn)
  await refresh()
  expect(host.hidden).toBe(false)
  expect(host.textContent).toContain('me@example.test')
})
