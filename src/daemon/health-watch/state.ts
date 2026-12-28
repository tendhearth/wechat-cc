/** 自查记着的那几项(<stateDir>/health-watch.json)。「CC 现在怎么样」只读它。 */
import { join } from 'node:path'
import { readJsonObject, writeJsonAtomic } from '../../lib/json-file'
import { SHOW_FOR_MS, type ActiveFinding, type WatchState } from '../../domain/health-watch'

const fileOf = (stateDir: string) => join(stateDir, 'health-watch.json')

const isActive = (v: unknown): v is ActiveFinding => {
  const a = v as Partial<ActiveFinding> | null
  return !!a && typeof a.text === 'string' && [a.since, a.lastSeen, a.toldAt].every(n => typeof n === 'number')
}

/** 读不出来(没有 / 坏了)⇒ 当作什么都没记着:最多多说一次。 */
export function readWatchState(stateDir: string): WatchState {
  try {
    const file = readJsonObject(fileOf(stateDir)), raw = file.active
    return { ...(typeof file.expiryHandled === 'number' ? { expiryHandled: file.expiryHandled } : {}), active: Object.fromEntries(Object.entries(raw && typeof raw === 'object' ? raw : {}).filter((e): e is [string, ActiveFinding] => isActive(e[1]))) }
  } catch { return { active: {} } }
}

export function writeWatchState(stateDir: string, state: WatchState): void {
  writeJsonAtomic(fileOf(stateDir), state)
}

/** 状态页那一行:这一天里还在的几样。 */
export const healthWatchFindings = (stateDir: string, now = Date.now()): string[] =>
  Object.values(readWatchState(stateDir).active).filter(a => now - a.lastSeen < SHOW_FOR_MS).map(a => a.text)
