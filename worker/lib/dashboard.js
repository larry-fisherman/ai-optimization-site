// The customer dashboard's read API: GET /api/dashboard/overview and GET /api/dashboard/prompts. Both are
// `auth: true` routes: the router resolves the session (one D1 call) and passes the signed-in account, and every
// query here is scoped by that account's id. No endpoint takes an account id from the client: a `brand` or
// `prompt` id that is not the account's answers 404, exactly as one that does not exist.
//
// Built for D1 Free (50 queries per invocation, rows read billed): counting is done in SQL on the existing
// indexes, and each request makes at most 3 D1 calls including the session lookup (every read of a step goes
// in one db.batch). Dates are UTC days, YYYY-MM-DD. Nothing is written.
import { jsonResponse } from './http.js';
import { canRun, limitsFor, enginesFor } from './plans.js';
import { engineById } from './engines/index.js';
import { dayOf, isDay } from './pipeline.js';

export const DEFAULT_WINDOW_DAYS = 30;
export const MAX_WINDOW_DAYS = 731; // 24 months: a longer range is cut to the latest 731 days
export const TOP_OTHER_NAMES = 15;
export const MAX_ANSWER = 4000;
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

// The brand a request reads: the one named in `brand` if it is one of the account's active brands, otherwise
// 404; with no `brand`, the account's first active brand (null when it has none).
function pickBrand(brands, brandId) {
  if (brandId === null) return { brand: brands[0] || null };
  const brand = brands.find(b => b.id === brandId);
  return brand ? { brand } : { response: fail('not_found', 404) };
}

const BRANDS_SQL = 'SELECT id, name, domain FROM brands WHERE account_id = ? AND active = 1 ORDER BY id';

// --- GET /api/dashboard/overview ---

