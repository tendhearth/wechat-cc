import { Window, type HTMLButtonElement } from 'happy-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mountAccountSetting } from './account-setting.js'
import type { AccountStatus } from '@wechat-cc/protocol/desktop-api'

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
const pending: AccountStatus = { state: 'pending', userCode: code, verificationUri: uri, expiresAt: 1_800_000_000_000 }
const signedIn: AccountStatus = { state: 'signed_in', email: 'me@example.test', joined: true }

function setup(initial: AccountStatus) {
  const host = window.document.createElement('section')
  let status = initial
  let visible = true
  const call = vi.fn(async (_method: string, path: string) => {
    switch (path) {
      case '/v1/account/login': status = pending; break
      case '/v1/account/login/cancel':
      case '/v1/account/logout': status = { state: 'signed_out' }; break
      case '/v1/account/join': status = signedIn; break
    }
    return status
  })
  const openUrl = vi.fn(async (_url: string) => {})
  const writeClipboard = vi.fn(async (_value: string) => {})
  const refresh = mountAccountSetting({ host: host as unknown as HTMLElement, call, openUrl, writeClipboard,
    language: 'zh-CN', isOpen: () => visible })
  const click = async (action: string) => {
    const button = host.querySelector<HTMLButtonElement>(`[data-account-action="${action}"]`)
    expect(button).toBeTruthy()
    button!.click()
    await vi.advanceTimersByTimeAsync(0)
  }
  return { host, refresh, click, call, openUrl, writeClipboard,
    setStatus: (next: AccountStatus) => { status = next }, close: () => { visible = false } }
}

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
  expect(call).toHaveBeenCalledWith('POST', '/v1/account/login/cancel')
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

it('asks for sign-in again in English and starts a new login', async () => {
  const host = window.document.createElement('section')
  const call = vi.fn(async (method: string) => method === 'GET' ? { state: 'reauth_required' } : pending)
  const refresh = mountAccountSetting({ host: host as unknown as HTMLElement, call, isOpen: () => true,
    openUrl: async () => {}, writeClipboard: async () => {}, language: 'en-US' })
  await refresh()
  expect(host.textContent).toContain('Please sign in to Tendhearth again.')
  host.querySelector<HTMLButtonElement>('[data-account-action="login"]')!.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(call).toHaveBeenCalledWith('POST', '/v1/account/login')
  expect(host.textContent).toContain('enter this code by hand')
})
