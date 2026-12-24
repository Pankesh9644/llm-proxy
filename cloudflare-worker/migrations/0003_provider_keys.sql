-- Provider API keys (Gemini, Groq, OpenRouter, Ollama) that users add to the shared pool.
-- Every user's requests can be answered with any active key in the pool.

CREATE TABLE IF NOT EXISTS provider_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,            -- who added it
  provider TEXT NOT NULL,              -- gemini | groq | openrouter | ollama
  label TEXT,
  key_enc TEXT NOT NULL,               -- AES-GCM with the KEY_SECRET Worker secret: "<iv b64>.<ciphertext b64>"
  key_hash TEXT NOT NULL UNIQUE,       -- SHA-256, so the same key can't be added twice
  hint TEXT NOT NULL,                  -- last 4 characters, to tell keys apart
  created_at INTEGER NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0,   -- paused by its owner or an admin
  status TEXT NOT NULL DEFAULT 'active', -- active | invalid (provider rejected it)
  last_error TEXT,
  last_error_at INTEGER,
  last_used INTEGER,
  requests INTEGER NOT NULL DEFAULT 0, -- answered requests served with this key
  tokens INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS provider_keys_user ON provider_keys (user_id);

-- Which pooled key served each logged attempt (NULL = the owner's own key from Worker secrets).
ALTER TABLE logs ADD COLUMN pool_key_id INTEGER;
