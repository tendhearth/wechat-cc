import { join } from 'node:path'
import { readJsonFile } from '../../lib/read-json-file'

export const STANDING_GOALS_CONFIG = 'standing-goals.json'

interface GoalConfig {
  enabled?: unknown
  executors?: {claude?: {enabled?: unknown; model?: unknown}; codex?: {enabled?: unknown}}
  checks?: {darwin?: {enabled?: unknown; bun?: unknown}}
}

function config(stateDir: string) {
  try { return readJsonFile<GoalConfig>(join(stateDir, STANDING_GOALS_CONFIG)) }
  catch { return null }
}

export function standingGoalsEnabled(stateDir: string): boolean {
  return config(stateDir)?.enabled === true
}

export function goalExecutorEnabled(stateDir: string, provider: 'claude' | 'codex'): boolean {
  const value = config(stateDir)
  return value?.enabled === true && value.executors?.[provider]?.enabled === true
}

export function goalClaudeModel(stateDir: string): string | undefined {
  const value = config(stateDir)
  const claude = value?.executors?.claude
  const model = claude?.model
  if (value?.enabled === true && claude?.enabled === true && typeof model === 'string' && /^claude-[a-z0-9][a-z0-9.-]{0,79}$/.test(model)) return model
}

export function goalCheckBun(stateDir: string): string | undefined {
  if (process.platform !== 'darwin') return
  const value = config(stateDir)
  const check = value?.checks?.darwin
  if (value?.enabled === true && check?.enabled === true && typeof check.bun === 'string' && check.bun.startsWith('/') && !/[\x00-\x1f]/.test(check.bun)) return check.bun
}
