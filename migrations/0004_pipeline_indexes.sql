-- Daily checks: indexes the pipeline reads by day. Apply with: wrangler d1 migrations apply DB [--env staging] --remote
-- usage_daily (day): each check sums the day's spend across all accounts (DAILY_SPEND_CAP_USD) and the digest
-- reads one day's usage. checks (run_date): the digest's counts for a day, the day's stored checks that
-- DAILY_CHECK_CAP is measured against, and retention's "older than" pass. Without them each is a full scan.
CREATE INDEX idx_usage_daily_day ON usage_daily (day);
CREATE INDEX idx_checks_run_date ON checks (run_date);
