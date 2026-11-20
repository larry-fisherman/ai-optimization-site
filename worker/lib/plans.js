// Plan limits, the engines each plan asks (in display order) and what an account's status allows.

// prompts: checked daily, a total across all of the account's brands. engines: how many engines the plan asks.
// brands: brands on the plan. competitors: per brand.
export const COMPETITORS_PER_BRAND = 10;
export const PLAN_LIMITS = Object.freeze({
  starter: Object.freeze({ prompts: 50, engines: 3, brands: 1, competitors: COMPETITORS_PER_BRAND }),
  growth: Object.freeze({ prompts: 125, engines: 4, brands: 3, competitors: COMPETITORS_PER_BRAND }),
  pro: Object.freeze({ prompts: 300, engines: 4, brands: 10, competitors: COMPETITORS_PER_BRAND }),
});
export const LIMIT_KEYS = Object.freeze(['prompts', 'engines', 'brands', 'competitors']);
// Also allowed in an account's limits_json: its own monthly API spend cap in US dollars (see costCapUsd).
export const COST_CAP_KEY = 'costCapUsd';

// Enterprise is agreed by hand: it must carry prompts, brands and competitors in limits_json. It always asks all
// four engines (ENTERPRISE_ENGINES), whatever limits_json says about engines.
export const ACCOUNT_TIERS = Object.freeze(['starter', 'growth', 'pro', 'enterprise']);
export const ENTERPRISE_ENGINES = 4;

// Stripe subscription statuses. Checks run for RUN_STATUSES only. READ_STATUSES can sign in and read (read-only
// once checks have stopped, until retention deletes the data); a subscription that never completed cannot.
export const RUN_STATUSES = Object.freeze(['active', 'trialing', 'past_due']);
export const READ_STATUSES = Object.freeze([...RUN_STATUSES, 'canceled', 'unpaid', 'paused']);
export const ACCOUNT_STATUSES = Object.freeze([...READ_STATUSES, 'incomplete', 'incomplete_expired']);

export const canRun = status => RUN_STATUSES.includes(status);
export const canRead = status => READ_STATUSES.includes(status);

// A limits override: an object whose LIMIT_KEYS entries, where present, are whole numbers of at least 1
// (competitors may be 0). Returns the clean object, or null if anything else is in it.
export function parseLimits(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  for (const [k, v] of Object.entries(input)) {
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

// Engine ids for the account, in the order of its tier's ENGINES_<TIER> var (the display order),
// cut to the account's engine count. Enterprise reads ENGINES_PRO and gets all of it (limitsFor sets its engine
// count to ENTERPRISE_ENGINES). An unknown tier, or Enterprise without its limits, gets none.
export function enginesFor(env, account) {
  const limits = limitsFor(account);
  if (!limits) return [];
  const tier = account.tier === 'enterprise' ? 'pro' : account.tier;
  const ids = String((env && env[`ENGINES_${tier.toUpperCase()}`]) || '').split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set(ids)].slice(0, limits.engines);
}

// Web search days (Phase 7b, Phase 10A). SEARCH_DAYS: UTC weekdays as getUTCDay() numbers (0 Sunday to 6
// Saturday), comma-separated, e.g. "1,5" for Monday and Friday. Strict: each item is one digit 0 to 6 (spaces
// around commas allowed); anything else makes the whole value invalid. Returns a sorted list, [] when empty, or
// null when invalid.
function strictSearchDays(value) {
  const s = String(value ?? '').trim();
  if (!s) return [];
  const items = s.split(',').map(x => x.trim());
  if (!items.every(x => /^[0-6]$/.test(x))) return null;
  return [...new Set(items.map(Number))].sort((a, b) => a - b);
}

// SEARCH_DAYS parsed: empty means no search days; invalid means none too, and is logged.
export function parseSearchDays(value) {
  const days = strictSearchDays(value);
  if (days === null) {
    console.error('search_days_invalid');
    return [];
  }
  return days;
}

// The tiers that search on SEARCH_DAYS_PRO (Pro's "more in-depth AI searches"); every other tier uses SEARCH_DAYS.
export const PRO_SEARCH_TIERS = Object.freeze(['pro', 'enterprise']);

// The UTC weekdays an account of this tier is asked with live web search. Pro and Enterprise read SEARCH_DAYS_PRO,
// parsed the same strict way; when it is empty or invalid they fall back to SEARCH_DAYS, and the fallback is
// logged by the var's name (never its value).
export function searchDaysFor(env, tier) {
  if (PRO_SEARCH_TIERS.includes(tier)) {
    const pro = strictSearchDays(env && env.SEARCH_DAYS_PRO);
    if (pro && pro.length) return pro;
    console.error('search_days_fallback', 'SEARCH_DAYS_PRO');
  }
  return parseSearchDays(env && env.SEARCH_DAYS);
}

// Prompts are counted across every brand on the account.
export function countPrompts(brands) {
  return (brands || []).reduce((n, b) => n + ((b && Array.isArray(b.prompts)) ? b.prompts.length : 0), 0);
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
