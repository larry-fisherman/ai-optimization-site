// The daily checks. A cron enqueues one `fanout` message per brand; a fan-out page turns up to 25 prompts into
// one `check` message per prompt and engine; each check message asks one engine RUNS_PER_CHECK times (Phase 12B,
// concurrently) and stores one checks row (answer 1) plus one check_runs row for each other answer.
//
// Queue messages (JSON bodies):
//   { kind: 'fanout', brandId, day, after }     after: the last prompt id already paged (0 to start)
//   { kind: 'check', promptId, engine, day }    day: the UTC run date, YYYY-MM-DD
//   { kind: 'report', brandId, month }          one brand's monthly summary (worker/lib/monthly.js), month YYYY-MM
//   { kind: 'report-notice', month }            the owner's list of that month's drafts (monthly.js)
//   { kind: 'audit', id }                        one free preview request to make and email (audit.js, Phase 12A-2)
//   { kind: 'crawler', brandId }                 one brand's weekly robots.txt check (crawlers.js, Phase 12G)
// Either may carry `retry: true` (an owner's `trigger daily --retry`): such a check replaces an existing
// `failed` or `skipped` row for its prompt, engine and day. An `ok` row is never replaced.
//
// One check per invocation, about 3 D1 calls and RUNS_PER_CHECK engine calls per check (plus 1 name call for each
// ok category answer, worker/lib/names.js), 3 subrequests per fan-out page, counting done in SQL. Three concurrent
// answers per invocation need Workers Paid (Phase 12B).
// Web search only (Phase 12A-2): every check, on every plan and every day, asks its engine with live web search
// and keeps the answer's citations (Claude, ChatGPT, Perplexity and Gemini alike). An engine that cannot search is
// stored skipped (no_search) without a call; a failed search is stored failed. Nothing is ever asked without search.
// Starter accounts are checked on their check days only (CHECK_DAYS_STARTER, Phase 12A-3): on another day the
// fan-out sends nothing for them. Growth, Pro and Enterprise are checked every day.
// Google AI Overviews (Phase 12D, engine 'aioverview', worker/lib/engines/google.js): one provider call per check (two
// with SerpApi's follow-up). Before calling, the month's Google calls across every account (usage_daily.calls, the
// clock's UTC month) are read with the check itself; at or over GOOGLE_MONTHLY_CALL_LIMIT the check is stored skipped
// (quota) without a call. Under it, the calls the check may make are first added to usage_daily in one conditional
// statement (RESERVE_GOOGLE) and corrected to the calls it made when its result is stored or it is handed back for a
// retry. So every request is counted, failures, timeouts and each delivery included, and a Worker that dies in between
// leaves the count too high, never too low.
// When Google shows no AI Overview the check is stored skipped (not_shown) with the call's cost and
// counted in daily_rollups.not_shown (migrations/0013_google.sql). Neither is ever a result or "Not named".
// Nothing here logs a prompt, an answer or a key.
import { RUN_STATUSES, canRun, limitsFor, enginesFor, checksPaused, capOf, costCapUsd, promptWithinLimit, isCheckDay, runsFor, DAY_SPEND_SQL, daySpendArgs } from './plans.js';
import { ENGINES, ENGINE_IDS, engineById, configured } from './engines/index.js';
import { settleRuns } from './engines/ask.js';
import { estimateCostMicros } from './engines/pricing.js';
import { googleCallLimit, maxCallsPerAsk, ENGINE as GOOGLE_ENGINE } from './engines/google.js';
import { isMentionedAny, isRecognisedSearch, extractNames, firstMentionIndex } from './findings.js';
import { sendEmail } from './resend.js';
import { escapeHtml } from './report.js';
import { handleReportMessage, handleReportNotice, handleReportDeadLetter } from './monthly.js';
import { extractNamesAI } from './names.js';
import { handleAuditMessage, handleAuditDeadLetter } from './audit.js';
import { handleCrawlerMessage } from './crawlers.js';

export const CRON_CLEANUP = '0 3 * * *';
export const CRON_DAILY = '0 6 * * *';
export const FANOUT_PAGE = 25;
export const SEND_BATCH_MAX = 100;
export const MAX_ATTEMPTS = 3;
export const RETRY_DELAYS = [30, 120]; // seconds, after the first and the second attempt (an engine's 429 or 5xx)
export const THROWN_RETRY_DELAYS = [60, 300]; // seconds, when something threw (a D1 error): after the first delivery, then every later one
export const MAX_OTHER_NAMES = 10;
export const PAID_OPERATIONS_LINE = 7000;
// The digest warns when a day's spend passes this share of DAILY_SPEND_CAP_USD (Phase 12A).
export const DAILY_SPEND_WARN = 0.7;
const DAY_MS = 24 * 60 * 60 * 1000;

export const dayOf = now => new Date(now).toISOString().slice(0, 10);
// A real calendar day as YYYY-MM-DD: "2026-02-30" parses and rolls over, so the parsed date must print back the same.
export function isDay(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && dayOf(t) === v;
}
const isId = v => Number.isInteger(v) && v > 0;
const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);
const parseList = json => { try { const v = JSON.parse(json); return Array.isArray(v) ? v : []; } catch { return []; } };

export { capOf };

// Every row a check stores is a web search row (Phase 12A-2), a skipped or failed one included.
export const CHECK_MODE = 'search';

// Is the brand's own site among the sources an answer cited (its citedSources)? 1 when any citation's domain is the brand's domain or a subdomain
// of it, 0 when there are citations but none is, null when there are none. A look-alike
// ("evilsampleledger.example") is not a subdomain of "sampleledger.example".
export function citedBrand(citations, brandDomain) {
  if (!Array.isArray(citations) || !citations.length) return null;
  const own = String(brandDomain ?? '').trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  if (!own) return 0;
  return citations.some(c => {
    const d = String((c && c.domain) ?? '').trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    return d === own || d.endsWith(`.${own}`);
  }) ? 1 : 0;
}

async function sendAll(queue, bodies) {
  for (let i = 0; i < bodies.length; i += SEND_BATCH_MAX) {
    await queue.sendBatch(bodies.slice(i, i + SEND_BATCH_MAX).map(body => ({ body })));
  }
}

// --- Enqueue (the 06:00 cron) ---

// Active brands of runnable accounts with their active prompt count, oldest account first.
const PLAN_SQL = `SELECT a.id AS account_id, a.tier, a.limits_json, b.id AS brand_id, COUNT(p.id) AS prompts
  FROM accounts a
  JOIN brands b ON b.account_id = a.id AND b.active = 1
  LEFT JOIN prompts p ON p.brand_id = b.id AND p.active = 1
  WHERE a.status IN (${RUN_STATUSES.map(() => '?').join(', ')})
  GROUP BY b.id
  ORDER BY a.created_at, a.id, b.id`;

