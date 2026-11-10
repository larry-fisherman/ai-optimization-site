-- Initial schema. Apply with: wrangler d1 migrations apply DB [--env staging] --remote
CREATE TABLE audit_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  normalised_email TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  report TEXT,
  ip_hash TEXT
);
CREATE INDEX idx_audit_requests_email ON audit_requests (normalised_email);
CREATE INDEX idx_audit_requests_created ON audit_requests (created_at);

CREATE TABLE rate_limits (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);

CREATE TABLE stripe_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE TABLE subscriptions (
  customer_id TEXT PRIMARY KEY,
  tier TEXT,
  status TEXT NOT NULL,
  email TEXT,
  updated_at INTEGER NOT NULL
);
