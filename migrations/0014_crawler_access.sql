-- AI crawler access, v1 (Phase 12G). Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- Apply before deploying the code that uses this table. Without it every weekly crawler check fails, and so does the
-- whole nightly cleanup: its batch (worker/lib/retention.js) deletes old rows here too, so expired sessions, sign-in links,
-- old daily counts and help requests would also stay. Only a new table and its index are added: no existing row or column is changed.
--
-- crawler_checks: one row per brand and weekly check. Once a week (the 03:00 UTC cron on Sundays) the Worker fetches
-- the brand's robots.txt, and nothing else from the site, and stores what the file asks of each AI crawler token
-- (worker/lib/crawlers.js CRAWLERS). It says what the file allows, never that a crawler visited.
--   status 'ok'         the file was read and parsed; rules_json holds the result per token.
--   status 'no_robots'  the site answered 404 or 410 for /robots.txt: there is no file, so nothing is asked and every
--                       crawler is allowed (RFC 9309); rules_json holds that result per token.
--   status 'error'      the file could not be read (a 401, 403 or other 4xx, a 5xx, a timeout, a redirect away from a
--                       robots.txt, a web page or a type that is not text in its place, a file too complex to read);
--                       rules_json holds { "error": "<code>" } and no result is claimed.
-- rules_json also holds "domain", the website checked, so a result is not shown for a brand whose website has changed.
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
