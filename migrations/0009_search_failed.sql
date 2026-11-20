-- Web search days, kept apart (Phase 7b follow-up). Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- Apply before deploying the code that writes these columns (worker/lib/pipeline.js), or every check fails.
-- daily_rollups.failed and skipped count both modes; these two count the search-mode share, so the dashboard and
-- the monthly report can say how many checks of each kind were not counted without adding the two kinds together.
-- The built-in knowledge share is failed - search_failed and skipped - search_skipped. Rows before this migration
-- have 0 here: their failures and skips are counted as built-in knowledge (on staging, the days from 0008 to this
-- migration may hold a few search-mode failures counted that way).
ALTER TABLE daily_rollups ADD COLUMN search_failed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_rollups ADD COLUMN search_skipped INTEGER NOT NULL DEFAULT 0;
