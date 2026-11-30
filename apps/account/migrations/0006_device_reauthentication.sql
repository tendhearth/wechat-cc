ALTER TABLE device_auth ADD COLUMN reauth_session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE;
ALTER TABLE device_auth ADD COLUMN reauthenticated_at INTEGER;
CREATE INDEX device_auth_reauth_session ON device_auth(reauth_session_id) WHERE reauth_session_id IS NOT NULL;
