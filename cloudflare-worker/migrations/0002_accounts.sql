-- User accounts, their API keys, sessions and per-day usage.

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT,
  pass_hash TEXT NOT NULL,          -- pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>
  created_at INTEGER NOT NULL,
  last_login INTEGER,
  disabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,      -- SHA-256 of the cookie value
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);

CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,    -- SHA-256 of the key; the key itself is shown once and never stored
  prefix TEXT NOT NULL,             -- first characters, to tell keys apart in lists
  created_at INTEGER NOT NULL,
  last_used INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS api_keys_user ON api_keys (user_id);

-- One row per UTC day, user, key and provider. user_id 0 / key_id 0 = the master key (owner).
CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT NOT NULL,                -- YYYY-MM-DD (UTC)
  user_id INTEGER NOT NULL,
  key_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,   -- answered attempts
  failed INTEGER NOT NULL DEFAULT 0,     -- provider errors (the next provider was tried)
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id, key_id, provider)
);
CREATE INDEX IF NOT EXISTS usage_daily_user ON usage_daily (user_id, day);

-- Sign-up and failed log-in attempts per IP, to slow down password guessing.
CREATE TABLE IF NOT EXISTS auth_attempts (
  ip TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_attempts_ip ON auth_attempts (ip, ts);

-- Who made each logged request (NULL for lines that belong to no request, e.g. OUT/BACK).
ALTER TABLE logs ADD COLUMN user_id INTEGER;
