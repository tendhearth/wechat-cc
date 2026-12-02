// @vitest-environment happy-dom
import { act, createElement, useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { formatGoalDeadline, resolveGoalDeadline } from '@wechat-cc/protocol'
import { cleanup, mount } from './native-motion.test-support'
import { StandingGoalForm, goalFields, goalPatch } from './StandingGoalForm'

vi.mock('react-native', async () => ({
  ...(await import('./native-motion.test-support')).nativeBoundary(),
  TextInput: ({ testID }: { testID: string }) => createElement('input', { 'data-testid': testID }),
}))
vi.mock('expo-localization', () => ({ getLocales: () => [] }))
afterEach(cleanup)

const zone = 'America/Los_Angeles'
const december = Date.parse('2026-12-04T02:00:00Z') // Thursday in Los Angeles.

it('resolves shortcuts using calendar days and the owner’s time zone', () => {
  expect(resolveGoalDeadline('tonight', december, zone)).toBe(Date.parse('2026-12-04T05:00:00Z'))
  expect(resolveGoalDeadline('tomorrow', december, zone)).toBe(Date.parse('2026-12-05T02:00:00Z'))
  expect(resolveGoalDeadline('tonight', december, 'Asia/Kolkata')).toBe(Date.parse('2026-12-04T15:30:00Z'))
  expect(resolveGoalDeadline('monday', december, zone)).toBe(Date.parse('2026-12-08T02:00:00Z'))
  expect(resolveGoalDeadline('monday', Date.parse('2026-12-07T18:00:00Z'), zone)).toBe(Date.parse('2026-12-15T02:00:00Z'))
  expect(resolveGoalDeadline('tomorrow', Date.parse('2026-03-07T23:00:00Z'), zone)).toBe(Date.parse('2026-03-09T01:00:00Z'))
})

it('uses the upcoming Friday after the Friday cutoff and on the weekend', () => {
  const friday = Date.parse('2026-12-05T03:00:00Z') // Friday after 18:00 in Los Angeles.
  expect(resolveGoalDeadline('friday', friday, zone)).toBe(Date.parse('2026-12-12T02:00:00Z'))
  const saturday = Date.parse('2026-12-05T19:00:00Z')
  expect(resolveGoalDeadline('friday', saturday, zone)).toBe(Date.parse('2026-12-12T02:00:00Z'))
})

it('keeps the existing deadline if a tap on tonight arrives after the cutoff', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.parse('2026-12-05T04:59:00Z'))
  const fields = goalFields({
    title: '首页', understanding: '改首页', conditions: ['检查首屏'], scope: '.', roundsPerDay: 1,
    deadline: Date.parse('2026-12-06T02:00:00Z'),
  })
  const change = vi.fn()
  const ui = await mount(createElement(StandingGoalForm, { zh: true, fields, timeZone: zone, disabled: false, change }))
  const tonight = ui.byId('goal-deadline-tonight')
  vi.setSystemTime(Date.parse('2026-12-05T05:01:00Z'))
  await act(() => tonight.click())
  expect(change).not.toHaveBeenCalled()
  expect(ui.container.querySelector('[data-testid="goal-deadline-tonight"]')).toBeNull()
  expect(ui.byId('goal-deadline').textContent).toBe('12 月 5 日 周六 18:00')
})

it('formats an existing deadline in the owner’s zone in either language', () => {
  const deadline = Date.parse('2026-12-05T02:35:00Z')
  expect(formatGoalDeadline(deadline, zone, true)).toBe('12 月 4 日 周五 18:35')
  expect(formatGoalDeadline(deadline, zone, false)).toBe('Fri, 4 Dec 18:35')
  expect(formatGoalDeadline(deadline, 'Asia/Shanghai', true)).toBe('12 月 5 日 周六 10:35')
})

it('shows an existing custom deadline, saves a shortcut as an instant, and clears it explicitly', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(december)
  const deadline = Date.parse('2026-12-05T02:35:00Z')
  const initial = goalFields({
    title: '首页', understanding: '改首页', conditions: ['检查首屏'], scope: '.', roundsPerDay: 1, deadline,
  })
  const write = vi.fn()
  function Form() {
    const [fields, setFields] = useState(initial)
    return createElement(StandingGoalForm, {
      zh: true, fields, timeZone: zone, disabled: false,
      change: (name, value) => {
        setFields(current => ({ ...current, [name]: value }))
        write(goalPatch({ [name]: value }))
      },
    })
  }
  const ui = await mount(createElement(Form))
  expect(ui.byId('goal-deadline').textContent).toBe('12 月 4 日 周五 18:35')
  expect(ui.container.querySelector('input[data-testid="goal-deadline"]')).toBeNull()
  await act(() => ui.byId('goal-deadline-tonight').click())
  expect(ui.byId('goal-deadline').textContent).toBe('12 月 3 日 周四 21:00')
  expect(write).toHaveBeenLastCalledWith({ deadline: Date.parse('2026-12-04T05:00:00Z') })
  await act(() => ui.byId('goal-deadline-none').click())
  expect(ui.byId('goal-deadline').textContent).toBe('不设')
  expect(write).toHaveBeenLastCalledWith({ deadline: null })
  expect(goalPatch({ title: '改后的标题' })).toEqual({ title: '改后的标题' })
})

it('requires a completion criterion when removing the only check command', () => {
  const current = { conditions: [], checkCommand: 'bun test web/' }
  expect(goalPatch({ checkCommand: '' }, current)).toBeNull()
  expect(goalPatch({ checkCommand: '', conditions: '首屏可打开' }, current)).toEqual({
    checkCommand: null, conditions: ['首屏可打开'],
  })
  expect(goalPatch({ checkCommand: '' }, { ...current, conditions: ['首屏可打开'] })).toEqual({ checkCommand: null })
})
