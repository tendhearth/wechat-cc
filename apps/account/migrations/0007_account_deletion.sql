-- Retire in-flight requests created by the earlier reauthentication flow.
DELETE FROM email_codes WHERE next LIKE '/activate?reauth=%';
DELETE FROM oauth_requests WHERE next LIKE '/activate?reauth=%';
DELETE FROM device_auth WHERE reauth_session_id IS NOT NULL;

CREATE INDEX oauth_requests_next ON oauth_requests(next);
CREATE INDEX email_codes_next ON email_codes(next);

-- The continuation is the device challenge's digest. Keep ordinary rows and old INSERT shapes intact.
CREATE TRIGGER delete_reauth_verifications BEFORE DELETE ON device_auth
WHEN OLD.reauth_session_id IS NOT NULL
BEGIN
  DELETE FROM oauth_requests WHERE next = '/activate?reauth=' || OLD.device_hash;
  DELETE FROM email_codes WHERE next = '/activate?reauth=' || OLD.device_hash;
END;

-- An older Worker cannot approve one of these rows through ordinary device activation.
CREATE TRIGGER reject_ordinary_reauth_approval BEFORE UPDATE ON device_auth
WHEN OLD.reauth_session_id IS NOT NULL AND NEW.status = 'approved'
BEGIN
  SELECT RAISE(ABORT, 'reauth_required');
END;

CREATE TABLE native_delete_challenges (
  nonce_hash TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX native_delete_challenges_session ON native_delete_challenges(session_id);

CREATE TABLE deletion_grants (
  token_hash TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX deletion_grants_session ON deletion_grants(session_id);

CREATE TABLE deletion_receipts (
  token_hash TEXT PRIMARY KEY NOT NULL,
  commit_id TEXT NOT NULL,
  apple_manual INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE apple_credentials (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  client_id TEXT NOT NULL,
  sealed TEXT NOT NULL,
  PRIMARY KEY (account_id, subject, client_id)
);

CREATE TABLE apple_revocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  sealed TEXT NOT NULL,
  retry_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX apple_revocations_due ON apple_revocations(retry_at);
CREATE INDEX apple_revocations_operation ON apple_revocations(operation_hash);
