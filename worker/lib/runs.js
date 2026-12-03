// Answers per check (Phase 12C): the SQL fragments that read a checks row's answer counts, and the two helpers that
// turn counts into what customers see. Since Phase 12B a check asks its engine RUNS_PER_CHECK times; the run columns
// (migrations/0012_runs.sql: runs_ok, runs_named, runs_recognised, runs_cited, position_sum, position_n) hold the
// counts over its ok answers. Rows stored before 0012 have NULL there and read as one answer: the check's own
// status, named or recognised, cited and position (position is NULL on those rows, so they add no position).
//
// Every fragment reads columns of `checks` without a table alias, and is always used together with
// `mode = 'search'` (SEARCH_ONLY): rows from before the web search switch (Phase 12A-2) are never counted.
// A failed or skipped row counts no answer: its runs_ok is 0 (or NULL with a status that is not 'ok').

export const SEARCH_ONLY = "mode = 'search'";

// The ok answers of a check: runs_ok, or 1 for an ok row from before 0012 and 0 for any other.
export const OK_RUNS = "COALESCE(runs_ok, status = 'ok')";

// The ok answers that named the brand (category questions) or recognised it (brand questions).
export const POSITIVE_RUNS = "COALESCE(runs_named, runs_recognised, CASE WHEN status = 'ok' THEN COALESCE(named, recognised, 0) END, 0)";

// The ok answers that cited the brand's own site.
export const CITED_RUNS = "COALESCE(runs_cited, CASE WHEN status = 'ok' AND cited = 1 THEN 1 END, 0)";

// The sum and count of the brand's positions over the ok answers that named it (category questions only).
export const POSITION_SUM = "COALESCE(position_sum, CASE WHEN status = 'ok' THEN position END, 0)";
export const POSITION_N = "COALESCE(position_n, CASE WHEN status = 'ok' AND position IS NOT NULL THEN 1 END, 0)";

// What "Your site cited as a source" counts (12C-12G review): an answer counts when one of the sources it actually cited
// (citedSources, the basis "Recognised" uses too) is on the brand's site. Rows stored before this day counted every source
// returned with the answer and keep their stored value; pages and reports whose period starts earlier say so.
// OWNER: set this to the day the change reached production in all three places: here, CITED_RULE_FROM in js/app/views.js
// and the date in methodology.html's Sources item (tests keep the three equal).
export const CITED_RULE_FROM = '2026-12-02';

// A rate as a whole percent (46 for 41 of 90), or null when there is nothing to divide by.
export function rate(n, d) {
  const num = Number(n) || 0;
  const den = Number(d) || 0;
  return den > 0 ? Math.round((100 * num) / den) : null;
}

// The average position to one decimal (2.1), or null when no answer named the brand.
export function avgPosition(sum, n) {
  const s = Number(sum) || 0;
  const c = Number(n) || 0;
  return c > 0 ? Math.round((10 * s) / c) / 10 : null;
}
