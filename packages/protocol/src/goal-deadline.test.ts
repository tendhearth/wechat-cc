import { expect, it } from 'vitest'
import { availableGoalDeadlineOptions, resolveGoalDeadline } from './goal-deadline.js'

const zone = 'America/Los_Angeles'

it.each([
  ['2026-12-05T01:59:00Z', '2026-12-05T02:00:00Z'], // Friday 17:59
  ['2026-12-05T02:00:00Z', '2026-12-12T02:00:00Z'], // Friday 18:00
  ['2026-12-05T02:01:00Z', '2026-12-12T02:00:00Z'], // Friday 18:01
  ['2026-10-31T01:01:00Z', '2026-11-07T02:00:00Z'], // Friday 18:01 before the DST change
])('uses the first future Friday at 18:00 from %s', (now, expected) => {
  expect(resolveGoalDeadline('friday', Date.parse(now), zone)).toBe(Date.parse(expected))
})

it.each([
  ['2026-12-05T04:59:00Z', true], // Friday 20:59
  ['2026-12-05T05:00:00Z', false], // Friday 21:00
  ['2026-12-05T05:01:00Z', false], // Friday 21:01
])('offers tonight only while 21:00 is in the future from %s', (instant, available) => {
  const now = Date.parse(instant)
  expect(resolveGoalDeadline('tonight', now, zone)).toBe(available ? Date.parse('2026-12-05T05:00:00Z') : null)
  expect(availableGoalDeadlineOptions(now, zone).map(option => option.id))
    .toEqual(['none', ...(available ? ['tonight'] : []), 'tomorrow', 'friday', 'monday'])
})

it('uses the supplied time zone to decide which Friday and whether tonight is available', () => {
  const now = Date.parse('2026-12-04T15:31:00Z') // Friday 07:31 in Los Angeles and 21:01 in Kolkata.
  expect(resolveGoalDeadline('friday', now, zone)).toBe(Date.parse('2026-12-05T02:00:00Z'))
  expect(resolveGoalDeadline('friday', now, 'Asia/Kolkata')).toBe(Date.parse('2026-12-11T12:30:00Z'))
  expect(availableGoalDeadlineOptions(now, zone).some(option => option.id === 'tonight')).toBe(true)
  expect(availableGoalDeadlineOptions(now, 'Asia/Kolkata').some(option => option.id === 'tonight')).toBe(false)
})
