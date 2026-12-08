// Plan limits, the engines each plan asks (in display order) and what an account's status allows.
import { engineById, ENGINE_IDS } from './engines/index.js';

// prompts: checked on each check day (checkDaysFor), a total across all of the account's brands. engines: how many engines the plan asks.
// brands: brands on the plan. competitors: per brand.
export const COMPETITORS_PER_BRAND = 10;
// Phase 12A (owner, 2026-11-23): Growth 20 and Pro 45 questions. Phase 12A-3 (owner, O-Q12, 2026-11-24): Starter 15,
// checked on Mondays, Wednesdays and Fridays only (checkDaysFor), so every plan keeps a 40% margin or better with
// live web search on every check. Phase 12D: engine counts 4/5/5, room for Google AI Overviews on top of each plan's
// ENGINES_* list; while it is in pilot it is in no ENGINES_* var and an account gets it only through
// limits_json.extraEngines (enginesFor), so the engines a plan actually asks are unchanged.
export const PLAN_LIMITS = Object.freeze({
  starter: Object.freeze({ prompts: 15, engines: 4, brands: 1, competitors: COMPETITORS_PER_BRAND }),
  growth: Object.freeze({ prompts: 20, engines: 5, brands: 3, competitors: COMPETITORS_PER_BRAND }),
  pro: Object.freeze({ prompts: 45, engines: 5, brands: 10, competitors: COMPETITORS_PER_BRAND }),
});
export const LIMIT_KEYS = Object.freeze(['prompts', 'engines', 'brands', 'competitors']);
// Each plan's monthly price in US dollars, for the owner area's projected spend against it (Phase 12A). Enterprise
// is priced per agreement: null. Keep in step with the Stripe Prices (tools/stripe-setup.mjs) and packages.html
// (Phase 12F, owner O-Q1 and O-Q12: Starter $79, Growth $199, Pro $449).
export const PLAN_PRICE_USD = Object.freeze({ starter: 79, growth: 199, pro: 449, enterprise: null });
// Also allowed in an account's limits_json: its own monthly API spend cap in US dollars (see costCapUsd).
export const COST_CAP_KEY = 'costCapUsd';
// And (Phase 12D) engines the account is asked on top of its tier's ENGINES_* list: an array of registry ids, each at
// most once (the Google AI Overviews pilot: ["aioverview"]). Set by the owner (owner area or the token API's limits).
export const EXTRA_ENGINES_KEY = 'extraEngines';
// And (owner decision, 2026-12-07) `paused: true`: the owner has paused the account's checks (owner area, "Plan and
// checks"). planDaily leaves the account out, so it gets no checks and no spend and takes none of DAILY_CHECK_CAP; the
// customer still signs in and reads. Only `true` is allowed; resuming removes the key.
export const PAUSED_KEY = 'paused';

// Enterprise is agreed by hand: it must carry prompts, brands and competitors in limits_json. Its engine count is
// always ENTERPRISE_ENGINES (5 since Phase 12D: every engine of ENGINES_PRO plus one extra), whatever limits_json says.
export const ACCOUNT_TIERS = Object.freeze(['starter', 'growth', 'pro', 'enterprise']);
export const ENTERPRISE_ENGINES = 5;

// Stripe subscription statuses. Checks run for RUN_STATUSES only. READ_STATUSES can sign in and read (read-only
// once checks have stopped, until retention deletes the data); a subscription that never completed cannot.
export const RUN_STATUSES = Object.freeze(['active', 'trialing', 'past_due']);
export const READ_STATUSES = Object.freeze([...RUN_STATUSES, 'canceled', 'unpaid', 'paused']);
export const ACCOUNT_STATUSES = Object.freeze([...READ_STATUSES, 'incomplete', 'incomplete_expired']);

export const canRun = status => RUN_STATUSES.includes(status);
export const canRead = status => READ_STATUSES.includes(status);

