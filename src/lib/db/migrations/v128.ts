import type { Migration } from './types'

export const migration: Migration = db => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS standing_goals (
      id INTEGER PRIMARY KEY,
      matter_id TEXT NOT NULL UNIQUE REFERENCES matters(id) ON DELETE RESTRICT,
      owner TEXT NOT NULL,
      source TEXT NOT NULL,
      original TEXT NOT NULL,
      definition TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_path TEXT NOT NULL,
      time_zone TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL DEFAULT 'queued',
      reason TEXT,
      workspace TEXT,
      baseline TEXT,
      executor TEXT,
      streak INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS standing_goals_queue ON standing_goals(state, next_at, id);
    CREATE TABLE IF NOT EXISTS standing_goal_rounds (
      request_id TEXT PRIMARY KEY,
      goal_id INTEGER NOT NULL REFERENCES standing_goals(id) ON DELETE RESTRICT,
      version INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      day TEXT NOT NULL,
      machine_day TEXT NOT NULL,
      reserved_ms INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      settled_at INTEGER,
      elapsed_ms INTEGER,
      receipt TEXT,
      evidence TEXT,
      local_stamp TEXT,
      reconcile_required INTEGER NOT NULL DEFAULT 0,
      outcome TEXT,
      UNIQUE(goal_id, sequence)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS standing_goals_one_round ON standing_goal_rounds((1)) WHERE settled_at IS NULL;
    CREATE TABLE IF NOT EXISTS standing_goal_operations (
      owner TEXT NOT NULL,
      request_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      response TEXT NOT NULL,
      PRIMARY KEY(owner, request_id)
    );
  `)
}
