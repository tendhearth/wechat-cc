import type { ConnectionsT } from './api'

type UsageLanguage = 'zh-Hans' | 'en'
type UsageWindow = { usedPercent: number | null; resetsAt: number | null; durationMins: number | null; name?: string }
type UsageWindowLine = { label: string; percent: number | null; warning: boolean }

export function usageResetTime(resetsAt: number | null, now: number, lang?: UsageLanguage): string | null
export function usageWindowDisplay(usage: UsageWindow, now: number, lang?: UsageLanguage): UsageWindowLine
export function usageReadTime(readAt: number, now: number, lang?: UsageLanguage): string
export function usageRows(data: Pick<ConnectionsT, 'quotaAccounts' | 'subscriptionUsage'> | null | undefined, now: number, lang?: UsageLanguage):
  Array<{ id: string; name: string; note: string | null; windows: UsageWindowLine[] }>
