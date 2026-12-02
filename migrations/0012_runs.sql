-- Three answers per check, positions (Phase 12B). Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- Apply before deploying the code that writes these columns and the new table (worker/lib/pipeline.js,
-- worker/lib/audit.js, worker/lib/retention.js, worker/index.js), or every check and every free preview fails.
-- Deploy straight after applying it, and not between 05:30 and 07:00 UTC: checks the old code stores in between get
-- daily_rollups rows whose answer counters stay 0. If that happens, run once after the deploy (it is safe to run again;
-- <DEPLOY_DAY> is the UTC day of the deploy, YYYY-MM-DD). It fixes only rollup rows the new code has not touched yet
-- (answer counters still 0): if the new code has already added to a row the old code started (a retry run, or a
-- check stored after the deploy on the same day and engine), that row keeps the old code's checks uncounted as answers.
--   UPDATE daily_rollups SET category_runs = search_category_checks, named_runs = search_named,
--     brand_runs = search_brand_checks, recognised_runs = search_recognised, cited_runs = cited
--   WHERE day <= '<DEPLOY_DAY>' AND category_runs + brand_runs = 0 AND search_category_checks + search_brand_checks > 0;
-- Only columns are added, one table created and the new daily_rollups counters filled from the existing ones: no
-- row of checks, mentions or audit_requests is changed, and the foreign keys still have no ON DELETE, so deletes go
-- child-first: mentions, check_runs, then checks (worker/lib/retention.js).
--
-- checks: each check asks its engine RUNS_PER_CHECK times (every answer with live web search). Answer 1, the
-- lowest-numbered ok answer, stays in the existing columns (answer, named, recognised, citations_json, cited,
-- latency_ms, cost_micros, names_source, names_cost_micros); answers 2..N go in check_runs.
--   runs              answers asked (NULL: a row written before this migration, or a row stored without asking,
--                     such as a cost_cap or unconfigured skip or a dead letter; a NULL row is one answer at most)
--   runs_ok           answers that came back ok
--   runs_named        ok answers that named the brand (category questions; NULL for brand questions)
--   runs_recognised   ok answers that recognised the brand (brand questions; NULL for category questions)
--   runs_cited        ok answers that cited the brand's own site
--   position          answer 1's position of the brand among the businesses it named (1 = first); NULL when not named
--                     and for brand questions
--   position_sum, position_n   the sum and count of the positions over the ok answers that named the brand
-- There is no UPDATE of checks: old rows keep NULL here and read as one answer.
ALTER TABLE checks ADD COLUMN runs INTEGER;
ALTER TABLE checks ADD COLUMN runs_ok INTEGER;
ALTER TABLE checks ADD COLUMN runs_named INTEGER;
ALTER TABLE checks ADD COLUMN runs_recognised INTEGER;
ALTER TABLE checks ADD COLUMN runs_cited INTEGER;
ALTER TABLE checks ADD COLUMN position INTEGER;
ALTER TABLE checks ADD COLUMN position_sum INTEGER;
ALTER TABLE checks ADD COLUMN position_n INTEGER;

-- check_runs: answers 2..N of a check, ok, failed or skipped (skipped: no_search_used, an answer the engine gave
-- without searching, kept with its cost and never counted). Same meaning as the checks columns of the same name;
-- cost_micros includes the answer's name call, and names_cost_micros is that call's cost alone (NULL when no name call
-- was made), for the digest. Deleted with its check by retention and the account purge, before the check row.
CREATE TABLE check_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  check_id INTEGER NOT NULL REFERENCES checks (id),
  run_no INTEGER NOT NULL CHECK (run_no BETWEEN 2 AND 5),
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'skipped')),
  error TEXT,
  answer TEXT,
  named INTEGER,
  recognised INTEGER,
  position INTEGER,
  citations_json TEXT,
  cited INTEGER CHECK (cited IS NULL OR cited IN (0, 1)),
  latency_ms INTEGER,
  cost_micros INTEGER NOT NULL DEFAULT 0,
  names_source TEXT CHECK (names_source IS NULL OR names_source IN ('ai', 'rule')),
  names_cost_micros INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (check_id, run_no)
);
CREATE INDEX idx_check_runs_check ON check_runs (check_id);

-- mentions: which answer gave the name (NULL on rows before this migration: answer 1) and the name's position
-- among the businesses that answer named (NULL when it could not be placed, and on old rows).
ALTER TABLE mentions ADD COLUMN run_no INTEGER;
ALTER TABLE mentions ADD COLUMN position INTEGER;

-- audit_requests (the free preview, worker/lib/audit.js):
--   claimed_at   when a queue delivery claimed the row (pending -> processing). A redelivery may reclaim a row
--                still processing whose claimed_at is more than 10 minutes old; the nightly cleanup marks a row
--                stale an hour after claimed_at. NULL on rows claimed before this migration and on rows never
--                claimed.
--   cost_micros  the estimated spend of the preview's two web search questions, in micro-dollars, counted with the
--                daily checks' spend under DAILY_SPEND_CAP_USD (by the request's UTC day). The profile and note calls
--                (callClaude) report no usage and are not counted. NULL on rows before this migration.
ALTER TABLE audit_requests ADD COLUMN claimed_at INTEGER;
ALTER TABLE audit_requests ADD COLUMN cost_micros INTEGER;

-- daily_rollups: answer counters (web search answers only; every answer since Phase 12A-2 is one). The existing
-- counters keep counting checks (answer 1).
ALTER TABLE daily_rollups ADD COLUMN category_runs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN named_runs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN brand_runs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN recognised_runs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN cited_runs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN position_sum INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN position_n INTEGER NOT NULL DEFAULT 0;

-- Backfill: an earlier web search check counts as one answer; a day with plain checks only counts none (its search_*
-- counters are 0). Positions stay 0 on earlier days.
UPDATE daily_rollups SET category_runs = search_category_checks, named_runs = search_named, brand_runs = search_brand_checks,
  recognised_runs = search_recognised, cited_runs = cited;
