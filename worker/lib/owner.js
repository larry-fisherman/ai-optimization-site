// The owner area's API (Phase 10D): /api/owner/*, the `owner: true` routes. The router has already checked the
// owner session (worker/lib/auth.js requireOwner: the owner cookie, a kind = 'owner' session row, an address still
// in OWNER_EMAILS) and passes { email } as the fourth argument. A customer session never gets here, and these
// handlers never read the customer cookie.
//
// - Every write is a POST, Origin-checked by the router and again here; every answer is JSON with
//   Cache-Control: no-store (jsonResponse); no CORS header is ever sent, so another site cannot read an answer.
// - Every query names what it reads explicitly: an account by its id, a brand by its id, a report by its id; the
//   accounts list is the one query that reads every account, which is what it is for.
// - Setup, notes, reports and the day's figures reuse the token API's code (admin.js setupAccount and saveNotes,
//   monthly.js listReports, previewReport and sendReport, pipeline.js buildDigest), so the rules are the same.
// - D1 calls per request, the router's session lookup included: accounts 2, account 4, setup 5, view-as 2, notes
//   2 (read) or 3 (save), reports 2, report 2, send 4, today 3, me 1, help 2, help resolve 2, brand domain 2, brand
//   name 2, account engines 2, account checks 2. D1
//   Free allows 50.
// The tables are those of the daily checks; dates are UTC days (YYYY-MM-DD) and months (YYYY-MM).
import { jsonResponse } from './http.js';
import { limitsFor, enginesFor, checksPaused, PLAN_PRICE_USD, EXTRA_ENGINES_KEY, PAUSED_KEY } from './plans.js';
import { ENGINES } from './engines/index.js';
import { dayOf, isDay, buildDigest } from './pipeline.js';
import { isMonth, monthOf, listReports, previewReport, sendReport } from './monthly.js';
import { loadSetup, setupAccount, saveNotes, readJson } from './admin.js';
import { parseDomain, parseName } from './validate.js';
import { createOwnerView, sessionCookie, readSessionCookie, ownerEmails } from './auth.js';

export const ACCOUNTS_MAX = 500;
export const ACCOUNT_REPORTS_MAX = 240; // 10 brands x 24 months, the longest reports are kept
export const RECENT_DAYS = 7;
export const ACCOUNT_HELP_MAX = 20;
export const HELP_LIST_MAX = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const ID = /^[1-9]\d{0,15}$/;

const fail = (error, status, extra = {}) => jsonResponse({ ok: false, error, ...extra }, status);
const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);
const iso = ms => (ms == null ? null : new Date(ms).toISOString());
// Micro-dollars to dollars, as a number with 4 decimals (the owner area is not public copy).
export const usd = micros => Math.round((Number(micros) || 0) / 100) / 10000;
// This month's spend projected to the whole UTC month (Phase 12A): month-to-date spend divided by the UTC days
// elapsed (today counts as one) times the days in the month. Dollars with 4 decimals, like usd. null before
// PROJECTION_FROM_DAY: one or two days (the first partly run) multiplied by 30 would mislead.
export const PROJECTION_FROM_DAY = 3;
export function projectedUsd(micros, now) {
  const d = new Date(now);
  const elapsed = d.getUTCDate();
  if (elapsed < PROJECTION_FROM_DAY) return null;
  const days = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  return usd(((Number(micros) || 0) / elapsed) * days);
}
const sameOrigin = request => {
  const origin = request.headers.get('Origin');
  return !!origin && origin === new URL(request.url).origin;
};
// A positive whole-number id from the query string, or null.
const queryId = (request, name) => {
  const v = new URL(request.url).searchParams.get(name);
  return v !== null && ID.test(v) ? Number(v) : null;
};
// Labels for every engine, so the page can name the engines of any plan.
const engineLabels = () => ENGINES.map(e => ({ id: e.id, label: e.label }));

// Who did what, without an address: every owner write logs one line, `owner_action <action> <targets> owner=<n>
// status=<http status>`, where n is the 1-based position of the owner's address in OWNER_EMAILS (0 if it has just
// been removed). Read with `npx wrangler tail [--env staging]`. Targets are ids and months only, never free text.
export function ownerNumber(env, owner) {
  return ownerEmails(env).indexOf(owner && owner.email) + 1;
}
function logAction(env, owner, action, targets, status) {
  console.log('owner_action', action, ...targets, `owner=${ownerNumber(env, owner)}`, `status=${status}`);
}
const idOrDash = v => (Number.isInteger(v) && v > 0 ? String(v) : '-');

// A POST's body after the Origin check. Returns { body } or { response }.
async function postBody(request) {
  if (!sameOrigin(request)) return { response: jsonResponse({ error: 'forbidden' }, 403) };
  return readJson(request);
}

