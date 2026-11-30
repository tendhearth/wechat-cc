import { join } from 'node:path'
import { readJsonFile } from '../../lib/read-json-file'

export const STANDING_GOALS_CONFIG = 'standing-goals.json'

export function standingGoalsEnabled(stateDir: string): boolean {
  try { return readJsonFile<{enabled?: unknown}>(join(stateDir, STANDING_GOALS_CONFIG))?.enabled === true }
  catch { return false }
}
