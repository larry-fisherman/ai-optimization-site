// /api/admin/*: owner-only account setup, used through tools/admin.mjs. Authenticated by a bearer token
// (ADMIN_API_TOKEN), not by Origin. setupAccount below is also the owner area's setup (owner.js) and, scoped to the
// signed-in account with the brand lock, the customer's own (self-serve.js, Phase 11A).
import { jsonResponse } from './http.js';
import { timingSafeEqual } from './stripe.js';
import { parseEmail, parseBrand, accountEmailKey, cleanText, MAX_PROMPT } from './validate.js';
import { ENGINE_IDS, engineById, configured } from './engines/index.js';
import { settleRuns } from './engines/ask.js';
import { estimateCostMicros } from './engines/pricing.js';
import {
  ACCOUNT_TIERS, ACCOUNT_STATUSES, RUN_STATUSES, limitsFor, enginesFor, parseLimits, overLimit, canRun, MAX_RUNS, maxRunsOf,
} from './plans.js';
import { enqueueDaily, sendDigest, dayOf, isDay } from './pipeline.js';
import { cleanupTracking } from './retention.js';
import {
  isMonth, monthOf, previousMonth, rawExpired, NOTE_STATUSES, MAX_NOTE, MAX_NOTES, enqueueMonthly, listReports, previewReport, sendReport,
} from './monthly.js';

export const MAX_ADMIN_BODY = 256 * 1024;

// Returns null when the request carries the admin token, otherwise the response to send.
// Unset means off: 503. A missing or wrong token: 401. Both sides are trimmed, so a secret saved with a
// trailing newline still works.
export function requireAdmin(request, env) {
  const expected = String((env && env.ADMIN_API_TOKEN) || '').trim();
  if (!expected) return jsonResponse({ ok: false, error: 'admin_unconfigured' }, 503);
  const header = request.headers.get('Authorization') || '';
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!given || !timingSafeEqual(given, expected)) {
    return jsonResponse({ ok: false, error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }
  return null;
}

// Returns { body } or { response }. Also reads the owner API's bodies (worker/lib/owner.js), with the same limit.
export async function readJson(request) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_ADMIN_BODY) return { response: jsonResponse({ ok: false, error: 'too_large' }, 413) };
  const raw = await request.text();
  if (raw.length > MAX_ADMIN_BODY) return { response: jsonResponse({ ok: false, error: 'too_large' }, 413) };
  let body;
  try { body = JSON.parse(raw); } catch { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { response: jsonResponse({ ok: false, error: 'invalid_json' }, 400) };
  return { body };
}

const invalid = (error, extra = {}) => jsonResponse({ ok: false, error, ...extra }, 400);
const parseList = json => { try { const v = JSON.parse(json); return Array.isArray(v) ? v : []; } catch { return []; } };
// Only the error's leading code is logged (for example D1_ERROR), never a statement or its values.
const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);

// Which account a request means: `accountId` or `customerId` address one directly; otherwise the exact
// address (lowercased and trimmed only). Returns { selector } or { response }.
function parseSelector(body) {
  const hasId = body.accountId !== undefined && body.accountId !== null;
  const hasCustomer = body.customerId !== undefined && body.customerId !== null;
  if (hasId && hasCustomer) return { response: invalid('invalid_selector') };
  if (hasId) {
    if (!Number.isInteger(body.accountId) || body.accountId < 1) return { response: invalid('invalid_account_id') };
    return { selector: { accountId: body.accountId } };
  }
  if (hasCustomer) {
    const customerId = typeof body.customerId === 'string' ? body.customerId.trim() : '';
    if (!customerId || customerId.length > 255) return { response: invalid('invalid_customer_id') };
    return { selector: { customerId } };
  }
  return { selector: null };
}

// Returns { account } (null when there is none) or { response }: 404 when a selector names no account,
// 409 when an address has more than one account and no selector was given.
async function resolveAccount(db, selector, emailKey) {
  if (selector) {
    const account = selector.accountId
      ? await db.prepare('SELECT * FROM accounts WHERE id = ?').bind(selector.accountId).first()
      : await db.prepare('SELECT * FROM accounts WHERE customer_id = ?').bind(selector.customerId).first();
    if (!account) return { response: jsonResponse({ ok: false, error: 'account_not_found' }, 404) };
    return { account };
  }
  const rows = (await db.prepare('SELECT * FROM accounts WHERE normalised_email = ? ORDER BY id LIMIT 20').bind(emailKey).all()).results;
  if (rows.length > 1) {
    return {
      response: jsonResponse({
        ok: false,
        error: 'ambiguous_account',
        accounts: rows.map(a => ({ id: a.id, customerId: a.customer_id ?? null, tier: a.tier, status: a.status })),
      }, 409),
    };
  }
  return { account: rows[0] || null };
}

