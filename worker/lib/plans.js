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

// Enterprise is agreed by hand: it has no built-in limits and must carry limits_json.
export const ACCOUNT_TIERS = Object.freeze(['starter', 'growth', 'pro', 'enterprise']);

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
    if (!LIMIT_KEYS.includes(k)) return null;
    if (!Number.isInteger(v) || v < (k === 'competitors' ? 0 : 1) || v > 100000) return null;
    out[k] = v;
  }
  return out;
}

// The account's limits: its tier's, with limits_json on top (Enterprise has only limits_json).
// Returns null for an unknown tier, or when any of the four limits is missing.
export function limitsFor(account) {
  const tier = account && account.tier;
  if (!ACCOUNT_TIERS.includes(tier)) return null;
  const base = Object.hasOwn(PLAN_LIMITS, tier) ? PLAN_LIMITS[tier] : {};
  let override = {};
  if (account.limits_json) {
    try { override = parseLimits(JSON.parse(account.limits_json)) || {}; } catch { override = {}; }
  }
  const limits = { ...base, ...override };
  return LIMIT_KEYS.every(k => Number.isInteger(limits[k])) ? limits : null;
}

// Engine ids for the account, in the order of its tier's ENGINES_<TIER> var (the display order),
// cut to the account's engine count. Enterprise reads ENGINES_PRO. An unknown tier gets none.
export function enginesFor(env, account) {
  const limits = limitsFor(account);
  if (!limits) return [];
  const tier = account.tier === 'enterprise' ? 'pro' : account.tier;
  const ids = String((env && env[`ENGINES_${tier.toUpperCase()}`]) || '').split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set(ids)].slice(0, limits.engines);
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
