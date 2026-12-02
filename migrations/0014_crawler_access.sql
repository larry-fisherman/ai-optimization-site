-- AI crawler access, v1 (Phase 12G). Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- Apply before deploying the code that writes this table (worker/lib/crawlers.js), or every weekly crawler check
-- fails. Only a new table and its index are added: no existing row or column is changed.
--
-- crawler_checks: one row per brand and weekly check. Once a week (the 03:00 UTC cron on Sundays) the Worker fetches
-- the brand's robots.txt, and nothing else from the site, and stores what the file asks of each AI crawler token
-- (worker/lib/crawlers.js CRAWLERS). It says what the file allows, never that a crawler visited.
--   status 'ok'         the file was read and parsed; rules_json holds the result per token.
--   status 'no_robots'  the site answered 404 (or another 4xx) for /robots.txt: the file asks nothing, so every
--                       crawler is allowed (RFC 9309); rules_json holds that result per token.
--   status 'error'      the file could not be read (a 5xx, a timeout, a redirect away from a robots.txt, a type
--                       that is not text); rules_json holds { "error": "<code>" } only, and no result is claimed.
-- checked_at is milliseconds since the epoch. Retention (worker/lib/retention.js) keeps the latest 12 rows per brand,
-- and the account purge deletes a brand's rows before the brand (the foreign key has no ON DELETE).
CREATE TABLE crawler_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  brand_id INTEGER NOT NULL REFERENCES brands (id),
  checked_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'no_robots', 'error')),
  rules_json TEXT
);
CREATE INDEX idx_crawler_checks_brand ON crawler_checks (brand_id, checked_at);
