-- Self-serve setup (Phase 11A). Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- Apply before deploying the code that reads and writes these columns and the new table (worker/lib/admin.js,
-- worker/lib/self-serve.js, worker/lib/owner.js), or every setup save and the owner area's accounts list fail.
-- brands.category: what the business does, as the customer wrote it (a singular noun phrase such as "family law
-- solicitor" or "sports physiotherapy clinic"); brands.location: where its customers are (a town or region, or "online"). Both nullable, at most
-- 80 characters after cleaning (worker/lib/validate.js parseBrand); they fill the suggested questions' templates.
-- accounts.setup_by: who saved the setup last: 'customer' (the dashboard), 'owner' (the owner area) or 'token' (the
-- token API, tools/admin.mjs). NULL on every account saved before this migration.
-- help_requests: "Get help from Legible" (D18). topic is one of four; message is the customer's text (0 to 1,000
-- characters after cleaning, NULL when none). resolved_by is the 1-based position of the owner's address in
-- OWNER_EMAILS (owner.js ownerNumber), never the address. The foreign key has no ON DELETE: the account purge
-- deletes an account's requests before the account row (worker/lib/retention.js), and resolved requests are
-- deleted 90 days after resolution.
-- Only columns are added and one table created: every existing row keeps its values, and the new columns read NULL
-- on them (a NULL passes the CHECK).
ALTER TABLE brands ADD COLUMN category TEXT;
ALTER TABLE brands ADD COLUMN location TEXT;
ALTER TABLE accounts ADD COLUMN setup_by TEXT CHECK (setup_by IN ('customer', 'owner', 'token'));

CREATE TABLE help_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  topic TEXT NOT NULL CHECK (topic IN ('setup', 'questions', 'website', 'other')),
  message TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by INTEGER
);
CREATE INDEX idx_help_requests_account ON help_requests (account_id, resolved_at);