// What a daily run would enqueue. The account-wide prompt limit is applied in brand id order, then prompt id
// order (handleFanout applies the same rule). Once a brand would pass the allowance, it and every later brand
// are left out. DAILY_CHECK_CAP is per day: with a `day`, the checks already stored for that day come off the
// allowance, so the cron plus a manual trigger cannot do the day's work twice over the cap. Without a `day`
// (the digest) the whole cap is the allowance: the plan "at the current setup". One D1 call either way.
// `checkDay` (Phase 12A-3, defaults to `day`): the run date whose weekday decides which brands are checked. A brand
// whose plan is not checked that day (Starter outside CHECK_DAYS_STARTER) plans nothing and takes none of the
// allowance, as handleFanout sends nothing for it. Without a checkDay every brand is planned.
// An account whose checks the owner has paused (limits_json.paused, plans.js checksPaused) plans nothing, on any day
// and in the digest's plan too: no fan-out, no checks, no spend, and none of the allowance. Its rows are still read
// by the same query (no extra D1 call).
export async function planDaily(env, day, { checkDay = day } = {}) {
  const db = env.DB;
  const cap = Math.floor(capOf(env.DAILY_CHECK_CAP));
  const plan = db.prepare(PLAN_SQL).bind(...RUN_STATUSES);
  let rows;
  let stored = 0;
  if (day) {
    const [p, c] = await db.batch([plan, db.prepare('SELECT COUNT(*) AS n FROM checks WHERE run_date = ?').bind(day)]);
    rows = p.results;
    stored = c.results[0] ? c.results[0].n : 0;
  } else {
    rows = (await plan.all()).results;
  }
  const allowance = Math.max(0, cap - stored);
  const included = [];
  const leftOut = [];
  let planned = 0;
  let full = false;
  let accountId = null;
  let seen = 0; // the account's active prompts in earlier brands
  for (const r of rows) {
    if (r.account_id !== accountId) { accountId = r.account_id; seen = 0; }
    if (checksPaused(r)) continue;
    const limits = limitsFor(r);
    const allowed = limits ? Math.max(0, Math.min(r.prompts, limits.prompts - seen)) : 0;
    seen += r.prompts;
    if (checkDay && !isCheckDay(env, r.tier, checkDay)) continue;
    const checks = allowed * enginesFor(env, r).length;
    if (!checks) continue;
    if (full || planned + checks > allowance) {
      full = true;
      leftOut.push(r.brand_id);
      continue;
    }
    included.push({ brandId: r.brand_id, checks });
    planned += checks;
  }
  return { cap, stored, allowance, included, leftOut, planned };
}

// Sends one fan-out message per included brand. Does nothing unless TRACKING_ENABLED is "true".
// `retry` marks the messages so their checks replace failed and skipped rows; a retry run measures the plan
// against the whole cap, because it replaces rows rather than adding to them.
// Returns { enabled, day, brands, leftOut, checksPlanned } (and retry: true for a retry run).
export async function enqueueDaily(env, now = Date.now(), day = dayOf(now), { retry = false } = {}) {
  const flag = retry ? { retry: true } : {};
  if (env.TRACKING_ENABLED !== 'true') return { enabled: false, day, brands: 0, leftOut: 0, checksPlanned: 0, ...flag };
  const plan = await planDaily(env, retry ? undefined : day, { checkDay: day });
  await sendAll(env.RUN_QUEUE, plan.included.map(b => ({ kind: 'fanout', brandId: b.brandId, day, after: 0, ...flag })));
  // Counts only. The digest works the left-out figure out again from the same query.
  console.log('daily_enqueued', day, plan.included.length, plan.leftOut.length, plan.planned);
  return { enabled: true, day, brands: plan.included.length, leftOut: plan.leftOut.length, checksPlanned: plan.planned, ...flag };
}

// --- Fan-out ---

// The next prompts of one brand after `after`, one more than a page so a full page knows whether another follows.
// `before` is how many of the account's active prompts come ahead of this page (earlier brands, and this
// brand's prompts up to `after`): a prompt's place against the account-wide limit is before + its row number.
const FANOUT_SQL = `SELECT p.id, a.tier, a.limits_json, a.status,
    (SELECT COUNT(*) FROM prompts q JOIN brands qb ON qb.id = q.brand_id
      WHERE q.account_id = (SELECT account_id FROM brands WHERE id = ?) AND q.active = 1 AND qb.active = 1
        AND (q.brand_id < ? OR (q.brand_id = ? AND q.id <= ?))) AS before
  FROM prompts p JOIN brands b ON b.id = p.brand_id JOIN accounts a ON a.id = b.account_id
  WHERE p.brand_id = ? AND p.active = 1 AND b.active = 1 AND p.id > ?
  ORDER BY p.id LIMIT ${FANOUT_PAGE + 1}`;

// One page: one query, one sendBatch of check messages, and one send of the next page when there is one.
// Writes nothing. Returns { checks, next }.
export async function handleFanout(env, body) {
  const { brandId, day } = body;
  const after = body.after ?? 0;
  if (!isId(brandId) || !isDay(day) || !Number.isInteger(after) || after < 0) {
    console.error('fanout_invalid_message');
    return { checks: 0, next: false };
  }
  const rows = (await env.DB.prepare(FANOUT_SQL).bind(brandId, brandId, brandId, after, brandId, after).all()).results;
  if (!rows.length || !canRun(rows[0].status)) return { checks: 0, next: false };
  // Starter is checked on its check days only (Phase 12A-3): on another day nothing is sent, so no row and no cost.
  if (!isCheckDay(env, rows[0].tier, day)) {
    console.log('fanout_not_check_day', brandId, day);
    return { checks: 0, next: false };
  }
  const limits = limitsFor(rows[0]);
  const engines = enginesFor(env, rows[0]);
  if (!limits || !engines.length) return { checks: 0, next: false };
  const page = rows.slice(0, FANOUT_PAGE).filter((_, i) => promptWithinLimit(limits.prompts, rows[0].before, i));
  const flag = body.retry === true ? { retry: true } : {};
  const messages = [];
  for (const p of page) for (const engine of engines) messages.push({ kind: 'check', promptId: p.id, engine, day, ...flag });
  if (messages.length) await sendAll(env.RUN_QUEUE, messages);
  // Another page only when this one was full, more prompts exist and the limit was not reached.
  const next = rows.length > FANOUT_PAGE && page.length === FANOUT_PAGE;
  if (next) await env.RUN_QUEUE.send({ kind: 'fanout', brandId, day, after: page[page.length - 1].id, ...flag });
  return { checks: messages.length, next };
}

// --- One check ---

// The prompt with its brand and account, the row this check already has (its id and status, or NULL), the
// account's spend this month and everyone's spend today. The month sum names the engines so it can use
// usage_daily's primary key. Today's spend adds the free previews requested that UTC day (audit_requests.cost_micros,
// Phase 12B), in the same query, so DAILY_SPEND_CAP_USD covers both. google_month_calls (Phase 12D): the Google AI
// Overviews provider calls of every account this UTC month, on usage_daily's day index, for GOOGLE_MONTHLY_CALL_LIMIT.
// `clockDay` is the UTC day now: Google's month is the clock's, whatever run date the check is for (the provider counts
// when it is asked), and a Google check's usage is kept, and its spend measured, on that day.
const CHECK_SQL = `SELECT p.id AS prompt_id, p.kind, p.text, p.active AS prompt_active,
    b.id AS brand_id, b.name, b.domain, b.aliases_json, b.active AS brand_active,
    a.id AS account_id, a.status, a.tier, a.limits_json,
    (SELECT c.id FROM checks c WHERE c.prompt_id = p.id AND c.engine = ? AND c.run_date = ?) AS done,
    (SELECT c.status FROM checks c WHERE c.prompt_id = p.id AND c.engine = ? AND c.run_date = ?) AS done_status,
    (SELECT COALESCE(SUM(u.cost_micros), 0) FROM usage_daily u
      WHERE u.account_id = a.id AND u.engine IN (${ENGINE_IDS.map(() => '?').join(', ')}) AND u.day >= ? AND u.day <= ?) AS month_micros,
    ${DAY_SPEND_SQL} AS day_micros,
    (SELECT COALESCE(SUM(g.calls), 0) FROM usage_daily g WHERE g.engine = '${GOOGLE_ENGINE}' AND g.day >= ? AND g.day <= ?) AS google_month_calls
  FROM prompts p JOIN brands b ON b.id = p.brand_id JOIN accounts a ON a.id = p.account_id
  WHERE p.id = ?`;

