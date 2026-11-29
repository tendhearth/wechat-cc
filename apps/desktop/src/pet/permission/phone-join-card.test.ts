// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mountPhoneJoinCard } from './phone-join-card.js'

function mount(language = 'zh-CN', initial = true) {
  const host = document.createElement('div')
  const item = { requestId: 'one', phoneName: '<img src=bad>我的手机', code: 'PAB2CD', expiresAt: Date.now() / 1000 + 600 }
  let items = initial ? [item] : []
  const read = vi.fn(async () => ({ items }))
  const resolve = vi.fn(async (_requestId: string, _decision: 'allow' | 'deny'): Promise<unknown> => ({}))
  const notify = vi.fn(async () => {})
  const card = mountPhoneJoinCard({ host, language, read, resolve, notify })
  card.start()
  return {
    host, item, resolve, read, notify,
    clear: () => { items = [] },
    allow: host.querySelector<HTMLButtonElement>('.pet-card-allow')!,
    deny: host.querySelector<HTMLButtonElement>('.pet-card-deny')!,
    group: host.querySelector<HTMLElement>('[role=group]')!,
    status: host.querySelector<HTMLElement>('[role=status]')!,
  }
}
const flush = () => vi.advanceTimersByTimeAsync(0)
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-29T10:00:00Z')) })
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

it('shows the waiting phone name as text, the check code and countdown, with one local reminder', async () => {
  const view = mount()
  await flush()
  expect(view.group.hidden).toBe(false)
  expect(view.group.textContent).toContain(view.item.phoneName)
  expect(view.group.querySelector('img')).toBeNull()
  expect(view.group.textContent).toContain('PAB2CD')
  expect(view.group.textContent).toContain('剩余 10:00')
  expect(view.allow.textContent).toBe('允许')
  expect(view.deny.textContent).toBe('拒绝')
  await vi.advanceTimersByTimeAsync(2000)
  expect(view.group.textContent).toContain('剩余 9:58')
  expect(view.notify).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(view.notify.mock.calls)).not.toContain('PAB2CD')
})

it.each([
  ['allow', 'approved', '已允许连接。'],
  ['deny', 'denied', '已拒绝连接。'],
] as const)('sends %s once and replaces the card with its receipt', async (decision, state, copy) => {
  const view = mount()
  view.resolve.mockImplementation(async () => { view.clear(); return { state } })
  await flush()
  view[decision].click()
  view[decision].click()
  await flush()
  expect(view.resolve).toHaveBeenCalledExactlyOnceWith('one', decision)
  expect(view.group.hidden).toBe(true)
  expect(view.status.textContent).toBe(copy)
  await vi.advanceTimersByTimeAsync(4000)
  expect(view.host.hidden).toBe(true)
})

it.each([
  ['expired', 'The connection request expired.'],
  ['already_resolved', 'This request has already been handled.'],
] as const)('explains a stale click with %s and removes the buttons', async (error, copy) => {
  const view = mount('en-US')
  view.resolve.mockImplementation(async () => { view.clear(); throw new Error(error) })
  await flush()
  view.allow.click()
  await flush()
  expect(view.host.lang).toBe('en')
  expect(view.group.hidden).toBe(true)
  expect(view.status.textContent).toBe(copy)
})

it('withdraws a card when another entry settles it, or when its own countdown expires', async () => {
  const remote = mount()
  await flush()
  remote.clear()
  await vi.advanceTimersByTimeAsync(2000)
  expect(remote.group.hidden).toBe(true)
  expect(remote.status.textContent).toBe('连接请求已处理。')
  const expiring = mount()
  await flush()
  vi.setSystemTime(expiring.item.expiresAt * 1000)
  await vi.advanceTimersByTimeAsync(2000)
  expect(expiring.group.hidden).toBe(true)
  expect(expiring.status.textContent).toBe('连接请求已过期。')
})

it('keeps the host hidden with no requests or when the approval service is off', async () => {
  const view = mount('zh-CN', false)
  await flush()
  expect(view.host.hidden).toBe(true)
  view.read.mockRejectedValueOnce(new Error('join_unavailable'))
  await vi.advanceTimersByTimeAsync(2000)
  expect(view.host.hidden).toBe(true)
  expect(view.notify).not.toHaveBeenCalled()
})
