// The customer's own setup (Phase 11A, D13 as amended, D14 to D18): GET and POST /api/dashboard/setup,
// POST /api/dashboard/suggest and POST /api/dashboard/help. All are `auth: true` routes: the router resolves the
// session and passes the signed-in account (worker/lib/auth.js getSession, a full account row), and answers 403
// owner_view_read_only to every non-GET request in the owner's "View as customer" session.
//
// - No endpoint takes an account id, and no brand or question id is read from the client: every read and write is
//   scoped by the session's account. A save goes through setupAccount (worker/lib/admin.js) with the account row
//   already loaded, so the token API's validation, plan limits and replace rules apply unchanged; the customer's
//   saves add the brand lock (a live brand cannot be removed or have its website changed, D16) and the version rule.
// - Day limits per account (D17), counted in rate_limits by UTC day (limits.js withinDayLimit): 20 saves, 10
//   suggestion requests, 3 help requests.
// - Customer text (business names, questions, competitor names, help messages) never reaches a log line: logs carry
//   the account id and a status. Only the owner's emails carry it, escaped (checkout.js notifyOwner).
// - D1 calls per request, the router's session lookup included: GET setup 2, POST setup 5 at most (the day limit and
//   setupAccount's 3), suggest 3 (one batch for the day limit and the spend caps, then the usage upsert), help 3 (the
//   day limit and the insert).
import { jsonResponse } from './http.js';
import { readJson, setupAccount } from './admin.js';
import { parseBrand, cleanText } from './validate.js';
import { canRun, limitsFor, costCapUsd, capOf, checkedPromptIds, DAY_SPEND_SQL, daySpendArgs } from './plans.js';
import { planEngines } from './dashboard.js';
import { withinDayLimit, dayLimitStatement } from './limits.js';
import { ENGINE_IDS } from './engines/index.js';
import { suggestQuestions, templateQuestions } from './suggest.js';
import { configuredValue } from './engines/http.js';
import { dayOf } from './pipeline.js';
import { notifyOwner } from './checkout.js';
import { TIERS } from './stripe.js';
import { OWNER_PATH } from './auth.js';

export const SAVES_PER_DAY = 20;
export const SUGGESTIONS_PER_DAY = 10;
export const HELP_PER_DAY = 3;
export const REMOVED_MAX = 50;
export const MAX_HELP_MESSAGE = 1000;
export const HELP_TOPICS = Object.freeze(['setup', 'questions', 'website', 'other']);
export const SETUP_FIELDS = Object.freeze(['version', 'brands']);
export const SUGGEST_FIELDS = Object.freeze(['name', 'domain', 'category', 'location']);
export const HELP_FIELDS = Object.freeze(['topic', 'message']);
export const SETUP_DONE_SUBJECT = id => `Customer set up: account ${id}`;
export const HELP_SUBJECT = id => `Help requested: account ${id}`;

const DAY_MS = 24 * 60 * 60 * 1000;
// Wording approved by the owner (11D, O29, 2026-11-23).
const MSG = {
  read_only: 'Your subscription is not active at the moment, so your questions cannot be changed. Your past results stay readable.',
  setup_changed: 'This setup was changed in another window or by Legible. Reload to see the latest version.',
  setup_incomplete: 'Add your business and at least one question before you start your checks.',
  edit_limit: `You have saved changes ${SAVES_PER_DAY} times today, the most allowed in one day. You can save again after midnight UTC.`,
  help_limit: `You have sent ${HELP_PER_DAY} help requests today, the most allowed in one day. Please email contact@legibletechnologies.com instead.`,
};
const fail = (error, status, extra = {}) => jsonResponse({ ok: false, error, ...(MSG[error] ? { message: MSG[error] } : {}), ...extra }, status);
const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);
const parseList = json => { try { const v = JSON.parse(json); return Array.isArray(v) ? v : []; } catch { return []; } };
const planName = tier => (Object.hasOwn(TIERS, tier) ? TIERS[tier].name : String(tier || ''));
const sameOrigin = request => {
  const origin = request.headers.get('Origin');
  return !!origin && origin === new URL(request.url).origin;
};
const waitFor = (ctx, work) => {
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work);
  return work;
};

