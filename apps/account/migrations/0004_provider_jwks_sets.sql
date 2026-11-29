CREATE TABLE provider_jwks_sets (
  cache_key TEXT PRIMARY KEY NOT NULL,
  payload TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