// The account's current setup: active brands with their active prompts and their competitors.
export async function loadSetup(env, account) {
  const db = env.DB;
  const [brands, prompts, competitors] = await db.batch([
    db.prepare('SELECT id, name, domain, aliases_json, category, location FROM brands WHERE account_id = ? AND active = 1 ORDER BY id').bind(account.id),
    db.prepare('SELECT id, brand_id, kind, text FROM prompts WHERE account_id = ? AND active = 1 ORDER BY id').bind(account.id),
    db.prepare('SELECT c.id, c.brand_id, c.name, c.aliases_json FROM competitors c JOIN brands b ON b.id = c.brand_id WHERE b.account_id = ? AND b.active = 1 ORDER BY c.id').bind(account.id),
  ]);
  const brandIds = new Set(brands.results.map(b => b.id));
  const livePrompts = prompts.results.filter(p => brandIds.has(p.brand_id));
  let limits = null;
  if (account.limits_json) {
    try { limits = parseLimits(JSON.parse(account.limits_json)); } catch { limits = null; }
  }
  return {
    ok: true,
    account: {
      id: account.id,
      email: account.email,
      tier: account.tier,
      status: account.status,
      customerId: account.customer_id ?? null,
      limits: limitsFor(account),
      limitsOverride: limits,
      engines: enginesFor(env, account),
      promptsUsed: livePrompts.length,
      setupAt: account.setup_at ?? null,
      inactiveSince: account.inactive_since ?? null,
    },
    brands: brands.results.map(b => ({
      id: b.id,
      name: b.name,
      domain: b.domain,
      aliases: parseList(b.aliases_json),
      category: b.category ?? null,
      location: b.location ?? null,
      prompts: livePrompts.filter(p => p.brand_id === b.id).map(p => ({ id: p.id, kind: p.kind, text: p.text })),
      competitors: competitors.results.filter(c => c.brand_id === b.id).map(c => ({ id: c.id, name: c.name, aliases: parseList(c.aliases_json) })),
    })),
  };
}

// When an account stopped being runnable: kept while it stays that way, cleared when checks can run again.
// Every writer of accounts.status uses this (retention counts from it).
export function inactiveSince(status, previous, now) {
  return canRun(status) ? null : (previous ?? now);
}

// POST /api/admin/accounts
// { email, tier, accountId?, customerId?, status?, limits?, confirmEmpty?, overrideTier?,
//   brands: [{ name, domain, aliases?, prompts: [{ kind, text }], competitors: [{ name, aliases? }] }] }
// Creates the account for that exact address, or updates the one addressed, and makes its brands, prompts
// and competitors equal to the JSON: a brand is matched by domain and a prompt by kind and text, so they keep
// their ids and history; a brand or prompt no longer listed is deactivated, never deleted; competitors are
// replaced. Every write goes in one batch (one transaction). Answers with the setup.
export async function handleAdminAccounts(request, env, ctx, deps = {}) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  const read = await readJson(request);
  if (read.response) return read.response;
  return setupAccount(env, read.body, deps.now || Date.now());
}