// A limits override: an object whose LIMIT_KEYS entries, where present, are whole numbers of at least 1
// (competitors may be 0); costCapUsd a number; extraEngines (Phase 12D) an array of registry engine ids without
// repeats (empty is allowed and means none); paused (2026-12-07) exactly true. Returns the clean object, or null if
// anything else is in it.
export function parseLimits(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === EXTRA_ENGINES_KEY) {
      if (!Array.isArray(v) || v.length > ENGINE_IDS.length) return null;
      if (!v.every(id => typeof id === 'string' && ENGINE_IDS.includes(id)) || new Set(v).size !== v.length) return null;
      out[k] = [...v];
      continue;
    }
    if (k === PAUSED_KEY) {
      if (v !== true) return null;
      out[k] = true;
      continue;
    }
    if (k === COST_CAP_KEY) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000000) return null;
      out[k] = v;
      continue;
    }
    if (!LIMIT_KEYS.includes(k)) return null;
    if (!Number.isInteger(v) || v < (k === 'competitors' ? 0 : 1) || v > 100000) return null;
    out[k] = v;
  }
  return out;
}

// The account's limits: its tier's, with limits_json on top (Enterprise has only limits_json, and its engines
// are always ENTERPRISE_ENGINES). Returns null for an unknown tier, or when any of the four limits is missing.
export function limitsFor(account) {
  const tier = account && account.tier;
  if (!ACCOUNT_TIERS.includes(tier)) return null;
  const base = Object.hasOwn(PLAN_LIMITS, tier) ? PLAN_LIMITS[tier] : {};
  let override = {};
  if (account.limits_json) {
    try { override = parseLimits(JSON.parse(account.limits_json)) || {}; } catch { override = {}; }
  }
  const limits = {};
  for (const k of LIMIT_KEYS) limits[k] = Object.hasOwn(override, k) ? override[k] : base[k];
  if (tier === 'enterprise') limits.engines = ENTERPRISE_ENGINES;
  return LIMIT_KEYS.every(k => Number.isInteger(limits[k])) ? limits : null;
}

// A cap from a var: a number of at least 0. Empty or invalid counts as 0, so an unset cap stops checks
// rather than letting them run without one.
export function capOf(value) {
  const s = String(value ?? '').trim();
  if (!s) return 0;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// Everyone's spend on one UTC day, as DAILY_SPEND_CAP_USD measures it (Phase 12B): the daily checks' usage_daily plus
// the free previews requested that day (audit_requests.cost_micros). A SQL expression for a SELECT list, with the
// binds daySpendArgs(day) gives, in order. Used by every check (pipeline.js) and the setup suggestions (self-serve.js).
const DAY_MS_ = 24 * 60 * 60 * 1000;
export const DAY_SPEND_SQL = `((SELECT COALESCE(SUM(u.cost_micros), 0) FROM usage_daily u WHERE u.day = ?)
      + (SELECT COALESCE(SUM(r.cost_micros), 0) FROM audit_requests r WHERE r.created_at >= ? AND r.created_at < ?))`;
export const daySpendArgs = day => {
  const start = Date.parse(`${day}T00:00:00Z`);
  return [day, start, start + DAY_MS_];
};

// The account's API spend cap for a calendar month, in US dollars: `costCapUsd` in its limits_json when set,
// otherwise its tier's COST_CAP_USD_<TIER> var (Enterprise falls back to the Pro cap).
export function costCapUsd(env, account) {
  if (account && account.limits_json) {
    try {
      const override = parseLimits(JSON.parse(account.limits_json));
      if (override && Object.hasOwn(override, COST_CAP_KEY)) return override[COST_CAP_KEY];
    } catch { /* fall through to the tier cap */ }
  }
  const tier = account && account.tier === 'enterprise' ? 'PRO' : String((account && account.tier) || '').toUpperCase();
  return capOf(env && env[`COST_CAP_USD_${tier}`]);
}

// The account's extraEngines (limits_json), or [] when it has none or its limits_json does not parse.
export function extraEnginesOf(account) {
  if (!account || !account.limits_json) return [];
  try {
    const parsed = parseLimits(JSON.parse(account.limits_json));
    return parsed && Array.isArray(parsed[EXTRA_ENGINES_KEY]) ? parsed[EXTRA_ENGINES_KEY] : [];
  } catch { return []; }
}

// Whether the owner has paused the account's checks (limits_json.paused). false when it has no such key or its
// limits_json does not parse.
export function checksPaused(account) {
  if (!account || !account.limits_json) return false;
  try {
    const parsed = parseLimits(JSON.parse(account.limits_json));
    return !!parsed && parsed[PAUSED_KEY] === true;
  } catch { return false; }
}

// Engine ids for the account, in the order of its tier's ENGINES_<TIER> var (the display order), then (Phase 12D) the
// ids its limits_json lists in extraEngines, without repeats, cut to the account's engine count. Enterprise reads
// ENGINES_PRO and gets all of it (limitsFor sets its engine count to ENTERPRISE_ENGINES). An unknown tier, or
// Enterprise without its limits, gets none.
export function enginesFor(env, account) {
  const limits = limitsFor(account);
  if (!limits) return [];
  const tier = account.tier === 'enterprise' ? 'pro' : account.tier;
  const ids = String((env && env[`ENGINES_${tier.toUpperCase()}`]) || '').split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set([...ids, ...extraEnginesOf(account)])].slice(0, limits.engines);
}

