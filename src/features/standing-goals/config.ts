import { join } from 'node:path'
import { readJsonFile } from '../../lib/read-json-file'

export const STANDING_GOALS_CONFIG = 'standing-goals.json'

function config(stateDir: string) {
  try { return readJsonFile<{enabled?: unknown; executors?: {claude?: {enabled?: unknown; model?: unknown}; codex?: {enabled?: unknown}}}>(join(stateDir, STANDING_GOALS_CONFIG)) }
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
