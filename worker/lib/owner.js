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
//   2 (read) or 3 (save), reports 2, report 2, send 4, today 3, me 1. D1 Free allows 50.
// The tables are those of the daily checks; dates are UTC days (YYYY-MM-DD) and months (YYYY-MM).
import { jsonResponse } from './http.js';
import { limitsFor } from './plans.js';
import { ENGINES } from './engines/index.js';
import { dayOf, isDay, buildDigest } from './pipeline.js';
import { isMonth, monthOf, listReports, previewReport, sendReport } from './monthly.js';
import { loadSetup, setupAccount, saveNotes, readJson } from './admin.js';
import { createOwnerView, sessionCookie, readSessionCookie, ownerEmails } from './auth.js';

export const ACCOUNTS_MAX = 500;
export const ACCOUNT_REPORTS_MAX = 240; // 10 brands x 24 months, the longest reports are kept
export const RECENT_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const ID = /^[1-9]\d{0,15}$/;

const fail = (error, status, extra = {}) => jsonResponse({ ok: false, error, ...extra }, status);
const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);
const iso = ms => (ms == null ? null : new Date(ms).toISOString());
// Micro-dollars to dollars, as a number with 4 decimals (the owner area is not public copy).
export const usd = micros => Math.round((Number(micros) || 0) / 100) / 10000;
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
// { accounts: [{ id, email, customerId, tier, status, setup, setupAt, brands, promptsUsed, promptsAllowed,
//   lastCheckAt, spendUsd, latestReport: { month, status } | null }], month, truncated }. promptsUsed counts the
// active prompts of active brands (as the plan limit does); spendUsd is the month-to-date API spend (usage_daily,
// UTC month). One query: each figure is a subquery on an index (brands, prompts (account_id, active), checks
// (account_id, run_date), usage_daily's key, reports (account_id, status)). D1 calls: 2.
export async function handleOwnerAccounts(request, env, ctx, owner, deps = {}) {
  const now = deps.now || Date.now();
  const month = monthOf(now);
  try {
    const rows = (await env.DB.prepare(`SELECT a.id, a.email, a.customer_id, a.tier, a.status, a.limits_json, a.setup_at,
        (SELECT COUNT(*) FROM brands b WHERE b.account_id = a.id AND b.active = 1) AS brands,
        (SELECT COUNT(*) FROM prompts p JOIN brands b ON b.id = p.brand_id WHERE p.account_id = a.id AND p.active = 1 AND b.active = 1) AS prompts,
        (SELECT MAX(c.created_at) FROM checks c WHERE c.account_id = a.id
          AND c.run_date = (SELECT MAX(c2.run_date) FROM checks c2 WHERE c2.account_id = a.id)) AS last_check_at,
        (SELECT COALESCE(SUM(u.cost_micros), 0) FROM usage_daily u WHERE u.account_id = a.id AND u.day >= ?) AS spend_micros,
        (SELECT r.month FROM reports r WHERE r.account_id = a.id ORDER BY r.month DESC, r.id DESC LIMIT 1) AS report_month,
        (SELECT r.status FROM reports r WHERE r.account_id = a.id ORDER BY r.month DESC, r.id DESC LIMIT 1) AS report_status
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
        brands: a.brands,
        promptsUsed: a.prompts,
        promptsAllowed: limits ? limits.prompts : null,
        lastCheckAt: iso(a.last_check_at),
        spendUsd: usd(a.spend_micros),
        latestReport: a.report_month ? { month: a.report_month, status: a.report_status } : null,
      };
    });
    return jsonResponse({ ok: true, month, accounts, truncated: rows.length > ACCOUNTS_MAX }, 200);
  } catch (e) {
    console.error('owner_accounts_failed', errorCode(e));
    return fail('server_error', 500);
  }
}

// GET /api/owner/account?id=<accountId>: the account's setup exactly as the token API shows it (admin.js
// loadSetup: account, limits, engines, prompts used, active brands with their prompts and competitors), plus
// spendUsd and lastCheckAt, the last RECENT_DAYS days' checks counted by engine, mode (NULL counts as plain) and
// status, its reports (newest month first, at most ACCOUNT_REPORTS_MAX, without their text) and every engine's
// label. 400 invalid_id, 404 account_not_found. D1 calls: 4 (session, account, setup batch, figures batch).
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
    const [checks, reports, spend, last] = await db.batch([
      db.prepare(`SELECT engine, COALESCE(mode, 'plain') AS mode, status, COUNT(*) AS n FROM checks
        WHERE account_id = ? AND run_date >= ? AND run_date <= ? GROUP BY engine, COALESCE(mode, 'plain'), status ORDER BY engine, mode, status`)
        .bind(id, from, to),
      db.prepare(`SELECT r.id, r.month, r.status, r.error, r.brand_id, b.name, r.created_at, r.sent_at FROM reports r
        JOIN brands b ON b.id = r.brand_id WHERE r.account_id = ? ORDER BY r.month DESC, r.id DESC LIMIT ${ACCOUNT_REPORTS_MAX}`).bind(id),
      db.prepare('SELECT COALESCE(SUM(cost_micros), 0) AS micros FROM usage_daily WHERE account_id = ? AND day >= ?').bind(id, `${monthOf(now)}-01`),
      db.prepare(`SELECT MAX(created_at) AS at FROM checks WHERE account_id = ?
        AND run_date = (SELECT MAX(run_date) FROM checks WHERE account_id = ?)`).bind(id, id),
    ]);
    return jsonResponse({
      ...setup,
      account: { ...setup.account, spendUsd: usd(spend.results[0] && spend.results[0].micros), lastCheckAt: iso(last.results[0] && last.results[0].at) },
      checks: { from, to, rows: checks.results.map(r => ({ engine: r.engine, mode: r.mode, status: r.status, n: r.n })) },
      reports: reports.results.map(r => ({
        id: r.id, month: r.month, status: r.status, error: r.error ?? null, brand: { id: r.brand_id, name: r.name },
        createdAt: iso(r.created_at), sentAt: iso(r.sent_at),
      })),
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
// Answers as POST /api/admin/accounts does. D1 calls: 5 (session, then setupAccount's 4).
export const SETUP_FIELDS = Object.freeze(['accountId', 'brands', 'confirmEmpty']);
export async function handleOwnerSetup(request, env, ctx, owner, deps = {}) {
  const read = await postBody(request);
  if (read.response) return read.response;
  const body = read.body;
  const extra = Object.keys(body).find(k => !SETUP_FIELDS.includes(k));
  let res;
  if (extra !== undefined) res = fail('invalid_field', 400, { allowed: SETUP_FIELDS });
  else if (!Number.isInteger(body.accountId) || body.accountId < 1) res = fail('invalid_account_id', 400);
  else if (body.confirmEmpty !== undefined && typeof body.confirmEmpty !== 'boolean') res = fail('invalid_field', 400, { allowed: SETUP_FIELDS });
  else res = await setupAccount(env, { accountId: body.accountId, brands: body.brands, ...(body.confirmEmpty === true ? { confirmEmpty: true } : {}) }, deps.now || Date.now());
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
