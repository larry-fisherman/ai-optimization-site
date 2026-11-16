-- Customer sign-in: one-time sign-in links and sessions. Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- Neither table ever holds a token or a session id: token_hash and id_hash are HMAC-SHA256(SESSION_SECRET, value)
-- in hex (worker/lib/auth.js). Times are epoch milliseconds. A link is spent when used_at is set.
-- Both reference accounts with no ON DELETE, so an account's rows here are deleted before the account
-- (worker/lib/retention.js), and expired rows are deleted by the 03:00 cron.
CREATE TABLE login_tokens (
  token_hash TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX idx_login_tokens_expires ON login_tokens (expires_at);
CREATE INDEX idx_login_tokens_account ON login_tokens (account_id);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_expires ON sessions (expires_at);
CREATE INDEX idx_sessions_account ON sessions (account_id);
