import type { Migration } from './types'

// v125 — Bounded, per-computer replay protection for account-based phone joins.
export const migration: Migration = db => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS phone_join_seen (
      account_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      check_code TEXT NOT NULL UNIQUE,
      used_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS phone_join_seen_expiry ON phone_join_seen(expires_at);
    CREATE INDEX IF NOT EXISTS phone_join_seen_account_time ON phone_join_seen(account_id, used_at);
  `)
}
