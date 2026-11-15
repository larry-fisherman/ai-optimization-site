-- Daily checks: accounts, their brands, prompts and competitors, each check and the names it gave, and daily counts. Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- The foreign keys have no ON DELETE and D1 enforces them, so deletes must go child-first:
-- mentions, checks, competitors, prompts, brands (with their daily_rollups), then accounts (with their usage_daily).
-- accounts.normalised_email is the exact address, trimmed and lowercased only (no "+tag" or Gmail-dot stripping).
-- accounts.inactive_since is when the status last stopped being runnable (anything but active, trialing,
-- past_due); NULL while checks can run. Retention counts from it.
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id TEXT UNIQUE,
  email TEXT NOT NULL,
  normalised_email TEXT NOT NULL,
  tier TEXT NOT NULL,
  status TEXT NOT NULL,
  limits_json TEXT,
  setup_at INTEGER,
  inactive_since INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_accounts_email ON accounts (normalised_email);

CREATE TABLE brands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  name TEXT NOT NULL,
  domain TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_brands_account ON brands (account_id);

CREATE TABLE prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  brand_id INTEGER NOT NULL REFERENCES brands (id),
  kind TEXT NOT NULL CHECK (kind IN ('category', 'brand')),
  text TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_prompts_brand_active ON prompts (brand_id, active);
CREATE INDEX idx_prompts_account_active ON prompts (account_id, active);

CREATE TABLE competitors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  brand_id INTEGER NOT NULL REFERENCES brands (id),
  name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_competitors_brand ON competitors (brand_id);

-- One row per prompt, engine and UTC day (run_date is YYYY-MM-DD). named is set for category prompts,
-- recognised for brand prompts; both stay NULL on a failed or skipped check.
CREATE TABLE checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  brand_id INTEGER NOT NULL REFERENCES brands (id),
  prompt_id INTEGER NOT NULL REFERENCES prompts (id),
  engine TEXT NOT NULL,
  run_date TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'skipped')),
  error TEXT,
  answer TEXT,
  named INTEGER,
  recognised INTEGER,
  latency_ms INTEGER,
  cost_micros INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (prompt_id, engine, run_date)
);
CREATE INDEX idx_checks_brand_date ON checks (brand_id, run_date);
CREATE INDEX idx_checks_account_date ON checks (account_id, run_date);

-- Other names an answer gave. tracked is 1 when the name is one of the brand's entered competitors.
CREATE TABLE mentions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  check_id INTEGER NOT NULL REFERENCES checks (id),
  brand_id INTEGER NOT NULL REFERENCES brands (id),
  run_date TEXT NOT NULL,
  name TEXT NOT NULL,
  tracked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_mentions_check ON mentions (check_id);
CREATE INDEX idx_mentions_brand_date ON mentions (brand_id, run_date);

CREATE TABLE daily_rollups (
  brand_id INTEGER NOT NULL REFERENCES brands (id),
  engine TEXT NOT NULL,
  day TEXT NOT NULL,
  category_checks INTEGER NOT NULL DEFAULT 0,
  named INTEGER NOT NULL DEFAULT 0,
  brand_checks INTEGER NOT NULL DEFAULT 0,
  recognised INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (brand_id, engine, day)
);

CREATE TABLE usage_daily (
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  engine TEXT NOT NULL,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  cost_micros INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, engine, day)
);
