import type { Migration } from './types'

// v127 — Synchronize notebook deletions without storing any entry text.
export const migration: Migration = db => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notebook_deletions (
      seq INTEGER PRIMARY KEY,
      id TEXT UNIQUE,
      target_id TEXT,
      client_id TEXT UNIQUE,
      clears_pen_reason INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS notebook_deletions_target ON notebook_deletions(target_id);
    INSERT OR IGNORE INTO notebook_deletions (client_id)
      SELECT client_id FROM notebook_deleted_writes ORDER BY client_id;
  `)
}
