-- Optional limits per API key, set by the key's owner on /keys. NULL = no limit of its own
-- (the account's limits still apply to every key).
ALTER TABLE api_keys ADD COLUMN token_limit INTEGER;  -- tokens (in + out) per UTC day
ALTER TABLE api_keys ADD COLUMN rpm_limit INTEGER;    -- requests per minute

-- Requests per minute are now also counted per key.
ALTER TABLE request_ticks ADD COLUMN key_id INTEGER;
CREATE INDEX IF NOT EXISTS request_ticks_key ON request_ticks (key_id, ts);
