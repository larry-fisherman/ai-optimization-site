-- Compact JSON of the preview findings (profile, recognised, mentioned, listed names). Apply with: wrangler d1 migrations apply DB [--env staging] --remote
ALTER TABLE audit_requests ADD COLUMN findings TEXT;