// Check days (Phase 12A-3, owner decision O-Q12): Starter accounts are checked on some UTC weekdays only, set by
// CHECK_DAYS_STARTER ("1,3,5": Monday, Wednesday and Friday, as getUTCDay() numbers, 0 Sunday to 6 Saturday).
// Every check is still a web search check; on the other days a Starter account is not checked at all. Growth, Pro
// and Enterprise are checked every day (no var). Strict, as the old search-days parser: each item is one digit 0 to
// 6 (spaces around commas allowed); anything else makes the whole value invalid.
export const CHECK_DAYS_VARS = Object.freeze({ starter: 'CHECK_DAYS_STARTER' });

function strictWeekdays(value) {
  const s = String(value ?? '').trim();
  if (!s) return [];
  const items = s.split(',').map(x => x.trim());
  if (!items.every(x => /^[0-6]$/.test(x))) return null;
  return [...new Set(items.map(Number))].sort((a, b) => a - b);
}

// The UTC weekdays an account of this tier is checked on, as a sorted list, or null for every day. A tier without a
// var is checked every day. An empty or invalid var means every day too, and is logged by the var's name (never its
// value), so a broken var never stops an account's checks. The log is written once per isolate for each var setting
// (checkDaysFor runs per brand and per read), not on every call.
const loggedCheckDays = new Set();
export function checkDaysFor(env, tier) {
  const name = Object.hasOwn(CHECK_DAYS_VARS, tier) ? CHECK_DAYS_VARS[tier] : null;
  if (!name) return null;
  const value = env ? env[name] : undefined;
  const days = strictWeekdays(value);
  if (!days || !days.length) {
    const key = `${name}\u0000${String(value)}`;
    if (!loggedCheckDays.has(key)) {
      loggedCheckDays.add(key);
      console.error('check_days_every_day', name);
    }
    return null;
  }
  return days.length === 7 ? null : days;
}