// The setup itself, after the caller has authenticated the request and read its JSON body: validation, limits,
// the replace rules and the one batch, for POST /api/admin/accounts, POST /api/owner/account/setup and the
// customer's POST /api/dashboard/setup alike. Returns the Response. D1 calls: the account lookup, the existing rows
// (when the account exists), the write batch and the setup read back: 4 at most, 3 with opts.account.
// A brand's category and location (Phase 11A) are written only when the body gives them ("" or null clears one);
// left out, the stored value stays.
// opts (Phase 11A):
// - account: the account row the caller has already loaded and scoped (the customer's session row). No lookup is
//   made, and a selector or address in the body is refused (400 invalid_field).
// - lockBrands: every currently active brand must still be listed, by its domain, under the same name (ignoring case
//   and surrounding spaces); otherwise 400 brand_locked with that domain and `field` 'domain' (removing a brand or
//   changing its website) or 'name' (renaming it). New brands within the limit are fine.
// - setupBy: 'customer', 'owner' or 'token' (the default), stamped into accounts.setup_by.
// Billing state (tier, status, limits_json and with the status inactive_since) is written on an existing account only
// when the body gives it (the token API, on purpose); otherwise the account row's update writes setup_at, setup_by and
// updated_at only, so a Stripe webhook that lands while a save is in flight is never written back over.
// With opts.account the list lengths are checked against the plan's limits before any item is parsed, and repeats
// are found with Sets, so an oversized body is refused (over_limit) before any per-item work.
// - version: the setup_at the save was based on (null before the first save), for an existing account. Every write
//   in the batch is then conditional on the account's setup_at still being that value, and the account row is
//   written last; if another save got there first, nothing is written and the answer is 409 setup_changed. The new
//   setup_at always differs from `version` (one more than it if the clock has not moved past it), so of two saves
//   made from the same version only the first can write. No extra D1 call.
export const SETUP_BY = Object.freeze(['customer', 'owner', 'token']);
export async function setupAccount(env, body, now = Date.now(), opts = {}) {
  const setupBy = opts.setupBy === undefined ? 'token' : opts.setupBy;
  if (!SETUP_BY.includes(setupBy)) throw new Error('setup_by_invalid');
  const given = opts.account || null;
  if (given && ['accountId', 'customerId', 'email'].some(k => body[k] !== undefined)) return invalid('invalid_field');
  const sel = given ? { selector: null } : parseSelector(body);
  if (sel.response) return sel.response;
  let email = null;
  if (!given && (body.email !== undefined || !sel.selector)) {
    email = parseEmail(body.email);
    if (!email.ok) return invalid('invalid_email');
  }
  if (body.tier !== undefined && !ACCOUNT_TIERS.includes(body.tier)) return invalid('invalid_tier', { allowed: ACCOUNT_TIERS });
  if (body.status !== undefined && !ACCOUNT_STATUSES.includes(body.status)) return invalid('invalid_status', { allowed: ACCOUNT_STATUSES });
  let limitsJson; // undefined: leave as it is; null: clear; string: set
  if (body.limits === null) limitsJson = null;
  else if (body.limits !== undefined) {
    const parsed = parseLimits(body.limits);
    if (!parsed) return invalid('invalid_limits');
    limitsJson = Object.keys(parsed).length ? JSON.stringify(parsed) : null;
  }
  if (!Array.isArray(body.brands)) return invalid('invalid_brands');
  // The customer's save: the list lengths against the plan, before anything is parsed (a body may be 256 KB).
  if (given) {
    const planLimits = limitsFor(given);
    if (!planLimits) return invalid('limits_required', { tier: given.tier });
    const over = overLimit(planLimits, body.brands.map(b => ({
      prompts: b && Array.isArray(b.prompts) ? b.prompts : [],
      competitors: b && Array.isArray(b.competitors) ? b.competitors : [],
    })));
    if (over) return jsonResponse({ ok: false, error: 'over_limit', ...over, tier: given.tier }, 400);
  }
  const brands = [];
  const domains = new Set();
  for (let i = 0; i < body.brands.length; i++) {
    const b = parseBrand(body.brands[i]);
    if (!b.ok) {
      const { ok, reason, ...where } = b; // where: { prompt: index } or { competitor: index } when it applies
      return invalid(reason, { brand: i, ...where });
    }
    if (domains.has(b.domain)) return invalid('duplicate_brand', { brand: i });
    domains.add(b.domain);
    brands.push(b);
  }

  const db = env.DB;
  try {
    const emailKey = email ? accountEmailKey(email.email) : null;
    const found = given ? { account: given } : await resolveAccount(db, sel.selector, emailKey);
    if (found.response) return found.response;
    const existing = found.account;
    // A selector addresses an account; it never moves it to another address.
    if (existing && emailKey && emailKey !== existing.normalised_email) return invalid('email_mismatch');
    if (!existing && body.tier === undefined) return invalid('invalid_tier', { allowed: ACCOUNT_TIERS });
    const tier = body.tier === undefined ? existing.tier : body.tier;
    // A Stripe-linked account's tier comes from Stripe: a different one must be asked for on purpose.
    if (existing && existing.customer_id && tier !== existing.tier && body.overrideTier !== true) {
      return invalid('tier_mismatch', { stored: existing.tier, given: tier });
    }
    const limitsJsonNext = limitsJson === undefined ? (existing ? existing.limits_json : null) : limitsJson;
    const limits = limitsFor({ tier, limits_json: limitsJsonNext });
    if (!limits) return invalid('limits_required', { tier });
    const over = overLimit(limits, brands);
    if (over) return jsonResponse({ ok: false, error: 'over_limit', ...over, tier }, 400);

    let oldBrands = [];
    let oldPrompts = [];
    if (existing) {
      const [b, p] = await db.batch([
        db.prepare('SELECT id, name, domain, active FROM brands WHERE account_id = ? ORDER BY id').bind(existing.id),
        db.prepare('SELECT id, brand_id, kind, text FROM prompts WHERE account_id = ? ORDER BY id').bind(existing.id),
      ]);
      oldBrands = b.results;
      oldPrompts = p.results;
    }
    // The brand lock (D16, and the owner's decision of 2026-11-21 on names): a live brand cannot be dropped, have its
    // website changed or be renamed this way. The name is compared ignoring case and surrounding spaces; other
    // names, category and location stay editable, and a new brand is named freely until its first save.
    if (opts.lockBrands) {
      const listed = new Map(brands.map(b => [b.domain, b]));
      const gone = oldBrands.find(b => b.active && !listed.has(b.domain));
      if (gone) return invalid('brand_locked', { domain: gone.domain, field: 'domain' });
      const sameName = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
      const renamed = oldBrands.find(b => b.active && !sameName(listed.get(b.domain).name, b.name));
      if (renamed) return invalid('brand_locked', { domain: renamed.domain, field: 'name' });
    }
    // An empty list would switch a live setup off: a truncated file must not do that by accident.
    if (!brands.length && oldBrands.some(b => b.active) && body.confirmEmpty !== true) return invalid('empty_brands');

    const status = body.status || (existing ? existing.status : 'active');
    const inactive = inactiveSince(status, existing ? existing.inactive_since : null, now);

    // One batch. Rows created in it are referred to by subselect, so nothing needs an id from an earlier commit.
    const acc = existing
      ? { sql: '?', args: [existing.id] }
      : { sql: '(SELECT MAX(id) FROM accounts WHERE normalised_email = ?)', args: [emailKey] };
    const writes = [];
    // The version guard (opts.version): '' when off; otherwise a condition every write below adds.
    const versioned = !!existing && opts.version !== undefined;
    const guard = versioned ? ' AND EXISTS (SELECT 1 FROM accounts WHERE id = ? AND setup_at IS ?)' : '';
    const guardArgs = versioned ? [existing.id, opts.version] : [];
    const stamp = versioned && opts.version !== null && now <= opts.version ? opts.version + 1 : now;
    // An INSERT ... VALUES, or under the guard the same row as INSERT ... SELECT ... WHERE the guard holds.
    const insert = (head, values, args) => (versioned
      ? db.prepare(`${head} SELECT ${values} WHERE 1${guard}`).bind(...args, ...guardArgs)
      : db.prepare(`${head} VALUES (${values})`).bind(...args));
    const change = (sql, args) => db.prepare(`${sql}${guard}`).bind(...args, ...guardArgs);
    // Only what this save is about: billing fields only when the body names them (never on the customer's path,
    // whose body cannot carry them), and inactive_since then follows the status from the row's current value.
    const sets = ['setup_at = ?', 'setup_by = ?', 'updated_at = ?'];
    const setArgs = [stamp, setupBy, now];
    if (body.tier !== undefined) { sets.push('tier = ?'); setArgs.push(tier); }
    if (body.status !== undefined) {
      sets.push('status = ?', `inactive_since = CASE WHEN ? IN (${RUN_STATUSES.map(() => '?').join(', ')}) THEN NULL ELSE COALESCE(inactive_since, ?) END`);
      setArgs.push(status, status, ...RUN_STATUSES, now);
    }
    if (limitsJson !== undefined) { sets.push('limits_json = ?'); setArgs.push(limitsJsonNext); }
    const accountUpdate = existing && db.prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?${versioned ? ' AND setup_at IS ?' : ''}`)
      .bind(...setArgs, existing.id, ...(versioned ? [opts.version] : []));
    if (existing) {
      // Under the guard the account row goes last, so every write before it still sees the old setup_at.
      if (!versioned) writes.push(accountUpdate);
    } else {
      writes.push(db.prepare(
        'INSERT INTO accounts (customer_id, email, normalised_email, tier, status, limits_json, setup_at, setup_by, inactive_since, created_at, updated_at) VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(email.email, emailKey, tier, status, limitsJsonNext, now, setupBy, inactive, now, now));
    }

    // Brands: keep the ones listed (matched by domain), add the new ones, deactivate the rest. Category and
    // location: omitted keeps (NULL bound: COALESCE keeps the stored value), '' clears (NULLIF), a value sets.
    // A domain held by more than one row resolves to the account's active brand, and only when no active brand has it
    // to the newest inactive one, so a save can never switch a live brand (and its history) for an old one.
    const brandIdByDomain = new Map();
    for (const b of oldBrands) if (!b.active) brandIdByDomain.set(b.domain, b.id);
    for (const b of oldBrands) if (b.active) brandIdByDomain.set(b.domain, b.id);
    const detail = v => (v === undefined ? null : v === null ? '' : v);
    writes.push(change(`UPDATE brands SET active = 0 WHERE account_id = ${acc.sql}`, acc.args));
    for (const b of brands) {
      const id = brandIdByDomain.get(b.domain);
      if (id) {
        b.ref = { sql: '?', args: [id] };
        writes.push(change("UPDATE brands SET name = ?, aliases_json = ?, category = NULLIF(COALESCE(?, category), ''), location = NULLIF(COALESCE(?, location), ''), active = 1 WHERE id = ?",
          [b.name, JSON.stringify(b.aliases), detail(b.category), detail(b.location), id]));
      } else {
        b.ref = { sql: `(SELECT MAX(id) FROM brands WHERE account_id = ${acc.sql} AND domain = ?)`, args: [...acc.args, b.domain] };
        writes.push(insert('INSERT INTO brands (account_id, name, domain, aliases_json, category, location, active, created_at)', `${acc.sql}, ?, ?, ?, ?, ?, 1, ?`,
          [...acc.args, b.name, b.domain, JSON.stringify(b.aliases), b.category ?? null, b.location ?? null, now]));
      }
      b.id = id || null;
    }

    // Prompts: keep the ones listed (matched by brand, kind and text), add the new ones, deactivate the rest.
    // Competitors carry no history, so each listed brand's are replaced.
    const promptKey = (brandId, kind, text) => `${brandId}\n${kind}\n${text}`;
    const promptIdByKey = new Map(oldPrompts.map(p => [promptKey(p.brand_id, p.kind, p.text), p.id]));
    writes.push(change(`UPDATE prompts SET active = 0 WHERE account_id = ${acc.sql}`, acc.args));
    for (const b of brands) {
      for (const p of b.prompts) {
        const id = b.id ? promptIdByKey.get(promptKey(b.id, p.kind, p.text)) : undefined;
        writes.push(id
          ? change('UPDATE prompts SET active = 1 WHERE id = ?', [id])
          : insert('INSERT INTO prompts (account_id, brand_id, kind, text, active, created_at)', `${acc.sql}, ${b.ref.sql}, ?, ?, 1, ?`,
            [...acc.args, ...b.ref.args, p.kind, p.text, now]));
      }
      writes.push(change(`DELETE FROM competitors WHERE brand_id = ${b.ref.sql}`, b.ref.args));
      for (const c of b.competitors) {
        writes.push(insert('INSERT INTO competitors (brand_id, name, aliases_json, created_at)', `${b.ref.sql}, ?, ?, ?`,
          [...b.ref.args, c.name, JSON.stringify(c.aliases), now]));
      }
    }
    if (versioned) writes.push(accountUpdate);
    writes.push(db.prepare(`SELECT * FROM accounts WHERE id = ${acc.sql}`).bind(...acc.args));
    const results = await db.batch(writes);
    // Under the guard, no account row changed means another save came first: its guard made every write a no-op.
    if (versioned && results[results.length - 2].meta.changes === 0) return jsonResponse({ ok: false, error: 'setup_changed' }, 409);
    const account = results[results.length - 1].results[0];
    return jsonResponse({ ...(await loadSetup(env, account)), created: !existing }, 200);
  } catch (e) {
    console.error('admin_setup_failed', errorCode(e));
    return jsonResponse({ ok: false, error: 'setup_failed' }, 500);
  }
}

// POST /api/admin/account { email } or { accountId } or { customerId }: the account's current setup, or 404.
export async function handleAdminAccount(request, env, ctx, deps = {}) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  const read = await readJson(request);
  if (read.response) return read.response;
  const sel = parseSelector(read.body);
  if (sel.response) return sel.response;
  let emailKey = null;
  if (!sel.selector) {
    const email = parseEmail(read.body.email);
    if (!email.ok) return invalid('invalid_email');
    emailKey = accountEmailKey(email.email);
  }
  try {
    const found = await resolveAccount(env.DB, sel.selector, emailKey);
    if (found.response) return found.response;
    if (!found.account) return jsonResponse({ ok: false, error: 'account_not_found' }, 404);
    return jsonResponse(await loadSetup(env, found.account), 200);
  } catch (e) {
    console.error('admin_lookup_failed', errorCode(e));
    return jsonResponse({ ok: false, error: 'lookup_failed' }, 500);
  }
}

// POST /api/admin/probe { engine, prompt, search? }: asks one engine once and answers with what came back, its usage
// and the estimated cost. Stores nothing and logs neither the prompt nor the answer. With search: true the engine is
// asked in web search mode, as every daily check asks it (Phase 12A-2), and the answer adds mode, citations and
// searches; the cost then includes the search fee. search must be true or false when given. Without it the engine
// is asked without search: an owner diagnostic only (tools/admin.mjs sends search: true unless --plain).
// 200 { ok: false, error: 'unconfigured' } when the engine's key or model var is empty;
// 502 { ok: false, error: '<engine>_<code>' } when the engine fails.
// Phase 12B: an optional `runs` (a whole number 1 to MAX_RUNS, cut to the engine's maxRunsOf: its maxRuns, or 3 for a paced engine) asks that
// many times at once, as a daily check does with RUNS_PER_CHECK, and answers { ok, engine, label, runs, answers,
// costMicros, latencyMs }: answers in the order asked, each { ok: true, model, answer, usage, costMicros, latencyMs }
// (with mode, citations and searches when searching) or { ok: false, error }; costMicros is their sum. 502 with
// answer 1's error when every answer failed. Without `runs` the answer is as before.
// Phase 12D: `probe aioverview` asks Google AI Overviews through GOOGLE_AI_PROVIDER (it always searches); when Google
// showed no overview the answer is { ok: true, ..., answer: null, notShown: true } with the call's cost.
export async function handleAdminProbe(request, env, ctx, deps = {}) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  const fetchFn = deps.fetch || fetch;
  const read = await readJson(request);
  if (read.response) return read.response;
  const engine = engineById(read.body.engine);
  if (!engine) return invalid('invalid_engine', { allowed: ENGINE_IDS });
  const prompt = cleanText(read.body.prompt);
  if (prompt.length < 1 || prompt.length > MAX_PROMPT) return invalid('invalid_prompt');
  if (read.body.search !== undefined && typeof read.body.search !== 'boolean') return invalid('invalid_search');
  const search = read.body.search === true;
  const runs = read.body.runs;
  if (runs !== undefined && !(Number.isInteger(runs) && runs >= 1 && runs <= MAX_RUNS)) return invalid('invalid_runs', { max: MAX_RUNS });
  if (!configured(env, engine.id)) return jsonResponse({ ok: false, error: 'unconfigured' }, 200);
  if (runs !== undefined) return probeRuns(env, engine, prompt, search, Math.min(runs, maxRunsOf(engine)), fetchFn, deps.sleep);
  const started = Date.now();
  let result;
  try {
    result = await engine.ask(env, prompt, fetchFn, { search });
  } catch (e) {
    const code = e && typeof e.retryable === 'boolean' && /^[a-z]+_[a-z0-9_]+$/.test(e.message) ? e.message : `${engine.id}_error`;
    console.error('admin_probe_failed', code);
    return jsonResponse({ ok: false, error: code }, 502);
  }
  if (!result) return jsonResponse({ ok: false, error: 'unconfigured' }, 200);
  const out = {
    ok: true,
    engine: engine.id,
    label: engine.label,
    model: result.model,
    answer: result.answer,
    usage: result.usage,
    costMicros: estimateCostMicros(engine.id, result.pricedAs || result.model, result.usage, search ? result.searches : 0),
    latencyMs: Date.now() - started,
  };
  if (search) Object.assign(out, { mode: 'search', citations: result.citations || [], searches: result.searches || 0 });
  // Google AI Overviews (Phase 12D): Google showed no overview for the question; answer null, with the call's cost.
  if (result.notShown === true) Object.assign(out, { answer: null, notShown: true, citations: [] });
  return jsonResponse(out, 200);
}

const probeCode = (engine, e) => (e && typeof e.retryable === 'boolean' && /^[a-z]+_[a-z0-9_]+$/.test(e.message) ? e.message : `${engine.id}_error`);

// The probe with `runs` (Phase 12B): `n` answers, asked as a daily check asks them (settleRuns): at once, or one after
// another for a paced engine (Perplexity), whose `n` is at most PACED_MAX_RUNS. Stores nothing; logs error codes only.
async function probeRuns(env, engine, prompt, search, n, fetchFn, sleep) {
  const started = Date.now();
  const failed = reason => {
    const code = probeCode(engine, reason && reason.cause);
    console.error('admin_probe_failed', code);
    return { ok: false, error: code };
  };
  const one = async () => {
    const t0 = Date.now();
    let result;
    try {
      result = await engine.ask(env, prompt, fetchFn, { search });
    } catch (e) {
      throw Object.assign(new Error('ask_failed'), { cause: e });
    }
    if (!result) return { ok: false, error: 'unconfigured' };
    const out = {
      ok: true,
      model: result.model,
      answer: result.answer,
      usage: result.usage,
      costMicros: estimateCostMicros(engine.id, result.pricedAs || result.model, result.usage, search ? result.searches : 0),
      latencyMs: Date.now() - t0,
    };
    if (search) Object.assign(out, { mode: 'search', citations: result.citations || [], searches: result.searches || 0 });
    if (result.notShown === true) Object.assign(out, { answer: null, notShown: true, citations: [] });
    return out;
  };
  const answers = (await settleRuns(engine, n, one, { sleep })).map((s, i) => (s.status === 'fulfilled' ? s.value : failed(s.reason, i)));
  if (answers.every(a => !a.ok)) {
    return answers.every(a => a.error === 'unconfigured')
      ? jsonResponse({ ok: false, error: 'unconfigured' }, 200)
      : jsonResponse({ ok: false, error: answers.find(a => a.error !== 'unconfigured').error }, 502);
  }
  return jsonResponse({
    ok: true,
    engine: engine.id,
    label: engine.label,
    runs: n,
    answers,
    costMicros: answers.reduce((t, a) => t + (a.costMicros || 0), 0),
    latencyMs: Date.now() - started,
  }, 200);
}

export const TRIGGER_JOBS = Object.freeze(['daily', 'cleanup', 'digest', 'monthly']);

// POST /api/admin/trigger { job: 'daily' | 'cleanup' | 'digest' | 'monthly', day?, month?, retry? }: runs one
// scheduled job now, inline, and answers with a summary. `daily` only enqueues (and only when TRACKING_ENABLED is
// "true"); the queue does the checks. `day` (YYYY-MM-DD, UTC): for `daily` the run date, today (the default) or
// yesterday only, because the spend caps are counted per run date; for `digest` the day reported, yesterday by
// default and never a future day; `cleanup` and `monthly` take no day. `monthly` enqueues the monthly reports of
// `month` (YYYY-MM, a past month only; the month before by default), as the 03:00 cron does on the 2nd: brands
// that already have a draft, sending or sent report for it are left out; 409 raw_expired when the month's first
// day is before the RAW_RETENTION_DAYS cutoff. `retry: true` (daily only) re-runs that day's
// failed and skipped checks: see pipeline.js. deps.cleanup is the audit cleanup from worker/index.js.
export async function handleAdminTrigger(request, env, ctx, deps = {}) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  const fetchFn = deps.fetch || fetch;
  const now = deps.now || Date.now();
  const read = await readJson(request);
  if (read.response) return read.response;
  const { job, day, month, retry } = read.body;
  if (!TRIGGER_JOBS.includes(job)) return invalid('invalid_job', { allowed: TRIGGER_JOBS });
  const today = dayOf(now);
  const yesterday = dayOf(now - 24 * 60 * 60 * 1000);
  if (month !== undefined && (job !== 'monthly' || !isMonth(month) || month >= monthOf(now))) return invalid('invalid_month');
  if (day !== undefined) {
    if (!isDay(day) || job === 'cleanup' || job === 'monthly') return invalid('invalid_day');
    if (job === 'daily' && day !== today && day !== yesterday) return invalid('invalid_day', { allowed: [today, yesterday] });
    if (job === 'digest' && day > today) return invalid('invalid_day');
  }
  if (retry !== undefined && (typeof retry !== 'boolean' || job !== 'daily')) return invalid('invalid_retry');
  try {
    if (job === 'daily') {
      const out = await enqueueDaily(env, now, day || today, { retry: retry === true });
      return jsonResponse({ ok: true, job, ...out }, 200);
    }
    if (job === 'monthly') {
      const which = month || previousMonth(monthOf(now));
      // Retention has started deleting that month's raw checks: a report built now would disagree with itself.
      if (rawExpired(env, which, now)) return jsonResponse({ ok: false, error: 'raw_expired', job, month: which }, 409);
      const out = await enqueueMonthly(env, now, which);
      return jsonResponse({ ok: true, job, ...out }, 200);
    }
    if (job === 'cleanup') {
      if (deps.cleanup) await deps.cleanup(env, now);
      return jsonResponse({ ok: true, job, tracking: await cleanupTracking(env, now) }, 200);
    }
    const { checks, skipped, ...out } = await sendDigest(env, now, fetchFn, day);
    return jsonResponse({ ok: true, job, ...out }, 200);
  } catch (e) {
    console.error('admin_trigger_failed', job, errorCode(e));
    return jsonResponse({ ok: false, error: 'trigger_failed', job }, 500);
  }
}

// --- Team notes (Phase 7) ---

// One list of note texts: an array of at most MAX_NOTES strings, each 1 to MAX_NOTE characters after cleaning.
// A missing list is empty. Returns the cleaned list, or { reason, index } for the first bad entry.
function parseNoteList(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_NOTES) return { reason: `invalid_${name}` };
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const text = cleanText(value[i]);
    if (text.length < 1 || text.length > MAX_NOTE) return { reason: `invalid_${name}`, index: i };
    out.push(text);
  }
  return out;
}

// The notes of a POST /api/admin/notes body. Returns { notes } or { reason, ...where }.
export function parseNotes(body) {
  const readability = parseNoteList(body.readability, 'readability');
  if (!Array.isArray(readability)) return readability;
  const recommendations = parseNoteList(body.recommendations, 'recommendations');
  if (!Array.isArray(recommendations)) return recommendations;
  const descriptions = [];
  if (body.descriptions !== undefined) {
    if (!Array.isArray(body.descriptions) || body.descriptions.length > MAX_NOTES) return { reason: 'invalid_descriptions' };
    for (let i = 0; i < body.descriptions.length; i++) {
      const d = body.descriptions[i];
      if (!d || typeof d !== 'object' || Array.isArray(d)) return { reason: 'invalid_descriptions', index: i };
      if (!ENGINE_IDS.includes(d.engine)) return { reason: 'invalid_engine', index: i, allowed: ENGINE_IDS };
      if (descriptions.some(x => x.engine === d.engine)) return { reason: 'duplicate_engine', index: i };
      if (!NOTE_STATUSES.includes(d.status)) return { reason: 'invalid_status', index: i, allowed: NOTE_STATUSES };
      const text = cleanText(d.text);
      if (text.length < 1 || text.length > MAX_NOTE) return { reason: 'invalid_description_text', index: i };
      descriptions.push({ engine: d.engine, status: d.status, text });
    }
  }
  return { notes: { readability, recommendations, descriptions } };
}

// POST /api/admin/notes { brandId, month, readability: [text], recommendations: [text], descriptions: [{ engine, status, text }] }
// Replaces that brand and month's notes with these (an empty or missing list clears that kind). The month may be
// the current UTC month or an earlier one. Each text is 1 to
// 500 characters, at most 10 per list, one description per engine; status is correct, outdated or incorrect.
// 404 when the brand does not exist. D1 calls: 2 (the brand lookup, one batch for the delete and the inserts).
// Answers with the notes as stored.
export async function handleAdminNotes(request, env, ctx, deps = {}) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  const read = await readJson(request);
  if (read.response) return read.response;
  return saveNotes(env, read.body, deps.now || Date.now());
}

// The notes themselves, after the caller has authenticated the request and read its JSON body, for
// POST /api/admin/notes and POST /api/owner/notes alike. Returns the Response. D1 calls: 2.
export async function saveNotes(env, body, now = Date.now()) {
  if (!Number.isInteger(body.brandId) || body.brandId < 1) return invalid('invalid_brand_id');
  // Up to the current UTC month: a mistyped future month would otherwise stay the "latest" notes for good.
  if (!isMonth(body.month) || body.month > monthOf(now)) return invalid('invalid_month');
  const parsed = parseNotes(body);
  if (!parsed.notes) {
    const { reason, ...where } = parsed;
    return invalid(reason, where);
  }
  const { readability, recommendations, descriptions } = parsed.notes;
  const db = env.DB;
  try {
    const brand = await db.prepare('SELECT id, name FROM brands WHERE id = ?').bind(body.brandId).first();
    if (!brand) return jsonResponse({ ok: false, error: 'brand_not_found' }, 404);
    const insert = 'INSERT INTO team_notes (brand_id, month, kind, position, engine, status, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
    const writes = [db.prepare('DELETE FROM team_notes WHERE brand_id = ? AND month = ?').bind(brand.id, body.month)];
    readability.forEach((text, i) => writes.push(db.prepare(insert).bind(brand.id, body.month, 'readability', i + 1, null, null, text, now)));
    recommendations.forEach((text, i) => writes.push(db.prepare(insert).bind(brand.id, body.month, 'recommendation', i + 1, null, null, text, now)));
    descriptions.forEach((d, i) => writes.push(db.prepare(insert).bind(brand.id, body.month, 'description', i + 1, d.engine, d.status, d.text, now)));
    await db.batch(writes);
    return jsonResponse({ ok: true, brand: { id: brand.id, name: brand.name }, month: body.month, readability, recommendations, descriptions }, 200);
  } catch (e) {
    console.error('admin_notes_failed', errorCode(e));
    return jsonResponse({ ok: false, error: 'notes_failed' }, 500);
  }
}

// --- Monthly reports (Phase 7) ---

export const REPORT_ACTIONS = Object.freeze(['list', 'preview', 'send']);

// POST /api/admin/reports
//   { action: 'list', month? }   the reports (all months, or one), newest month first, without their text
//   { action: 'preview', id }    the report rebuilt now with the current notes: subject, text and html; sends nothing
//   { action: 'send', id }       rebuilds it with the current notes and emails the customer, once (409 already_sent after)
// preview and send render the report's stored snapshot (data_json) with the current notes and read no checks or
// mentions; a sent report's preview is the stored email exactly as sent. A report that was never built (status
// failed) answers 409 report_failed with its reason; send also answers 409 already_sent, send_in_progress,
// inactive or inactive_brand, and 502 send_failed. See worker/lib/monthly.js.
export async function handleAdminReports(request, env, ctx, deps = {}) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  const now = deps.now || Date.now();
  const read = await readJson(request);
  if (read.response) return read.response;
  const { action, month, id } = read.body;
  if (!REPORT_ACTIONS.includes(action)) return invalid('invalid_action', { allowed: REPORT_ACTIONS });
  if (action === 'list' && month !== undefined && !isMonth(month)) return invalid('invalid_month');
  if (action !== 'list' && (!Number.isInteger(id) || id < 1)) return invalid('invalid_id');
  try {
    const out = action === 'list' ? await listReports(env, month)
      : action === 'preview' ? await previewReport(env, id)
        : await sendReport(env, id, now, deps.fetch || fetch);
    return jsonResponse(out.body, out.status);
  } catch (e) {
    console.error('admin_reports_failed', action, errorCode(e));
    return jsonResponse({ ok: false, error: 'reports_failed', action }, 500);
  }
}
