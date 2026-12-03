-- Google AI Overviews (Phase 12D). Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- Apply before deploying the code that uses these columns. Without them every check fails (worker/lib/pipeline.js), and the
-- pages that read them answer 500: the overview, one day's answers and "Why them, not me?" (dashboard.js, sources.js);
-- monthly reports fail too (monthly.js).
-- Only columns are added (daily_rollups.not_shown, checks.cited_json, check_runs.cited_json): no row is changed.
--
-- The engine id 'aioverview' asks Google through a search-data provider (GOOGLE_AI_PROVIDER: SerpApi by default,
-- DataForSEO as the second adapter) and stores the AI Overview's text as the answer and its references as citations.
-- Two outcomes are stored as checks rows with status 'skipped', never as a result and never as "Not named":
--   error 'not_shown'  Google showed no AI Overview for the question. The provider call was made and counts (usage_daily
--                      calls and cost); the row is also counted in daily_rollups.skipped/search_skipped and in the
--                      new not_shown counter below.
--   error 'quota'      the month's Google calls (usage_daily.calls for 'aioverview', every account, this UTC month)
--                      had reached GOOGLE_MONTHLY_CALL_LIMIT, so no call was made. Counted in skipped/search_skipped
--                      only; readers count it apart from the checks rows (error = 'quota').
--
-- daily_rollups.not_shown: the day's 'aioverview' checks for which Google showed no AI Overview (0 for every other
-- engine and on every row before this migration).
ALTER TABLE daily_rollups ADD COLUMN not_shown INTEGER NOT NULL DEFAULT 0;

-- Cited sources (Phase 12E, added to this migration before it was applied anywhere): checks.cited_json and
-- check_runs.cited_json hold the sources each answer actually cited, as the engine client gives them (citedSources:
-- Claude's inline citations, ChatGPT's url_citation annotations and inline links, Gemini's grounding chunks the text
-- rests on, Perplexity's cited sources, Google's AI Overview references), as a JSON array of { url, domain, title },
-- cleaned and capped like citations_json. citations_json (every source returned with the answer) is unchanged.
-- NULL on every row stored before this column, and on failed and skipped rows: "Why them, not me?" reads cited_json
-- only and leaves such answers out. Same rows, so the same 90-day raw retention.
ALTER TABLE checks ADD COLUMN cited_json TEXT;
ALTER TABLE check_runs ADD COLUMN cited_json TEXT;
