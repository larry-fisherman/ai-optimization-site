-- Team notes and the monthly summary. Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- team_notes: what the Legible team enters per brand and month (POST /api/admin/notes): site readability findings,
-- prioritised recommendations, and a review of how each engine describes the brand. month is YYYY-MM; position
-- keeps the order the team gave; engine and status are set for descriptions only.
-- reports: one monthly summary per brand and month (worker/lib/monthly.js). A draft is built on the 2nd for the
-- month before, and data_json keeps what it was built from (counts, the per-assistant table, other names, the date
-- span) so a later preview or send re-renders it with the current notes without reading checks or mentions again.
-- A send claims the row as 'sending' (claimed_at set), emails, then marks it 'sent' (sent_at set); a failed email
-- puts it back to 'draft', and a claim older than 10 minutes may be taken over. 'failed' when it could not be built:
-- error is 'dead_letter' (its queue message ran out of deliveries) or 'raw_expired' (the month's raw checks had
-- started to be deleted by retention).
-- Both reference brands (and reports also accounts) with no ON DELETE, so retention deletes them before the
-- brand and the account (worker/lib/retention.js). Times are epoch milliseconds.
CREATE TABLE team_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  brand_id INTEGER NOT NULL REFERENCES brands (id),
  month TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('readability', 'recommendation', 'description')),
  position INTEGER NOT NULL,
  engine TEXT,
  status TEXT CHECK (status IS NULL OR status IN ('correct', 'outdated', 'incorrect')),
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_team_notes_brand_month ON team_notes (brand_id, month);

CREATE TABLE reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  brand_id INTEGER NOT NULL REFERENCES brands (id),
  month TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'sending', 'sent', 'failed')),
  error TEXT,
  data_json TEXT,
  subject TEXT,
  html TEXT,
  text TEXT,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  sent_at INTEGER,
  UNIQUE (brand_id, month)
);
CREATE INDEX idx_reports_account ON reports (account_id, status);
CREATE INDEX idx_reports_month ON reports (month);
CREATE INDEX idx_reports_created ON reports (created_at);