// A POST's body after the Origin check (the router has checked it too), with only the `allowed` fields. Returns
// { body } or { response }: 403 forbidden, 413 too_large, 400 invalid_json or invalid_field.
async function postBody(request, allowed) {
  if (!sameOrigin(request)) return { response: jsonResponse({ error: 'forbidden' }, 403) };
  const read = await readJson(request);
  if (read.response) return read;
  if (Object.keys(read.body).some(k => !allowed.includes(k))) return { response: fail('invalid_field', 400, { allowed }) };
  return read;
}

// --- GET /api/dashboard/setup ---

// The account's setup as the editor needs it:
// { setup, version, setupAt, setupBy, readOnly, limits: { prompts, brands, competitors, promptsUsed }, engines,
//   savesLeftToday,
//   brands: [{ id, name, domain, aliases, category, location, locked, lockedFields, prompts: [{ id, kind, text, checked }],
//     competitors: [{ name, aliases }] }],
//   removed: [{ id, brandId, kind, text }] }
// version is accounts.setup_at (null before the first save), which a save must send back; setupAt is the same time
// as an ISO string (the last change) and setupBy who made it: 'customer', 'owner' (Legible, in the owner area),
// 'token' (the admin tool), or null (before the first save, or saved before migration 0011). lockedFields: the
// brand's fields only Legible can change, ['name', 'domain'] once the account is set up (the editor shows them
// read-only with "Ask Legible to change this"); [] before. locked: the brand's
// website and name cannot be changed or the brand removed here (every brand, once the account is set up). removed: the
// switched-off questions of active brands, newest first, at most REMOVED_MAX. checked (Phase 12A): false for a
// question beyond the plan's question limit (paused), by the daily fan-out's rule (plans.js checkedPromptIds).
// D1 calls: 2 (the session and one batch).
export async function handleSetupRead(request, env, ctx, account, deps = {}) {
  const now = deps.now || Date.now();
  const db = env.DB;
  try {
    const [brands, prompts, competitors, removed, saves] = await db.batch([
      db.prepare('SELECT id, name, domain, aliases_json, category, location FROM brands WHERE account_id = ? AND active = 1 ORDER BY id').bind(account.id),
      db.prepare('SELECT p.id, p.brand_id, p.kind, p.text FROM prompts p JOIN brands b ON b.id = p.brand_id WHERE p.account_id = ? AND p.active = 1 AND b.account_id = ? AND b.active = 1 ORDER BY p.id')
        .bind(account.id, account.id),
      db.prepare('SELECT c.brand_id, c.name, c.aliases_json FROM competitors c JOIN brands b ON b.id = c.brand_id WHERE b.account_id = ? AND b.active = 1 ORDER BY c.id').bind(account.id),
      db.prepare(`SELECT p.id, p.brand_id, p.kind, p.text FROM prompts p JOIN brands b ON b.id = p.brand_id
        WHERE p.account_id = ? AND p.active = 0 AND b.account_id = ? AND b.active = 1 ORDER BY p.id DESC LIMIT ${REMOVED_MAX}`).bind(account.id, account.id),
      db.prepare('SELECT count FROM rate_limits WHERE key = ? AND window_start = ?').bind(`setup-day:${account.id}`, Math.floor(now / DAY_MS) * DAY_MS),
    ]);
    const limits = limitsFor(account);
    const setup = account.setup_at != null;
    const used = (saves.results[0] && saves.results[0].count) || 0;
    // Phase 12A: the questions beyond the plan's limit are paused (checked: false), by the fan-out's rule.
    const checked = checkedPromptIds(limits ? limits.prompts : 0, prompts.results.map(p => ({ id: p.id, brandId: p.brand_id })));
    return jsonResponse({
      setup,
      version: account.setup_at ?? null,
      setupAt: account.setup_at == null ? null : new Date(account.setup_at).toISOString(),
      setupBy: account.setup_by ?? null,
      readOnly: !canRun(account.status),
      limits: {
        prompts: limits ? limits.prompts : 0,
        brands: limits ? limits.brands : 0,
        competitors: limits ? limits.competitors : 0,
        promptsUsed: prompts.results.length,
      },
      engines: planEngines(env, account),
      savesLeftToday: Math.max(0, SAVES_PER_DAY - used),
      brands: brands.results.map(b => ({
        id: b.id,
        name: b.name,
        domain: b.domain,
        aliases: parseList(b.aliases_json),
        category: b.category ?? null,
        location: b.location ?? null,
        locked: setup,
        lockedFields: setup ? ['name', 'domain'] : [],
        prompts: prompts.results.filter(p => p.brand_id === b.id).map(p => ({ id: p.id, kind: p.kind, text: p.text, checked: checked.has(p.id) })),
        competitors: competitors.results.filter(c => c.brand_id === b.id).map(c => ({ name: c.name, aliases: parseList(c.aliases_json) })),
      })),
      removed: removed.results.map(p => ({ id: p.id, brandId: p.brand_id, kind: p.kind, text: p.text })),
    }, 200);
  } catch (e) {
    console.error('customer_setup_read_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// --- POST /api/dashboard/setup ---

// True when the brands list has at least one brand with at least one question (what a first setup needs).
const hasQuestion = brands => Array.isArray(brands)
  && brands.some(b => b && typeof b === 'object' && Array.isArray(b.prompts) && b.prompts.length > 0);

// The owner's email after a customer's first setup: plan, brands and websites, and the question count, never the
// question texts. Every line is escaped in the HTML part (notifyOwner).
export function setupDoneLines(account, setup, origin) {
  return [
    SETUP_DONE_SUBJECT(account.id),
    `Account id: ${account.id}`,
    `Email: ${account.email}`,
    `Plan: ${planName(account.tier)}`,
    ...(setup.brands || []).map(b => `Brand: ${b.name} (${b.domain})`),
    `Questions: ${setup.account ? setup.account.promptsUsed : 0}`,
    `Review the setup in the owner area: ${origin}${OWNER_PATH}`,
  ];
}

// { version, brands }: the account's whole setup, as POST /api/admin/accounts takes `brands`. Any other field is 400
// invalid_field. 403 read_only when the status cannot run checks; 409 setup_changed when `version` is not the
// account's setup_at (null before the first save), checked against the session row first and then again inside
// setupAccount's write batch (opts.version), so of two saves made from the same version only the first is written;
// 400 setup_incomplete on the first save without a brand with a
// question; 429 edit_limit past SAVES_PER_DAY saves (each attempt that gets this far counts). Then setupAccount
// with the account row, the brand lock once the account is set up, and setup_by 'customer': its answers and
// errors (over_limit, brand_locked, invalid_*, duplicate_*) as they are. After the first successful save the owner
// is emailed once ("Customer set up: account <id>"). Every save logs `customer_setup account=<id> status=<code>`.
// D1 calls: 5 at most (the session, the day limit, setupAccount's 3).
export async function handleSetupSave(request, env, ctx, account, deps = {}) {
  const now = deps.now || Date.now();
  if (account.owner_view === 1) return jsonResponse({ error: 'owner_view_read_only' }, 403);
  const read = await postBody(request, SETUP_FIELDS);
  let res;
  if (read.response) res = read.response;
  else if (!canRun(account.status)) res = fail('read_only', 403);
  else if ((read.body.version ?? null) !== (account.setup_at ?? null)) res = fail('setup_changed', 409);
  else if (account.setup_at == null && !hasQuestion(read.body.brands)) res = fail('setup_incomplete', 400);
  else {
    try {
      if (!(await withinDayLimit(env.DB, `setup-day:${account.id}`, SAVES_PER_DAY, now))) res = fail('edit_limit', 429);
    } catch (e) {
      console.error('customer_setup_limit_failed', errorCode(e));
      res = fail('server_error', 500);
    }
    if (!res) {
      res = await setupAccount(env, { brands: read.body.brands }, now, {
        account, lockBrands: account.setup_at != null, setupBy: 'customer', version: account.setup_at ?? null,
      });
      // Another save landed between the session read and this one's write batch: nothing was written.
      if (res.status === 409) res = fail('setup_changed', 409);
      if (res.status === 200 && account.setup_at == null) {
        const setup = await res.clone().json();
        const origin = new URL(request.url).origin;
        waitFor(ctx, notifyOwner(env, deps.fetch || fetch, SETUP_DONE_SUBJECT(account.id), setupDoneLines(account, setup, origin)));
      }
    }
  }
  console.log('customer_setup', `account=${account.id}`, `status=${res.status}`);
  return res;
}

// --- POST /api/dashboard/suggest ---

const USAGE_UPSERT = 'INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (?, ?, ?, 1, ?) ' +
  'ON CONFLICT(account_id, engine, day) DO UPDATE SET calls = calls + 1, cost_micros = cost_micros + excluded.cost_micros';

// { name, domain, category?, location? }, checked by the brand rules (parseBrand: 400 invalid_brand_name,
// invalid_brand_domain, invalid_brand_category, invalid_brand_location; any other field 400 invalid_field).
// 403 read_only. Otherwise always 200 { ok, templates: [{ kind, text }], ai: [{ kind, text }], source: 'ai' |
// 'templates', reason, limited }, the two lists apart: `templates` always; `ai` the model's suggestions (suggest.js),
// none repeating a template or each other, empty when no call was made or it failed. No call is made past
// SUGGESTIONS_PER_DAY requests (reason 'limited', limited: true), with SUGGEST_MODEL empty ('unconfigured'), or when
// the account's monthly cap (costCapUsd) or the shared DAILY_SPEND_CAP_USD is reached, as a daily check is skipped
// ('cost_cap'); otherwise `reason` is null, or the call's fallback reason (suggest.js). An answered model call
// adds its cost to usage_daily (engine anthropic, calls + 1), so the spend caps and the digest count it; a call
// that timed out adds a conservative estimate (suggest.js timeoutCostMicros).
// D1 calls: 3 (the session, one batch for the day limit and the two spend figures, the usage upsert).
export async function handleSuggest(request, env, ctx, account, deps = {}) {
  const now = deps.now || Date.now();
  if (account.owner_view === 1) return jsonResponse({ error: 'owner_view_read_only' }, 403);
  const read = await postBody(request, SUGGEST_FIELDS);
  if (read.response) return read.response;
  if (!canRun(account.status)) return fail('read_only', 403);
  const { name, domain, category, location } = read.body;
  const brand = parseBrand({ name, domain, category, location });
  if (!brand.ok) return fail(brand.reason, 400);
  const input = { name: brand.name, domain: brand.domain, category: brand.category || '', location: brand.location || '' };
  // One batch: the day's count, and the spend the two caps compare (as a daily check does, pipeline.js handleCheck):
  // this account's spend this UTC month, and everyone's spend today, free previews included (DAY_SPEND_SQL, Phase 12B).
  const day = dayOf(now);
  let within;
  let capped;
  try {
    const db = env.DB;
    const [count, spend] = await db.batch([
      dayLimitStatement(db, `suggest-day:${account.id}`, now),
      db.prepare(`SELECT (SELECT COALESCE(SUM(cost_micros), 0) FROM usage_daily WHERE account_id = ? AND engine IN (${ENGINE_IDS.map(() => '?').join(', ')}) AND day >= ? AND day <= ?) AS month_micros,
          ${DAY_SPEND_SQL} AS day_micros`)
        .bind(account.id, ...ENGINE_IDS, `${day.slice(0, 8)}01`, day, ...daySpendArgs(day)),
    ]);
    within = ((count.results[0] && count.results[0].count) || 1) <= SUGGESTIONS_PER_DAY;
    const s = spend.results[0] || { month_micros: 0, day_micros: 0 };
    capped = s.month_micros >= costCapUsd(env, account) * 1e6 || s.day_micros >= capOf(env.DAILY_SPEND_CAP_USD) * 1e6;
  } catch (e) {
    console.error('customer_suggest_limit_failed', errorCode(e));
    return fail('server_error', 500);
  }
  const templatesOnly = reason => jsonResponse({ ok: true, templates: templateQuestions(input), ai: [], source: 'templates', reason, limited: !within }, 200);
  if (!within) return templatesOnly('limited');
  if (!configuredValue(env.SUGGEST_MODEL)) return templatesOnly('unconfigured');
  if (capped) {
    console.log('customer_suggest', `account=${account.id}`, 'source=templates', 'reason=cost_cap');
    return templatesOnly('cost_cap');
  }
  const out = await suggestQuestions(env, input, deps.fetch || fetch);
  if (out.costMicros > 0 || out.source === 'ai') {
    try {
      await env.DB.prepare(USAGE_UPSERT).bind(account.id, 'anthropic', dayOf(now), out.costMicros).run();
    } catch (e) {
      console.error('customer_suggest_usage_failed', errorCode(e));
    }
  }
  console.log('customer_suggest', `account=${account.id}`, `source=${out.source}`);
  return jsonResponse({ ok: true, templates: out.templates, ai: out.ai, source: out.source, reason: out.reason, limited: false }, 200);
}

// --- POST /api/dashboard/help ---

const TOPIC_WORDS = Object.freeze({ setup: 'Setting up', questions: 'Questions', website: 'Name or website change', other: 'Something else' });

// The owner's email for a help request: who, their plan and whether they are set up, the topic and the message.
// Every line is escaped in the HTML part (notifyOwner).
export function helpLines(account, request, origin) {
  return [
    HELP_SUBJECT(account.id),
    `Account id: ${account.id}`,
    `Email: ${account.email}`,
    `Plan: ${planName(account.tier)}`,
    `Set up: ${account.setup_at != null ? 'yes' : 'not yet'}`,
    `Topic: ${TOPIC_WORDS[request.topic]}`,
    `Message: ${request.message || '(none)'}`,
    `Request: ${request.id}. Mark it resolved in the owner area: ${origin}${OWNER_PATH}`,
  ];
}

// { topic, message? }: topic is setup, questions, website or other (400 invalid_topic); message is optional text,
// 0 to MAX_HELP_MESSAGE characters after cleaning (400 invalid_message). Any other field is 400 invalid_field.
// 429 help_limit past HELP_PER_DAY requests. Read-only accounts may ask too. Stores a help_requests row and emails
// OWNER_NOTIFY_EMAIL ("Help requested: account <id>") after the answer. 200 { ok: true }.
// D1 calls: 3 (the session, the day limit, the insert).
export async function handleHelp(request, env, ctx, account, deps = {}) {
  const now = deps.now || Date.now();
  if (account.owner_view === 1) return jsonResponse({ error: 'owner_view_read_only' }, 403);
  const read = await postBody(request, HELP_FIELDS);
  if (read.response) return read.response;
  const { topic } = read.body;
  if (!HELP_TOPICS.includes(topic)) return fail('invalid_topic', 400, { allowed: HELP_TOPICS });
  const raw = read.body.message;
  if (raw !== undefined && raw !== null && typeof raw !== 'string') return fail('invalid_message', 400);
  const message = cleanText(raw ?? '');
  if (message.length > MAX_HELP_MESSAGE) return fail('invalid_message', 400);
  try {
    if (!(await withinDayLimit(env.DB, `help-day:${account.id}`, HELP_PER_DAY, now))) {
      console.log('customer_help', `account=${account.id}`, 'status=429');
      return fail('help_limit', 429);
    }
    const id = await env.DB.prepare('INSERT INTO help_requests (account_id, topic, message, created_at) VALUES (?, ?, ?, ?) RETURNING id')
      .bind(account.id, topic, message || null, now).first('id');
    const origin = new URL(request.url).origin;
    waitFor(ctx, notifyOwner(env, deps.fetch || fetch, HELP_SUBJECT(account.id), helpLines(account, { id, topic, message }, origin)));
    console.log('customer_help', `account=${account.id}`, `request=${id}`, 'status=200');
    return jsonResponse({ ok: true }, 200);
  } catch (e) {
    console.error('customer_help_failed', errorCode(e));
    return fail('server_error', 500);
  }
}
