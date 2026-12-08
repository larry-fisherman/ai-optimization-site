// The customer dashboard's read API: GET /api/dashboard/overview, GET /api/dashboard/prompts and
// GET /api/dashboard/reports. All are `auth: true` routes: the router resolves the session (one D1 call) and passes the signed-in account, and every
// query here is scoped by that account's id. No endpoint takes an account id from the client: a `brand` or
// `prompt` id that is not the account's answers 404, exactly as one that does not exist.
//
// Web search only (Phase 12A-2): every check since the switch asks with live web search (checks.mode 'search').
// Rows from before it may be 'plain' (or NULL, before migrations/0008). Every read here counts search rows only:
// daily_rollups' search_* counters, search_failed, search_skipped (0009) and cited, exposed under the unprefixed
// names (categoryChecks, named, ...), and checks rows with mode = 'search'. A day that had only plain checks reads
// as a day with no checks. The kind is always taken from the stored rows, never from config.
//
// Answers (Phase 12C): since Phase 12B each check asks its engine several times (RUNS_PER_CHECK). Beside the check
// counts, every read adds answer counts: the overview from daily_rollups' *_runs and position counters, the prompt
// grid and the day view from the checks' run columns (worker/lib/runs.js), where a row from before 12B is one answer.
// The other names count the names of every answer (mentions of every run_no), so "in N answers" is what it says.
//
// Google AI Overviews (Phase 12D, engine 'aioverview', for the accounts whose limits_json lists it): two kinds of
// skipped check are counted apart, never as results and never as "Not named": notShown (Google showed no AI Overview,
// daily_rollups.not_shown, migrations/0013) and quota (not checked: the month's Google calls had reached
// GOOGLE_MONTHLY_CALL_LIMIT; counted from the raw checks rows, error = 'quota', so only within raw retention). Both
// are also in `skipped`, which they are part of.
//
// D1 calls: at most 3 per request including the session lookup (every read of a step goes in one db.batch), well
// inside D1 Free's 50 queries per invocation. Rows read are another matter, and are billed: counting is done in
// SQL on the existing indexes, but the raw tables are large. Worst case per load, for a Pro brand holding all
// 300 prompts on 4 engines:
//   - the prompt grid reads every check of the brand in its window, capped at 31 days: 300 x 4 x 31 = 37,200 rows;
//   - the overview's other names read every mention of the brand in the same 31-day cap (up to 20 per category
//     answer, about 8 in practice) plus each mention's check by primary key: about 600,000 rows at 8 per answer,
//     up to about 1.5 million at 20, and since Phase 12B up to RUNS_PER_CHECK (3) times that, one set per answer;
//   - the overview's day and engine counts read daily_rollups over up to 24 months: at most 4 x 731 = 2,924 rows.
// A Starter brand (50 prompts, 3 engines) is about a sixth of that. Fine on Workers Paid (D1 bills rows read per
// million); on D1 Free (5 million rows read a day, shared with the checks) a few Pro loads could use the day's
// allowance, so Paid is required before Pro customers. Dates are UTC days, YYYY-MM-DD. Nothing is written.
import { jsonResponse } from './http.js';
import { canRun, limitsFor, enginesFor, promptWithinLimit, checkedPromptIds, checkDaysFor, checksPaused } from './plans.js';
import { engineById } from './engines/index.js';
import { ENGINE as GOOGLE_ENGINE } from './engines/google.js';
import { dayOf, isDay } from './pipeline.js';
import { OK_RUNS, POSITIVE_RUNS, CITED_RUNS, POSITION_SUM, POSITION_N, avgPosition } from './runs.js';

export const DEFAULT_WINDOW_DAYS = 30;
export const MAX_WINDOW_DAYS = 731; // 24 months: a longer range is cut to the latest 731 days
export const RAW_WINDOW_DAYS = 31; // the prompt grid and the other names read raw rows: at most the latest 31 days
export const TOP_OTHER_NAMES = 15;
export const MAX_ANSWER = 4000;
export const MAX_CITATIONS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
const ID = /^[1-9]\d{0,15}$/;

const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);
const fail = (error, status) => jsonResponse({ error }, status);
const marks = list => list.map(() => '?').join(', ');
const dayMinus = (day, n) => dayOf(Date.parse(`${day}T00:00:00Z`) - n * DAY_MS);

// The engines the account's plan asks, in plan order (Claude first), with the labels customers see.
export function planEngines(env, account) {
  return enginesFor(env, account).map(engineById).filter(Boolean).map(e => ({ id: e.id, label: e.label, shortLabel: e.shortLabel }));
}

