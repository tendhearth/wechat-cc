CREATE TABLE accounts (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  merge_email TEXT UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE identities (
  provider TEXT NOT NULL CHECK (provider IN ('apple', 'google', 'email')),
  subject TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX identities_account ON identities(account_id);

CREATE TABLE computers (
  computer_id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX computers_account ON computers(account_id);

CREATE TABLE phones (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL CHECK (length(device_id) = 8),
  name TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, device_id)
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  browser_hash TEXT UNIQUE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_account ON sessions(account_id);

CREATE TABLE refresh_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  used_at INTEGER
);
CREATE INDEX refresh_tokens_session ON refresh_tokens(session_id);

CREATE TABLE email_codes (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  link_hash TEXT UNIQUE NOT NULL,
  browser_hash TEXT NOT NULL,
  next TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used_at INTEGER
);
CREATE INDEX email_codes_email ON email_codes(email, created_at DESC);

-- Covers codes issued before the account or email identity existed.
CREATE TRIGGER delete_account_codes BEFORE DELETE ON accounts
BEGIN
  DELETE FROM email_codes WHERE email = OLD.merge_email OR email IN (
    SELECT subject FROM identities WHERE provider = 'email' AND account_id = OLD.id
  );
END;

CREATE TABLE oauth_requests (
  state_hash TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'apple')),
  browser_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  verifier TEXT,
  next TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE native_challenges (
  nonce_hash TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE device_auth (
  device_hash TEXT PRIMARY KEY NOT NULL,
  user_code TEXT UNIQUE NOT NULL,
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  expires_at INTEGER NOT NULL,
  poll_after INTEGER NOT NULL,
  interval INTEGER NOT NULL
);

CREATE TABLE mail_usage (
  provider TEXT NOT NULL,
  month TEXT NOT NULL,
  sent INTEGER NOT NULL,
  PRIMARY KEY (provider, month)
);

CREATE TABLE mail_reservations (
  id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL,
  month TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX mail_reservations_provider ON mail_reservations(provider, month, expires_at);
