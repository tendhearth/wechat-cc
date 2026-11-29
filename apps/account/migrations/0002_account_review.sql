ALTER TABLE device_auth ADD COLUMN client_name TEXT;
ALTER TABLE sessions ADD COLUMN authenticated_at INTEGER;

CREATE TABLE mail_daily_usage (
  day TEXT PRIMARY KEY NOT NULL,
  sent INTEGER NOT NULL
);

CREATE TABLE computer_join_challenges (
  nonce_hash TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  computer_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  claim_id TEXT
);
CREATE INDEX computer_join_challenges_target ON computer_join_challenges(computer_id);

CREATE TRIGGER delete_computer_join_challenges AFTER DELETE ON computers
BEGIN
  DELETE FROM computer_join_challenges WHERE computer_id = OLD.computer_id;
END;
