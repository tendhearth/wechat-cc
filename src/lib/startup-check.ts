import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { YiBrain } from './agent-config'
import { activeAccountIds } from './dedupe-accounts'
import { readJsonFile } from './read-json-file'

export const PENDING_CONTINUITY_RESTORE_FILE = 'continuity-pending-restore.wcc-bundle'

// 安装和启动共用。只读状态目录，不抢锁、不恢复延续包、不整理账号。
export function checkStartup(stateDir: string, handOnly: boolean): void {
  const retired = existsSync(join(stateDir, 'brain-retired.json'))
  const hand = handOnly && !retired ? readHandState(stateDir) : undefined
  assertStartupAllowed(retired, hand)
}

function readHandState(stateDir: string) {
  if (existsSync(join(stateDir, PENDING_CONTINUITY_RESTORE_FILE))) return { pending: true }
  if (activeAccountIds(stateDir).length) return { hasAccounts: true }
  // loadAgentConfig 会丢掉空的 yi_hands 和不合格的字段。这里只要写了主脑的设置就要提醒。
  let config: Record<string, unknown> | undefined
  try { config = readJsonFile(join(stateDir, 'agent-config.json')) } catch { /* 和缺少配置一样拒绝启动 */ }
  return { config }
}

function assertStartupAllowed(retired: boolean, hand?: ReturnType<typeof readHandState>): void {
  if (retired) {
    throw new Error('这份状态已经退役，主脑在别处。要重新启用，请删掉这个目录里的 brain-retired.json。')
  }
  if (!hand) return
  if (hand.pending) {
    throw new Error('--hand-only 不能启动，这里有待恢复的延续包，会把主脑的账号和身份带回来。')
  }
  if (hand.hasAccounts) throw new Error('--hand-only 不能启动，这个目录里已有微信账号。')
  const { config } = hand
  if (!config || !YiBrain.safeParse(config.yi_brain).success) {
    throw new Error('--hand-only 需要有效的 yi_brain 配置，请先把这台电脑接到主脑。')
  }
  for (const key of ['remote_tunnel', 'yi_hub_listen', 'yi_hub_relay', 'yi_hands', 'a2a_listen', 'hub_ha']) {
    if (key in config) throw new Error(`--hand-only 不能启动，配置里有主脑才用的 ${key}。`)
  }
}
