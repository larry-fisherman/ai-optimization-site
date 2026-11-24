// The customer dashboard's read API: GET /api/dashboard/overview, GET /api/dashboard/prompts and
// GET /api/dashboard/reports. All are `auth: true` routes: the router resolves the session (one D1 call) and passes the signed-in account, and every
// query here is scoped by that account's id. No endpoint takes an account id from the client: a `brand` or
// `prompt` id that is not the account's answers 404, exactly as one that does not exist.
//
// Web search days (Phase 7b): checks.mode is 'search' on the SEARCH_DAYS weekdays and 'plain' on the others (NULL
// on rows from before migrations/0008, which were all plain). The all-mode counts stay as they were; the search
// share rides beside them (daily_rollups' search_*, search_failed, search_skipped (0009) and cited; the grid's
// `search`), and the plain share is the rest. Customers see the two kinds apart, never added together, as "With
// live web search" and "From built-in knowledge"; the other names come per kind (`otherNames.search`, `.plain`).
//
// D1 calls: at most 3 per request including the session lookup (every read of a step goes in one db.batch), well
// inside D1 Free's 50 queries per invocation. Rows read are another matter, and are billed: counting is done in
// SQL on the existing indexes, but the raw tables are large. Worst case per load, for a Pro brand holding all
// 300 prompts on 4 engines:
//   - the prompt grid reads every check of the brand in its window, capped at 31 days: 300 x 4 x 31 = 37,200 rows;
//   - the overview's other names read every mention of the brand in the same 31-day cap (up to 20 per category
//     check, about 8 in practice) plus each mention's check by primary key: about 600,000 rows at 8 per check,
//     up to about 1.5 million at 20;
//   - the overview's day and engine counts read daily_rollups over up to 24 months: at most 4 x 731 = 2,924 rows.
// A Starter brand (50 prompts, 3 engines) is about a sixth of that. Fine on Workers Paid (D1 bills rows read per
// million); on D1 Free (5 million rows read a day, shared with the checks) a few Pro loads could use the day's
// allowance, so Paid is required before Pro customers. Dates are UTC days, YYYY-MM-DD. Nothing is written.
import { jsonResponse } from './http.js';
import { canRun, limitsFor, enginesFor, searchDaysFor, promptWithinLimit, checkedPromptIds } from './plans.js';
import { engineById } from './engines/index.js';
import { dayOf, isDay } from './pipeline.js';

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
    let otherNames = { search: [], plain: [] };
    let lastCheckAt = null;
    let costCapped = false;
    let notes = null;
    if (brand && engineIds.length) {
      const inEngines = marks(engineIds);
      const [d, t, m, last, capped, n] = await db.batch([
        // Per day and engine, from daily_rollups (its primary key is brand_id, engine, day).
        db.prepare(`SELECT day, engine, category_checks, named, brand_checks, recognised, failed, skipped,
            search_category_checks, search_named, search_brand_checks, search_recognised, cited, search_failed, search_skipped FROM daily_rollups
          WHERE brand_id = ? AND engine IN (${inEngines}) AND day >= ? AND day <= ? ORDER BY day`).bind(brand.id, ...engineIds, s.from, s.to),
        // The same, summed per engine over the window.
        db.prepare(`SELECT engine, SUM(category_checks) AS category_checks, SUM(named) AS named, SUM(brand_checks) AS brand_checks,
            SUM(recognised) AS recognised, SUM(failed) AS failed, SUM(skipped) AS skipped,
            SUM(search_category_checks) AS search_category_checks, SUM(search_named) AS search_named,
            SUM(search_brand_checks) AS search_brand_checks, SUM(search_recognised) AS search_recognised, SUM(cited) AS cited,
            SUM(search_failed) AS search_failed, SUM(search_skipped) AS search_skipped FROM daily_rollups
          WHERE brand_id = ? AND engine IN (${inEngines}) AND day >= ? AND day <= ? GROUP BY engine`).bind(brand.id, ...engineIds, s.from, s.to),
        // The most frequent other names given by the plan's engines, in the latest 31 days of the window, for each
        // kind of answer apart: the top TOP_OTHER_NAMES of each mode, ranked in one query. A mention takes its mode from
        // its check; a check with no mode (from before migrations/0008) counts as plain.
        db.prepare(`SELECT mode, name, n, tracked FROM (
            SELECT CASE WHEN c.mode = 'search' THEN 'search' ELSE 'plain' END AS mode, m.name AS name, COUNT(*) AS n, MAX(m.tracked) AS tracked,
              ROW_NUMBER() OVER (PARTITION BY CASE WHEN c.mode = 'search' THEN 'search' ELSE 'plain' END ORDER BY COUNT(*) DESC, m.name) AS rank
            FROM mentions m JOIN checks c ON c.id = m.check_id
            WHERE m.brand_id = ? AND m.run_date >= ? AND m.run_date <= ? AND c.engine IN (${inEngines})
            GROUP BY 1, m.name)
          WHERE rank <= ${TOP_OTHER_NAMES} ORDER BY mode, rank`).bind(brand.id, names.from, names.to, ...engineIds),
        // When the brand was last checked: the latest row of its latest day.
        db.prepare(`SELECT MAX(created_at) AS at FROM checks WHERE brand_id = ? AND account_id = ?
          AND run_date = (SELECT MAX(run_date) FROM checks WHERE brand_id = ? AND account_id = ?)`).bind(brand.id, account.id, brand.id, account.id),
        // Whether any check in the window was skipped by a cost cap. Only the days daily_rollups shows a skip are read.
        db.prepare(`SELECT EXISTS (SELECT 1 FROM checks WHERE brand_id = ? AND account_id = ? AND status = 'skipped' AND error = 'cost_cap'
            AND run_date IN (SELECT day FROM daily_rollups WHERE brand_id = ? AND engine IN (${inEngines}) AND day >= ? AND day <= ? AND skipped > 0)) AS capped`)
          .bind(brand.id, account.id, brand.id, ...engineIds, s.from, s.to),
        // The team's notes for the latest month with a sent report (migrations/0006_reports.sql), on the (brand_id, month) indexes.
        db.prepare(NOTES_SQL).bind(brand.id, brand.id),
      ]);
      const order = id => engineIds.indexOf(id);
      const counts = r => ({
        categoryChecks: r.category_checks, named: r.named, brandChecks: r.brand_checks,
        recognised: r.recognised, failed: r.failed, skipped: r.skipped,
        searchCategoryChecks: r.search_category_checks || 0, searchNamed: r.search_named || 0,
        searchBrandChecks: r.search_brand_checks || 0, searchRecognised: r.search_recognised || 0, cited: r.cited || 0,
        searchFailed: r.search_failed || 0, searchSkipped: r.search_skipped || 0,
      });
      daily = d.results
        .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : order(a.engine) - order(b.engine)))
        .map(r => ({ day: r.day, engine: r.engine, ...counts(r) }));
      const byEngine = new Map(t.results.map(r => [r.engine, r]));
      const zero = { category_checks: 0, named: 0, brand_checks: 0, recognised: 0, failed: 0, skipped: 0,
        search_category_checks: 0, search_named: 0, search_brand_checks: 0, search_recognised: 0, cited: 0, search_failed: 0, search_skipped: 0 };
      totals = engineIds.map(id => ({ engine: id, ...counts(byEngine.get(id) || zero) }));
      const named = mode => m.results.filter(r => r.mode === mode).map(r => ({ name: r.name, count: r.n, tracked: r.tracked === 1 }));
      otherNames = { search: named('search'), plain: named('plain') };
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
      costCapped,
      lastCheckAt,
      window: { from: s.from, to: s.to },
      namesWindow: names,
      brand: brand ? brand.id : null,
      engines,
      // The UTC weekdays this account's checks use live web search, as getUTCDay() numbers (0 Sunday to 6 Saturday):
      // SEARCH_DAYS_GROWTH for Growth, SEARCH_DAYS_PRO for Pro and Enterprise, SEARCH_DAYS for Starter (searchDaysFor).
      searchDays: searchDaysFor(env, account.tier),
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
// account's brands, one batch for the brand's prompts and the counts. 3 at most. Each row has the all-mode counts and, beside them,
// `search` { checked, positive, cited, failed, skipped, latest } and `plain` { checked, positive, failed, skipped,
// latest }. The page shows only the two kinds apart; the all-mode counts stay for other readers. Each of `prompts`
// has `checked` (Phase 12A): false for an active question beyond the account-wide question limit (paused), counted
// brand by brand then by id as the daily fan-out counts them (plans.js), and for a removed one.
// With `prompt=<id>&day=<YYYY-MM-DD>`: that day's answers and other names, one entry per engine of the plan, each
// with its `mode` ('search', 'plain', or null for a row from before 0008 or no row) and `citations`. The prompt may
// be a removed one (inactive) of an active brand of the account, so its past answers stay readable.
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

    // latest: the latest day with an ok answer and its result, as 'YYYY-MM-DD' plus '1' or '0', so one MAX finds both.
    // The same per mode: search (mode 'search') and plain (mode 'plain', or NULL on rows from before 0008).
    const inEngines = engineIds.length ? marks(engineIds) : "''";
    const [p, c, ahead] = await db.batch([
      // The active prompts, then the removed ones with a check in the raw window (on checks' (prompt_id, engine,
      // run_date) unique index).
      db.prepare(`SELECT p.id, p.kind, p.text, p.active FROM prompts p WHERE p.brand_id = ? AND p.account_id = ?
          AND (p.active = 1 OR EXISTS (SELECT 1 FROM checks c WHERE c.prompt_id = p.id AND c.engine IN (${inEngines}) AND c.run_date >= ? AND c.run_date <= ?))
        ORDER BY p.active DESC, p.id`).bind(brand.id, account.id, ...engineIds, w.from, w.to),
      db.prepare(`SELECT prompt_id, engine,
          SUM(status = 'ok') AS checked,
          SUM(status = 'ok' AND COALESCE(named, recognised, 0) = 1) AS positive,
          SUM(status = 'failed') AS failed,
          SUM(status = 'skipped') AS skipped,
          MAX(CASE WHEN status = 'ok' THEN run_date || COALESCE(named, recognised, 0) END) AS latest,
          SUM(status = 'ok' AND mode = 'search') AS s_checked,
          SUM(status = 'ok' AND mode = 'search' AND COALESCE(named, recognised, 0) = 1) AS s_positive,
          SUM(status = 'ok' AND mode = 'search' AND cited = 1) AS s_cited,
          MAX(CASE WHEN status = 'ok' AND mode = 'search' THEN run_date || COALESCE(named, recognised, 0) END) AS s_latest,
          SUM(status = 'failed' AND mode = 'search') AS s_failed,
          SUM(status = 'skipped' AND mode = 'search') AS s_skipped,
          SUM(status = 'ok' AND COALESCE(mode, 'plain') = 'plain') AS p_checked,
          SUM(status = 'failed' AND COALESCE(mode, 'plain') = 'plain') AS p_failed,
          SUM(status = 'skipped' AND COALESCE(mode, 'plain') = 'plain') AS p_skipped,
          SUM(status = 'ok' AND COALESCE(mode, 'plain') = 'plain' AND COALESCE(named, recognised, 0) = 1) AS p_positive,
          MAX(CASE WHEN status = 'ok' AND COALESCE(mode, 'plain') = 'plain' THEN run_date || COALESCE(named, recognised, 0) END) AS p_latest
        FROM checks WHERE brand_id = ? AND account_id = ? AND run_date >= ? AND run_date <= ?
          AND engine IN (${inEngines})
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
          checked: r ? r.checked : 0,
          positive: r ? r.positive : 0,
          failed: r ? r.failed : 0,
          skipped: r ? r.skipped : 0,
          latest: latestOf(r && r.latest),
          search: { checked: r ? r.s_checked || 0 : 0, positive: r ? r.s_positive || 0 : 0, cited: r ? r.s_cited || 0 : 0,
            failed: r ? r.s_failed || 0 : 0, skipped: r ? r.s_skipped || 0 : 0, latest: latestOf(r && r.s_latest) },
          plain: { checked: r ? r.p_checked || 0 : 0, positive: r ? r.p_positive || 0 : 0,
            failed: r ? r.p_failed || 0 : 0, skipped: r ? r.p_skipped || 0 : 0, latest: latestOf(r && r.p_latest) },
        });
      }
    }
    return jsonResponse({ ...base, prompts: p.results.map(x => ({ id: x.id, kind: x.kind, text: x.text, active: x.active === 1, checked: checked.has(x.id) })), rows }, 200);
  } catch (e) {
    console.error('dashboard_prompts_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

const latestOf = v => (v ? { day: v.slice(0, 10), positive: v.slice(10) === '1' } : null);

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
    const [p, c, m] = await db.batch([
      db.prepare('SELECT p.id, p.brand_id, p.kind, p.text FROM prompts p JOIN brands b ON b.id = p.brand_id WHERE p.id = ? AND p.account_id = ? AND b.account_id = ? AND b.active = 1')
        .bind(promptId, account.id, account.id),
      db.prepare('SELECT id, engine, status, error, answer, named, recognised, model, mode, citations_json FROM checks WHERE prompt_id = ? AND run_date = ? AND account_id = ?')
        .bind(promptId, day, account.id),
      db.prepare('SELECT m.check_id, m.name, m.tracked FROM mentions m WHERE m.check_id IN (SELECT id FROM checks WHERE prompt_id = ? AND run_date = ? AND account_id = ?) ORDER BY m.id')
        .bind(promptId, day, account.id),
    ]);
    const row = p.results[0];
    if (!row) return fail('not_found', 404);
    const brandId = q.get('brand');
    if (brandId !== null && (!ID.test(brandId) || Number(brandId) !== row.brand_id)) return fail('not_found', 404);
    const byEngine = new Map(c.results.map(r => [r.engine, r]));
    const answers = engines.map(e => {
      const r = byEngine.get(e.id);
      if (!r) return { engine: e.id, status: null, error: null, answer: null, named: null, recognised: null, model: null, mode: null, citations: [], otherNames: [] };
      return {
        engine: e.id,
        status: r.status,
        error: r.error ?? null,
        answer: typeof r.answer === 'string' ? r.answer.slice(0, MAX_ANSWER) : null,
        named: r.named == null ? null : r.named === 1,
        recognised: r.recognised == null ? null : r.recognised === 1,
        model: r.model ?? null,
        mode: r.mode === 'search' || r.mode === 'plain' ? r.mode : null,
        citations: r.citations_json == null ? [] : citationsOf(r.citations_json),
        otherNames: m.results.filter(x => x.check_id === r.id).map(x => ({ name: x.name, tracked: x.tracked === 1 })),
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