const loadCheck = (env, promptId, engine, day, clockDay = day) => {
  const spendDay = engine === GOOGLE_ENGINE ? clockDay : day;
  return env.DB.prepare(CHECK_SQL)
    .bind(engine, day, engine, day, ...ENGINE_IDS, `${spendDay.slice(0, 8)}01`, spendDay, ...daySpendArgs(spendDay), ...monthOf(clockDay), promptId).first();
};
const monthOf = day => [`${day.slice(0, 8)}01`, `${day.slice(0, 8)}31`];

// Adds the calls a Google check may make to usage_daily, only while the month's calls are under the limit: one statement,
// so two checks at once cannot both take the last call. SETTLE_GOOGLE then corrects the calls and adds the cost.
const RESERVE_GOOGLE = `INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros)
  SELECT ?, '${GOOGLE_ENGINE}', ?, ?, 0
  WHERE (SELECT COALESCE(SUM(g.calls), 0) FROM usage_daily g WHERE g.engine = '${GOOGLE_ENGINE}' AND g.day >= ? AND g.day <= ?) < ?
  ON CONFLICT(account_id, engine, day) DO UPDATE SET calls = calls + excluded.calls`;
const SETTLE_GOOGLE = `UPDATE usage_daily SET calls = MAX(calls + ?, 0), cost_micros = cost_micros + ?
  WHERE account_id = ? AND engine = '${GOOGLE_ENGINE}' AND day = ?`;

// The run columns (migrations/0012_runs.sql): answers asked, ok, named, recognised and cited, answer 1's position
// and the position sum and count over the ok answers.
const INSERT_CHECK = 'INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, model, status, error, answer, named, recognised, latency_ms, cost_micros, names_source, names_cost_micros, mode, citations_json, cited, ' +
  'runs, runs_ok, runs_named, runs_recognised, runs_cited, position, position_sum, position_n, cited_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
// Answers 2..N (Phase 12B), tied to the check row the same batch inserts.
// cited_json (migrations/0013, Phase 12E), on both tables: the sources the answer actually cited (the engine's
// citedSources), beside citations_json (every source returned with it). NULL when there is no ok answer.
const INSERT_RUN = 'INSERT INTO check_runs (check_id, run_no, status, error, answer, named, recognised, position, citations_json, cited, latency_ms, cost_micros, names_source, names_cost_micros, cited_json, created_at) ' +
  'VALUES ((SELECT id FROM checks WHERE prompt_id = ? AND engine = ? AND run_date = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
const INSERT_MENTION = 'INSERT INTO mentions (check_id, brand_id, run_date, name, tracked, run_no, position) VALUES ((SELECT id FROM checks WHERE prompt_id = ? AND engine = ? AND run_date = ?), ?, ?, ?, ?, ?, ?)';
const UPSERT_USAGE = 'INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (?, ?, ?, ?, ?) ' +
  'ON CONFLICT(account_id, engine, day) DO UPDATE SET calls = calls + excluded.calls, cost_micros = cost_micros + excluded.cost_micros';
// The search_* counters and cited count ok search-mode checks only, except search_failed and search_skipped
// (migrations/0009), which count the failed and skipped search-mode rows; the others count both modes. The *_runs
// and position counters (migrations/0012) count the ok answers of ok search-mode checks; the others count answer 1.
// not_shown (migrations/0013) counts the skipped not_shown rows (Google showed no AI Overview).
const UPSERT_ROLLUP = 'INSERT INTO daily_rollups (brand_id, engine, day, category_checks, named, brand_checks, recognised, failed, skipped, ' +
  'search_category_checks, search_named, search_brand_checks, search_recognised, cited, search_failed, search_skipped, ' +
  'category_runs, named_runs, brand_runs, recognised_runs, cited_runs, position_sum, position_n, not_shown) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
  'ON CONFLICT(brand_id, engine, day) DO UPDATE SET category_checks = category_checks + excluded.category_checks, named = named + excluded.named, ' +
  'brand_checks = brand_checks + excluded.brand_checks, recognised = recognised + excluded.recognised, failed = failed + excluded.failed, skipped = skipped + excluded.skipped, ' +
  'search_category_checks = search_category_checks + excluded.search_category_checks, search_named = search_named + excluded.search_named, ' +
  'search_brand_checks = search_brand_checks + excluded.search_brand_checks, search_recognised = search_recognised + excluded.search_recognised, cited = cited + excluded.cited, ' +
  'search_failed = search_failed + excluded.search_failed, search_skipped = search_skipped + excluded.search_skipped, ' +
  'category_runs = category_runs + excluded.category_runs, named_runs = named_runs + excluded.named_runs, brand_runs = brand_runs + excluded.brand_runs, ' +
  'recognised_runs = recognised_runs + excluded.recognised_runs, cited_runs = cited_runs + excluded.cited_runs, ' +
  'position_sum = position_sum + excluded.position_sum, position_n = position_n + excluded.position_n, not_shown = not_shown + excluded.not_shown';