// D1 calls: the session lookup, one batch for the account's brands, prompts and competitors, and (when it has a
// brand) one batch for that brand's counts, other names, last check and cost-cap skips. 3 at most.
export async function handleOverview(request, env, ctx, account, deps = {}) {
  const now = deps.now || Date.now();
  const s = scope(request, account, now);
  if (s.response) return s.response;
  const db = env.DB;
  const engines = planEngines(env, account);
  const engineIds = engines.map(e => e.id);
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
    if (brand && engineIds.length) {
      const inEngines = marks(engineIds);
      const [d, t, m, last, capped] = await db.batch([
        // Per day and engine, from daily_rollups (its primary key is brand_id, engine, day).
        db.prepare(`SELECT day, engine, category_checks, named, brand_checks, recognised, failed, skipped FROM daily_rollups
          WHERE brand_id = ? AND engine IN (${inEngines}) AND day >= ? AND day <= ? ORDER BY day`).bind(brand.id, ...engineIds, s.from, s.to),
        // The same, summed per engine over the window.
        db.prepare(`SELECT engine, SUM(category_checks) AS category_checks, SUM(named) AS named, SUM(brand_checks) AS brand_checks,
            SUM(recognised) AS recognised, SUM(failed) AS failed, SUM(skipped) AS skipped FROM daily_rollups
          WHERE brand_id = ? AND engine IN (${inEngines}) AND day >= ? AND day <= ? GROUP BY engine`).bind(brand.id, ...engineIds, s.from, s.to),
        // The most frequent other names in the window (raw answers are kept for RAW_RETENTION_DAYS only).
        db.prepare(`SELECT name, COUNT(*) AS n, MAX(tracked) AS tracked FROM mentions WHERE brand_id = ? AND run_date >= ? AND run_date <= ?
          GROUP BY name ORDER BY n DESC, name LIMIT ${TOP_OTHER_NAMES}`).bind(brand.id, s.from, s.to),
        // When the brand was last checked: the latest row of its latest day.
        db.prepare(`SELECT MAX(created_at) AS at FROM checks WHERE brand_id = ? AND account_id = ?
          AND run_date = (SELECT MAX(run_date) FROM checks WHERE brand_id = ? AND account_id = ?)`).bind(brand.id, account.id, brand.id, account.id),
        // Whether any check in the window was skipped by a cost cap. Only the days daily_rollups shows a skip are read.
        db.prepare(`SELECT EXISTS (SELECT 1 FROM checks WHERE brand_id = ? AND account_id = ? AND status = 'skipped' AND error = 'cost_cap'
            AND run_date IN (SELECT day FROM daily_rollups WHERE brand_id = ? AND engine IN (${inEngines}) AND day >= ? AND day <= ? AND skipped > 0)) AS capped`)
          .bind(brand.id, account.id, brand.id, ...engineIds, s.from, s.to),
      ]);
      const order = id => engineIds.indexOf(id);
      const counts = r => ({
        categoryChecks: r.category_checks, named: r.named, brandChecks: r.brand_checks,
        recognised: r.recognised, failed: r.failed, skipped: r.skipped,
      });
      daily = d.results
        .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : order(a.engine) - order(b.engine)))
        .map(r => ({ day: r.day, engine: r.engine, ...counts(r) }));
      const byEngine = new Map(t.results.map(r => [r.engine, r]));
      const zero = { category_checks: 0, named: 0, brand_checks: 0, recognised: 0, failed: 0, skipped: 0 };
      totals = engineIds.map(id => ({ engine: id, ...counts(byEngine.get(id) || zero) }));
      otherNames = m.results.map(r => ({ name: r.name, count: r.n, tracked: r.tracked === 1 }));
      const at = last.results[0] && last.results[0].at;
      lastCheckAt = at == null ? null : new Date(at).toISOString();
      costCapped = !!(capped.results[0] && capped.results[0].capped);
    }

    const limits = limitsFor(account);
    const prompts = promptRows.results;
    return jsonResponse({
      account: { email: account.email, tier: account.tier, status: account.status },
      setup: account.setup_at != null,
      readOnly: !canRun(account.status),
      costCapped,
      lastCheckAt,
      window: { from: s.from, to: s.to },
      brand: brand ? brand.id : null,
      engines,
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
        prompts: prompts.filter(p => p.brand_id === b.id).map(p => ({ id: p.id, kind: p.kind, text: p.text })),
        competitors: competitorRows.results.filter(c => c.brand_id === b.id).map(c => c.name),
      })),
      daily,
      totals,
      otherNames,
    }, 200);
  } catch (e) {
    console.error('dashboard_overview_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// --- GET /api/dashboard/prompts ---

// Without `prompt`: one row per active prompt of the brand and engine of the plan, for the window, counted in
// SQL from `checks` (on its brand_id, run_date index). D1 calls: the session lookup, the account's brands, one
// batch for the brand's prompts and the counts. 3 at most.
// With `prompt=<id>&day=<YYYY-MM-DD>`: that day's answers and other names, one entry per engine of the plan.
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
    const base = { window: { from: s.from, to: s.to }, brand: brand ? brand.id : null, engines };
    if (!brand) return jsonResponse({ ...base, prompts: [], rows: [] }, 200);

    // latest: the latest day with an ok answer and its result, as 'YYYY-MM-DD' plus '1' or '0', so one MAX finds both.
    const [p, c] = await db.batch([
      db.prepare('SELECT id, kind, text FROM prompts WHERE brand_id = ? AND account_id = ? AND active = 1 ORDER BY id').bind(brand.id, account.id),
      db.prepare(`SELECT prompt_id, engine,
          SUM(status = 'ok') AS checked,
          SUM(status = 'ok' AND COALESCE(named, recognised, 0) = 1) AS positive,
          SUM(status = 'failed') AS failed,
          SUM(status = 'skipped') AS skipped,
          MAX(CASE WHEN status = 'ok' THEN run_date || COALESCE(named, recognised, 0) END) AS latest
        FROM checks WHERE brand_id = ? AND account_id = ? AND run_date >= ? AND run_date <= ?
          AND engine IN (${engineIds.length ? marks(engineIds) : "''"})
        GROUP BY prompt_id, engine`).bind(brand.id, account.id, s.from, s.to, ...engineIds),
    ]);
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
          latest: r && r.latest ? { day: r.latest.slice(0, 10), positive: r.latest.slice(10) === '1' } : null,
        });
      }
    }
    return jsonResponse({ ...base, prompts: p.results.map(x => ({ id: x.id, kind: x.kind, text: x.text })), rows }, 200);
  } catch (e) {
    console.error('dashboard_prompts_failed', errorCode(e));
    return fail('server_error', 500);
  }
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
      db.prepare('SELECT p.id, p.brand_id, p.kind, p.text FROM prompts p JOIN brands b ON b.id = p.brand_id WHERE p.id = ? AND p.account_id = ? AND b.account_id = ?')
        .bind(promptId, account.id, account.id),
      db.prepare('SELECT id, engine, status, error, answer, named, recognised, model FROM checks WHERE prompt_id = ? AND run_date = ? AND account_id = ?')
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
      if (!r) return { engine: e.id, status: null, error: null, answer: null, named: null, recognised: null, model: null, otherNames: [] };
      return {
        engine: e.id,
        status: r.status,
        error: r.error ?? null,
        answer: typeof r.answer === 'string' ? r.answer.slice(0, MAX_ANSWER) : null,
        named: r.named == null ? null : r.named === 1,
        recognised: r.recognised == null ? null : r.recognised === 1,
        model: r.model ?? null,
        otherNames: m.results.filter(x => x.check_id === r.id).map(x => ({ name: x.name, tracked: x.tracked === 1 })),
      };
    });
    return jsonResponse({ prompt: { id: row.id, brand: row.brand_id, kind: row.kind, text: row.text }, day, engines, answers }, 200);
  } catch (e) {
    console.error('dashboard_prompt_day_failed', errorCode(e));
    return fail('server_error', 500);
  }
}