// Reads `brand`, `from` and `to` from the query string. Returns { brandId, from, to } (brandId null when not
// given) or { response }: 400 for a malformed value. The window defaults to the 30 days ending today; `to`
// defaults to today, `from` to 29 days before `to`; a window longer than 24 months keeps its latest 731 days.
// The brand's ownership is checked by the caller against the account's own brands (see pickBrand).
export function scope(request, account, now = Date.now()) {
  const q = new URL(request.url).searchParams;
  const brand = q.get('brand');
  if (brand !== null && !ID.test(brand)) return { response: fail('invalid_brand', 400) };
  const to = q.get('to') ?? dayOf(now);
  if (!isDay(to)) return { response: fail('invalid_day', 400) };
  let from = q.get('from') ?? dayMinus(to, DEFAULT_WINDOW_DAYS - 1);
  if (!isDay(from)) return { response: fail('invalid_day', 400) };
  if (from > to) return { response: fail('invalid_range', 400) };
  const earliest = dayMinus(to, MAX_WINDOW_DAYS - 1);
  if (from < earliest) from = earliest;
  return { brandId: brand === null ? null : Number(brand), from, to };
}

// The part of a window that raw-row reads use: its latest RAW_WINDOW_DAYS days. { from, to, clipped }.
export function rawWindow(s) {
  const earliest = dayMinus(s.to, RAW_WINDOW_DAYS - 1);
  return s.from < earliest ? { from: earliest, to: s.to, clipped: true } : { from: s.from, to: s.to, clipped: false };
}

// The brand a request reads: the one named in `brand` if it is one of the account's active brands, otherwise
// 404; with no `brand`, the account's first active brand (null when it has none).
function pickBrand(brands, brandId) {
  if (brandId === null) return { brand: brands[0] || null };
  const brand = brands.find(b => b.id === brandId);
  return brand ? { brand } : { response: fail('not_found', 404) };
}

const BRANDS_SQL = 'SELECT id, name, domain FROM brands WHERE account_id = ? AND active = 1 ORDER BY id';

// --- GET /api/dashboard/overview ---

// The notes of the brand's latest month whose monthly report has been sent: notes the team is still writing for a
// report not yet released stay off the customer's dashboard.
const NOTES_SQL = `SELECT month, kind, position, engine, status, text FROM team_notes
  WHERE brand_id = ? AND month = (SELECT MAX(n.month) FROM team_notes n WHERE n.brand_id = ?
    AND EXISTS (SELECT 1 FROM reports r WHERE r.brand_id = n.brand_id AND r.month = n.month AND r.status = 'sent'))
  ORDER BY kind, position`;

// The overview's `notes`: { month, readability: [text], recommendations: [text], descriptions: [{ engine, status,
// text }] } from one month's team_notes rows, descriptions in plan order and for the plan's engines only; null
// when there is nothing to show.
export function latestNotes(rows, engineIds) {
  if (!rows || !rows.length) return null;
  const of = kind => rows.filter(r => r.kind === kind).sort((a, b) => a.position - b.position);
  const readability = of('readability').map(r => r.text);
  const recommendations = of('recommendation').map(r => r.text);
  const descriptions = of('description').filter(r => engineIds.includes(r.engine))
    .sort((a, b) => engineIds.indexOf(a.engine) - engineIds.indexOf(b.engine))
    .map(r => ({ engine: r.engine, status: r.status, text: r.text }));
  if (!readability.length && !recommendations.length && !descriptions.length) return null;
  return { month: rows[0].month, readability, recommendations, descriptions };
}

// The answer counts of a daily_rollups row (Phase 12C; migrations/0012_runs.sql): the ok web search answers of
// questions about the field and about the brand, those that named or recognised the brand, those that cited its own
// site, and the sum and count of its positions. A day from before 12B was backfilled with one answer per check.
// answers, positiveAnswers and citedAnswers are over both kinds of question.
export function answerCounts(r) {
  const n = v => Number(v) || 0;
  const out = {
    categoryAnswers: n(r.category_runs), namedAnswers: n(r.named_runs),
    brandAnswers: n(r.brand_runs), recognisedAnswers: n(r.recognised_runs),
    citedAnswers: n(r.cited_runs), positionSum: n(r.position_sum), positionN: n(r.position_n),
  };
  return {
    ...out,
    answers: out.categoryAnswers + out.brandAnswers,
    positiveAnswers: out.namedAnswers + out.recognisedAnswers,
  };
}

