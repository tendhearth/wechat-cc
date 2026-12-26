/**
 * 订阅额度:读本机 AI Meter 的 state.json(可选:没有 / 读不出 / 太大 ⇒ 当没有,不报错),并上主人别的电脑报来的读数。
 * 不向供应商查(scripts/no-provider-quota-query.guard.test.ts 盯着)。报来的存盘:重启、那台电脑睡着时照样有,带读数时间。
 */
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import type { QuotaReadingT } from '@wechat-cc/protocol'
import { QuotaReadingsRequest } from '@wechat-cc/protocol/desktop-api'
import { connectionQuota, mergeReadings, reduceAimeterState } from '../../domain/subscription-usage'
import { isOfficialModelUrl } from '../../lib/call-classifier'
import { resolveCodexTarget } from '../../lib/codex-target'
import { writeJsonAtomic } from '../../lib/json-file'
import { readJsonFile } from '../../lib/read-json-file'

const MAX_BYTES = 2 * 1024 * 1024
export const aimeterStatePath = () => join(homedir(), 'Library', 'Application Support', 'aimeter', 'state.json')

/** 账号编号:哈希,同一个账号在每台电脑上一样才能合并;没有邮箱的,AI Meter 拿目录当编号(每台都一样)⇒ 掺进电脑名。 */
export const accountId = (machine: string) => (account: string, hasEmail: boolean): string =>
  createHash('sha256').update(`cc-quota\0${account.toLowerCase()}\0${hasEmail ? '' : machine}`).digest('hex').slice(0, 16)

/** 这台电脑上的这家真走订阅吗。走网关 / API key ⇒ 订阅额度跟它无关,不挂。只看端点和「有没有设」,不读凭据;拿不准当不是。 */
export function usesSubscription(provider: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (provider === 'claude') {
    return !['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'].some(k => env[k])
      && (!env.ANTHROPIC_BASE_URL || isOfficialModelUrl(env.ANTHROPIC_BASE_URL))
  }
  if (provider !== 'codex') return true
  const target = resolveCodexTarget({ env })
  return !('unresolved' in target) && target.providerId === 'openai' && (target.baseUrl === null || isOfficialModelUrl(target.baseUrl))
}

export type SubscriptionQuota = ReturnType<typeof makeSubscriptionQuota>
/** `aimeterPath` 不传 ⇒ 不读(测试缺省如此,绝不碰开发机上主人的真文件)。 */
export function makeSubscriptionQuota(deps: { stateDir: string; aimeterPath?: string; now?: () => number; eligible?: (provider: string) => boolean }) {
  const now = deps.now ?? Date.now, eligible = deps.eligible ?? (p => usesSubscription(p))
  const store = join(deps.stateDir, 'subscription-quota.json')
  let remote: QuotaReadingT[] = []
  try { remote = mergeReadings([], QuotaReadingsRequest.parse(readJsonFile(store)).accounts, now()) } catch { /* 第一次 / 坏了:等下一次上报 */ }

  /** 这台电脑自己读到的(报给家里的就是这份)。 */
  const local = (): QuotaReadingT[] => {
    try {
      if (!deps.aimeterPath || statSync(deps.aimeterPath).size > MAX_BYTES) return []
      return reduceAimeterState(readJsonFile(deps.aimeterPath), now(), accountId(hostname())).filter(r => eligible(r.provider))
    } catch { return [] }
  }
  return {
    local,
    /** 给「CC 的连接」的字段;没有读数 ⇒ 空对象。 */
    connection: () => connectionQuota(mergeReadings(remote, local(), now()), now(), eligible),
    /** 家里收下主人另一台电脑报来的。 */
    receive(accounts: readonly QuotaReadingT[]) {
      remote = mergeReadings(remote, accounts, now())
      writeJsonAtomic(store, { accounts: remote })
    },
  }
}
