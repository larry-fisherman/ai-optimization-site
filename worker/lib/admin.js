// /api/admin/*: owner-only account setup, used through tools/admin.mjs. Authenticated by a bearer token
// (ADMIN_API_TOKEN), not by Origin. Customers cannot edit brands, prompts or competitors.
import { jsonResponse } from './http.js';
import { timingSafeEqual } from './stripe.js';
import { parseEmail, parseBrand, accountEmailKey, cleanText, MAX_PROMPT } from './validate.js';
import { ENGINE_IDS, engineById, configured } from './engines/index.js';
import { estimateCostMicros } from './engines/pricing.js';
import {
  ACCOUNT_TIERS, ACCOUNT_STATUSES, limitsFor, enginesFor, parseLimits, overLimit, canRun,
} from './plans.js';
import { enqueueDaily, sendDigest, dayOf, isDay } from './pipeline.js';
import { cleanupTracking } from './retention.js';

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

// Returns { body } or { response }.
async function readJson(request) {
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
    db.prepare('SELECT id, name, domain, aliases_json FROM brands WHERE account_id = ? AND active = 1 ORDER BY id').bind(account.id),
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
  const now = deps.now || Date.now();
  const read = await readJson(request);
  if (read.response) return read.response;
  const body = read.body;

  const sel = parseSelector(body);
  if (sel.response) return sel.response;
  let email = null;
  if (body.email !== undefined || !sel.selector) {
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
  const brands = [];
  for (let i = 0; i < body.brands.length; i++) {
    const b = parseBrand(body.brands[i]);
    if (!b.ok) {
      const { ok, reason, ...where } = b; // where: { prompt: index } or { competitor: index } when it applies
      return invalid(reason, { brand: i, ...where });
    }
    if (brands.some(o => o.domain === b.domain)) return invalid('duplicate_brand', { brand: i });
    brands.push(b);
  }

  const db = env.DB;
  try {
    const emailKey = email ? accountEmailKey(email.email) : null;
    const found = await resolveAccount(db, sel.selector, emailKey);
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
        db.prepare('SELECT id, domain, active FROM brands WHERE account_id = ? ORDER BY id').bind(existing.id),
        db.prepare('SELECT id, brand_id, kind, text FROM prompts WHERE account_id = ? ORDER BY id').bind(existing.id),
      ]);
      oldBrands = b.results;
      oldPrompts = p.results;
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
    if (existing) {
      writes.push(db.prepare('UPDATE accounts SET tier = ?, status = ?, limits_json = ?, setup_at = ?, inactive_since = ?, updated_at = ? WHERE id = ?')
        .bind(tier, status, limitsJsonNext, now, inactive, now, existing.id));
    } else {
      writes.push(db.prepare(
        'INSERT INTO accounts (customer_id, email, normalised_email, tier, status, limits_json, setup_at, inactive_since, created_at, updated_at) VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(email.email, emailKey, tier, status, limitsJsonNext, now, inactive, now, now));
    }

    // Brands: keep the ones listed (matched by domain), add the new ones, deactivate the rest.
    const brandIdByDomain = new Map(oldBrands.map(b => [b.domain, b.id])); // a repeated domain resolves to the newest row
    writes.push(db.prepare(`UPDATE brands SET active = 0 WHERE account_id = ${acc.sql}`).bind(...acc.args));
    for (const b of brands) {
      const id = brandIdByDomain.get(b.domain);
      if (id) {
        b.ref = { sql: '?', args: [id] };
        writes.push(db.prepare('UPDATE brands SET name = ?, aliases_json = ?, active = 1 WHERE id = ?').bind(b.name, JSON.stringify(b.aliases), id));
      } else {
        b.ref = { sql: `(SELECT MAX(id) FROM brands WHERE account_id = ${acc.sql} AND domain = ?)`, args: [...acc.args, b.domain] };
        writes.push(db.prepare(`INSERT INTO brands (account_id, name, domain, aliases_json, active, created_at) VALUES (${acc.sql}, ?, ?, ?, 1, ?)`)
          .bind(...acc.args, b.name, b.domain, JSON.stringify(b.aliases), now));
      }
      b.id = id || null;
    }

    // Prompts: keep the ones listed (matched by brand, kind and text), add the new ones, deactivate the rest.
    // Competitors carry no history, so each listed brand's are replaced.
    const promptKey = (brandId, kind, text) => `${brandId}\n${kind}\n${text}`;
    const promptIdByKey = new Map(oldPrompts.map(p => [promptKey(p.brand_id, p.kind, p.text), p.id]));
    writes.push(db.prepare(`UPDATE prompts SET active = 0 WHERE account_id = ${acc.sql}`).bind(...acc.args));
    for (const b of brands) {
      for (const p of b.prompts) {
        const id = b.id ? promptIdByKey.get(promptKey(b.id, p.kind, p.text)) : undefined;
        writes.push(id
          ? db.prepare('UPDATE prompts SET active = 1 WHERE id = ?').bind(id)
          : db.prepare(`INSERT INTO prompts (account_id, brand_id, kind, text, active, created_at) VALUES (${acc.sql}, ${b.ref.sql}, ?, ?, 1, ?)`)
            .bind(...acc.args, ...b.ref.args, p.kind, p.text, now));
      }
      writes.push(db.prepare(`DELETE FROM competitors WHERE brand_id = ${b.ref.sql}`).bind(...b.ref.args));
      for (const c of b.competitors) {
        writes.push(db.prepare(`INSERT INTO competitors (brand_id, name, aliases_json, created_at) VALUES (${b.ref.sql}, ?, ?, ?)`)
          .bind(...b.ref.args, c.name, JSON.stringify(c.aliases), now));
      }
    }
    writes.push(db.prepare(`SELECT * FROM accounts WHERE id = ${acc.sql}`).bind(...acc.args));
    const results = await db.batch(writes);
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

// POST /api/admin/probe { engine, prompt }: asks one engine once and answers with what came back, its usage
// and the estimated cost. Stores nothing and logs neither the prompt nor the answer.
// 200 { ok: false, error: 'unconfigured' } when the engine's key or model var is empty;
// 502 { ok: false, error: '<engine>_<code>' } when the engine fails.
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
  if (!configured(env, engine.id)) return jsonResponse({ ok: false, error: 'unconfigured' }, 200);
  const started = Date.now();
  let result;
  try {
    result = await engine.ask(env, prompt, fetchFn);
  } catch (e) {
    const code = e && typeof e.retryable === 'boolean' && /^[a-z]+_[a-z0-9_]+$/.test(e.message) ? e.message : `${engine.id}_error`;
    console.error('admin_probe_failed', code);
    return jsonResponse({ ok: false, error: code }, 502);
  }
  if (!result) return jsonResponse({ ok: false, error: 'unconfigured' }, 200);
  return jsonResponse({
    ok: true,
    engine: engine.id,
    label: engine.label,
    model: result.model,
    answer: result.answer,
    usage: result.usage,
    costMicros: estimateCostMicros(engine.id, result.pricedAs || result.model, result.usage),
    latencyMs: Date.now() - started,
  }, 200);
}

export const TRIGGER_JOBS = Object.freeze(['daily', 'cleanup', 'digest']);

// POST /api/admin/trigger { job: 'daily' | 'cleanup' | 'digest', day?, retry? }: runs one scheduled job now,
// inline, and answers with a summary. `daily` only enqueues (and only when TRACKING_ENABLED is "true"); the queue
// does the checks. `day` (YYYY-MM-DD, UTC): for `daily` the run date, today (the default) or yesterday only,
// because the spend caps are counted per run date; for `digest` the day reported, yesterday by default and
// never a future day; `cleanup` takes no day. `retry: true` (daily only) re-runs that day's failed and skipped
// checks: see pipeline.js. deps.cleanup is the audit cleanup from worker/index.js.
export async function handleAdminTrigger(request, env, ctx, deps = {}) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  const fetchFn = deps.fetch || fetch;
  const now = deps.now || Date.now();
  const read = await readJson(request);
  if (read.response) return read.response;
  const { job, day, retry } = read.body;
  if (!TRIGGER_JOBS.includes(job)) return invalid('invalid_job', { allowed: TRIGGER_JOBS });
  const today = dayOf(now);
  const yesterday = dayOf(now - 24 * 60 * 60 * 1000);
  if (day !== undefined) {
    if (!isDay(day) || job === 'cleanup') return invalid('invalid_day');
    if (job === 'daily' && day !== today && day !== yesterday) return invalid('invalid_day', { allowed: [today, yesterday] });
    if (job === 'digest' && day > today) return invalid('invalid_day');
  }
  if (retry !== undefined && (typeof retry !== 'boolean' || job !== 'daily')) return invalid('invalid_retry');
  try {
    if (job === 'daily') {
      const out = await enqueueDaily(env, now, day || today, { retry: retry === true });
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