// Stores one check with its mentions and counts in one batch (one transaction). The check row is a plain
// INSERT: a second delivery of the same message breaks the unique key, the whole batch rolls back and nothing
// is counted twice. Returns false for such a duplicate.
// `replace` ({ id, status }) is the failed or skipped row a retry run is replacing. The same batch first takes
// 1 off that row's daily_rollups counter and deletes its mentions and the row itself, each only while the row
// still exists with that status; if it does not (another delivery got there first), the INSERT that follows
// breaks the unique key and the whole batch, the decrement included, rolls back. An ok row is never touched.
// Phase 12B: `outcome.runs` ({ asked, ok, named, recognised, cited, position, positionSum, positionN }) fills the
// run columns (absent: NULL, a row stored without asking); `outcome.extraRuns` are answers 2..N for check_runs;
// each mention carries its runNo and position; `outcome.calls` and `outcome.usageMicros` are every answer's calls
// and cost for usage_daily (by default 1 call and the row's cost_micros). `outcome.recordCalls` (Phase 12D) writes the
// usage row even at no cost. `outcome.reserved` ({ day, calls }): a Google check's calls are already in usage_daily
// (RESERVE_GOOGLE), so the batch corrects that row instead of adding to it; a duplicate, whose batch rolled back, corrects
// it on its own, because its requests were made too.
async function storeCheck(env, row, engine, day, outcome, now, replace = null) {
  const db = env.DB;
  const ok = outcome.status === 'ok';
  const category = row.kind === 'category';
  const searched = ok && outcome.mode === 'search';
  const runs = outcome.runs || null;
  const usageMicros = outcome.usageMicros ?? outcome.costMicros ?? 0;
  const statements = [];
  if (replace && (replace.status === 'failed' || replace.status === 'skipped')) {
    const column = replace.status; // 'failed' or 'skipped': the two column names, never caller text
    // The search_ counter too, when the row being replaced was a search-mode one.
    statements.push(
      db.prepare(`UPDATE daily_rollups SET ${column} = MAX(${column} - 1, 0),
          search_${column} = MAX(search_${column} - (SELECT COUNT(*) FROM checks WHERE id = ? AND status = ? AND mode = 'search'), 0),
          not_shown = MAX(not_shown - (SELECT COUNT(*) FROM checks WHERE id = ? AND status = 'skipped' AND error = 'not_shown'), 0)
        WHERE brand_id = ? AND engine = ? AND day = ? AND EXISTS (SELECT 1 FROM checks WHERE id = ? AND status = ?)`)
        .bind(replace.id, replace.status, replace.id, row.brand_id, engine, day, replace.id, replace.status),
      db.prepare('DELETE FROM mentions WHERE check_id = (SELECT id FROM checks WHERE id = ? AND status = ?)').bind(replace.id, replace.status),
      // A failed or skipped row stores no other answers; the guard keeps the child-first order if one ever does.
      db.prepare('DELETE FROM check_runs WHERE check_id = (SELECT id FROM checks WHERE id = ? AND status = ?)').bind(replace.id, replace.status),
      db.prepare('DELETE FROM checks WHERE id = ? AND status = ?').bind(replace.id, replace.status),
    );
  }
  statements.push(
    db.prepare(INSERT_CHECK).bind(
      row.account_id, row.brand_id, row.prompt_id, engine, day, outcome.model ?? null, outcome.status, outcome.error ?? null,
      outcome.answer ?? null, outcome.named ?? null, outcome.recognised ?? null, outcome.latencyMs ?? null, outcome.costMicros ?? 0,
      outcome.namesSource ?? null, outcome.namesCostMicros ?? null,
      outcome.mode ?? null, outcome.citations ? JSON.stringify(outcome.citations) : null, outcome.cited ?? null,
      runs ? runs.asked : null, runs ? runs.ok : null, runs ? runs.named ?? null : null, runs ? runs.recognised ?? null : null,
      runs ? runs.cited ?? null : null, runs ? runs.position ?? null : null, runs ? runs.positionSum ?? null : null, runs ? runs.positionN ?? null : null,
      outcome.citedSources ? JSON.stringify(outcome.citedSources) : null,
      now,
    ),
  );
  for (const r of outcome.extraRuns || []) {
    statements.push(db.prepare(INSERT_RUN).bind(
      row.prompt_id, engine, day, r.runNo, r.status, r.error ?? null, r.answer ?? null, r.named ?? null, r.recognised ?? null, r.position ?? null,
      r.citations ? JSON.stringify(r.citations) : null, r.cited ?? null, r.latencyMs ?? null, r.costMicros ?? 0, r.namesSource ?? null, r.namesCostMicros ?? null,
      r.citedSources ? JSON.stringify(r.citedSources) : null, now,
    ));
  }
  for (const m of outcome.mentions || []) {
    statements.push(db.prepare(INSERT_MENTION).bind(row.prompt_id, engine, day, row.brand_id, day, m.name, m.tracked ? 1 : 0, m.runNo ?? 1, m.position ?? null));
  }
  // A billed call counts toward usage (and both spend caps) even when its answer is not used (no_search_used).
  const reserved = outcome.reserved || null;
  const settle = reserved
    ? () => db.prepare(SETTLE_GOOGLE).bind((outcome.calls ?? 1) - reserved.calls, usageMicros, row.account_id, reserved.day) : null;
  if (settle) statements.push(settle());
  else if (ok || usageMicros > 0 || outcome.recordCalls === true) statements.push(db.prepare(UPSERT_USAGE).bind(row.account_id, engine, day, outcome.calls ?? 1, usageMicros));
  statements.push(db.prepare(UPSERT_ROLLUP).bind(
    row.brand_id, engine, day,
    ok && category ? 1 : 0, ok && category && outcome.named ? 1 : 0,
    ok && !category ? 1 : 0, ok && !category && outcome.recognised ? 1 : 0,
    outcome.status === 'failed' ? 1 : 0, outcome.status === 'skipped' ? 1 : 0,
    searched && category ? 1 : 0, searched && category && outcome.named ? 1 : 0,
    searched && !category ? 1 : 0, searched && !category && outcome.recognised ? 1 : 0,
    searched && outcome.cited === 1 ? 1 : 0,
    outcome.mode === 'search' && outcome.status === 'failed' ? 1 : 0, outcome.mode === 'search' && outcome.status === 'skipped' ? 1 : 0,
    searched && category && runs ? runs.ok : 0, searched && category && runs ? runs.named || 0 : 0,
    searched && !category && runs ? runs.ok : 0, searched && !category && runs ? runs.recognised || 0 : 0,
    searched && runs ? runs.cited || 0 : 0, searched && runs ? runs.positionSum || 0 : 0, searched && runs ? runs.positionN || 0 : 0,
    outcome.status === 'skipped' && outcome.error === 'not_shown' ? 1 : 0,
  ));
  try {
    await db.batch(statements);
    return true;
  } catch (e) {
    if (/UNIQUE constraint failed/i.test(String(e && e.message)) && /checks\./.test(String(e && e.message))) {
      if (settle) await settle().run().catch(err => console.error('google_settle_failed', errorCode(err)));
      return false;
    }
    throw e;
  }
}

// The other names an answer gave: every entered competitor found in the text (tracked, under the name the
// owner entered) and the names the answer listed (untracked), without the brand itself. `listed` is the
// candidate list: the name call's (names.js) or, by default, the list-line rule's.
export function otherNames(answer, brand, competitors, listed) {
  const out = [];
  const has = name => out.some(m => m.name.toLowerCase() === name.toLowerCase());
  for (const c of competitors) {
    if (isMentionedAny(answer, c) && !has(c.name)) out.push({ name: c.name, tracked: true });
  }
  const candidates = Array.isArray(listed) ? listed : extractNames(answer, { name: brand.name, hostname: brand.domain, max: MAX_OTHER_NAMES });
  for (const name of candidates) {
    if (isMentionedAny(name, brand)) continue; // the brand under an alias
    if (competitors.some(c => isMentionedAny(name, c))) continue; // already counted as tracked
    if (!has(name)) out.push({ name, tracked: false });
  }
  return out;
}

