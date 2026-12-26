// Generated from packages/protocol/src/subscription-usage-display.js; bun run gen:routes
// @ts-check

const DAY_MS = 86_400_000
const weekdays = { 'zh-Hans': ['周日', '周一', '周二', '周三', '周四', '周五', '周六'], en: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] }
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** 把本地日历日期映射到整天，跨夏令时也能比较天数。 @param {Date} date */
const calendarDay = date => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS
/** @param {number} n */
const pad = n => String(n).padStart(2, '0')

/**
 * @param {number | null} resetsAt
 * @param {number} now
 * @param {'zh-Hans' | 'en'} [lang]
 */
export function usageResetTime(resetsAt, now, lang = 'zh-Hans') {
  if (resetsAt === null || resetsAt <= now) return null
  const reset = new Date(resetsAt)
  const today = new Date(now)
  if (!Number.isFinite(reset.getTime()) || !Number.isFinite(today.getTime())) return null
  const days = calendarDay(reset) - calendarDay(today)
  if (days === 0) return `${pad(reset.getHours())}:${pad(reset.getMinutes())}`
  if (days <= 7) return weekdays[lang][reset.getDay()]
  const year = reset.getFullYear(), month = reset.getMonth(), day = reset.getDate()
  const sameYear = year === today.getFullYear()
  return lang === 'zh-Hans'
    ? `${sameYear ? '' : `${year}年`}${month + 1}月${day}日`
    : `${months[month]} ${day}${sameYear ? '' : `, ${year}`}`
}

/**
 * 一个窗口的那一行。过了重置时间、又没有新读数 ⇒ 写「等更新」,`percent: null`(不画进度条):既不是 0%,也不是旧数字。
 * @param {{ usedPercent: number | null, resetsAt: number | null, durationMins: number | null, name?: string }} usage `name` 只给「只管某个模型」的窗口
 * @param {number} now
 * @param {'zh-Hans' | 'en'} [lang]
 */
export function usageWindowDisplay(usage, now, lang = 'zh-Hans') {
  const zh = lang === 'zh-Hans'
  const minutes = usage.durationMins
  const period = usage.name ? usage.name
    : minutes === 10080 ? (zh ? '本周' : 'This week')
    : minutes === null || minutes <= 0 ? (zh ? '额度' : 'Limit')
    : minutes % 60 === 0 ? `${minutes / 60}${zh ? ' 小时' : 'h'}`
    : `${minutes}${zh ? ' 分钟' : ' min'}`
  if (usage.usedPercent === null || (usage.resetsAt !== null && usage.resetsAt <= now)) {
    return { label: `${period} ${zh ? '已重置，等更新' : 'reset, waiting for an update'}`, percent: null, warning: false }
  }
  const percent = Math.min(100, Math.max(0, usage.usedPercent))
  const full = percent === 100
  const time = usageResetTime(usage.resetsAt, now, lang)
  const amount = full ? (zh ? '已用完' : 'Used up') : `${Math.min(99, Math.round(percent))}%`
  const reset = time ? (zh ? `${time}${time.includes(':') ? ' ' : ''}${full ? '恢复' : '重置'}` : `${full ? 'Available again' : 'Resets'} ${time}`) : null
  const label = `${period} ${amount}${reset ? `${full ? (zh ? '，' : ', ') : ' · '}${reset}` : ''}`
  return { label, percent, warning: percent > 80 }
}

/**
 * 读数是什么时候的:今天只写时刻,更早写上日期。
 * @param {number} readAt
 * @param {number} now
 * @param {'zh-Hans' | 'en'} [lang]
 */
export function usageReadTime(readAt, now, lang = 'zh-Hans') {
  const at = new Date(readAt), today = new Date(now)
  const clock = `${pad(at.getHours())}:${pad(at.getMinutes())}`
  if (calendarDay(at) === calendarDay(today)) return lang === 'zh-Hans' ? `${clock} 的读数` : `As of ${clock}`
  const month = at.getMonth(), day = at.getDate()
  return lang === 'zh-Hans' ? `${month + 1}月${day}日 ${clock} 的读数` : `As of ${months[month]} ${day}, ${clock}`
}

/** 整个账号共用的窗口;别的只管某个模型,要写出名字。 */
const accountWindows = ['five_hour', 'seven_day']

/**
 * 「订阅额度」那一节的行,桌面和手机共用。新后台给 `quotaAccounts`(几个账号、读数时间);老后台只有 `subscriptionUsage`。
 * @param {{ quotaAccounts?: import('@wechat-cc/protocol').ConnectionsT['quotaAccounts'], subscriptionUsage?: import('@wechat-cc/protocol').ConnectionsT['subscriptionUsage'] } | null | undefined} data
 * @param {number} now
 * @param {'zh-Hans' | 'en'} [lang]
 */
export function usageRows(data, now, lang = 'zh-Hans') {
  if (data?.quotaAccounts) {
    return data.quotaAccounts.filter(a => a.windows.length > 0).map(a => {
      const several = (data.quotaAccounts ?? []).filter(x => x.provider === a.provider).length > 1
      return {
        id: a.id,
        name: a.label ? `${a.displayName} · ${a.label}` : a.displayName,
        note: `${several && a.active ? (lang === 'zh-Hans' ? '正在用 · ' : 'In use · ') : ''}${usageReadTime(a.readingAt, now, lang)}`,
        windows: a.windows.map(w => usageWindowDisplay({
          usedPercent: w.usedPct, resetsAt: w.resetAt, durationMins: w.windowMs === null ? null : w.windowMs / 60_000,
          ...(accountWindows.includes(w.id) || !w.label ? {} : { name: w.label }),
        }, now, lang)),
      }
    })
  }
  return (data?.subscriptionUsage ?? []).filter(u => u.windows.length > 0).map(u => ({
    id: u.providerId, name: u.displayName, note: null, windows: u.windows.map(w => usageWindowDisplay(w, now, lang)),
  }))
}
