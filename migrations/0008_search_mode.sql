-- Web search days (Phase 7b). Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- Apply before deploying the code that writes these columns (worker/lib/pipeline.js), or every check fails.
-- checks.mode: 'plain' (the model's own knowledge) or 'search' (the engine was asked with its web search tool: every
-- engine, on the SEARCH_DAYS weekdays). Set on every row written from now on, whatever its
-- status; NULL on rows written before this migration.
-- checks.citations_json: the search answer's sources, a JSON array of { url, domain, title } (at most 20); '[]'
-- when a search answer cited nothing; NULL in plain mode and on failed or skipped rows. Deleted with its row by
-- retention (RAW_RETENTION_DAYS), like the answer.
-- checks.cited: 1 when a citation's domain is the brand's domain or a subdomain of it, 0 when there are citations
-- and none is, NULL when there are none (plain mode included).
ALTER TABLE checks ADD COLUMN mode TEXT CHECK (mode IS NULL OR mode IN ('plain', 'search'));
ALTER TABLE checks ADD COLUMN citations_json TEXT;
ALTER TABLE checks ADD COLUMN cited INTEGER CHECK (cited IS NULL OR cited IN (0, 1));

-- daily_rollups: the search-mode share of the existing counters (which keep counting both modes), and how many
-- ok search checks cited the brand's own site.
ALTER TABLE daily_rollups ADD COLUMN search_category_checks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN search_named INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN search_brand_checks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN search_recognised INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN cited INTEGER NOT NULL DEFAULT 0;
