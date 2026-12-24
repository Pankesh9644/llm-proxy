-- Per-user traffic limits. NULL = the default (DEFAULT_DAILY_TOKENS / DEFAULT_RPM in wrangler.toml), 0 = no limit.
ALTER TABLE users ADD COLUMN token_limit INTEGER;  -- tokens (in + out) per UTC day
ALTER TABLE users ADD COLUMN rpm_limit INTEGER;    -- requests per minute

-- One row per accepted /v1 request of a user, to count requests per minute across Cloudflare instances.
-- Rows older than a few minutes are deleted.
CREATE TABLE IF NOT EXISTS request_ticks (
  user_id INTEGER NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS request_ticks_user ON request_ticks (user_id, ts);
