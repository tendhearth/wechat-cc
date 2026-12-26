/**
 * 订阅账号的额度读数(纯函数)。主人 2026-12-25 定:**CC 不向任何供应商查额度**(查得勤可能触发风控),唯一来源是本机
 * AI Meter 写的 state.json。读数**只用来在「CC 的连接」里显示**:不拦活、不换执行者、不标「用完」(那只看真回合的失败)。
 */
import { createHash } from 'node:crypto'
import { executorNames } from './provider-display-names'
import type { QuotaReadingT as QuotaReading } from '@wechat-cc/protocol'

const PROVIDERS = ['claude', 'codex', 'gemini']
/** 整个账号共用的窗口;别的只管某个模型。 */
const ACCOUNT_WINDOW_MS: Readonly<Record<string, number>> = { five_hour: 5 * 3_600_000, seven_day: 7 * 86_400_000 }
/** 时钟快太多的读数会一直压着新的,不收;两周没有新读数的账号不再列。 */
const inTime = (at: number, now: number) => at <= now + 5 * 60_000 && at > now - 14 * 86_400_000

const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null
const list = (v: unknown): Record<string, unknown>[] => Array.isArray(v) ? v.slice(0, 16).filter(x => x && typeof x === 'object') : []
/** 短名字;像邮箱或路径的不要。 */
const label = (v: unknown, max: number): string | null => typeof v === 'string' && !/[@/\\~]/.test(v) ? v.replace(/\p{C}/gu, ' ').trim().slice(0, max) || null : null

/**
 * state.json(version 1)→ 几个账号的读数;版本不认识 ⇒ 空,一条坏的不连累别的。只挑下面写出来的几样,邮箱、目录、花费一概不取。
 * `id` 是哈希,同一个账号在每台电脑上一样,才能合并;没有邮箱的账号编号是目录(每台都一样)⇒ 掺进电脑名。
 */
export function reduceAimeterState(raw: unknown, now: number, machine: string): QuotaReading[] {
  const root = raw as { version?: unknown; providers?: unknown } | null
  if (root?.version !== 1) return []
  return list(root.providers).flatMap(p => typeof p.id !== 'string' || !PROVIDERS.includes(p.id) ? [] : list(p.accounts).flatMap((a): QuotaReading[] => {
    const readingAt = num(a.readingAt)
    if (typeof a.id !== 'string' || readingAt === null || !inTime(readingAt, now)) return []
    // rolled:已经重置、还没有新读数(AI Meter 记成 0%)⇒ usedPct null。Gemini 过期的窗口只在 pending 里留个名字,同样处理。
    const windows = [...list(a.windows), ...(Array.isArray(a.pending) ? a.pending : []).filter(id => Object.hasOwn(ACCOUNT_WINDOW_MS, String(id))).map(id => ({ id, usedPct: 0, rolled: true, windowMs: ACCOUNT_WINDOW_MS[id] }))]
      .flatMap((w: Record<string, unknown>): QuotaReading['windows'] => {
        const used = num(w.usedPct)
        if (typeof w.id !== 'string' || !/^[a-z0-9_]{1,40}$/.test(w.id) || used === null) return []
        return [{ id: w.id, label: label(w.label, 24) ?? '', usedPct: w.rolled === true ? null : Math.min(100, Math.max(0, used)), resetAt: w.rolled === true ? null : num(w.resetAt), windowMs: num(w.windowMs) }]
      }).slice(0, 10)
    const id = createHash('sha256').update(`cc-quota\0${a.id.toLowerCase()}\0${a.email ? '' : machine}`).digest('hex').slice(0, 16)
    return windows.length ? [{ id, provider: p.id as string, label: label(a.label, 40), active: a.active === true, readingAt, stale: a.stale === true, windows }] : []
  }))
}

/** 额度属于账号,不属于电脑:同一个账号读数新的赢(一样新 ⇒ 后来的赢)。 */
export function mergeReadings(current: readonly QuotaReading[], incoming: readonly QuotaReading[], now: number): QuotaReading[] {
  const byId = new Map<string, QuotaReading>()
  for (const r of [...current, ...incoming]) {
    if (PROVIDERS.includes(r.provider) && inTime(r.readingAt, now) && r.readingAt >= (byId.get(r.id)?.readingAt ?? 0)) byId.set(r.id, { ...r, label: label(r.label, 40) })
  }
  return [...byId.values()].sort((a, b) => PROVIDERS.indexOf(a.provider) - PROVIDERS.indexOf(b.provider) || Number(b.active) - Number(a.active) || b.readingAt - a.readingAt).slice(0, 32)
}

/**
 * 「CC 的连接」里的两份。`quotaAccounts` 给新客户端;`subscriptionUsage` 给老客户端 —— 它把额度画在执行者名下、不会写「等更新」,
 * 所以只给这台电脑真走订阅的那几家、正在用的账号、没过期的窗口。
 */
export function connectionQuota(readings: readonly QuotaReading[], now: number, eligible: (provider: string) => boolean) {
  const subscriptionUsage = (['claude', 'codex'] as const).flatMap(providerId => {
    const windows = (readings.find(r => r.provider === providerId && r.active && !r.stale)?.windows ?? [])
      .flatMap(w => w.usedPct === null || (w.resetAt !== null && w.resetAt <= now) || !Object.hasOwn(ACCOUNT_WINDOW_MS, w.id) ? []
        : [{ usedPercent: w.usedPct, resetsAt: w.resetAt, durationMins: w.windowMs && w.windowMs / 60_000 }])
    return windows.length && eligible(providerId) ? [{ providerId, displayName: executorNames(providerId).name, windows }] : []
  })
  return {
    ...(readings.length ? { quotaAccounts: readings.map(r => ({ ...r, displayName: executorNames(r.provider).name })) } : {}),
    ...(subscriptionUsage.length ? { subscriptionUsage } : {}),
  }
}