// The chart's marker day (multiRunFrom): `first`, the brand's true first day with more answers than checks (several answers
// per question, Phase 12B), when the window shows the change: that day is in it and an earlier day of it has answers. A
// window that starts later shows no change, so it has no marker. Else null.
export function multiRunDay(first, daily) {
  if (!first || !(daily || []).some(r => r.day === first)) return null;
  return daily.some(r => r.day < first && r.answers > 0) ? first : null;
}

// D1 calls: the session lookup, one batch for the account's brands, prompts and competitors, and (when it has a
// brand) one batch for that brand's counts, other names, last check, cost-cap skips and the team's latest notes.
// 3 at most.
export async function handleOverview(request, env, ctx, account, deps = {}) {
  const now = deps.now || Date.now();
  const s = scope(request, account, now);
  if (s.response) return s.response;
  const db = env.DB;
  const engines = planEngines(env, account);
  const engineIds = engines.map(e => e.id);
  const names = rawWindow(s);
  try {
    const [brandRows, promptRows, competitorRows] = await db.batch([
      db.prepare(BRANDS_SQL).bind(account.id),
      db.prepare('SELECT p.id, p.brand_id, p.kind, p.text FROM prompts p JOIN brands b ON b.id = p.brand_id WHERE p.account_id = ? AND p.active = 1 AND b.account_id = ? AND b.active = 1 ORDER BY p.id').bind(account.id, account.id),
      db.prepare('SELECT c.brand_id, c.name FROM competitors c JOIN brands b ON b.id = c.brand_id WHERE b.account_id = ? AND b.active = 1 ORDER BY c.id').bind(account.id),
    ]);
    const brands = brandRows.results;
    const picked = pickBrand(brands, s.brandId);
    if (picked.response) return picked.response;
    const brand = picked.brand;

    let daily = [];
    let totals = [];
    let otherNames = [];
    let lastCheckAt = null;
    let costCapped = false;
    let notes = null;
    let multiRunFrom = null;
    if (brand && engineIds.length) {
      const inEngines = marks(engineIds);
      const google = engineIds.includes(GOOGLE_ENGINE);
      const [d, t, m, last, capped, n, multi, quota] = await db.batch([
        // Per day and engine, from daily_rollups (its primary key is brand_id, engine, day): the search counters only.
        // A day with no search check at all (a day from before the switch with only plain checks) has no row here.
        db.prepare(`SELECT day, engine, search_category_checks, search_named, search_brand_checks, search_recognised, cited, search_failed, search_skipped,
            category_runs, named_runs, brand_runs, recognised_runs, cited_runs, position_sum, position_n, not_shown
          FROM daily_rollups
          WHERE brand_id = ? AND engine IN (${inEngines}) AND day >= ? AND day <= ?
            AND search_category_checks + search_brand_checks + search_failed + search_skipped > 0 ORDER BY day`).bind(brand.id, ...engineIds, s.from, s.to),
        // The same, summed per engine over the window.
        db.prepare(`SELECT engine, SUM(search_category_checks) AS search_category_checks, SUM(search_named) AS search_named,
            SUM(search_brand_checks) AS search_brand_checks, SUM(search_recognised) AS search_recognised, SUM(cited) AS cited,
            SUM(search_failed) AS search_failed, SUM(search_skipped) AS search_skipped,
            SUM(category_runs) AS category_runs, SUM(named_runs) AS named_runs, SUM(brand_runs) AS brand_runs, SUM(recognised_runs) AS recognised_runs,
            SUM(cited_runs) AS cited_runs, SUM(position_sum) AS position_sum, SUM(position_n) AS position_n, SUM(not_shown) AS not_shown FROM daily_rollups
          WHERE brand_id = ? AND engine IN (${inEngines}) AND day >= ? AND day <= ? GROUP BY engine`).bind(brand.id, ...engineIds, s.from, s.to),
        // The most frequent other names given by the plan's engines in web search answers, in the latest 31 days of
        // the window: the top TOP_OTHER_NAMES, ranked in SQL. Mentions of plain checks (before the switch) are left out.
        // Every answer's names (Phase 12C): n is the number of answers that gave the name.
        db.prepare(`SELECT m.name AS name, COUNT(*) AS n, MAX(m.tracked) AS tracked
            FROM mentions m JOIN checks c ON c.id = m.check_id
            WHERE m.brand_id = ? AND m.run_date >= ? AND m.run_date <= ? AND c.engine IN (${inEngines}) AND c.mode = 'search'
            GROUP BY m.name ORDER BY n DESC, m.name LIMIT ${TOP_OTHER_NAMES}`).bind(brand.id, names.from, names.to, ...engineIds),
        // When the brand was last checked: the latest web search row of its latest day with one (Phase 12A-2: a day
        // with only plain checks reads as no checks, so it is not the last check either).
        db.prepare(`SELECT MAX(created_at) AS at FROM checks WHERE brand_id = ? AND account_id = ? AND mode = 'search'
          AND run_date = (SELECT MAX(run_date) FROM checks WHERE brand_id = ? AND account_id = ? AND mode = 'search')`).bind(brand.id, account.id, brand.id, account.id),
        // Whether any check in the window was skipped by a cost cap. Only the days daily_rollups shows a skip are read.
        db.prepare(`SELECT EXISTS (SELECT 1 FROM checks WHERE brand_id = ? AND account_id = ? AND status = 'skipped' AND error = 'cost_cap'
            AND run_date IN (SELECT day FROM daily_rollups WHERE brand_id = ? AND engine IN (${inEngines}) AND day >= ? AND day <= ? AND skipped > 0)) AS capped`)
          .bind(brand.id, account.id, brand.id, ...engineIds, s.from, s.to),
        // The team's notes for the latest month with a sent report (migrations/0006_reports.sql), on the (brand_id, month) indexes.
        db.prepare(NOTES_SQL).bind(brand.id, brand.id),
        // The brand's first day with several answers per question, whatever the window: at most its daily_rollups rows.
        db.prepare(`SELECT MIN(day) AS day FROM daily_rollups WHERE brand_id = ? AND engine IN (${inEngines})
            AND category_runs + brand_runs > search_category_checks + search_brand_checks`).bind(brand.id, ...engineIds),
        // Checks not made because the month's Google calls had reached GOOGLE_MONTHLY_CALL_LIMIT (Phase 12D), per day. Only
        // for an account with the Google engine, and only on the days daily_rollups shows a skipped Google check that is
        // not a not_shown one: it reads no checks row otherwise.
        ...(google ? [db.prepare(`SELECT run_date AS day, engine, COUNT(*) AS n FROM checks WHERE brand_id = ? AND account_id = ?
            AND run_date IN (SELECT day FROM daily_rollups WHERE brand_id = ? AND engine = '${GOOGLE_ENGINE}' AND day >= ? AND day <= ? AND search_skipped > not_shown)
            AND engine = '${GOOGLE_ENGINE}' AND mode = 'search' AND status = 'skipped' AND error = 'quota' GROUP BY run_date, engine`)
          .bind(brand.id, account.id, brand.id, s.from, s.to)] : []),
      ]);
      const quotaRows = quota ? quota.results : [];
      const order = id => engineIds.indexOf(id);
      // The search counters under the unprefixed names, then the answer counters (Phase 12C).
      const counts = r => ({
        categoryChecks: r.search_category_checks || 0, named: r.search_named || 0,
        brandChecks: r.search_brand_checks || 0, recognised: r.search_recognised || 0, cited: r.cited || 0,
        failed: r.search_failed || 0, skipped: r.search_skipped || 0,
        ...answerCounts(r),
        // Phase 12D: of the skipped, Google showed no AI Overview (notShown) or the monthly Google limit was reached (quota).
        notShown: r.not_shown || 0,
      });
      const quotaOf = (day, engine) => quotaRows.filter(q => q.engine === engine && (day === null || q.day === day)).reduce((t, q) => t + q.n, 0);
      daily = d.results
        .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : order(a.engine) - order(b.engine)))
        .map(r => ({ day: r.day, engine: r.engine, ...counts(r), quota: quotaOf(r.day, r.engine) }));
      const byEngine = new Map(t.results.map(r => [r.engine, r]));
      totals = engineIds.map(id => ({ engine: id, ...counts(byEngine.get(id) || {}), quota: quotaOf(null, id) }));
      multiRunFrom = multiRunDay(multi.results[0] && multi.results[0].day, daily);
      otherNames = m.results.map(r => ({ name: r.name, count: r.n, tracked: r.tracked === 1 }));
      const at = last.results[0] && last.results[0].at;
      lastCheckAt = at == null ? null : new Date(at).toISOString();
      costCapped = !!(capped.results[0] && capped.results[0].capped);
      notes = latestNotes(n.results, engineIds);
    }

    const limits = limitsFor(account);
    const prompts = promptRows.results;
    // Phase 12A: each question's `checked`, false beyond the plan's question limit (paused), by the fan-out's rule.
    // promptRows holds every active question of the account's active brands, so this needs no D1 call.
    const checked = checkedPromptIds(limits ? limits.prompts : 0, prompts.map(p => ({ id: p.id, brandId: p.brand_id })));
    return jsonResponse({
      account: { email: account.email, tier: account.tier, status: account.status },
      setup: account.setup_at != null,
      readOnly: !canRun(account.status),
      // The owner has paused this account's checks (limits_json.paused, 2026-12-07): the dashboard shows a banner. From
      // the session's account row, so no D1 call.
      checksPaused: checksPaused(account),
      costCapped,
      lastCheckAt,
      window: { from: s.from, to: s.to },
      namesWindow: names,
      brand: brand ? brand.id : null,
      engines,
      // Phase 12A-3: the UTC weekdays the account's plan is checked on (0 Sunday; Starter [1, 3, 5]), or null when it
      // is checked every day. From config, for wording and the chart's axis only: every count above comes from stored rows.
      checkDays: checkDaysFor(env, account.tier),
      limits: {
        promptsUsed: prompts.length,
        promptsAllowed: limits ? limits.prompts : 0,
        brandsUsed: brands.length,
        brandsAllowed: limits ? limits.brands : 0,
      },
      brands: brands.map(b => ({
        id: b.id,
        name: b.name,
        domain: b.domain,
        prompts: prompts.filter(p => p.brand_id === b.id).map(p => ({ id: p.id, kind: p.kind, text: p.text, checked: checked.has(p.id) })),
        competitors: competitorRows.results.filter(c => c.brand_id === b.id).map(c => c.name),
      })),
      daily,
      totals,
      // Phase 12C: the day the brand's questions began to get several answers, when the window shows that change, or null.
      multiRunFrom,
      otherNames,
      notes,
    }, 200);
  } catch (e) {
    console.error('dashboard_overview_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// --- GET /api/dashboard/prompts ---

// Without `prompt`: one row per prompt of the brand and engine of the plan, for the window, counted in SQL from
// `checks` (on its brand_id, run_date index). The prompts are the brand's active ones, then (Phase 11A) the ones
// switched off (removed by the customer or the owner) that have checks in the raw window, each with `active`; their
// rows come from the same grouped count, which is not filtered by `active`. D1 calls: the session lookup, the
// account's brands, one batch for the brand's prompts and the counts. 3 at most. Each row's counts { checked,
// positive, cited, failed, skipped, latest } are of web search checks only (mode = 'search'). Each of `prompts`
// has `checked` (Phase 12A): false for an active question beyond the account-wide question limit (paused), counted
// brand by brand then by id as the daily fan-out counts them (plans.js), and for a removed one.
// Phase 12C: each row also has `answers` (the ok answers in the window), `positiveAnswers` (those that named or
// recognised the brand), `citedAnswers` (those that cited the brand's own site; `cited` is the days with one) and `positionAvg` (the brand's average position over the answers that named it, one decimal,
// or null), and `latest` adds that day's `answers`, `positiveAnswers` and `positionAvg`. A row from before 12B is one
// answer (worker/lib/runs.js).
// With `prompt=<id>&day=<YYYY-MM-DD>`: that day's answers and other names, one entry per engine of the plan, each
// with its `mode` ('search', or null for no web search row that day) and `citations`. Only mode = 'search' rows are
// read: a day that had only a plain check (before the switch) reads as no check that day. The prompt may
// be a removed one (inactive) of an active brand of the account, so its past answers stay readable.
// Phase 12C: each entry's fields are answer 1's, as before, and `runs` lists every answer of the check:
// [{ run, status, error, answer, named, recognised, position, citations, otherNames }], answer 1 from `checks`, answers
// 2..N from `check_runs`, each with the names that answer gave (mentions grouped by COALESCE(run_no, 1)); [] when the
// engine has no web search row that day.
// Phase 12F: each entry and each run also has `citedSources`, the sources that answer actually cited (`cited_json`,
// migrations/0013_google.sql), or null when the answer was stored before they were recorded (or did not come back);
// `citations` stays every source returned with it. The page shows the cited ones, and the returned ones, labelled
// so, only when `citedSources` is null.
// D1 calls: the session lookup and one batch. 2.
export async function handlePrompts(request, env, ctx, account, deps = {}) {
  const now = deps.now || Date.now();
  const q = new URL(request.url).searchParams;
  if (q.has('prompt') || q.has('day')) return promptDay(request, env, account, q);
  const s = scope(request, account, now);
  if (s.response) return s.response;
  const db = env.DB;
  const engines = planEngines(env, account);
  const engineIds = engines.map(e => e.id);
  try {
    const brands = (await db.prepare(BRANDS_SQL).bind(account.id).all()).results;
    const picked = pickBrand(brands, s.brandId);
    if (picked.response) return picked.response;
    const brand = picked.brand;
    const w = rawWindow(s);
    const base = { window: w, brand: brand ? brand.id : null, engines };
    if (!brand) return jsonResponse({ ...base, prompts: [], rows: [] }, 200);

    // latest: the latest day with an ok search answer and its result, as 'YYYY-MM-DD' plus '1' or '0', so one MAX
    // finds both, then (Phase 12C) '|'-separated that day's ok answers, positive answers and position sum and count.
    // One row per prompt, engine and day (checks' unique key), so the day decides the MAX. Every count is of
    // mode = 'search' rows.
    const inEngines = engineIds.length ? marks(engineIds) : "''";
    const [p, c, ahead] = await db.batch([
      // The active prompts, then the removed ones with a check in the raw window (on checks' (prompt_id, engine,
      // run_date) unique index).
      db.prepare(`SELECT p.id, p.kind, p.text, p.active FROM prompts p WHERE p.brand_id = ? AND p.account_id = ?
          AND (p.active = 1 OR EXISTS (SELECT 1 FROM checks c WHERE c.prompt_id = p.id AND c.engine IN (${inEngines}) AND c.run_date >= ? AND c.run_date <= ? AND c.mode = 'search'))
        ORDER BY p.active DESC, p.id`).bind(brand.id, account.id, ...engineIds, w.from, w.to),
      db.prepare(`SELECT prompt_id, engine,
          SUM(status = 'ok') AS checked,
          SUM(status = 'ok' AND COALESCE(named, recognised, 0) = 1) AS positive,
          SUM(${CITED_RUNS} > 0) AS cited,
          SUM(${CITED_RUNS}) AS cited_answers,
          SUM(status = 'failed') AS failed,
          SUM(status = 'skipped') AS skipped,
          SUM(status = 'skipped' AND error = 'no_search_used') AS skipped_no_search_used,
          SUM(status = 'skipped' AND error = 'no_search') AS skipped_no_search,
          SUM(status = 'skipped' AND error = 'not_shown') AS skipped_not_shown,
          SUM(status = 'skipped' AND error = 'quota') AS skipped_quota,
          MAX(CASE WHEN status = 'ok' THEN run_date || COALESCE(named, recognised, 0)
            || '|' || ${OK_RUNS} || '|' || ${POSITIVE_RUNS} || '|' || ${POSITION_SUM} || '|' || ${POSITION_N} END) AS latest,
          SUM(${OK_RUNS}) AS answers,
          SUM(${POSITIVE_RUNS}) AS positive_answers,
          SUM(${POSITION_SUM}) AS position_sum,
          SUM(${POSITION_N}) AS position_n
        FROM checks WHERE brand_id = ? AND account_id = ? AND run_date >= ? AND run_date <= ?
          AND engine IN (${inEngines}) AND mode = 'search'
        GROUP BY prompt_id, engine`).bind(brand.id, account.id, w.from, w.to, ...engineIds),
      // The account's active questions of earlier active brands, which come ahead of this brand's against the
      // account-wide limit (the fan-out's rule, plans.js promptWithinLimit). Same batch, so no extra D1 call.
      db.prepare(`SELECT COUNT(*) AS n FROM prompts q JOIN brands qb ON qb.id = q.brand_id
        WHERE q.account_id = ? AND qb.account_id = ? AND q.active = 1 AND qb.active = 1 AND q.brand_id < ?`).bind(account.id, account.id, brand.id),
    ]);
    // checked: false on an active question beyond the plan's question limit (paused: not checked until the account
    // is back within it), and on a removed one; true otherwise.
    const allowed = (limitsFor(account) || { prompts: 0 }).prompts;
    const before = (ahead.results[0] && ahead.results[0].n) || 0;
    const activeIds = p.results.filter(x => x.active === 1).map(x => x.id);
    const checked = new Set(activeIds.filter((_, i) => promptWithinLimit(allowed, before, i)));
    const counted = new Map(c.results.map(r => [`${r.prompt_id}:${r.engine}`, r]));
    const rows = [];
    for (const prompt of p.results) {
      for (const engine of engineIds) {
        const r = counted.get(`${prompt.id}:${engine}`);
        rows.push({
          promptId: prompt.id,
          engine,
          checked: r ? r.checked || 0 : 0,
          positive: r ? r.positive || 0 : 0,
          cited: r ? r.cited || 0 : 0,
          failed: r ? r.failed || 0 : 0,
          skipped: r ? r.skipped || 0 : 0,
          // Of the skipped: answered without searching (no_search_used) and engine cannot search (no_search).
          skippedNoSearchUsed: r ? r.skipped_no_search_used || 0 : 0,
          skippedNoSearch: r ? r.skipped_no_search || 0 : 0,
          // Phase 12D (Google AI Overviews): no AI Overview shown, and not checked at the monthly Google limit.
          skippedNotShown: r ? r.skipped_not_shown || 0 : 0,
          skippedQuota: r ? r.skipped_quota || 0 : 0,
          latest: latestOf(r && r.latest),
          answers: r ? r.answers || 0 : 0,
          positiveAnswers: r ? r.positive_answers || 0 : 0,
          citedAnswers: r ? r.cited_answers || 0 : 0,
          positionAvg: r ? avgPosition(r.position_sum, r.position_n) : null,
        });
      }
    }
    return jsonResponse({ ...base, prompts: p.results.map(x => ({ id: x.id, kind: x.kind, text: x.text, active: x.active === 1, checked: checked.has(x.id) })), rows }, 200);
  } catch (e) {
    console.error('dashboard_prompts_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// The `latest` value of the grouped count: { day, positive, answers, positiveAnswers, positionAvg }, or null.
export function latestOf(v) {
  if (!v) return null;
  const [flag, ok, positive, sum, n] = String(v).slice(10).split('|');
  return { day: v.slice(0, 10), positive: flag === '1', answers: Number(ok) || 0, positiveAnswers: Number(positive) || 0, positionAvg: avgPosition(sum, n) };
}

// A stored citations_json as [{ url, domain, title }] of strings, at most MAX_CITATIONS; [] for anything else.
// The values come from model output: the page shows them as text only, never as links.
export function citationsOf(json) {
  let list;
  try { list = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(list)) return [];
  const str = v => (typeof v === 'string' ? v : '');
  return list.filter(c => c && typeof c === 'object').slice(0, MAX_CITATIONS)
    .map(c => ({ url: str(c.url), domain: str(c.domain), title: str(c.title) }));
}

// One prompt's answers on one day. 400 when `prompt` or `day` is missing or malformed; 404 when the prompt is not
// the account's. Answers are plain strings of at most 4,000 characters (the page shows them with textContent).
async function promptDay(request, env, account, q) {
  const prompt = q.get('prompt');
  const day = q.get('day');
  if (prompt === null || !ID.test(prompt)) return fail('invalid_prompt', 400);
  if (day === null || !isDay(day)) return fail('invalid_day', 400);
  const promptId = Number(prompt);
  const db = env.DB;
  const engines = planEngines(env, account);
  try {
    const ofDay = "SELECT id FROM checks WHERE prompt_id = ? AND run_date = ? AND account_id = ? AND mode = 'search'";
    const [p, c, m, extra] = await db.batch([
      db.prepare('SELECT p.id, p.brand_id, p.kind, p.text FROM prompts p JOIN brands b ON b.id = p.brand_id WHERE p.id = ? AND p.account_id = ? AND b.account_id = ? AND b.active = 1')
        .bind(promptId, account.id, account.id),
      db.prepare("SELECT id, engine, status, error, answer, named, recognised, position, model, mode, citations_json, cited_json FROM checks WHERE prompt_id = ? AND run_date = ? AND account_id = ? AND mode = 'search'")
        .bind(promptId, day, account.id),
      // Every answer's names (Phase 12C), with the answer that gave each: NULL run_no is an older row, answer 1.
      db.prepare(`SELECT m.check_id, COALESCE(m.run_no, 1) AS run_no, m.name, m.tracked FROM mentions m WHERE m.check_id IN (${ofDay}) ORDER BY m.id`)
        .bind(promptId, day, account.id),
      // Answers 2..N of the day's checks (Phase 12B's check_runs), in order.
      db.prepare(`SELECT check_id, run_no, status, error, answer, named, recognised, position, citations_json, cited_json FROM check_runs WHERE check_id IN (${ofDay}) ORDER BY check_id, run_no`)
        .bind(promptId, day, account.id),
    ]);
    const row = p.results[0];
    if (!row) return fail('not_found', 404);
    const brandId = q.get('brand');
    if (brandId !== null && (!ID.test(brandId) || Number(brandId) !== row.brand_id)) return fail('not_found', 404);
    const byEngine = new Map(c.results.map(r => [r.engine, r]));
    const namesOf = (checkId, run) => m.results.filter(x => x.check_id === checkId && x.run_no === run).map(x => ({ name: x.name, tracked: x.tracked === 1 }));
    const runOf = (checkId, run, r) => ({
      run,
      status: r.status,
      error: r.error ?? null,
      answer: typeof r.answer === 'string' ? r.answer.slice(0, MAX_ANSWER) : null,
      named: r.named == null ? null : r.named === 1,
      recognised: r.recognised == null ? null : r.recognised === 1,
      position: r.position ?? null,
      citations: r.citations_json == null ? [] : citationsOf(r.citations_json),
      citedSources: r.cited_json == null ? null : citationsOf(r.cited_json),
      otherNames: namesOf(checkId, run),
    });
    const answers = engines.map(e => {
      const r = byEngine.get(e.id);
      if (!r) return { engine: e.id, status: null, error: null, answer: null, named: null, recognised: null, model: null, mode: null, citations: [], citedSources: null, otherNames: [], runs: [] };
      return {
        engine: e.id,
        status: r.status,
        error: r.error ?? null,
        answer: typeof r.answer === 'string' ? r.answer.slice(0, MAX_ANSWER) : null,
        named: r.named == null ? null : r.named === 1,
        recognised: r.recognised == null ? null : r.recognised === 1,
        model: r.model ?? null,
        mode: 'search',
        citations: r.citations_json == null ? [] : citationsOf(r.citations_json),
        citedSources: r.cited_json == null ? null : citationsOf(r.cited_json),
        otherNames: namesOf(r.id, 1),
        runs: [runOf(r.id, 1, r), ...extra.results.filter(x => x.check_id === r.id).map(x => runOf(r.id, x.run_no, x))],
      };
    });
    return jsonResponse({ prompt: { id: row.id, brand: row.brand_id, kind: row.kind, text: row.text }, day, engines, answers }, 200);
  } catch (e) {
    console.error('dashboard_prompt_day_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// --- GET /api/dashboard/reports ---

export const REPORTS_MAX = 240; // 10 brands x 24 months, the longest the reports are kept

// Without `id`: the monthly reports emailed to this account, newest month first, without their text:
// { reports: [{ id, month, brand: { id, name }, sentAt }] }, at most REPORTS_MAX. Only reports whose status is
// `sent`: drafts, reports being sent and failed ones never show.
// With `id=<id>`: that report's text as emailed, { id, month, brand, sentAt, text }; 404 when it is not one of
// this account's sent reports (as when it does not exist), 400 invalid_id when malformed.
// D1 calls: the session lookup and one query, on reports (account_id, status) or the primary key.
export async function handleReports(request, env, ctx, account) {
  const q = new URL(request.url).searchParams;
  const id = q.get('id');
  if (id !== null && !ID.test(id)) return fail('invalid_id', 400);
  const meta = r => ({ id: r.id, month: r.month, brand: { id: r.brand_id, name: r.name }, sentAt: r.sent_at == null ? null : new Date(r.sent_at).toISOString() });
  try {
    if (id !== null) {
      const r = await env.DB.prepare(`SELECT r.id, r.month, r.brand_id, b.name, r.sent_at, r.text FROM reports r JOIN brands b ON b.id = r.brand_id
        WHERE r.id = ? AND r.account_id = ? AND b.account_id = ? AND r.status = 'sent'`).bind(Number(id), account.id, account.id).first();
      if (!r) return fail('not_found', 404);
      return jsonResponse({ ...meta(r), text: typeof r.text === 'string' ? r.text : '' }, 200);
    }
    const rows = (await env.DB.prepare(`SELECT r.id, r.month, r.brand_id, b.name, r.sent_at FROM reports r
        JOIN brands b ON b.id = r.brand_id
      WHERE r.account_id = ? AND b.account_id = ? AND r.status = 'sent'
      ORDER BY r.month DESC, r.sent_at DESC, r.id DESC LIMIT ${REPORTS_MAX}`).bind(account.id, account.id).all()).results;
    return jsonResponse({ reports: rows.map(meta) }, 200);
  } catch (e) {
    console.error('dashboard_reports_failed', errorCode(e));
    return fail('server_error', 500);
  }
}
