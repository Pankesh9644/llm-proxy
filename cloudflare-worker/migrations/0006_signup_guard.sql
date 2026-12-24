-- Sign-up abuse guard (2026-12-24).
-- users.signup_ip: keyed hash of the IP an account was created from (never the IP itself), to allow
-- only a few new accounts per IP per day.
ALTER TABLE users ADD COLUMN signup_ip TEXT;
CREATE INDEX IF NOT EXISTS users_signup_ip ON users (signup_ip, created_at);

-- Settings changed on /admin. shared_daily_tokens: one daily token cap for all non-admin users together
-- (missing = the SHARED_DAILY_TOKENS default in wrangler.toml, 0 = no cap).
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at INTEGER
);
