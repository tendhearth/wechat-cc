import type { Migration } from './types'

// v126 — Retire deleted notebook writes without retaining their contents.
export const migration: Migration = db => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notebook_deleted_writes (client_id TEXT PRIMARY KEY NOT NULL);
    CREATE INDEX IF NOT EXISTS notebook_entries_ref ON notebook_entries(ref_id);
  `)
}