// Positions in one answer (Phase 12B): the order in which the answer first names the brand and the other names it
// gave (`names`: [{ name, aliases? }] (tracked competitors) or plain strings; firstMentionIndex's rules). Before
// counting, the names found in the text that are the same business are collapsed into one group (sameBusiness): equal
// once case and punctuation are folded, or one containing the other as whole words when the contained name has two
// or more words or is a name Legible knows (the brand's name or an alias, or a tracked competitor's name or alias).
// So "Example Books" joins "Example Books Ltd", but "Tax" does not join "Example Books & Tax" and "Smith" joins
// neither "Smith & Jones" nor "Smith Dental". Each name is compared with each group's longest name only, so groups
// never chain through a short name. A group is first named where its earliest member is. The brand's position is 1
// plus the businesses first named strictly before it: one first named at the same place as the brand (a name
// overlapping the brand's) does not count as before it. Each name's own position comes from the same ordering,
// counting the brand when it is named; names of one group share a position. Returns { brand, names }: brand is null
// when the brand is not named; a name not found in the text (an AI-cleaned name written differently, say) is null in
// `names`, placed nowhere and grouped with nothing. Brand questions have no position: handleCheck does not call this.
const foldName = s => ` ${String(s ?? '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
const wordCount = folded => folded.trim().split(' ').filter(Boolean).length;
// `known`: folded names (foldName) that may be contained even with one word.
export function sameBusiness(a, b, known = new Set()) {
  const x = foldName(a);
  const y = foldName(b);
  if (x.trim() === '' || y.trim() === '') return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return long.includes(short) && (wordCount(short) >= 2 || known.has(short));
}
export function answerPositions(answer, brand, names) {
  const at = x => firstMentionIndex(answer, typeof x === 'string' ? { name: x } : x);
  const list = Array.isArray(names) ? names : [];
  const label = x => (typeof x === 'string' ? x : (x && x.name) || '');
  const known = new Set();
  const addKnown = x => { if (x && typeof x === 'object') for (const n of [x.name, ...(Array.isArray(x.aliases) ? x.aliases : [])]) if (n) known.add(foldName(n)); };
  addKnown(brand);
  list.forEach(addKnown);
  const brandAt = at(brand);
  const nameAt = list.map(at);
  // Groups of the same business among the names found, each compared by its longest name, first named at its
  // earliest member.
  const groups = [];
  const groupOf = list.map((x, i) => {
    if (nameAt[i] < 0) return null;
    const name = label(x);
    let g = groups.find(gr => sameBusiness(gr.longest, name, known));
    if (!g) groups.push(g = { longest: name, at: nameAt[i] });
    else {
      g.at = Math.min(g.at, nameAt[i]);
      if (foldName(name).length > foldName(g.longest).length) g.longest = name;
    }
    return g;
  });
  const places = groups.map(g => g.at);
  if (brandAt >= 0) places.push(brandAt);
  const place = i => (i < 0 ? null : 1 + places.filter(j => j < i).length);
  return { brand: place(brandAt), names: groupOf.map(g => (g ? place(g.at) : null)) };
}

// One check message. Returns what happened: 'invalid', 'gone', 'duplicate', 'stopped', 'skipped', 'retry',
// 'failed' or 'ok'. On 'retry' the message has been handed back with a delay and must not be acked.
// 'stopped' (no row, no engine call) is an account that can no longer run, a prompt or brand deactivated since
// the fan-out, or an engine no longer in the account's plan. Any other error (D1, say) is thrown for the
// caller to retry.
export async function handleCheck(env, body, message, deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const now = deps.now || Date.now();
  const { promptId, engine, day } = body;
  if (!isId(promptId) || typeof engine !== 'string' || !/^[a-z]{2,20}$/.test(engine) || !isDay(day)) {
    console.error('check_invalid_message');
    return 'invalid';
  }
  const clockDay = dayOf(now);
  const row = await loadCheck(env, promptId, engine, day, clockDay);
  if (!row) return 'gone';
  // A retry run may replace a failed or skipped row; anything else that exists ends the message.
  const replace = row.done && body.retry === true && (row.done_status === 'failed' || row.done_status === 'skipped')
    ? { id: row.done, status: row.done_status } : null;
  if (row.done && !replace) return 'duplicate';
  if (!canRun(row.status) || !row.prompt_active || !row.brand_active || !enginesFor(env, row).includes(engine)) return 'stopped';

  // Every row is a web search row, a skipped or failed one included.
  const store = async outcome => ((await storeCheck(env, row, engine, day, { ...outcome, mode: CHECK_MODE }, now, replace)) ? outcome.status : 'duplicate');
  const overAccount = row.month_micros >= costCapUsd(env, row) * 1e6;
  const overDay = row.day_micros >= capOf(env.DAILY_SPEND_CAP_USD) * 1e6;
  if (overAccount || overDay) return store({ status: 'skipped', error: 'cost_cap' });
  const client = (deps.engineById || engineById)(engine);
  if (!client) return store({ status: 'skipped', error: 'unconfigured' });
  // An engine that cannot search is never asked: its row is skipped (no_search), never a plain answer.
  if (client.search !== true) return store({ status: 'skipped', error: 'no_search' });
  if (!configured(env, engine)) return store({ status: 'skipped', error: 'unconfigured' });
  // Google AI Overviews: the month's provider calls against GOOGLE_MONTHLY_CALL_LIMIT (googleCallLimit: Infinity for
  // "unlimited", 0 when it is 0 or cannot be read).
  const google = engine === GOOGLE_ENGINE;
  const googleLimit = google ? googleCallLimit(env) : Infinity;
  if (google && (Number(row.google_month_calls) || 0) >= googleLimit) return store({ status: 'skipped', error: 'quota' });

  // Other names are kept for category prompts only: a question about the brand itself is often answered with
  // a list of its services, which are not other businesses. So a brand prompt needs no competitor list.
  const category = row.kind === 'category';
  const brand = { name: row.name, domain: row.domain, aliases: parseList(row.aliases_json) };
  const competitors = category
    ? (await env.DB.prepare('SELECT name, aliases_json FROM competitors WHERE brand_id = ? ORDER BY id').bind(row.brand_id).all())
      .results.map(c => ({ name: c.name, aliases: parseList(c.aliases_json) }))
    : [];

  // Phase 12B: the engine is asked runsFor(env, engine) times (RUNS_PER_CHECK), always with web search: at once, or one
  // after another where the registry paces it (engines/ask.js, Perplexity).
  // - No ok answer: when every answer threw, the check is retried while any error is retryable and deliveries remain,
  //   then stored failed (answer 1's error) with no check_runs; an answer the engine gave without searching makes it
  //   skipped (no_search_used) with every answer's cost instead; a client that returned nothing, skipped (unconfigured).
  // - At least one ok answer: the check is ok. Answer 1, the lowest-numbered ok answer, fills the checks columns;
  //   the other answers, ok or not, go in check_runs as 2..N in the order they were asked; the run columns and the
  //   *_runs counters add up the ok answers. A failed search is never asked again without search.
  const runs = runsFor(env, engine);
  // Last thing before asking, so nothing else can throw in between.
  let reserved = null;
  if (google) {
    const calls = runs * maxCallsPerAsk(env);
    const out = await env.DB.prepare(RESERVE_GOOGLE)
      .bind(row.account_id, clockDay, calls, ...monthOf(clockDay), Math.min(googleLimit, Number.MAX_SAFE_INTEGER)).run();
    if (!out.meta.changes) return store({ status: 'skipped', error: 'quota' });
    reserved = { day: clockDay, calls };
  }
  const ask = async () => {
    const started = Date.now();
    try {
      return { result: await client.ask(env, row.text, fetchFn, { search: true }), latencyMs: Date.now() - started };
    } catch (e) {
      throw Object.assign(new Error('ask_failed'), { cause: e, latencyMs: Date.now() - started });
    }
  };
  const settled = await settleRuns(client, runs, ask, { sleep: deps.sleep });
  const answers = settled.map(s => {
    if (s.status === 'rejected') {
      const e = s.reason && s.reason.cause;
      const known = e && typeof e.retryable === 'boolean' && /^[a-z]+_[a-z0-9_]+$/.test(e.message);
      return { kind: 'failed', error: known ? e.message : `${engine}_error`, retryable: Boolean(known && e.retryable), latencyMs: s.reason.latencyMs,
        ...(known && Number.isInteger(e.calls) ? { calls: e.calls, costMicros: Math.max(0, Number(e.costMicros) || 0) } : {}) };
    }
    const { result, latencyMs } = s.value;
    if (!result) return { kind: 'unconfigured', latencyMs };
    const costMicros = estimateCostMicros(engine, result.pricedAs || result.model, result.usage, result.searches);
    // Google showed no AI Overview (Phase 12D): the call was made and is kept with its cost, never counted as a result.
    if (result.notShown === true) return { kind: 'not_shown', model: result.model, latencyMs, costMicros, calls: result.calls };
    // An answer the engine reports it gave without searching (searched === false) is not a web search answer: it is
    // kept with its cost, never counted as a result.
    if (result.searched === false) return { kind: 'no_search_used', model: result.model, latencyMs, costMicros };
    return { kind: 'ok', result, latencyMs, costMicros };
  });
  const oks = answers.filter(a => a.kind === 'ok');
  const billed = answers.reduce((n, a) => n + (a.costMicros || 0), 0);
  // Provider calls for usage_daily: one per answer asked, except where a client reports its own count (Google: two
  // with SerpApi's follow-up, on an answer and on an error alike). A failed answer without a count is one call, or for
  // Google the number reserved for it (an unexpected exception: both requests may have been made); a Google answer that
  // came back unconfigured made none.
  const callCount = a => (google && a.kind === 'unconfigured' ? 0
    : a.kind === 'ok' && Number.isInteger(a.result.calls) && a.result.calls > 0 ? a.result.calls
    : Number.isInteger(a.calls) && a.calls > 0 ? a.calls
    : google && a.kind === 'failed' ? maxCallsPerAsk(env) : 1);
  const calls = answers.reduce((n, a) => n + callCount(a), 0);

  if (!oks.length) {
    const hidden = answers.find(a => a.kind === 'not_shown');
    if (hidden) {
      return store({ status: 'skipped', error: 'not_shown', model: hidden.model, latencyMs: hidden.latencyMs, costMicros: billed,
        calls, recordCalls: true, reserved, runs: { asked: runs, ok: 0 } });
    }
    const unused = answers.find(a => a.kind === 'no_search_used');
    if (unused) {
      return store({ status: 'skipped', error: 'no_search_used', model: unused.model, latencyMs: unused.latencyMs, costMicros: billed,
        calls: runs, runs: { asked: runs, ok: 0 } });
    }
    const failed = answers.filter(a => a.kind === 'failed');
    if (!failed.length) return store({ status: 'skipped', error: 'unconfigured', calls, reserved });
    const attempts = Number(message && message.attempts) || 1;
    if (failed.some(a => a.retryable) && attempts < MAX_ATTEMPTS) {
      // The requests this delivery made stay counted; a failed correction leaves the reserved number, which is never lower.
      if (reserved) {
        await env.DB.prepare(SETTLE_GOOGLE).bind(calls - reserved.calls, billed, row.account_id, reserved.day).run()
          .catch(e => console.error('google_settle_failed', errorCode(e)));
      }
      message.retry({ delaySeconds: RETRY_DELAYS[attempts - 1] ?? RETRY_DELAYS[RETRY_DELAYS.length - 1] });
      return 'retry';
    }
    return store({ status: 'failed', error: failed[0].error, latencyMs: failed[0].latencyMs, costMicros: billed, calls, reserved, runs: { asked: runs, ok: 0 } });
  }

  // A category answer's other names: one call to NAMES_MODEL (names.js) per ok answer, at once, each falling back to
  // the list-line rule. It never fails or retries the check. Its cost goes into the answer's cost and so into
  // usage_daily for this engine, which both spend caps read.
  const found = category
    ? await Promise.all(oks.map(a => extractNamesAI(env, a.result.answer, { brand, competitors }, fetchFn)))
    : oks.map(() => null);
  const tracked = name => competitors.find(c => c.name === name) || { name };
  const read = oks.map((a, i) => {
    const { result } = a;
    const citations = Array.isArray(result.citations) ? result.citations : [];
    const names = category ? otherNames(result.answer, brand, competitors, found[i].names) : [];
    const positions = category ? answerPositions(result.answer, brand, names.map(m => (m.tracked ? tracked(m.name) : m.name))) : null;
    return {
      answer: result.answer,
      model: result.model,
      named: category ? (isMentionedAny(result.answer, brand) ? 1 : 0) : null,
      recognised: category ? null : (isRecognisedSearch(result.answer, brand, Array.isArray(result.citedSources) ? result.citedSources : []) ? 1 : 0),
      position: positions ? positions.brand : null,
      citations,
      citedSources: Array.isArray(result.citedSources) ? result.citedSources : [],
      // The sources the answer cited, not every one returned with it: the same basis as Recognised.
      cited: citedBrand(result.citedSources, row.domain),
      latencyMs: a.latencyMs,
      costMicros: a.costMicros + (found[i] ? found[i].costMicros : 0),
      namesSource: found[i] ? found[i].source : null,
      namesCostMicros: found[i] ? found[i].costMicros : null,
      names: names.map((m, j) => ({ ...m, position: positions ? positions.names[j] : null })),
    };
  });
  const first = answers.indexOf(oks[0]);
  const ordered = [answers[first], ...answers.filter((_, i) => i !== first)];
  const extraRuns = ordered.slice(1).map((a, i) => {
    const runNo = i + 2;
    if (a.kind === 'ok') {
      const r = read[oks.indexOf(a)];
      return { runNo, status: 'ok', answer: r.answer, named: r.named, recognised: r.recognised, position: r.position,
        citations: r.citations, citedSources: r.citedSources, cited: r.cited, latencyMs: r.latencyMs, costMicros: r.costMicros, namesSource: r.namesSource, namesCostMicros: r.namesCostMicros };
    }
    if (a.kind === 'failed') return { runNo, status: 'failed', error: a.error, latencyMs: a.latencyMs };
    return { runNo, status: 'skipped', error: a.kind, latencyMs: a.latencyMs, costMicros: a.costMicros || 0 };
  });
  const one = read[0];
  const sum = f => read.reduce((n, r) => n + f(r), 0);
  const placed = read.filter(r => r.position !== null);
  return store({
    status: 'ok',
    model: one.model,
    answer: one.answer,
    named: one.named,
    recognised: one.recognised,
    latencyMs: one.latencyMs,
    costMicros: one.costMicros,
    namesSource: one.namesSource,
    namesCostMicros: one.namesCostMicros,
    citations: one.citations,
    citedSources: one.citedSources,
    cited: one.cited,
    mentions: read.flatMap((r, i) => r.names.map(m => ({ ...m, runNo: ordered.indexOf(oks[i]) + 1 }))),
    extraRuns,
    calls,
    reserved,
    usageMicros: billed + found.reduce((n, f) => n + (f ? f.costMicros : 0), 0),
    runs: {
      asked: runs,
      ok: read.length,
      named: category ? sum(r => r.named) : null,
      recognised: category ? null : sum(r => r.recognised),
      cited: sum(r => (r.cited === 1 ? 1 : 0)),
      position: one.position,
      positionSum: placed.reduce((n, r) => n + r.position, 0),
      positionN: placed.length,
    },
  });
}

// A message that ran out of deliveries. A check gets a `failed` row with error `dead_letter` unless it already
// has a row; a monthly report gets a `failed` report row unless its month already has one; anything else (a
// fan-out page, say) is only logged by kind, and its missing checks show in the digest's "stored versus planned" line.
export async function handleDeadLetter(env, body, deps = {}) {
  const now = deps.now || Date.now();
  const kind = body && typeof body.kind === 'string' ? body.kind.slice(0, 20) : 'unknown';
  if (kind === 'report') return handleReportDeadLetter(env, body, deps);
  if (kind === 'audit') return handleAuditDeadLetter(env, body, deps);
  if (kind !== 'check') {
    console.error('dead_letter', kind);
    return 'logged';
  }
  const { promptId, engine, day } = body;
  if (!isId(promptId) || typeof engine !== 'string' || !/^[a-z]{2,20}$/.test(engine) || !isDay(day)) {
    console.error('dead_letter_invalid_message');
    return 'invalid';
  }
  const row = await loadCheck(env, promptId, engine, day);
  if (!row) return 'gone';
  if (row.done) return 'duplicate';
  return (await storeCheck(env, row, engine, day, { status: 'failed', error: 'dead_letter', mode: CHECK_MODE }, now)) ? 'failed' : 'duplicate';
}

const isDeadLetterQueue = name => /-dlq(?:-|$)/.test(String(name || ''));

// The queue consumer: by queue name, then by message kind. A message is acked when it is finished (whatever
// the result), left alone when handleCheck asked for a delayed retry, and retried with a delay when something
// threw (60 seconds after the first delivery, 300 after each later one, in both consumers), so a short D1
// outage does not burn through every delivery in seconds. After max_retries Cloudflare moves the message to
// the dead-letter queue, whose consumer is this function too.
export async function handleQueue(batch, env, ctx, deps = {}) {
  const dead = isDeadLetterQueue(batch.queue);
  for (const message of batch.messages) {
    const body = message.body && typeof message.body === 'object' ? message.body : {};
    try {
      let result = 'unknown';
      if (dead) result = await handleDeadLetter(env, body, deps);
      else if (body.kind === 'fanout') await handleFanout(env, body);
      else if (body.kind === 'check') result = await handleCheck(env, body, message, deps);
      else if (body.kind === 'report') result = await handleReportMessage(env, body, deps);
      else if (body.kind === 'report-notice') result = await handleReportNotice(env, body, deps);
      else if (body.kind === 'audit') result = await handleAuditMessage(env, body, deps, message);
      else if (body.kind === 'crawler') result = await handleCrawlerMessage(env, body, deps);
      else console.error('queue_unknown_kind');
      if (result !== 'retry') message.ack();
    } catch (e) {
      console.error(dead ? 'dead_letter_failed' : 'queue_message_failed', errorCode(e));
      const attempts = Number(message.attempts) || 1;
      message.retry({ delaySeconds: THROWN_RETRY_DELAYS[Math.min(attempts, THROWN_RETRY_DELAYS.length) - 1] });
    }
  }
}

// --- Digest (after the 03:00 cron) ---

const dollars = micros => `$${(Math.max(0, Number(micros) || 0) / 1e6).toFixed(4)}`;
const megabytes = bytes => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

// The owner's daily email for `day` (the day before `now` unless given). One D1 batch and the plan query.
// Returns { day, subject, lines, checks } (checks: the rows stored for that day).
export async function buildDigest(env, now = Date.now(), day = dayOf(now - DAY_MS)) {
  const db = env.DB;
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const [byStatus, pages, total, spend, names, searched, stale, previews, google] = await db.batch([
    db.prepare('SELECT engine, status, error, COUNT(*) AS n FROM checks WHERE run_date = ? GROUP BY engine, status, error').bind(day),
    // Whole-number division: the page size is written into the SQL, because a bound number would make it a real.
    db.prepare(`SELECT COALESCE(SUM((n + ${FANOUT_PAGE - 1}) / ${FANOUT_PAGE}), 0) AS pages FROM (SELECT COUNT(DISTINCT prompt_id) AS n FROM checks WHERE run_date = ? GROUP BY brand_id)`)
      .bind(day),
    db.prepare('SELECT COUNT(*) AS n FROM checks'),
    db.prepare('SELECT engine, SUM(calls) AS calls, SUM(cost_micros) AS micros FROM usage_daily WHERE day = ? GROUP BY engine').bind(day),
    // Name calls by source and their spend, over every answer (Phase 12B: answer 1 in checks, the others in check_runs).
    db.prepare(`SELECT SUM(names_source = 'ai') AS ai, SUM(names_source = 'rule') AS rule, COALESCE(SUM(names_cost_micros), 0) AS micros
      FROM (SELECT names_source, names_cost_micros FROM checks WHERE run_date = ?
        UNION ALL SELECT r.names_source, r.names_cost_micros FROM check_runs r JOIN checks c ON c.id = r.check_id WHERE c.run_date = ?)`).bind(day, day),
    // Web search checks (every check since Phase 12A-2) by engine: how many, by status, their citations and how
    // many cited the brand's own site; and (Phase 12B) the answers asked and the ok ones. A row without run columns
    // (stored without asking, or before migration 0012) counts as one answer when ok, none otherwise.
    db.prepare(`SELECT engine, COUNT(*) AS n, SUM(status = 'ok') AS ok, SUM(status = 'failed') AS failed, SUM(status = 'skipped') AS skipped,
        COALESCE(SUM(json_array_length(citations_json)), 0) AS citations, COALESCE(SUM(cited = 1), 0) AS cited,
        COALESCE(SUM(COALESCE(runs, status = 'ok')), 0) AS answers, COALESCE(SUM(COALESCE(runs_ok, status = 'ok')), 0) AS answers_ok
      FROM checks WHERE run_date = ? AND mode = 'search' GROUP BY engine`).bind(day),
    // Free previews the cleanup marked stale (left processing or pending; worker/index.js), requested on the day or
    // the day before: no report was recorded, so the owner may follow up by hand.
    db.prepare("SELECT COUNT(*) AS n FROM audit_requests WHERE status = 'stale' AND created_at >= ? AND created_at < ?")
      .bind(dayStart - DAY_MS, dayStart + DAY_MS),
    // Free preview spend on the day (Phase 12B: audit_requests.cost_micros, by the request's UTC day), which counts
    // toward DAILY_SPEND_CAP_USD with the checks' spend, as each check reads it.
    db.prepare('SELECT COALESCE(SUM(cost_micros), 0) AS micros FROM audit_requests WHERE created_at >= ? AND created_at < ?')
      .bind(dayStart, dayStart + DAY_MS),
    // Google AI Overviews (Phase 12D): the provider calls of the digested day's UTC month so far, every account, as
    // GOOGLE_MONTHLY_CALL_LIMIT counts them.
    db.prepare(`SELECT COALESCE(SUM(calls), 0) AS calls FROM usage_daily WHERE engine = '${GOOGLE_ENGINE}' AND day >= ? AND day <= ?`)
      .bind(`${day.slice(0, 8)}01`, day),
  ]);
  let leftOut = null;
  let planned = null;
  try {
    // The plan for the digested day's weekday (Phase 12A-3), so a Starter brand off its check days is not "missing".
    const plan = await planDaily(env, undefined, { checkDay: day });
    leftOut = plan.leftOut.length;
    planned = plan.planned;
  } catch (e) {
    console.error('digest_plan_failed', errorCode(e));
  }

  const count = (engine, test) => byStatus.results.filter(r => (!engine || r.engine === engine) && test(r)).reduce((n, r) => n + r.n, 0);
  const all = count(null, () => true);
  const failedN = count(null, r => r.status === 'failed');
  const deadLetter = count(null, r => r.status === 'failed' && r.error === 'dead_letter');
  const costCap = count(null, r => r.status === 'skipped' && r.error === 'cost_cap');
  const unconfigured = count(null, r => r.status === 'skipped' && r.error === 'unconfigured');
  const noSearch = count(null, r => r.status === 'skipped' && r.error === 'no_search');
  const noSearchUsed = count(null, r => r.status === 'skipped' && r.error === 'no_search_used');

  // The checks line is the web search line (Phase 12A-2: every check uses web search; there is no plain split).
  const sum = key => searched.results.reduce((t, r) => t + (Number(r[key]) || 0), 0);
  const lines = [`Daily checks for ${day} (UTC)`,
    `Checks: ${sum('n')} (ok ${sum('ok')}, failed ${sum('failed')}, skipped ${sum('skipped')}), all with live web search; citations: ${sum('citations')}; checks citing the brand's own site: ${sum('cited')}`];
  // Rows against what today's setup would plan. A shortfall is checks that never got a row: a fan-out page that
  // ran out of deliveries (logged as "dead_letter fanout"), a run still in progress, or a setup changed since.
  if (planned === null) lines.push('Stored versus planned at the current setup: not available');
  else lines.push(`Stored versus planned at the current setup: ${all} of ${planned}${all < planned ? ` (${planned - all} missing)` : ''}`);
  // Answers asked across the checks (Phase 12B: RUNS_PER_CHECK answers per check, each with live web search).
  lines.push(`Answers: ${sum('answers')} (ok ${sum('answers_ok')}) across ${sum('n')} checks`);
  // Registry order (Claude first), then any engine id that is no longer in the registry.
  const known = ENGINES.map(e => e.id);
  const extra = [...new Set(byStatus.results.map(r => r.engine))].filter(id => !known.includes(id)).sort();
  let spendTotal = 0;
  for (const id of [...known, ...extra]) {
    const n = count(id, () => true);
    const used = spend.results.find(r => r.engine === id);
    if (!n && !used) continue;
    spendTotal += used ? used.micros : 0;
    const label = engineById(id) ? engineById(id).label : id;
    lines.push(`${label}: ${count(id, r => r.status === 'ok')} ok, ${count(id, r => r.status === 'failed')} failed, ${count(id, r => r.status === 'skipped')} skipped, spend ${dollars(used ? used.micros : 0)}`);
  }
  lines.push(`Dead letter (ran out of deliveries): ${deadLetter}`);
  lines.push(`Skipped by a cost cap: ${costCap}`);
  lines.push(`Skipped, engine not configured: ${unconfigured}`);
  lines.push(`Skipped, engine cannot search (no_search): ${noSearch}`);
  lines.push(`Skipped, answered without searching (no_search_used): ${noSearchUsed}`);
  // Google AI Overviews (Phase 12D), while it is configured or has rows or calls: the month's calls against the limit,
  // and the day's checks without an overview and those skipped at the limit.
  const googleCalls = Number(google.results[0] && google.results[0].calls) || 0;
  const googleRows = count(GOOGLE_ENGINE, () => true);
  if (googleRows || googleCalls || configured(env, GOOGLE_ENGINE)) {
    const limit = googleCallLimit(env);
    const limitText = limit === Infinity ? 'no limit (GOOGLE_MONTHLY_CALL_LIMIT is unlimited)'
      : limit > 0 ? `GOOGLE_MONTHLY_CALL_LIMIT ${limit}` : 'none allowed: GOOGLE_MONTHLY_CALL_LIMIT is 0, empty or invalid';
    lines.push(`Google AI Overviews calls this month (UTC, all accounts of this environment): ${googleCalls} of ${limitText}; `
      + `on ${day}: no AI Overview shown ${count(GOOGLE_ENGINE, r => r.status === 'skipped' && r.error === 'not_shown')}, `
      + `skipped at the monthly limit (quota) ${count(GOOGLE_ENGINE, r => r.status === 'skipped' && r.error === 'quota')}`);
  }
  // The spend line and the warning count the day's free previews too (Phase 12B), as the daily cap does.
  const previewMicros = Number(previews.results[0] && previews.results[0].micros) || 0;
  const daySpend = spendTotal + previewMicros;
  lines.push(`Spend: ${dollars(daySpend)} (checks ${dollars(spendTotal)}; Free previews: ${dollars(previewMicros)}; estimated from token counts; DAILY_SPEND_CAP_USD is ${capOf(env.DAILY_SPEND_CAP_USD)})`);
  // Above DAILY_SPEND_WARN of the daily cap: a warning, before checks start being skipped by it.
  const dayCap = capOf(env.DAILY_SPEND_CAP_USD);
  if (dayCap > 0 && daySpend / 1e6 > DAILY_SPEND_WARN * dayCap) {
    lines.push(`Spend is ${Math.round((daySpend / 1e6 / dayCap) * 100)}% of the DAILY_SPEND_CAP_USD: above ${Math.round(DAILY_SPEND_WARN * 100)}%. At the cap, the day's remaining checks are skipped (cost_cap).`);
  }
  // Spend by engine on one line (every check is a web search check), from the same usage rows: no extra query.
  const byEngine = [...known, ...[...new Set(spend.results.map(r => r.engine))].filter(id => !known.includes(id)).sort()]
    .map(id => spend.results.find(r => r.engine === id)).filter(Boolean)
    .map(r => `${engineById(r.engine) ? engineById(r.engine).label : r.engine} ${dollars(r.micros)}`);
  lines.push(`Spend by engine: ${byEngine.length ? byEngine.join(', ') : 'none'}`);
  const n = names.results[0] || {};
  lines.push(`Other names found by AI: ${n.ai || 0} answers; by the rule: ${n.rule || 0} answers. Name-cleaning spend: ${dollars(n.micros)} (part of the spend above)`);
  lines.push(leftOut === null
    ? 'Brands left out by DAILY_CHECK_CAP: not available'
    : `Brands left out by DAILY_CHECK_CAP (${Math.floor(capOf(env.DAILY_CHECK_CAP))} checks a day), at the current setup: ${leftOut}`);
  lines.push(`Free previews left unfinished (stale), requested ${dayOf(dayStart - DAY_MS)} or ${day}: ${(stale.results[0] && stale.results[0].n) || 0}`);
  lines.push(`Rows in checks: ${total.results[0] ? total.results[0].n : 0}`);
  // D1 reports the database size with each result; where it does not, only the row count above is given.
  const size = [total, byStatus].map(r => r && r.meta && r.meta.size_after).find(v => Number.isFinite(v) && v > 0);
  lines.push(size ? `Database size: ${megabytes(size)} (D1 Free allows 500 MB per database)` : 'Database size: not reported here; see the row count above');
  const pageN = pages.results[0] ? pages.results[0].pages : 0;
  // A check that failed on its own went through three deliveries: two more than the one counted with its row.
  const retries = 2 * (failedN - deadLetter);
  const messages = all + pageN + retries;
  const operations = 3 * messages;
  lines.push(`Estimated queue operations: ${operations} (3 x ${messages} messages: ${all} checks, ${pageN} fan-out pages, ${retries} retries). This is an estimate; the exact figure is in the Cloudflare dashboard under Queues.`);
  if (operations > PAID_OPERATIONS_LINE) {
    lines.push(`That is above ${PAID_OPERATIONS_LINE} operations in a day: it is time to move to Workers Paid.`);
  }
  return { day, subject: `Legible daily checks: ${day}`, lines, checks: all };
}

// Sends the digest to OWNER_NOTIFY_EMAIL. A failed send is logged, never thrown.
// `quietWhenOff` (the 03:00 cron) sends nothing while TRACKING_ENABLED is not "true" and the day has no checks,
// so production is not emailed a row of zeros every night before go-live; a day that has rows is still
// reported (the day after the switch is turned off). Returns { day, subject, lines, checks, sent, skipped }.
export async function sendDigest(env, now = Date.now(), fetchFn = fetch, day, { quietWhenOff = false } = {}) {
  const digest = await buildDigest(env, now, day);
  if (quietWhenOff && env.TRACKING_ENABLED !== 'true' && digest.checks === 0) return { ...digest, sent: false, skipped: true };
  let sent = false;
  if (env.OWNER_NOTIFY_EMAIL) {
    try {
      await sendEmail(env, {
        to: env.OWNER_NOTIFY_EMAIL,
        subject: digest.subject,
        html: `<p>${digest.lines.map(escapeHtml).join('<br>')}</p>`,
        text: digest.lines.join('\n'),
      }, fetchFn);
      sent = true;
    } catch (e) {
      console.error('digest_send_failed', errorCode(e));
    }
  }
  return { ...digest, sent, skipped: false };
}