// GET /api/owner/me: who is signed in to the owner area. { email }. D1 calls: 1 (the router's).
export function handleOwnerMe(request, env, ctx, owner) {
  return jsonResponse({ email: owner.email }, 200);
}

// GET /api/owner/accounts: every account, newest first, at most ACCOUNTS_MAX (truncated: true when there are more):
// { accounts: [{ id, email, customerId, tier, status, setup, setupAt, setupBy, brands, promptsUsed, promptsAllowed,
//   lastCheckAt, spendUsd, projectedUsd, planPriceUsd, latestReport: { month, status } | null, helpOpen }], month,
// truncated }. promptsUsed counts the active prompts of active brands (as the plan limit does); spendUsd is the
// month-to-date API spend (usage_daily, UTC month); projectedUsd is that spend projected to the whole month
// (projectedUsd above; null on the 1st and 2nd) and planPriceUsd the plan's monthly price (PLAN_PRICE_USD; null for Enterprise); setupBy is who saved the setup last ('customer', 'owner', 'token', or null before migration 0011);
// paused is true when the owner has paused the account's checks (limits_json.paused, plans.js checksPaused);
// helpOpen counts the account's unresolved help requests. One query: each figure is a subquery on an index (brands,
// prompts (account_id, active), checks (account_id, run_date), usage_daily's key, reports (account_id, status),
// help_requests (account_id, resolved_at)). D1 calls: 2.
export async function handleOwnerAccounts(request, env, ctx, owner, deps = {}) {
  const now = deps.now || Date.now();
  const month = monthOf(now);
  try {
    const rows = (await env.DB.prepare(`SELECT a.id, a.email, a.customer_id, a.tier, a.status, a.limits_json, a.setup_at, a.setup_by,
        (SELECT COUNT(*) FROM brands b WHERE b.account_id = a.id AND b.active = 1) AS brands,
        (SELECT COUNT(*) FROM prompts p JOIN brands b ON b.id = p.brand_id WHERE p.account_id = a.id AND p.active = 1 AND b.active = 1) AS prompts,
        (SELECT MAX(c.created_at) FROM checks c WHERE c.account_id = a.id
          AND c.run_date = (SELECT MAX(c2.run_date) FROM checks c2 WHERE c2.account_id = a.id)) AS last_check_at,
        (SELECT COALESCE(SUM(u.cost_micros), 0) FROM usage_daily u WHERE u.account_id = a.id AND u.day >= ?) AS spend_micros,
        (SELECT r.month FROM reports r WHERE r.account_id = a.id ORDER BY r.month DESC, r.id DESC LIMIT 1) AS report_month,
        (SELECT r.status FROM reports r WHERE r.account_id = a.id ORDER BY r.month DESC, r.id DESC LIMIT 1) AS report_status,
        (SELECT COUNT(*) FROM help_requests h WHERE h.account_id = a.id AND h.resolved_at IS NULL) AS help_open
      FROM accounts a ORDER BY a.id DESC LIMIT ${ACCOUNTS_MAX + 1}`).bind(`${month}-01`).all()).results;
    const accounts = rows.slice(0, ACCOUNTS_MAX).map(a => {
      const limits = limitsFor(a);
      return {
        id: a.id,
        email: a.email,
        customerId: a.customer_id ?? null,
        tier: a.tier,
        status: a.status,
        setup: a.setup_at != null,
        setupAt: iso(a.setup_at),
        setupBy: a.setup_by ?? null,
        brands: a.brands,
        promptsUsed: a.prompts,
        promptsAllowed: limits ? limits.prompts : null,
        lastCheckAt: iso(a.last_check_at),
        spendUsd: usd(a.spend_micros),
        projectedUsd: projectedUsd(a.spend_micros, now),
        planPriceUsd: Object.hasOwn(PLAN_PRICE_USD, a.tier) ? PLAN_PRICE_USD[a.tier] : null,
        latestReport: a.report_month ? { month: a.report_month, status: a.report_status } : null,
        helpOpen: a.help_open,
        paused: checksPaused(a),
      };
    });
    return jsonResponse({ ok: true, month, accounts, truncated: rows.length > ACCOUNTS_MAX }, 200);
  } catch (e) {
    console.error('owner_accounts_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// A help_requests row as the owner area shows it. The message is the customer's text: the page shows it with
// textContent only.
const helpItem = h => ({
  id: h.id, topic: h.topic, message: h.message ?? null, createdAt: iso(h.created_at), resolvedAt: iso(h.resolved_at), resolvedBy: h.resolved_by ?? null,
});

// GET /api/owner/account?id=<accountId>: the account's setup exactly as the token API shows it (admin.js
// loadSetup: account, limits, engines, prompts used, active brands with their prompts and competitors), plus
// spendUsd, lastCheckAt, setupBy and paused (the owner has paused its checks), the last RECENT_DAYS days' web search checks counted by engine and status (with
// `answers`, the answers they asked, Phase 12C)
// (Phase 12A-2: rows with mode 'search' only; `earlierPlain` counts the window's older rows without web search,
// mode 'plain' or NULL, which no reader shows), its reports (newest month first, at most ACCOUNT_REPORTS_MAX, without their text), its last
// ACCOUNT_HELP_MAX help requests (newest first: { id, topic, message, createdAt, resolvedAt, resolvedBy }) and every
// engine's label. 400 invalid_id, 404 account_not_found. D1 calls: 4 (session, account, setup batch, figures batch).
export async function handleOwnerAccount(request, env, ctx, owner, deps = {}) {
  const now = deps.now || Date.now();
  const id = queryId(request, 'id');
  if (!id) return fail('invalid_id', 400);
  const from = dayOf(now - (RECENT_DAYS - 1) * DAY_MS);
  const to = dayOf(now);
  try {
    const db = env.DB;
    const account = await db.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first();
    if (!account) return fail('account_not_found', 404);
    const setup = await loadSetup(env, account);
    const [checks, plain, reports, spend, last, help] = await db.batch([
      // Phase 12C: answers beside checks, as the digest counts them: a row with no run count is one answer when ok (stored
      // before 12B), and none otherwise (skipped without asking, such as quota or cost_cap, or a dead letter).
      db.prepare(`SELECT engine, mode, status, COUNT(*) AS n, SUM(COALESCE(runs, status = 'ok')) AS answers FROM checks
        WHERE account_id = ? AND run_date >= ? AND run_date <= ? AND mode = 'search' GROUP BY engine, status ORDER BY engine, status`)
        .bind(id, from, to),
      db.prepare(`SELECT COUNT(*) AS n FROM checks WHERE account_id = ? AND run_date >= ? AND run_date <= ? AND COALESCE(mode, 'plain') <> 'search'`)
        .bind(id, from, to),
      db.prepare(`SELECT r.id, r.month, r.status, r.error, r.brand_id, b.name, r.created_at, r.sent_at FROM reports r
        JOIN brands b ON b.id = r.brand_id WHERE r.account_id = ? ORDER BY r.month DESC, r.id DESC LIMIT ${ACCOUNT_REPORTS_MAX}`).bind(id),
      db.prepare('SELECT COALESCE(SUM(cost_micros), 0) AS micros FROM usage_daily WHERE account_id = ? AND day >= ?').bind(id, `${monthOf(now)}-01`),
      db.prepare(`SELECT MAX(created_at) AS at FROM checks WHERE account_id = ?
        AND run_date = (SELECT MAX(run_date) FROM checks WHERE account_id = ?)`).bind(id, id),
      db.prepare(`SELECT id, topic, message, created_at, resolved_at, resolved_by FROM help_requests WHERE account_id = ? ORDER BY id DESC LIMIT ${ACCOUNT_HELP_MAX}`).bind(id),
    ]);
    return jsonResponse({
      ...setup,
      account: {
        ...setup.account, spendUsd: usd(spend.results[0] && spend.results[0].micros), lastCheckAt: iso(last.results[0] && last.results[0].at),
        setupBy: account.setup_by ?? null, paused: checksPaused(account),
      },
      checks: {
        from, to, rows: checks.results.map(r => ({ engine: r.engine, mode: r.mode, status: r.status, n: r.n, answers: r.answers ?? r.n })),
        earlierPlain: (plain.results[0] && plain.results[0].n) || 0,
      },
      reports: reports.results.map(r => ({
        id: r.id, month: r.month, status: r.status, error: r.error ?? null, brand: { id: r.brand_id, name: r.name },
        createdAt: iso(r.created_at), sentAt: iso(r.sent_at),
      })),
      help: help.results.map(helpItem),
      engineLabels: engineLabels(),
    }, 200);
  } catch (e) {
    console.error('owner_account_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// POST /api/owner/account/setup { accountId, brands, confirmEmpty? }
// The token API's setup (admin.js setupAccount: the same validation, limits and replace rules, one batch) for an
// existing account only: accountId is required, so the owner area never creates an account (Stripe and the token
// API do). Only the form's fields are accepted: any other field (tier, status, limits, overrideTier, email,
// customerId, …) is 400 invalid_field, so plan, billing status and limits stay with Stripe and the token CLI.
// Answers as POST /api/admin/accounts does, and stamps accounts.setup_by 'owner'. D1 calls: 5 (session, then
// setupAccount's 4).
// `version` (Phase 11A-1 review): the setup_at the form was loaded with (null for an account not set up yet). When
// given, setupAccount writes only if the setup is still that version, otherwise 409 setup_changed (the customer or
// another window saved meanwhile). The owner page always sends it.
export const SETUP_FIELDS = Object.freeze(['accountId', 'brands', 'confirmEmpty', 'version']);
export async function handleOwnerSetup(request, env, ctx, owner, deps = {}) {
  const read = await postBody(request);
  if (read.response) return read.response;
  const body = read.body;
  const extra = Object.keys(body).find(k => !SETUP_FIELDS.includes(k));
  let res;
  if (extra !== undefined) res = fail('invalid_field', 400, { allowed: SETUP_FIELDS });
  else if (!Number.isInteger(body.accountId) || body.accountId < 1) res = fail('invalid_account_id', 400);
  else if (body.confirmEmpty !== undefined && typeof body.confirmEmpty !== 'boolean') res = fail('invalid_field', 400, { allowed: SETUP_FIELDS });
  else if (body.version !== undefined && body.version !== null && !(Number.isInteger(body.version) && body.version > 0)) res = fail('invalid_field', 400, { allowed: SETUP_FIELDS });
  else {
    res = await setupAccount(env, { accountId: body.accountId, brands: body.brands, ...(body.confirmEmpty === true ? { confirmEmpty: true } : {}) }, deps.now || Date.now(),
      { setupBy: 'owner', ...(body.version !== undefined ? { version: body.version } : {}) });
  }
  logAction(env, owner, 'setup', [`account=${idOrDash(body.accountId)}`], res.status);
  return res;
}

// POST /api/owner/view-as { accountId }: a read-only customer session for that account (sessions.viewed_by_owner
// = 1), lasting VIEW_AS_MINUTES, set as the customer cookie so /dashboard opens as that customer, with the owner
// view banner (GET /api/auth/me answers ownerView: true). The view lasts only while this browser's owner session
// does (auth.js getSession). The customer cookie this browser already had is replaced: if it held an earlier view
// session, that row is deleted; if it held a real customer session (the owner is also a customer here), the row is
// kept and the answer says replacedOwnCustomerSession: true, so the page can say so.
// 404 account_not_found when there is no account with that id that can sign in. D1 calls: 2.
export async function handleOwnerViewAs(request, env, ctx, owner, deps = {}) {
  const read = await postBody(request);
  if (read.response) return read.response;
  const accountId = read.body.accountId;
  if (!Number.isInteger(accountId) || accountId < 1) {
    logAction(env, owner, 'view_as', ['account=-'], 400);
    return fail('invalid_account_id', 400);
  }
  try {
    const view = await createOwnerView(env, accountId, deps.now || Date.now(), readSessionCookie(request));
    if (!view) {
      logAction(env, owner, 'view_as', [`account=${accountId}`], 404);
      return fail('account_not_found', 404);
    }
    logAction(env, owner, 'view_as', [`account=${accountId}`], 200);
    return jsonResponse({ ok: true, accountId, expiresInSeconds: view.maxAge, ...(view.replacedOwn ? { replacedOwnCustomerSession: true } : {}) }, 200,
      { 'Set-Cookie': sessionCookie(view.id, view.maxAge) });
  } catch (e) {
    console.error('owner_view_failed', errorCode(e));
    logAction(env, owner, 'view_as', [`account=${accountId}`], 500);
    return fail('server_error', 500);
  }
}

// GET /api/owner/notes?brandId=<id>&month=YYYY-MM: the team's notes for that brand and month, as POST
// /api/admin/notes stores them: { brand: { id, name, accountId }, month, readability, recommendations,
// descriptions: [{ engine, status, text }] }. 400 invalid_brand_id or invalid_month, 404 brand_not_found.
// D1 calls: 2 (session, one batch).
export async function handleOwnerNotesRead(request, env, ctx, owner) {
  const brandId = queryId(request, 'brandId');
  if (!brandId) return fail('invalid_brand_id', 400);
  const month = new URL(request.url).searchParams.get('month');
  if (!isMonth(month)) return fail('invalid_month', 400);
  try {
    const db = env.DB;
    const [brand, notes] = await db.batch([
      db.prepare('SELECT id, name, account_id FROM brands WHERE id = ?').bind(brandId),
      db.prepare('SELECT kind, position, engine, status, text FROM team_notes WHERE brand_id = ? AND month = ? ORDER BY kind, position').bind(brandId, month),
    ]);
    const b = brand.results[0];
    if (!b) return fail('brand_not_found', 404);
    const of = kind => notes.results.filter(n => n.kind === kind);
    return jsonResponse({
      ok: true,
      brand: { id: b.id, name: b.name, accountId: b.account_id },
      month,
      readability: of('readability').map(n => n.text),
      recommendations: of('recommendation').map(n => n.text),
      descriptions: of('description').map(n => ({ engine: n.engine, status: n.status, text: n.text })),
    }, 200);
  } catch (e) {
    console.error('owner_notes_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// POST /api/owner/notes { brandId, month, readability, recommendations, descriptions }: the token API's notes
// (admin.js saveNotes: the same validation, replace rule and answer). D1 calls: 3 (session, then saveNotes' 2).
export async function handleOwnerNotesSave(request, env, ctx, owner, deps = {}) {
  const read = await postBody(request);
  if (read.response) return read.response;
  const res = await saveNotes(env, read.body, deps.now || Date.now());
  logAction(env, owner, 'notes', [`brand=${idOrDash(read.body.brandId)}`, `month=${isMonth(read.body.month) ? read.body.month : '-'}`], res.status);
  return res;
}

// GET /api/owner/reports[?month=YYYY-MM]: the monthly reports across accounts, newest month first, without their
// text (monthly.js listReports, at most its LIST_MAX). D1 calls: 2.
export async function handleOwnerReports(request, env, ctx, owner) {
  const month = new URL(request.url).searchParams.get('month');
  if (month !== null && !isMonth(month)) return fail('invalid_month', 400);
  try {
    const out = await listReports(env, month || undefined);
    return jsonResponse(out.body, out.status);
  } catch (e) {
    console.error('owner_reports_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// GET /api/owner/report?id=<reportId>: one report's preview (monthly.js previewReport: a sent report exactly as
// sent, otherwise its snapshot with the current notes). Sends nothing. D1 calls: 2.
export async function handleOwnerReport(request, env, ctx, owner) {
  const id = queryId(request, 'id');
  if (!id) return fail('invalid_id', 400);
  try {
    const out = await previewReport(env, id);
    return jsonResponse(out.body, out.status);
  } catch (e) {
    console.error('owner_report_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// POST /api/owner/report/send { id }: sends the report to its customer, once (monthly.js sendReport: the same
// claim, Idempotency-Key and answers: 409 already_sent, send_in_progress, report_failed, inactive, inactive_brand;
// 502 send_failed). D1 calls: 4 (session, then sendReport's 3).
export async function handleOwnerReportSend(request, env, ctx, owner, deps = {}) {
  const read = await postBody(request);
  if (read.response) return read.response;
  const id = read.body.id;
  if (!Number.isInteger(id) || id < 1) {
    logAction(env, owner, 'report_send', ['report=-'], 400);
    return fail('invalid_id', 400);
  }
  try {
    const out = await sendReport(env, id, deps.now || Date.now(), deps.fetch || fetch);
    logAction(env, owner, 'report_send', [`report=${id}`], out.status);
    return jsonResponse(out.body, out.status);
  } catch (e) {
    console.error('owner_report_send_failed', errorCode(e));
    logAction(env, owner, 'report_send', [`report=${id}`], 500);
    return fail('server_error', 500);
  }
}

// GET /api/owner/today[?day=YYYY-MM-DD]: the owner's daily digest for that day (pipeline.js buildDigest), today
// (UTC) by default; never a future day. { day, subject, lines, checks }. Sends nothing. D1 calls: 3 (session,
// the digest's batch, the plan query).
export async function handleOwnerToday(request, env, ctx, owner, deps = {}) {
  const now = deps.now || Date.now();
  const given = new URL(request.url).searchParams.get('day');
  const today = dayOf(now);
  if (given !== null && (!isDay(given) || given > today)) return fail('invalid_day', 400);
  try {
    const digest = await buildDigest(env, now, given || today);
    return jsonResponse({ ok: true, day: digest.day, subject: digest.subject, lines: digest.lines, checks: digest.checks }, 200);
  } catch (e) {
    console.error('owner_today_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// --- Help requests and "Change website" (Phase 11A-1) ---

// GET /api/owner/help: the open help requests across accounts, newest first, at most HELP_LIST_MAX (truncated: true
// when there are more): { requests: [{ id, accountId, email, topic, message, createdAt }], truncated }. D1 calls: 2.
export async function handleOwnerHelp(request, env, ctx, owner) {
  try {
    const rows = (await env.DB.prepare(`SELECT h.id, h.account_id, a.email, h.topic, h.message, h.created_at FROM help_requests h
      JOIN accounts a ON a.id = h.account_id WHERE h.resolved_at IS NULL ORDER BY h.id DESC LIMIT ${HELP_LIST_MAX + 1}`).all()).results;
    return jsonResponse({
      ok: true,
      requests: rows.slice(0, HELP_LIST_MAX).map(h => ({ id: h.id, accountId: h.account_id, email: h.email, topic: h.topic, message: h.message ?? null, createdAt: iso(h.created_at) })),
      truncated: rows.length > HELP_LIST_MAX,
    }, 200);
  } catch (e) {
    console.error('owner_help_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// POST /api/owner/help/resolve { id }: marks an open help request resolved, stamping resolved_by with the owner's
// position in OWNER_EMAILS (ownerNumber), never the address. 200 { ok, id }; 404 help_not_found when there is no
// open request with that id (resolved already, or none); 400 invalid_id. Logs `owner_action help_resolve
// request=<id>`. D1 calls: 2.
export async function handleOwnerHelpResolve(request, env, ctx, owner, deps = {}) {
  const read = await postBody(request);
  if (read.response) return read.response;
  const id = read.body.id;
  if (!Number.isInteger(id) || id < 1) {
    logAction(env, owner, 'help_resolve', ['request=-'], 400);
    return fail('invalid_id', 400);
  }
  try {
    const res = await env.DB.prepare('UPDATE help_requests SET resolved_at = ?, resolved_by = ? WHERE id = ? AND resolved_at IS NULL')
      .bind(deps.now || Date.now(), ownerNumber(env, owner), id).run();
    const status = res.meta.changes > 0 ? 200 : 404;
    logAction(env, owner, 'help_resolve', [`request=${id}`], status);
    return status === 200 ? jsonResponse({ ok: true, id }, 200) : fail('help_not_found', 404);
  } catch (e) {
    console.error('owner_help_resolve_failed', errorCode(e));
    logAction(env, owner, 'help_resolve', [`request=${id}`], 500);
    return fail('server_error', 500);
  }
}

// POST /api/owner/brand/domain { brandId, domain }: "Change website (keeps history)". One conditional UPDATE of the
// brand's domain, so the brand keeps its id and with it every check, count, note and report; checks from before
// keep their stored "cited" result. Only an active brand, and only when no other brand row of the same account,
// active or switched off, has that domain (parseDomain stores every domain lowercased without "www.", so case and
// "www." variants are the same domain): otherwise a later save would match the domain to the other row and swap the
// brands. The same batch stamps the account's setup_at (later than before) and setup_by 'owner', so an editor
// opened before the change gets 409 setup_changed and "last changed by Legible" holds. 400 invalid_brand_id or invalid_brand_domain (parseDomain: a scheme, path and leading "www." are
// dropped); 404 brand_not_found (none, or inactive); 409 duplicate_brand. 200 { ok, brand: { id, accountId, name,
// domain } }. Logs `owner_action brand_domain brand=<id>`. D1 calls: 2 (the session, one batch: the update, the
// account's setup stamp when the update happened, and the brand's state, read after it to say why nothing changed).
export const BRAND_DOMAIN_FIELDS = Object.freeze(['brandId', 'domain']);
export async function handleOwnerBrandDomain(request, env, ctx, owner, deps = {}) {
  const now = deps.now || Date.now();
  const read = await postBody(request);
  if (read.response) return read.response;
  const { brandId } = read.body;
  const target = [`brand=${idOrDash(brandId)}`];
  const refuse = (error, status, extra) => {
    logAction(env, owner, 'brand_domain', target, status);
    return fail(error, status, extra);
  };
  if (Object.keys(read.body).some(k => !BRAND_DOMAIN_FIELDS.includes(k))) return refuse('invalid_field', 400, { allowed: BRAND_DOMAIN_FIELDS });
  if (!Number.isInteger(brandId) || brandId < 1) return refuse('invalid_brand_id', 400);
  const domain = parseDomain(read.body.domain);
  if (!domain) return refuse('invalid_brand_domain', 400);
  try {
    const db = env.DB;
    const [updated, , state] = await db.batch([
      db.prepare(`UPDATE brands SET domain = ? WHERE id = ? AND active = 1
        AND NOT EXISTS (SELECT 1 FROM brands o WHERE o.account_id = brands.account_id AND o.domain = ? AND o.id != brands.id)
        RETURNING id, account_id, name, domain`).bind(domain, brandId, domain),
      // Only when the update above happened: the brand is active and now has the new domain, and no other row has it.
      db.prepare(`UPDATE accounts SET setup_at = MAX(?, COALESCE(setup_at, 0) + 1), setup_by = 'owner', updated_at = ?
        WHERE id = (SELECT b.account_id FROM brands b WHERE b.id = ? AND b.active = 1 AND b.domain = ?
          AND NOT EXISTS (SELECT 1 FROM brands o WHERE o.account_id = b.account_id AND o.domain = ? AND o.id != b.id))`)
        .bind(now, now, brandId, domain, domain),
      db.prepare('SELECT active FROM brands WHERE id = ?').bind(brandId),
    ]);
    const row = updated.results[0];
    if (!row) {
      const brand = state.results[0];
      return !brand || brand.active !== 1 ? refuse('brand_not_found', 404) : refuse('duplicate_brand', 409);
    }
    logAction(env, owner, 'brand_domain', target, 200);
    return jsonResponse({ ok: true, brand: { id: row.id, accountId: row.account_id, name: row.name, domain: row.domain } }, 200);
  } catch (e) {
    console.error('owner_brand_domain_failed', errorCode(e));
    return refuse('server_error', 500);
  }
}

// POST /api/owner/brand/name { brandId, name }: "Rename brand" (owner decision, 2026-11-21: customers cannot rename a
// brand once it is set up; Legible does). The name is checked as parseBrand checks one (1 to 80 characters after
// cleaning). One batch: the conditional UPDATE (an active brand, and no other active brand of the account has that
// name, ignoring case), the account's setup stamp (setup_at later than before, setup_by 'owner') only when the rename
// happened, and the brand's state. The brand keeps its id and history. 400 invalid_brand_id, invalid_brand_name or
// invalid_field; 404 brand_not_found (none, or inactive); 409 duplicate_brand_name. 200 { ok, brand: { id,
// accountId, name, domain } }. Logs `owner_action brand_name brand=<id>`. D1 calls: 2.
export const BRAND_NAME_FIELDS = Object.freeze(['brandId', 'name']);
export async function handleOwnerBrandName(request, env, ctx, owner, deps = {}) {
  const now = deps.now || Date.now();
  const read = await postBody(request);
  if (read.response) return read.response;
  const { brandId } = read.body;
  const target = [`brand=${idOrDash(brandId)}`];
  const refuse = (error, status, extra) => {
    logAction(env, owner, 'brand_name', target, status);
    return fail(error, status, extra);
  };
  if (Object.keys(read.body).some(k => !BRAND_NAME_FIELDS.includes(k))) return refuse('invalid_field', 400, { allowed: BRAND_NAME_FIELDS });
  if (!Number.isInteger(brandId) || brandId < 1) return refuse('invalid_brand_id', 400);
  const name = parseName(read.body.name);
  if (!name) return refuse('invalid_brand_name', 400);
  const other = 'SELECT 1 FROM brands o WHERE o.account_id = {b}.account_id AND o.active = 1 AND o.name = ? COLLATE NOCASE AND o.id != {b}.id';
  try {
    const db = env.DB;
    const [updated, , state] = await db.batch([
      db.prepare(`UPDATE brands SET name = ? WHERE id = ? AND active = 1 AND NOT EXISTS (${other.replace(/\{b\}/g, 'brands')})
        RETURNING id, account_id, name, domain`).bind(name, brandId, name),
      db.prepare(`UPDATE accounts SET setup_at = MAX(?, COALESCE(setup_at, 0) + 1), setup_by = 'owner', updated_at = ?
        WHERE id = (SELECT b.account_id FROM brands b WHERE b.id = ? AND b.active = 1 AND b.name = ? AND NOT EXISTS (${other.replace(/\{b\}/g, 'b')}))`)
        .bind(now, now, brandId, name, name),
      db.prepare('SELECT active FROM brands WHERE id = ?').bind(brandId),
    ]);
    const row = updated.results[0];
    if (!row) {
      const brand = state.results[0];
      return !brand || brand.active !== 1 ? refuse('brand_not_found', 404) : refuse('duplicate_brand_name', 409);
    }
    logAction(env, owner, 'brand_name', target, 200);
    return jsonResponse({ ok: true, brand: { id: row.id, accountId: row.account_id, name: row.name, domain: row.domain } }, 200);
  } catch (e) {
    console.error('owner_brand_name_failed', errorCode(e));
    return refuse('server_error', 500);
  }
}

// POST /api/owner/account/engines { accountId, extraEngines } (Phase 12D): the engines the account is asked on top of
// its plan's ENGINES_* list, written to limits_json.extraEngines (plans.js enginesFor). While Google AI Overviews is in
// pilot this is how an account gets it (["aioverview"]); [] removes the key. Only this key of limits_json is changed,
// in one UPDATE (SQLite's json_set/json_remove; a limits_json that is not valid JSON, which limitsFor ignores anyway,
// is started over), so the token API's other limits stay as they are. extraEngines must be an array of engine ids
// without repeats (parseLimits' rule): otherwise 400 invalid_engines with the ids allowed. 404 account_not_found.
// 200 { ok, accountId, extraEngines, engines } (engines: what the account is now asked, in order). The setup is not
// touched (no setup_at stamp). Logs `owner_action account_engines account=<id>`. D1 calls: 2.
export const ACCOUNT_ENGINES_FIELDS = Object.freeze(['accountId', 'extraEngines']);
export async function handleOwnerAccountEngines(request, env, ctx, owner) {
  const read = await postBody(request);
  if (read.response) return read.response;
  const { accountId, extraEngines } = read.body;
  const target = [`account=${idOrDash(accountId)}`];
  const refuse = (error, status, extra) => {
    logAction(env, owner, 'account_engines', target, status);
    return fail(error, status, extra);
  };
  if (Object.keys(read.body).some(k => !ACCOUNT_ENGINES_FIELDS.includes(k))) return refuse('invalid_field', 400, { allowed: ACCOUNT_ENGINES_FIELDS });
  if (!Number.isInteger(accountId) || accountId < 1) return refuse('invalid_account_id', 400);
  const ids = ENGINES.map(e => e.id);
  if (!Array.isArray(extraEngines) || extraEngines.length > ids.length || !extraEngines.every(id => typeof id === 'string' && ids.includes(id))
    || new Set(extraEngines).size !== extraEngines.length) {
    return refuse('invalid_engines', 400, { allowed: ids });
  }
  const base = "CASE WHEN json_valid(limits_json) AND json_type(limits_json) = 'object' THEN limits_json ELSE '{}' END";
  const path = `$.${EXTRA_ENGINES_KEY}`;
  try {
    const row = await env.DB.prepare(`UPDATE accounts SET limits_json = CASE WHEN ? = 0
        THEN NULLIF(json_remove(${base}, '${path}'), '{}') ELSE json_set(${base}, '${path}', json(?)) END
      WHERE id = ? RETURNING id, tier, limits_json`).bind(extraEngines.length, JSON.stringify(extraEngines), accountId).first();
    if (!row) return refuse('account_not_found', 404);
    logAction(env, owner, 'account_engines', target, 200);
    return jsonResponse({ ok: true, accountId: row.id, extraEngines: [...extraEngines], engines: enginesFor(env, row) }, 200);
  } catch (e) {
    console.error('owner_account_engines_failed', errorCode(e));
    return refuse('server_error', 500);
  }
}

// The account's limits_json as a JSON object for json_set/json_remove: a limits_json that is not a valid JSON object
// (which limitsFor ignores anyway) is started over.
const LIMITS_BASE = "CASE WHEN json_valid(limits_json) AND json_type(limits_json) = 'object' THEN limits_json ELSE '{}' END";

// POST /api/owner/account/checks { accountId, paused } (owner decision, 2026-12-07): pauses or resumes the account's
// checks, for any account (a Stripe-billed one too: Stripe keeps billing, and the page says so). paused true sets
// limits_json.paused to true; false removes the key (limits_json back to NULL when nothing else is left). Only this key
// is changed, in one UPDATE, as the engines route does, so the other limits and extraEngines stay, and the Stripe
// webhook, which never writes limits_json, keeps it. A paused account plans nothing (pipeline.js planDaily): no checks,
// no spend, none of DAILY_CHECK_CAP. The customer still signs in and reads, with a banner. The setup is not touched.
// 400 invalid_field, invalid_account_id or invalid_paused (not a boolean); 404 account_not_found.
// 200 { ok, accountId, paused }. Logs `owner_action account_checks account=<id>`. D1 calls: 2.
export const ACCOUNT_CHECKS_FIELDS = Object.freeze(['accountId', 'paused']);
export async function handleOwnerAccountChecks(request, env, ctx, owner, deps = {}) {
  const now = deps.now || Date.now();
  const read = await postBody(request);
  if (read.response) return read.response;
  const { accountId, paused } = read.body;
  const target = [`account=${idOrDash(accountId)}`];
  const refuse = (error, status, extra) => {
    logAction(env, owner, 'account_checks', target, status);
    return fail(error, status, extra);
  };
  if (Object.keys(read.body).some(k => !ACCOUNT_CHECKS_FIELDS.includes(k))) return refuse('invalid_field', 400, { allowed: ACCOUNT_CHECKS_FIELDS });
  if (!Number.isInteger(accountId) || accountId < 1) return refuse('invalid_account_id', 400);
  if (typeof paused !== 'boolean') return refuse('invalid_paused', 400);
  const path = `$.${PAUSED_KEY}`;
  try {
    const row = await env.DB.prepare(`UPDATE accounts SET limits_json = CASE WHEN ? = 0
        THEN NULLIF(json_remove(${LIMITS_BASE}, '${path}'), '{}') ELSE json_set(${LIMITS_BASE}, '${path}', json('true')) END, updated_at = ?
      WHERE id = ? RETURNING id, limits_json`).bind(paused ? 1 : 0, now, accountId).first();
    if (!row) return refuse('account_not_found', 404);
    logAction(env, owner, 'account_checks', target, 200);
    return jsonResponse({ ok: true, accountId: row.id, paused: checksPaused(row) }, 200);
  } catch (e) {
    console.error('owner_account_checks_failed', errorCode(e));
    return refuse('server_error', 500);
  }
}
