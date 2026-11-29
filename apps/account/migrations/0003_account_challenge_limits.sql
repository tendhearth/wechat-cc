CREATE TABLE device_activation_forms (
  token_hash TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  device_hash TEXT REFERENCES device_auth(device_hash) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX device_activation_forms_session ON device_activation_forms(session_id);
CREATE INDEX device_activation_forms_device ON device_activation_forms(device_hash);
CREATE INDEX device_activation_forms_expiry ON device_activation_forms(expires_at);

CREATE INDEX computer_join_challenges_expiry ON computer_join_challenges(expires_at);
CREATE INDEX computer_join_challenges_account_expiry ON computer_join_challenges(account_id, expires_at);

CREATE TABLE provider_jwks_refresh (
  cache_key TEXT PRIMARY KEY NOT NULL,
  refresh_after INTEGER NOT NULL
);
