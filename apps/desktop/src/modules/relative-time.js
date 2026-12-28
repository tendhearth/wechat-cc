// @ts-check
/** @param {string} iso */
export function formatRelativeTimeShort(iso) {
  const ms = Date.now() - new Date(iso).getTime()
  if (ms < 3600_000) return '刚刚'
  if (ms < 86400_000) return `${Math.floor(ms / 3600_000)} 小时前`
  if (ms < 30 * 86400_000) return `${Math.floor(ms / 86400_000)} 天前`
  return iso.slice(0, 10)
}
