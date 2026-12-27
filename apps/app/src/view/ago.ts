import { t, type Lang } from '../i18n'
import { formatSynced } from './connection'

// 单独成文件:桌面用的画面只要这一句,不要 terminal.ts 带的整个协议包。
/** 「刚刚 / 5 分钟前 / 3 小时前」,一天以上退回日期。 */
export function relAgo(ts: number, now: number, lang: Lang): string {
  const d = Math.max(0, now - ts)
  if (d < 60_000) return t(lang, 'terminal.justNow')
  if (d < 3_600_000) return t(lang, 'terminal.minutesAgo', { n: Math.floor(d / 60_000) })
  if (d < 86_400_000) return t(lang, 'terminal.hoursAgo', { n: Math.floor(d / 3_600_000) })
  return formatSynced(ts, now, lang)
}
