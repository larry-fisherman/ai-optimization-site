-- Owner sign-in (Phase 10D). Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- sessions and login_tokens gain `kind`: 'customer' (every row so far, and the default) or 'owner'. An owner row
-- belongs to no account: account_id is NULL and owner_email holds the address it was issued to (one of OWNER_EMAILS,
-- lowercased), so a session stops working as soon as its address is taken out of OWNER_EMAILS. A customer row
-- always has an account_id and never an owner_email (the CHECK below). sessions also gain `viewed_by_owner`: 1 on a
-- short-lived, read-only customer session the owner opened with "View as customer" (POST /api/owner/view-as).
--
-- SQLite cannot drop NOT NULL from account_id in place, so each table is rebuilt: create the new table, copy every
-- row (all existing rows are customer rows), drop the old table, rename the new one, and create the same indexes
-- again under their old names. Nothing references either table, so dropping them breaks no foreign key; the new
-- tables keep the foreign key to accounts (id). D1 runs a migration file as one transaction, so a failure leaves
-- the old tables as they were.
CREATE TABLE login_tokens_0010 (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'customer' CHECK (kind IN ('customer', 'owner')),
  account_id INTEGER REFERENCES accounts (id),
  owner_email TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  CHECK ((kind = 'customer' AND account_id IS NOT NULL AND owner_email IS NULL)
      OR (kind = 'owner' AND account_id IS NULL AND owner_email IS NOT NULL))
);
INSERT INTO login_tokens_0010 (token_hash, kind, account_id, owner_email, created_at, expires_at, used_at)
  SELECT token_hash, 'customer', account_id, NULL, created_at, expires_at, used_at FROM login_tokens;
DROP TABLE login_tokens;
ALTER TABLE login_tokens_0010 RENAME TO login_tokens;
CREATE INDEX idx_login_tokens_expires ON login_tokens (expires_at);
CREATE INDEX idx_login_tokens_account ON login_tokens (account_id);

CREATE TABLE sessions_0010 (
  id_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'customer' CHECK (kind IN ('customer', 'owner')),
  account_id INTEGER REFERENCES accounts (id),
  owner_email TEXT,
  viewed_by_owner INTEGER NOT NULL DEFAULT 0 CHECK (viewed_by_owner IN (0, 1)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK ((kind = 'customer' AND account_id IS NOT NULL AND owner_email IS NULL)
      OR (kind = 'owner' AND account_id IS NULL AND owner_email IS NOT NULL AND viewed_by_owner = 0))
);
INSERT INTO sessions_0010 (id_hash, kind, account_id, owner_email, viewed_by_owner, created_at, expires_at)
  SELECT id_hash, 'customer', account_id, NULL, 0, created_at, expires_at FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_0010 RENAME TO sessions;
CREATE INDEX idx_sessions_expires ON sessions (expires_at);
CREATE INDEX idx_sessions_account ON sessions (account_id);
