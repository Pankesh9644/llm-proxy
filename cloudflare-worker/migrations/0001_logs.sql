CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,          -- epoch ms
  level TEXT NOT NULL,          -- OK, FAIL, SKIP, OUT, BACK, ROUTE, LIMIT
  provider TEXT,
  model TEXT,
  seconds REAL,
  tokens_in INTEGER,
  tokens_out INTEGER,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS logs_ts ON logs (ts);
