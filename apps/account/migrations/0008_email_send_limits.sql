-- A send counts for an hour even if its verification is revoked earlier.
-- The random code ID deduplicates the two records and lets a failed send release its slot.
CREATE TABLE email_send_limits (
  id TEXT PRIMARY KEY NOT NULL,
  email_hash TEXT NOT NULL,
  browser_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX email_send_limits_email ON email_send_limits(email_hash, created_at);
CREATE INDEX email_send_limits_expiry ON email_send_limits(created_at);
