import type { Migration } from './types'

// The request stays attached to the round that asked, including after a decision.
export const migration: Migration = db => {
  const columns = new Set(db.query<{ name: string }, []>('PRAGMA table_info(standing_goal_rounds)').all().map(column => column.name))
  if (!columns.has('decision')) db.exec('ALTER TABLE standing_goal_rounds ADD COLUMN decision TEXT')
  if (!columns.has('approved_version')) db.exec('ALTER TABLE standing_goal_rounds ADD COLUMN approved_version INTEGER')
  if (!columns.has('consumed_by')) db.exec('ALTER TABLE standing_goal_rounds ADD COLUMN consumed_by TEXT')
}
