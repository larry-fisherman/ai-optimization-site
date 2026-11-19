-- How a check's other names were found. Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- Apply before deploying the code that writes these columns (worker/lib/pipeline.js), or every check fails.
-- names_source: 'ai' (a small model picked the names out of the answer, worker/lib/names.js) or 'rule' (the
-- list-line rule, extractNames, used when the model is off or its answer could not be used); NULL for brand
-- prompts and for failed or skipped checks, which look for no names.
-- names_cost_micros: what the name call cost, in micro-dollars; it is also part of cost_micros and usage_daily,
-- and kept apart here only so the digest can show it. NULL when no name call was made.
ALTER TABLE checks ADD COLUMN names_source TEXT CHECK (names_source IS NULL OR names_source IN ('ai', 'rule'));
ALTER TABLE checks ADD COLUMN names_cost_micros INTEGER;