// Check days in words, for customer text (Phase 12A-3): [1, 3, 5] -> "Mondays, Wednesdays and Fridays" (weekdaysAnd)
// and "Monday, Wednesday or Friday" (weekdayOr). js/app/chart.js words them the same way for the dashboard.
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const sortedDays = days => [...days].sort((a, b) => a - b).map(d => WEEKDAY_NAMES[d]);
const joinWith = (items, last) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${last} ${items.at(-1)}`);
export const weekdaysAnd = days => joinWith(sortedDays(days).map(d => `${d}s`), 'and');
export const weekdayOr = days => joinWith(sortedDays(days), 'or');

// Is `day` (YYYY-MM-DD, UTC) one of this tier's check days?
export function isCheckDay(env, tier, day) {
  const days = checkDaysFor(env, tier);
  return !days || days.includes(new Date(`${day}T00:00:00Z`).getUTCDay());
}

// Answers per check (Phase 12B): each check asks its engine RUNS_PER_CHECK times, every plan alike (no per-tier
// value). Strict: one digit 1 to MAX_RUNS, spaces around it allowed; anything else (empty or unset included) means 1
// and is logged once per isolate for each setting as runs_invalid (never the value). An engine may allow fewer
// (its registry entry's maxRuns, Phase 12D); without one it allows MAX_RUNS.
export const MAX_RUNS = 5;
const loggedRuns = new Set();
export function runsPerCheck(env) {
  const value = env ? env.RUNS_PER_CHECK : undefined;
  const s = String(value ?? '').trim();
  if (/^[1-5]$/.test(s)) return Number(s);
  const key = String(value);
  if (!loggedRuns.has(key)) {
    loggedRuns.add(key);
    console.error('runs_invalid', 'RUNS_PER_CHECK');
  }
  return 1;
}
// A paced engine (Perplexity, engines/ask.js) asks one answer after another, so its worst case grows with the runs:
// each answer at most 4 requests of up to 45 s plus 3 waits of up to 5 s, 195 s. At most PACED_MAX_RUNS (3) keeps a
// check at about 585 s, plus the names call's 15 s, about 10 minutes, inside the queue consumer's 15 (review
// 2026-12-03: at 5 it was about 16.5). A larger RUNS_PER_CHECK is cut to 3 for such an engine and logged once per
// isolate for each setting as runs_clamped_paced (the engine id, never the value).
export const PACED_MAX_RUNS = 3;
const loggedPaced = new Set();
export function maxRunsOf(engine) {
  if (engine && Number.isInteger(engine.maxRuns) && engine.maxRuns >= 1) return Math.min(engine.maxRuns, MAX_RUNS);
  return engine && engine.pace ? PACED_MAX_RUNS : MAX_RUNS;
}
export function runsFor(env, engineId) {
  const engine = engineById(engineId);
  const max = maxRunsOf(engine);
  const runs = runsPerCheck(env);
  if (engine && engine.pace && runs > max) {
    const key = `${engine.id}:${runs}`;
    if (!loggedPaced.has(key)) {
      loggedPaced.add(key);
      console.error('runs_clamped_paced', engine.id);
    }
  }
  return Math.min(runs, max);
}

// Prompts are counted across every brand on the account.
export function countPrompts(brands) {
  return (brands || []).reduce((n, b) => n + ((b && Array.isArray(b.prompts)) ? b.prompts.length : 0), 0);
}

// Which active questions are checked when an account has more than its plan allows (Phase 12A). Questions count
// against the account-wide limit brand by brand (brand id order), then by question id within a brand, over the
// active questions of active brands; the first `limit` are checked and the rest are paused. The daily fan-out
// (pipeline.js handleFanout) and the dashboard reads use this one rule.
// promptWithinLimit: whether the question at `index` (0-based) of a list that `before` questions come ahead of
// is within the limit.
export const promptWithinLimit = (limit, before, index) => before + index + 1 <= limit;

// The ids of the checked questions among `prompts` ([{ id, brandId }], every active question of the account's
// active brands, in any order), as a Set. `limit` is the account's prompts limit (0 or missing: none checked).
export function checkedPromptIds(limit, prompts) {
  const sorted = [...(prompts || [])].sort((a, b) => (a.brandId - b.brandId) || (a.id - b.id));
  return new Set(sorted.filter((_, i) => promptWithinLimit(Number(limit) || 0, 0, i)).map(p => p.id));
}

// Returns null when the setup fits, or { limit, allowed, got } naming the first limit it breaks.
export function overLimit(limits, brands) {
  const list = brands || [];
  if (list.length > limits.brands) return { limit: 'brands', allowed: limits.brands, got: list.length };
  const prompts = countPrompts(list);
  if (prompts > limits.prompts) return { limit: 'prompts', allowed: limits.prompts, got: prompts };
  for (const b of list) {
    const n = Array.isArray(b.competitors) ? b.competitors.length : 0;
    if (n > limits.competitors) return { limit: 'competitors', allowed: limits.competitors, got: n };
  }
  return null;
}
