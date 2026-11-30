// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JoinDecisionResult } from '../account/join-approval'
import { cleanup, mount } from './native-motion.test-support'
import { JoinList } from './PhoneJoinList'

vi.mock('react-native', async () => {
  const native = (await import('./native-motion.test-support')).nativeBoundary()
  return { ...native, ActivityIndicator: native.View }
})
vi.mock('expo-localization', () => ({ getLocales: () => [] }))

afterEach(cleanup)

async function mounted() {
  const card = {
    requestId: 'A'.repeat(22), computerId: 'r' + 'a'.repeat(26), code: 'PAB2CD', phoneName: '<b>My phone</b>',
    createdAt: Math.floor(Date.now() / 1000), expiresAt: Math.floor(Date.now() / 1000) + 600,
  }
  let current = true
  let finish!: (result: JoinDecisionResult) => void
  const resolve = vi.fn(() => new Promise<JoinDecisionResult>(reply => { finish = reply }))
  const { container } = await mount(createElement(JoinList, { items: [card], current: () => current, resolve }))
  const get = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
  return { card, container, get, resolve, finish: (result: JoinDecisionResult) => finish(result), moveComputer: () => { current = false } }
}

describe('connection approval card', () => {
  it('renders the phone name as text, disables duplicate decisions and removes an approved request', async () => {
    const f = await mounted()
    expect(f.container.textContent).toContain(f.card.phoneName)
    expect(f.container.querySelector('b')).toBeNull()
    expect(f.container.textContent).toContain(f.card.code)
    await act(async () => {
      f.get('phone-join-allow')?.click()
      f.get('phone-join-deny')?.click()
    })
    expect(f.resolve).toHaveBeenCalledExactlyOnceWith({ requestId: f.card.requestId, decision: 'allow' })
    expect(f.get('phone-join-deny')?.disabled).toBe(true)
    await act(async () => f.finish('approved'))
    expect(f.get('phone-join-result-approved')).not.toBeNull()
    expect(f.get('phone-join-card')).toBeNull()
  })

  it('drops an approval result after switching the active computer', async () => {
    const f = await mounted()
    await act(async () => f.get('phone-join-allow')?.click())
    f.moveComputer()
    await act(async () => f.finish('approved'))
    expect(f.get('phone-join-result-approved')).toBeNull()
  })
})
