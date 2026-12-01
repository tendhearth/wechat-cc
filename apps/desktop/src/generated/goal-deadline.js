// Generated from packages/protocol/src/goal-deadline.js; bun run gen:routes
// @ts-check

export const goalDeadlineOptions = /** @type {const} */ ([
  { id: 'none', zh: '不设', en: 'None' },
  { id: 'tonight', zh: '今晚', en: 'Tonight' },
  { id: 'tomorrow', zh: '明天', en: 'Tomorrow' },
  { id: 'friday', zh: '本周五', en: 'This Fri' },
  { id: 'monday', zh: '下周一', en: 'Next Mon' },
])

export const goalDeadlineHint = {
  zh: '按电脑时区，「今晚」只在 21:00 前可选，其余日期截止于 18:00。周五 18:00 起及周末，「本周五」顺延到下一个周五。',
  en: 'In your computer’s time zone, Tonight is available before 21:00 and other days are set to 18:00. From Friday at 18:00 through the weekend, This Fri moves to the following Friday.',
}

/** @param {number} timestamp @param {Intl.DateTimeFormat} formatter */
function dateParts(timestamp, formatter) {
  return Object.fromEntries(formatter.formatToParts(timestamp).map(({ type, value }) => [type, value]))
}

/** @param {number} timestamp @param {Intl.DateTimeFormat} formatter */
function wallClock(timestamp, formatter) {
  const p = dateParts(timestamp, formatter)
  return Date.parse(`${p.year?.padStart(4, '0')}-${p.month}-${p.day}T${p.hour}:${p.minute}Z`)
}

/** @param {number} target @param {Intl.DateTimeFormat} formatter */
function resolveWallClock(target, formatter) {
  // Refine the zone offset at the target instant, which may differ from today's.
  const estimate = target + (target - wallClock(target, formatter))
  return estimate + (target - wallClock(estimate, formatter))
}

/**
 * Round-trip the requested local time through the owner’s IANA zone. Arithmetic
 * runs on calendar dates so tomorrow can be 23 or 25 hours away across DST.
 * Returns null for 'none' and for 'tonight' at or after the local 21:00 cutoff.
 * @param {typeof goalDeadlineOptions[number]['id']} option
 * @param {number} now
 * @param {string} timeZone
 */
export function resolveGoalDeadline(option, now, timeZone) {
  if (option === 'none') return null
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  const day = new Date(wallClock(now, formatter))
  const weekday = day.getUTCDay()
  const days = { tonight: 0, tomorrow: 1, friday: (5 - weekday + 7) % 7, monday: (7 - weekday + 1) % 7 || 7 }
  day.setUTCDate(day.getUTCDate() + days[option])
  const target = day.setUTCHours(option === 'tonight' ? 21 : 18, 0, 0, 0)
  const deadline = resolveWallClock(target, formatter)
  if (option === 'tonight' && deadline <= now) return null
  if (option === 'friday' && deadline <= now) {
    return resolveWallClock(day.setUTCDate(day.getUTCDate() + 7), formatter)
  }
  return deadline
}

/** @param {number} now @param {string} timeZone */
export function availableGoalDeadlineOptions(now, timeZone) {
  const tonightAvailable = resolveGoalDeadline('tonight', now, timeZone) !== null
  return goalDeadlineOptions.filter(option => option.id !== 'tonight' || tonightAvailable)
}

/** @param {number|null} deadline @param {string} timeZone @param {boolean} zh */
export function formatGoalDeadline(deadline, timeZone, zh) {
  if (deadline === null) return zh ? '不设' : 'None'
  const formatter = new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-GB', {
    timeZone, month: zh ? 'numeric' : 'short', day: 'numeric', weekday: 'short',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  const p = dateParts(deadline, formatter)
  return zh ? `${p.month} 月 ${p.day} 日 ${p.weekday} ${p.hour}:${p.minute}`
    : `${p.weekday}, ${p.day} ${p.month} ${p.hour}:${p.minute}`
}
