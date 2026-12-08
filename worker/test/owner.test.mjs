// The owner area (Phase 10D): owner sign-in (worker/lib/auth.js), the owner API (worker/lib/owner.js), the
// router's `owner: true` flag and the read-only "View as customer" session, migrations/0010_owner_sessions.sql
// and retention of owner rows. In-memory SQLite with the real migrations; fake secrets only; a stubbed global fetch
// stands in for Turnstile and Resend, so nothing touches the network. The router reads Date.now(), so times here
// are relative to the real clock.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createD1, migrationFiles } from './_d1.mjs';
import { countD1 } from './_queue.mjs';
import worker, { routes } from '../index.js';
import {
  OWNER_COOKIE, SESSION_COOKIE, OWNER_LOGIN_SUBJECT, ownerEmails, isOwnerEmail, ownerCookie, clearedOwnerCookie,
  createLoginToken, getSession, hashToken,
} from '../lib/auth.js';
import { handleAdminAccounts, handleAdminNotes } from '../lib/admin.js';
import { handleReportMessage, monthOf, previousMonth } from '../lib/monthly.js';
import { cleanupTracking } from '../lib/retention.js';
import { projectedUsd } from '../lib/owner.js';
import { PLAN_PRICE_USD } from '../lib/plans.js';
import { dayOf } from '../lib/pipeline.js';
import { SITEVERIFY_URL } from '../lib/turnstile.js';
import { RESEND_URL } from '../lib/resend.js';
import { hmacHex } from '../lib/stripe.js';

const ORIGIN = 'https://site.test';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.now();
const OWNER = 'boss@legible.test';

// Fake values only: never real secrets. OWNER_EMAILS in mixed case with spaces and an empty item.
const makeEnv = (patch = {}) => ({
  SESSION_SECRET: 'fake-session-secret', TURNSTILE_SECRET: 'fake-turnstile-secret', RESEND_API_KEY: 'fake-resend-key',
  SESSION_TTL_DAYS: '30', LOGIN_LINK_TTL_MIN: '60',
  OWNER_EMAILS: ' Boss@Legible.TEST , ,second@legible.test',
  ENGINES_STARTER: 'anthropic,openai,gemini', ENGINES_GROWTH: 'anthropic,openai,perplexity,gemini', ENGINES_PRO: 'anthropic,openai,perplexity,gemini',
  ADMIN_API_TOKEN: 'fake-admin-token', RAW_RETENTION_DAYS: '90', ROLLUP_RETENTION_DAYS: '730', CANCELLED_RETENTION_DAYS: '30',
  REPORT_SEND_MODE: 'owner_first', OWNER_NOTIFY_EMAIL: 'notify@legible.test', DAILY_CHECK_CAP: '60', DAILY_SPEND_CAP_USD: '3',
  DB: createD1(), ...patch,
});

// The network: Turnstile passes any token but "bad"; Resend records each email.
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const net = { mail: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (url === SITEVERIFY_URL) return json({ success: init.body.get('response') !== 'bad' });
  if (url === RESEND_URL) { net.mail.push(JSON.parse(init.body)); return json({ id: 'email-1' }); }
  throw new Error('unexpected request');
};
after(() => { globalThis.fetch = realFetch; });

// A request through the real router. `cookie` is a Cookie header value; POSTs carry the site's Origin unless told.
async function call(env, path, { method = 'GET', body, cookie, origin = ORIGIN, ip = '203.0.113.9' } = {}) {
  const headers = { 'CF-Connecting-IP': ip };
  if (cookie) headers.Cookie = cookie;
  if (method !== 'GET') { headers['Content-Type'] = 'application/json'; if (origin) headers.Origin = origin; }
  const waits = [];
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  return res;
}
const cookieOf = res => res.headers.get('Set-Cookie').split(';')[0];
const tokenIn = (mail, path) => mail.text.match(new RegExp(`${path}#t=([A-Za-z0-9_-]+)`))[1];
const rows = async (env, sql, ...args) => (await env.DB.prepare(sql).bind(...args).all()).results;
const run = (env, sql, ...args) => env.DB.prepare(sql).bind(...args).run();

// Signs the owner in through the router. Returns the owner Cookie header value.
async function signInOwner(env, email = 'BOSS@legible.test') {
  const before = net.mail.length;
  assert.equal((await call(env, '/api/owner/auth/request', { method: 'POST', body: { email, turnstileToken: 'ok' } })).status, 200);
  assert.equal(net.mail.length, before + 1);
  const res = await call(env, '/api/owner/auth/verify', { method: 'POST', body: { token: tokenIn(net.mail[net.mail.length - 1], '/owner') } });
  assert.equal(res.status, 200);
  return cookieOf(res);
}
// A customer's own session, made the way a customer's link makes it. Returns the customer Cookie header value.
async function signInCustomer(env, accountId) {
  const token = await createLoginToken(env, accountId, 15, Date.now());
  const res = await call(env, '/api/auth/verify', { method: 'POST', body: { token } });
  assert.equal(res.status, 200);
  return cookieOf(res);
}

const SEED = {
  email: 'customer@brand.test', tier: 'starter',
  brands: [{
    name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['Sample Ledger'],
    prompts: [{ kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?' }, { kind: 'brand', text: 'What do you know about Sample Ledger Co.?' }],
    competitors: [{ name: 'Example Books & Tax', aliases: ['Example Books'] }],
  }],
};
async function adminSetup(env, body) {
  const res = await handleAdminAccounts(new Request(`${ORIGIN}/api/admin/accounts`, {
    method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: JSON.stringify(body),
  }), env, {}, { now: NOW });
  return { status: res.status, body: await res.json() };
}

// One check row and its rollup, as the pipeline stores them (enough for a monthly report's snapshot). `mode` is
// 'search' (every check since Phase 12A-2, the default), 'plain' or null (rows from before the switch).
async function addCheck(env, { account = 1, brand = 1, prompt, kind, engine, day, status = 'ok', positive = 0, mode = 'search', cost = 5 }) {
  const category = kind === 'category';
  const ok = status === 'ok';
  const s = mode === 'search';
  await run(env, `INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, model, status, error, answer, named, recognised, latency_ms, cost_micros, created_at, mode)
    VALUES (?, ?, ?, ?, ?, 'model-x', ?, ?, ?, ?, ?, 10, ?, ?, ?)`, account, brand, prompt, engine, day, status, ok ? null : `${engine}_500`, ok ? 'An answer.' : null,
  ok && category ? positive : null, ok && !category ? positive : null, cost, Date.parse(`${day}T06:00:00Z`), mode);
  await run(env, `INSERT INTO daily_rollups (brand_id, engine, day, category_checks, named, brand_checks, recognised, failed, skipped,
      search_category_checks, search_named, search_brand_checks, search_recognised, search_failed, search_skipped) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(brand_id, engine, day) DO UPDATE SET category_checks = category_checks + excluded.category_checks, named = named + excluded.named,
    brand_checks = brand_checks + excluded.brand_checks, recognised = recognised + excluded.recognised, failed = failed + excluded.failed, skipped = skipped + excluded.skipped,
    search_category_checks = search_category_checks + excluded.search_category_checks, search_named = search_named + excluded.search_named,
    search_brand_checks = search_brand_checks + excluded.search_brand_checks, search_recognised = search_recognised + excluded.search_recognised,
    search_failed = search_failed + excluded.search_failed, search_skipped = search_skipped + excluded.search_skipped`,
  brand, engine, day, ok && category ? 1 : 0, ok && category ? positive : 0, ok && !category ? 1 : 0, ok && !category ? positive : 0, status === 'failed' ? 1 : 0, status === 'skipped' ? 1 : 0,
  s && ok && category ? 1 : 0, s && ok && category ? positive : 0, s && ok && !category ? 1 : 0, s && ok && !category ? positive : 0, s && status === 'failed' ? 1 : 0, s && status === 'skipped' ? 1 : 0);
  await run(env, `INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (?, ?, ?, 1, ?)
    ON CONFLICT(account_id, engine, day) DO UPDATE SET calls = calls + 1, cost_micros = cost_micros + excluded.cost_micros`, account, engine, day, cost);
}
const LAST_MONTH = previousMonth(monthOf(NOW));
// The seed account with a few checks last month and a draft report for it (report 1).
async function withDraft(env) {
  await adminSetup(env, SEED);
  for (const day of [`${LAST_MONTH}-10`, `${LAST_MONTH}-11`]) {
    await addCheck(env, { prompt: 1, kind: 'category', engine: 'anthropic', day, positive: 1 });
    await addCheck(env, { prompt: 2, kind: 'brand', engine: 'anthropic', day, positive: 1 });
  }
  assert.equal(await handleReportMessage(env, { kind: 'report', brandId: 1, month: LAST_MONTH }, { now: NOW }), 'draft');
}

// --- OWNER_EMAILS ---

test('OWNER_EMAILS: comma-separated, trimmed and lowercased, empty items dropped; empty or unset means none', () => {
  for (const v of [undefined, '', '   ', ' , ,']) assert.deepEqual(ownerEmails({ OWNER_EMAILS: v }), [], String(v));
  assert.deepEqual(ownerEmails({}), []);
  assert.deepEqual(ownerEmails({ OWNER_EMAILS: ' Boss@Legible.TEST , ,second@legible.test, boss@legible.test' }), ['boss@legible.test', 'second@legible.test']);
  const env = { OWNER_EMAILS: 'Boss@Legible.test' };
  assert.equal(isOwnerEmail(env, '  BOSS@legible.TEST '), true, 'any case, spaces trimmed');
  for (const other of ['boss+x@legible.test', 'boss@legible.test.example', 'oss@legible.test', '', null]) assert.equal(isOwnerEmail(env, other), false, String(other));
  assert.equal(isOwnerEmail({ OWNER_EMAILS: '' }, ''), false);
});

test('OWNER_EMAILS empty (or no SESSION_SECRET): owner sign-in and every owner endpoint answer 503; customer sign-in is unaffected', async () => {
  for (const patch of [{ OWNER_EMAILS: '' }, { OWNER_EMAILS: ' , ' }, { OWNER_EMAILS: undefined }, { SESSION_SECRET: '' }]) {
    const env = makeEnv(patch);
    for (const path of ['/api/owner/auth/request', '/api/owner/auth/verify']) {
      const res = await call(env, path, { method: 'POST', body: { email: OWNER, token: 'x'.repeat(43), turnstileToken: 'ok' } });
      assert.equal(res.status, 503, `${path} ${JSON.stringify(patch)}`);
      assert.equal((await res.json()).error, 'owner_unconfigured');
    }
    for (const path of ['/api/owner/me', '/api/owner/accounts', '/api/owner/today']) assert.equal((await call(env, path)).status, 503, path);
  }
  const env = makeEnv({ OWNER_EMAILS: '' });
  assert.equal((await call(env, '/api/auth/request', { method: 'POST', body: { email: 'customer@brand.test', turnstileToken: 'ok' } })).status, 200);
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM login_tokens').first('n'), 0, 'no owner token was made');
});

// --- POST /api/owner/auth/request ---

test('owner request: the same answer for an owner, a non-owner and a customer; only the owner gets a 15-minute /owner link', async () => {
  const env = makeEnv();
  await adminSetup(env, SEED);
  const before = net.mail.length;
  const answers = [];
  for (const email of ['Boss@LEGIBLE.test', 'nobody@example.com', 'customer@brand.test', 'boss+x@legible.test']) {
    const res = await call(env, '/api/owner/auth/request', { method: 'POST', body: { email, turnstileToken: 'ok' } });
    answers.push({ status: res.status, body: await res.text(), headers: [...res.headers.entries()].sort() });
  }
  for (const a of answers) assert.deepEqual(a, answers[0]);
  assert.equal(answers[0].status, 200);
  assert.equal(answers[0].body, '{"ok":true}');
  assert.equal(net.mail.length, before + 1, 'one email, to the owner');
  const mail = net.mail[net.mail.length - 1];
  assert.deepEqual([mail.to, mail.subject], [[OWNER], OWNER_LOGIN_SUBJECT]);
  assert.ok(mail.text.includes(`${ORIGIN}/owner#t=`));
  assert.ok(mail.text.includes('The link expires in 15 minutes.'), 'owner links last 15 minutes whatever LOGIN_LINK_TTL_MIN says');
  assert.ok(mail.html.includes('Sign in to the owner area'));
  const token = tokenIn(mail, '/owner');
  const stored = await rows(env, 'SELECT * FROM login_tokens');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].token_hash, await hmacHex('fake-session-secret', token));
  assert.deepEqual([stored[0].kind, stored[0].account_id, stored[0].owner_email, stored[0].expires_at - stored[0].created_at], ['owner', null, OWNER, 15 * MIN]);

  // The customer form never sends an owner a link, and the owner form never sends a customer one.
  const mails = net.mail.length;
  assert.equal((await call(env, '/api/auth/request', { method: 'POST', body: { email: OWNER, turnstileToken: 'ok' } })).status, 200);
  assert.equal(net.mail.length, mails);
});

test('owner request: Origin, Turnstile and the customer form’s limits, in the owner’s own rate-limit buckets', async () => {
  const env = makeEnv();
  assert.equal((await call(env, '/api/owner/auth/request', { method: 'POST', body: { email: OWNER, turnstileToken: 'ok' }, origin: null })).status, 403);
  assert.equal((await call(env, '/api/owner/auth/request', { method: 'POST', body: { email: OWNER, turnstileToken: 'ok' }, origin: 'https://evil.test' })).status, 403);
  let res = await call(env, '/api/owner/auth/request', { method: 'POST', body: { email: OWNER, turnstileToken: 'bad' } });
  assert.deepEqual([res.status, (await res.json()).error], [400, 'turnstile_failed']);
  res = await call(env, '/api/owner/auth/request', { method: 'POST', body: { email: 'not an email', turnstileToken: 'ok' } });
  assert.deepEqual([res.status, (await res.json()).error], [400, 'invalid_email']);
  // Ten requests an hour from one IP on each form, counted apart: the customer form’s ten do not touch the owner’s.
  const ip = '198.51.100.7';
  for (let i = 0; i < 10; i++) {
    assert.equal((await call(env, '/api/auth/request', { method: 'POST', body: { email: `c${i}@brand.test`, turnstileToken: 'ok' }, ip })).status, 200);
  }
  assert.equal((await call(env, '/api/auth/request', { method: 'POST', body: { email: 'c@brand.test', turnstileToken: 'ok' }, ip })).status, 429);
  for (let i = 0; i < 10; i++) {
    assert.equal((await call(env, '/api/owner/auth/request', { method: 'POST', body: { email: `o${i}@brand.test`, turnstileToken: 'ok' }, ip })).status, 200);
  }
  assert.equal((await call(env, '/api/owner/auth/request', { method: 'POST', body: { email: OWNER, turnstileToken: 'ok' }, ip })).status, 429);
  // The keys: the customer form keeps login-*, the owner form has owner-*.
  const keys = (await rows(env, 'SELECT key FROM rate_limits')).map(r => r.key.split(':')[0]);
  assert.deepEqual([...new Set(keys)].sort(), ['login-email', 'login-ip', 'owner-email', 'owner-ip']);
  // Five an hour for one address on the owner form: the sixth gets the generic answer and no email.
  const before = net.mail.length;
  for (let i = 0; i < 6; i++) {
    const r = await call(env, '/api/owner/auth/request', { method: 'POST', body: { email: OWNER, turnstileToken: 'ok' }, ip: `192.0.2.${i + 1}` });
    assert.equal(r.status, 200);
  }
  assert.equal(net.mail.length, before + 5);
});

test('owner request: the customer form cannot use up the owner’s allowance (5 customer requests for the owner’s address, then the owner still gets a link)', async () => {
  const env = makeEnv();
  const before = net.mail.length;
  const answers = [];
  for (let i = 0; i < 6; i++) {
    const r = await call(env, '/api/auth/request', { method: 'POST', body: { email: OWNER, turnstileToken: 'ok' }, ip: `203.0.113.${i + 20}` });
    answers.push([r.status, await r.text()]);
  }
  assert.equal(net.mail.length, before, 'the customer form never sends the owner a link');
  const res = await call(env, '/api/owner/auth/request', { method: 'POST', body: { email: OWNER, turnstileToken: 'ok' }, ip: '203.0.113.99' });
  answers.push([res.status, await res.text()]);
  for (const a of answers) assert.deepEqual(a, [200, '{"ok":true}'], 'the same answer throughout');
  assert.equal(net.mail.length, before + 1);
  assert.deepEqual(net.mail[net.mail.length - 1].to, [OWNER]);
});

// --- POST /api/owner/auth/verify and logout ---

test('owner verify: a separate 12-hour SameSite=Strict cookie and a kind = owner row; reusable for 15 minutes; 1 D1 call', async () => {
  const env = makeEnv();
  await call(env, '/api/owner/auth/request', { method: 'POST', body: { email: OWNER, turnstileToken: 'ok' } });
  const token = tokenIn(net.mail[net.mail.length - 1], '/owner');
  const counted = { ...env, DB: countD1(env.DB) };
  const res = await call(counted, '/api/owner/auth/verify', { method: 'POST', body: { token } });
  assert.equal(counted.DB.counter.calls, 1);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  const set = res.headers.get('Set-Cookie');
  assert.match(set, /^__Host-legible_owner=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict$/);
  assert.equal(ownerCookie('abc', 1), '__Host-legible_owner=abc; Path=/; Max-Age=1; HttpOnly; Secure; SameSite=Strict');
  const id = set.split(';')[0].split('=')[1];
  const session = (await rows(env, 'SELECT * FROM sessions'))[0];
  assert.equal(session.id_hash, await hmacHex('fake-session-secret', id));
  assert.deepEqual([session.kind, session.account_id, session.owner_email, session.viewed_by_owner, session.expires_at - session.created_at], ['owner', null, OWNER, 0, 12 * HOUR]);
  const me = await call(env, '/api/owner/me', { cookie: set.split(';')[0] });
  assert.deepEqual([me.status, await me.json()], [200, { email: OWNER }]);

  // Again within the 15 minutes: a second session.
  assert.equal((await call(env, '/api/owner/auth/verify', { method: 'POST', body: { token } })).status, 200);
  assert.equal(await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'owner'").first('n'), 2);
  // Tampered, malformed, or expired: 400 invalid_link and no cookie.
  const tampered = token.slice(0, 10) + (token[10] === 'a' ? 'b' : 'a') + token.slice(11);
  for (const t of [tampered, 'short', 42]) {
    const bad = await call(env, '/api/owner/auth/verify', { method: 'POST', body: { token: t } });
    assert.deepEqual([bad.status, (await bad.json()).error, bad.headers.get('Set-Cookie')], [400, 'invalid_link', null]);
  }
  await run(env, 'UPDATE login_tokens SET expires_at = ?', Date.now() - 1);
  assert.equal((await call(env, '/api/owner/auth/verify', { method: 'POST', body: { token } })).status, 400);
});

test('owner verify: a customer link never makes an owner session, an owner link never a customer one; an address taken out of OWNER_EMAILS stops at once', async () => {
  const env = makeEnv();
  await adminSetup(env, SEED);
  const customerToken = await createLoginToken(env, 1, 15, Date.now());
  let res = await call(env, '/api/owner/auth/verify', { method: 'POST', body: { token: customerToken } });
  assert.deepEqual([res.status, (await res.json()).error], [400, 'invalid_link']);
  await call(env, '/api/owner/auth/request', { method: 'POST', body: { email: OWNER, turnstileToken: 'ok' } });
  const ownerToken = tokenIn(net.mail[net.mail.length - 1], '/owner');
  res = await call(env, '/api/auth/verify', { method: 'POST', body: { token: ownerToken } });
  assert.deepEqual([res.status, (await res.json()).error], [400, 'invalid_link']);
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first('n'), 0);

  res = await call(env, '/api/owner/auth/verify', { method: 'POST', body: { token: ownerToken } });
  const cookie = cookieOf(res);
  assert.equal((await call(env, '/api/owner/accounts', { cookie })).status, 200);
  const removed = { ...env, OWNER_EMAILS: 'second@legible.test' };
  assert.equal((await call(removed, '/api/owner/accounts', { cookie })).status, 401, 'the session of a removed address');
  assert.equal((await call(removed, '/api/owner/auth/verify', { method: 'POST', body: { token: ownerToken } })).status, 400, 'its link too');
});

test('isolation: a customer session never reaches the owner API, an owner session never reads as a customer', async () => {
  const env = makeEnv();
  await adminSetup(env, SEED);
  const customer = await signInCustomer(env, 1);
  const owner = await signInOwner(env);
  const customerId = customer.split('=')[1];
  const ownerId = owner.split('=')[1];

  // Each in its own place works.
  assert.equal((await call(env, '/api/auth/me', { cookie: customer })).status, 200);
  assert.equal((await call(env, '/api/owner/me', { cookie: owner })).status, 200);
  // A customer session on the owner API: under its own name, or its id moved into the owner cookie's name.
  for (const cookie of [customer, `${OWNER_COOKIE}=${customerId}`]) {
    for (const path of ['/api/owner/me', '/api/owner/accounts', '/api/owner/account?id=1', '/api/owner/today', '/api/owner/reports']) {
      assert.equal((await call(env, path, { cookie })).status, 401, `${cookie.split('=')[0]} ${path}`);
    }
    assert.equal((await call(env, '/api/owner/view-as', { method: 'POST', body: { accountId: 1 }, cookie })).status, 401);
  }
  // An owner session on the customer API, the same two ways.
  for (const cookie of [owner, `${SESSION_COOKIE}=${ownerId}`]) {
    for (const path of ['/api/auth/me', '/api/dashboard/overview', '/api/dashboard/reports']) {
      assert.equal((await call(env, path, { cookie })).status, 401, `${cookie.split('=')[0]} ${path}`);
    }
  }
  // A customer sign-out carrying the owner's id deletes nothing; the owner's sign-out leaves the customer's session.
  await call(env, '/api/auth/logout', { method: 'POST', cookie: `${SESSION_COOKIE}=${ownerId}` });
  assert.equal((await call(env, '/api/owner/me', { cookie: owner })).status, 200);
  await call(env, '/api/owner/auth/logout', { method: 'POST', cookie: `${OWNER_COOKIE}=${customerId}` });
  assert.equal((await call(env, '/api/auth/me', { cookie: customer })).status, 200);
  const out = await call(env, '/api/owner/auth/logout', { method: 'POST', cookie: `${owner}; ${customer}` });
  assert.equal(out.status, 200);
  assert.equal(out.headers.get('Set-Cookie'), clearedOwnerCookie());
  assert.equal(clearedOwnerCookie(), '__Host-legible_owner=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict');
  assert.equal((await call(env, '/api/owner/me', { cookie: owner })).status, 401);
  assert.equal((await call(env, '/api/auth/me', { cookie: customer })).status, 200);
  assert.equal((await call(env, '/api/owner/auth/logout', { method: 'POST', cookie: owner, origin: 'https://evil.test' })).status, 403);
});

// --- The owner API: access rules for every endpoint ---

const OWNER_ROUTES = Object.keys(routes).filter(p => routes[p].owner);

test('every owner endpoint: owner session required (401), Origin on every write (403), no-store, no CORS', async () => {
  assert.deepEqual(OWNER_ROUTES.sort(), [
    '/api/owner/account', '/api/owner/account/checks', '/api/owner/account/engines', '/api/owner/account/setup', '/api/owner/accounts', '/api/owner/brand/domain', '/api/owner/brand/name', '/api/owner/help', '/api/owner/help/resolve',
    '/api/owner/me', '/api/owner/notes', '/api/owner/report', '/api/owner/report/send', '/api/owner/reports', '/api/owner/today', '/api/owner/view-as',
  ]);
  for (const path of OWNER_ROUTES) assert.ok(!routes[path].auth && !routes[path].skipOrigin, path);
  const env = makeEnv();
  await withDraft(env);
  const owner = await signInOwner(env);
  for (const path of OWNER_ROUTES) {
    for (const method of routes[path].methods) {
      const res = await call(env, path, { method, body: method === 'POST' ? {} : undefined });
      assert.equal(res.status, 401, `${method} ${path} without a session`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('access-control-allow-origin'), null);
      if (method === 'POST') {
        for (const origin of [null, 'https://evil.test', 'http://site.test']) {
          const r = await call(env, path, { method, body: { accountId: 1, id: 1 }, cookie: owner, origin });
          assert.equal(r.status, 403, `${path} with Origin ${origin}`);
        }
      }
    }
    const other = routes[path].methods.includes('GET') ? 'PUT' : 'GET';
    assert.equal((await call(env, path, { method: other, cookie: owner, body: other === 'PUT' ? {} : undefined })).status, 405, `${other} ${path}`);
  }
  // Signed in, the reads answer 200, with no-store and no CORS header.
  for (const path of ['/api/owner/me', '/api/owner/accounts', '/api/owner/account?id=1', '/api/owner/reports', '/api/owner/report?id=1', '/api/owner/today', `/api/owner/notes?brandId=1&month=${LAST_MONTH}`, '/api/owner/help']) {
    const res = await call(env, path, { cookie: owner });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  }
  assert.deepEqual(net.mail.filter(m => m.subject && m.subject.startsWith('Your Legible monthly')), [], 'no read sends a report');
});

// --- GET /api/owner/accounts and /api/owner/account ---

test('accounts: every account with plan, status, setup, brands, prompts used and allowed, last check, month-to-date spend and latest report; 2 D1 calls', async () => {
  const env = makeEnv();
  await withDraft(env); // account 1
  const today = dayOf(NOW);
  const month = monthOf(NOW);
  await addCheck(env, { prompt: 1, kind: 'category', engine: 'openai', day: today, cost: 250000 });
  await addCheck(env, { prompt: 2, kind: 'brand', engine: 'gemini', day: today, cost: 4 });
  await adminSetup(env, { email: 'second@brand.test', tier: 'pro', status: 'canceled', brands: [] }); // account 2, not set up with brands
  await run(env, 'UPDATE accounts SET setup_at = NULL WHERE id = 2');
  const owner = await signInOwner(env);
  const counted = { ...env, DB: countD1(env.DB) };
  const res = await call(counted, '/api/owner/accounts', { cookie: owner });
  assert.equal(counted.DB.counter.calls, 2, 'the session and one query');
  const out = await res.json();
  assert.deepEqual([out.ok, out.month, out.truncated], [true, month, false]);
  assert.deepEqual(out.accounts.map(a => a.id), [2, 1], 'newest first');
  const [second, first] = out.accounts;
  assert.deepEqual(first, {
    id: 1, email: 'customer@brand.test', customerId: null, tier: 'starter', status: 'active', setup: true, setupAt: new Date(NOW).toISOString(),
    setupBy: 'token', brands: 1, promptsUsed: 2, promptsAllowed: 15, lastCheckAt: `${today}T06:00:00.000Z`,
    spendUsd: 0.25, projectedUsd: projectedUsd(250004, NOW), planPriceUsd: 79,
    latestReport: { month: LAST_MONTH, status: 'draft' }, helpOpen: 0, paused: false,
  });
  // Projected to the whole month: the spend so far over the UTC days elapsed, times the days in the month; none
  // on the 1st and 2nd.
  const d = new Date(NOW);
  const inMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  assert.equal(first.projectedUsd, d.getUTCDate() < 3 ? null : Math.round((250004 / d.getUTCDate()) * inMonth / 100) / 10000);
  assert.equal(first.spendUsd, 0.25, 'dollars, this month only (last month’s checks are not counted)');
  assert.deepEqual(second, {
    id: 2, email: 'second@brand.test', customerId: null, tier: 'pro', status: 'canceled', setup: false, setupAt: null,
    setupBy: 'token', brands: 0, promptsUsed: 0, promptsAllowed: 45, lastCheckAt: null, spendUsd: 0, projectedUsd: projectedUsd(0, NOW), planPriceUsd: 449,
    latestReport: null, helpOpen: 0, paused: false,
  });
});

test('projected spend (Phase 12A): month-to-date over the UTC days elapsed, times the days in the month, from day 3; the plan prices', () => {
  // $10 by 10 November (30 days): $30. $14 by 14 February 2027 (28 days): $28.
  assert.equal(projectedUsd(10000000, Date.UTC(2026, 10, 10, 23, 59)), 30);
  // None on the 1st and 2nd (a day or two times 30 would mislead); from the 3rd: $3 by 3 November is $30.
  assert.equal(projectedUsd(10000000, Date.UTC(2026, 10, 1, 0, 0)), null);
  assert.equal(projectedUsd(10000000, Date.UTC(2026, 10, 2, 23, 59)), null);
  assert.equal(projectedUsd(3000000, Date.UTC(2026, 10, 3, 0, 0)), 30);
  assert.equal(projectedUsd(14000000, Date.UTC(2027, 1, 14, 12)), 28);
  assert.equal(projectedUsd(0, Date.UTC(2026, 10, 23)), 0);
  // 31 days in December: $1 by the 3rd is $10.3333.
  assert.equal(projectedUsd(1000000, Date.UTC(2026, 11, 3)), 10.3333);
  assert.deepEqual(PLAN_PRICE_USD, { starter: 79, growth: 199, pro: 449, enterprise: null });
});

test('account: setup, spend, last check, the last 7 days of web search checks by engine and status, the earlier plain ones counted apart, and reports; 404 and 400; 4 D1 calls', async () => {
  const env = makeEnv();
  await withDraft(env);
  const today = dayOf(NOW);
  const sixAgo = dayOf(NOW - 6 * DAY);
  const sevenAgo = dayOf(NOW - 7 * DAY);
  await addCheck(env, { prompt: 1, kind: 'category', engine: 'anthropic', day: today, mode: 'search' });
  await addCheck(env, { prompt: 2, kind: 'brand', engine: 'anthropic', day: today, mode: 'search', status: 'failed' });
  await addCheck(env, { prompt: 1, kind: 'category', engine: 'openai', day: sixAgo, mode: null });
  await addCheck(env, { prompt: 2, kind: 'brand', engine: 'openai', day: sixAgo, mode: 'plain' });
  await addCheck(env, { prompt: 1, kind: 'category', engine: 'gemini', day: sixAgo, mode: 'search', status: 'skipped' });
  await addCheck(env, { prompt: 1, kind: 'category', engine: 'gemini', day: sevenAgo });
  const owner = await signInOwner(env);
  const counted = { ...env, DB: countD1(env.DB) };
  const res = await call(counted, '/api/owner/account?id=1', { cookie: owner });
  assert.equal(counted.DB.counter.calls, 4);
  const out = await res.json();
  assert.equal(out.account.email, 'customer@brand.test');
  assert.deepEqual(out.account.engines, ['anthropic', 'openai', 'gemini']);
  assert.deepEqual([out.account.promptsUsed, out.account.limits.prompts], [2, 15]);
  assert.equal(out.account.lastCheckAt, `${today}T06:00:00.000Z`);
  assert.equal(typeof out.account.spendUsd, 'number');
  assert.deepEqual(out.brands.map(b => [b.name, b.domain, b.aliases, b.prompts.map(p => p.kind), b.competitors.map(c => c.name)]),
    [['Sample Ledger Co.', 'sampleledger.example', ['Sample Ledger'], ['category', 'brand'], ['Example Books & Tax']]]);
  // Phase 12C: `answers` beside each count; these rows have no run count (runs NULL): one answer when ok, none when failed or skipped without asking.
  assert.deepEqual(out.checks, { from: sixAgo, to: today, rows: [
    { engine: 'anthropic', mode: 'search', status: 'failed', n: 1, answers: 0 },
    { engine: 'anthropic', mode: 'search', status: 'ok', n: 1, answers: 1 },
    { engine: 'gemini', mode: 'search', status: 'skipped', n: 1, answers: 0 },
  ], earlierPlain: 2 }, 'web search rows only; the plain and NULL-mode rows are counted apart; the day seven days ago is left out');
  // A check that asked three times counts three answers; a plain row with runs set is still not counted.
  await env.DB.prepare("UPDATE checks SET runs = 3 WHERE run_date = ? AND engine = 'anthropic' AND status = 'ok'").bind(today).run();
  await env.DB.prepare("UPDATE checks SET runs = 3 WHERE mode = 'plain'").run();
  const again = await (await call(env, '/api/owner/account?id=1', { cookie: owner })).json();
  assert.deepEqual(again.checks.rows.map(r => [r.engine, r.status, r.n, r.answers]), [['anthropic', 'failed', 1, 0], ['anthropic', 'ok', 1, 3], ['gemini', 'skipped', 1, 0]]);
  assert.equal(again.checks.earlierPlain, 2);
  assert.deepEqual(out.reports.map(r => [r.id, r.month, r.status, r.brand.name]), [[1, LAST_MONTH, 'draft', 'Sample Ledger Co.']]);
  assert.ok(out.engineLabels.some(e => e.id === 'openai' && e.label === 'ChatGPT (via API)'));
  // The same setup the token API shows.
  const admin = await (await worker.fetch(new Request(`${ORIGIN}/api/admin/account`, { method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: JSON.stringify({ accountId: 1 }) }), env, {})).json();
  assert.deepEqual(out.brands, admin.brands);

  assert.equal((await call(env, '/api/owner/account?id=99', { cookie: owner })).status, 404);
  for (const q of ['', '?id=', '?id=0', '?id=abc', '?id=1.5', '?id=-1']) assert.equal((await call(env, `/api/owner/account${q}`, { cookie: owner })).status, 400, q);
});

// --- POST /api/owner/account/setup ---

test('setup: the token API’s rules exactly, for an existing account addressed by accountId, form fields only; 5 D1 calls', async () => {
  const bodies = [
    // A good change: a second competitor, an edited alias list, a prompt replaced.
    { brands: [{ ...SEED.brands[0], aliases: ['Sample Ledger', 'SLC Books'], prompts: [SEED.brands[0].prompts[0], { kind: 'category', text: 'Who does payroll in Anytown?' }], competitors: [...SEED.brands[0].competitors, { name: 'Harbour Lane' }] }] },
    { brands: [{ ...SEED.brands[0], domain: 'not a domain' }] },
    { brands: [{ ...SEED.brands[0], prompts: [{ kind: 'nope', text: 'x?' }] }] },
    { brands: [{ ...SEED.brands[0], prompts: Array.from({ length: 51 }, (_, i) => ({ kind: 'category', text: `Question ${i}?` })) }] },
    { brands: [SEED.brands[0], { ...SEED.brands[0], domain: 'second.example' }] },
    { brands: [] },
    { brands: [], confirmEmpty: true },
    { brands: 'nope' },
  ];
  for (const body of bodies) {
    const a = makeEnv();
    const b = makeEnv();
    await adminSetup(a, SEED);
    await adminSetup(b, SEED);
    const viaAdmin = await adminSetup(a, { accountId: 1, ...body });
    const owner = await signInOwner(b);
    const res = await call(b, '/api/owner/account/setup', { method: 'POST', body: { accountId: 1, ...body }, cookie: owner });
    const viaOwner = { status: res.status, body: await res.json() };
    // Same status and answer (setup times differ only by the clock).
    const clean = o => JSON.parse(JSON.stringify(o).replace(/"setupAt":\d+/g, '"setupAt":0'));
    assert.deepEqual(clean(viaOwner), clean(viaAdmin), JSON.stringify(body).slice(0, 80));
    assert.deepEqual(await rows(b, 'SELECT name, domain, aliases_json, active FROM brands ORDER BY id'), await rows(a, 'SELECT name, domain, aliases_json, active FROM brands ORDER BY id'));
    assert.deepEqual(await rows(b, 'SELECT brand_id, kind, text, active FROM prompts ORDER BY id'), await rows(a, 'SELECT brand_id, kind, text, active FROM prompts ORDER BY id'));
    assert.deepEqual(await rows(b, 'SELECT brand_id, name, aliases_json FROM competitors ORDER BY id'), await rows(a, 'SELECT brand_id, name, aliases_json FROM competitors ORDER BY id'));
  }
  // The first body's answer, for the record: two prompts of 10, two competitors.
  const env = makeEnv();
  await adminSetup(env, SEED);
  const owner = await signInOwner(env);
  const counted = { ...env, DB: countD1(env.DB) };
  const res = await call(counted, '/api/owner/account/setup', { method: 'POST', body: { accountId: 1, ...bodies[0] }, cookie: owner });
  assert.equal(res.status, 200);
  assert.ok(counted.DB.counter.calls <= 5, `${counted.DB.counter.calls} D1 calls`);
  const out = await res.json();
  assert.deepEqual([out.created, out.account.promptsUsed, out.brands[0].competitors.length, out.brands[0].aliases], [false, 2, 2, ['Sample Ledger', 'SLC Books']]);
  // The owner API never creates an account and never addresses one by email or Stripe customer.
  for (const [body, error, status] of [
    [{ brands: SEED.brands }, 'invalid_account_id', 400],
    [{ accountId: '1', brands: SEED.brands }, 'invalid_account_id', 400],
    [{ accountId: 7, brands: SEED.brands }, 'account_not_found', 404],
    // Only accountId, brands and confirmEmpty: plan, billing status and limits stay with Stripe and the token CLI.
    [{ accountId: 1, tier: 'pro', brands: SEED.brands }, 'invalid_field', 400],
    [{ accountId: 1, tier: 'pro', overrideTier: true, brands: SEED.brands }, 'invalid_field', 400],
    [{ accountId: 1, status: 'active', brands: SEED.brands }, 'invalid_field', 400],
    [{ accountId: 1, limits: { prompts: 500 }, brands: SEED.brands }, 'invalid_field', 400],
    [{ accountId: 1, email: 'customer@brand.test', brands: SEED.brands }, 'invalid_field', 400],
    [{ accountId: 1, customerId: 'cus_x', brands: SEED.brands }, 'invalid_field', 400],
    [{ accountId: 1, brands: [], confirmEmpty: 'yes' }, 'invalid_field', 400],
  ]) {
    const r = await call(env, '/api/owner/account/setup', { method: 'POST', body, cookie: owner });
    assert.deepEqual([r.status, (await r.json()).error], [status, error], JSON.stringify(body).slice(0, 60));
  }
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM accounts').first('n'), 1);
  assert.deepEqual(await rows(env, 'SELECT tier, status, limits_json FROM accounts'), [{ tier: 'starter', status: 'active', limits_json: null }], 'nothing of the refused bodies was applied');
});

test('setup: stamps setup_by owner; the owner is not held by the customer’s brand lock (a brand can be removed or its domain replaced)', async () => {
  const env = makeEnv();
  await adminSetup(env, { ...SEED, tier: 'growth', brands: [SEED.brands[0], { name: 'Second Co.', domain: 'second.example' }] });
  assert.equal(await env.DB.prepare('SELECT setup_by FROM accounts WHERE id = 1').first('setup_by'), 'token');
  const owner = await signInOwner(env);
  const res = await call(env, '/api/owner/account/setup', { method: 'POST', body: { accountId: 1, brands: [{ ...SEED.brands[0], domain: 'replaced.example' }] }, cookie: owner });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(out.brands.map(b => b.domain), ['replaced.example']);
  assert.equal(await env.DB.prepare('SELECT setup_by FROM accounts WHERE id = 1').first('setup_by'), 'owner');
});

// --- POST /api/owner/view-as ---

test('view-as: a 1-hour read-only customer session for exactly that account, shown as an owner view', async () => {
  const env = makeEnv();
  await adminSetup(env, SEED);
  await adminSetup(env, { ...SEED, email: 'other@brand.test', brands: [{ ...SEED.brands[0], name: 'Other Co.', domain: 'other.example' }] });
  const owner = await signInOwner(env);
  const counted = { ...env, DB: countD1(env.DB) };
  const res = await call(counted, '/api/owner/view-as', { method: 'POST', body: { accountId: 2 }, cookie: owner });
  assert.equal(counted.DB.counter.calls, 2);
  assert.deepEqual([res.status, await res.json()], [200, { ok: true, accountId: 2, expiresInSeconds: 3600 }]);
  const set = res.headers.get('Set-Cookie');
  assert.match(set, /^__Host-legible_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax$/);
  const view = cookieOf(res);
  const row = (await rows(env, 'SELECT * FROM sessions WHERE viewed_by_owner = 1'))[0];
  assert.equal(row.id_hash, await hashToken(env, view.split('=')[1]));
  assert.deepEqual([row.kind, row.account_id, row.owner_email, row.expires_at - row.created_at], ['customer', 2, null, HOUR]);

  // The dashboard reads that account, and /api/auth/me says it is an owner view. The browser sends both cookies:
  // a view counts only beside a live owner session (see the next test).
  const both = `${view}; ${owner}`;
  let me = await call(env, '/api/auth/me', { cookie: both });
  assert.deepEqual(await me.json(), { email: 'other@brand.test', tier: 'starter', status: 'active', setup: true, ownerView: true });
  const overview = await (await call(env, '/api/dashboard/overview', { cookie: both })).json();
  assert.deepEqual(overview.brands.map(b => b.name), ['Other Co.']);
  // A customer's own session carries no ownerView.
  const own = await signInCustomer(env, 1);
  me = await call(env, '/api/auth/me', { cookie: own });
  assert.deepEqual(Object.keys(await me.json()), ['email', 'tier', 'status', 'setup']);
  // The view session is no owner session.
  assert.equal((await call(env, '/api/owner/me', { cookie: view })).status, 401);
  assert.equal((await call(env, '/api/owner/me', { cookie: `${OWNER_COOKIE}=${view.split('=')[1]}` })).status, 401);

  // Read-only: a customer write refuses it (none exist today; a stand-in route shows the rule), the customer's own session passes.
  routes['/api/test-write'] = { methods: ['POST'], auth: true, handler: async () => new Response('{"ok":true}') };
  try {
    const refused = await call(env, '/api/test-write', { method: 'POST', body: {}, cookie: both });
    assert.deepEqual([refused.status, await refused.json()], [403, { error: 'owner_view_read_only' }]);
    assert.equal((await call(env, '/api/test-write', { method: 'POST', body: {}, cookie: own })).status, 200);
  } finally {
    delete routes['/api/test-write'];
  }
  // It lasts an hour.
  const at = Date.now();
  assert.ok(await getSession(new Request(ORIGIN, { headers: { Cookie: both } }), env, at + HOUR - 2000));
  assert.equal(await getSession(new Request(ORIGIN, { headers: { Cookie: both } }), env, row.created_at + HOUR), null);
  // Signing out of the view ends it.
  assert.equal((await call(env, '/api/auth/logout', { method: 'POST', cookie: both })).status, 200);
  assert.equal((await call(env, '/api/auth/me', { cookie: both })).status, 401);

  // Only an existing account that can sign in.
  await run(env, "UPDATE accounts SET status = 'incomplete' WHERE id = 1");
  for (const [body, status] of [[{ accountId: 1 }, 404], [{ accountId: 9 }, 404], [{ accountId: '2' }, 400], [{}, 400]]) {
    assert.equal((await call(env, '/api/owner/view-as', { method: 'POST', body, cookie: owner })).status, status, JSON.stringify(body));
  }
});

test('view-as dies with the owner: owner sign-out, removal from OWNER_EMAILS, or no owner cookie all read as no session; real customers unaffected', async () => {
  const env = makeEnv();
  await adminSetup(env, SEED);
  const own = await signInCustomer(env, 1); // a real customer session in another browser
  const viewAs = async owner => {
    const res = await call(env, '/api/owner/view-as', { method: 'POST', body: { accountId: 1 }, cookie: owner });
    assert.equal(res.status, 200);
    return cookieOf(res);
  };
  const owner = await signInOwner(env);
  const view = await viewAs(owner);
  const viewHash = await hashToken(env, view.split('=')[1]);
  assert.equal((await call(env, '/api/auth/me', { cookie: `${view}; ${owner}` })).status, 200);
  // Sent without the owner cookie, or beside a made-up one, the view is no session at all.
  for (const cookie of [view, `${view}; ${OWNER_COOKIE}=${'x'.repeat(43)}`]) {
    const res = await call(env, '/api/auth/me', { cookie });
    assert.deepEqual([res.status, await res.json()], [401, { error: 'unauthorized' }]);
    assert.equal((await call(env, '/api/dashboard/overview', { cookie })).status, 401);
  }
  // The owner's address taken out of OWNER_EMAILS: the view ends with the owner session.
  const removed = { ...env, OWNER_EMAILS: 'second@legible.test' };
  assert.equal((await call(removed, '/api/auth/me', { cookie: `${view}; ${owner}` })).status, 401);
  assert.equal((await call(removed, '/api/auth/me', { cookie: own })).status, 200, 'a real customer is unaffected');
  // Owner sign-out with the view cookie: both rows go, both cookies are cleared.
  const out = await call(env, '/api/owner/auth/logout', { method: 'POST', cookie: `${view}; ${owner}` });
  assert.equal(out.status, 200);
  assert.deepEqual(out.headers.getSetCookie(), [
    '__Host-legible_owner=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict',
    '__Host-legible_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
  ]);
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id_hash = ?').bind(viewHash).first('n'), 0, 'the view row is gone');
  assert.equal((await call(env, '/api/auth/me', { cookie: `${view}; ${owner}` })).status, 401);
  // A second owner session cannot bring the deleted view back.
  const owner2 = await signInOwner(env);
  assert.equal((await call(env, '/api/auth/me', { cookie: `${view}; ${owner2}` })).status, 401);
  // Owner sign-out beside a real customer session leaves that session and its cookie alone.
  const out2 = await call(env, '/api/owner/auth/logout', { method: 'POST', cookie: `${own}; ${owner2}` });
  assert.deepEqual(out2.headers.getSetCookie(), ['__Host-legible_owner=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict']);
  assert.equal((await call(env, '/api/auth/me', { cookie: own })).status, 200);
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE viewed_by_owner = 0').first('n'), 1);
});

test('view-as over an existing customer cookie: an earlier view row is deleted; a real customer session is kept and reported', async () => {
  const env = makeEnv();
  await adminSetup(env, SEED);
  await adminSetup(env, { ...SEED, email: 'other@brand.test', brands: [{ ...SEED.brands[0], name: 'Other Co.', domain: 'other.example' }] });
  const owner = await signInOwner(env);
  const first = await call(env, '/api/owner/view-as', { method: 'POST', body: { accountId: 1 }, cookie: owner });
  const view1 = cookieOf(first);
  const hash1 = await hashToken(env, view1.split('=')[1]);
  // A second view (account 2) from the same browser: the first view's row is deleted, no orphan.
  const counted = { ...env, DB: countD1(env.DB) };
  const second = await call(counted, '/api/owner/view-as', { method: 'POST', body: { accountId: 2 }, cookie: `${view1}; ${owner}` });
  assert.equal(counted.DB.counter.calls, 2);
  assert.deepEqual(await second.json(), { ok: true, accountId: 2, expiresInSeconds: 3600 });
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id_hash = ?').bind(hash1).first('n'), 0);
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE viewed_by_owner = 1').first('n'), 1);
  // A view of an account that cannot be viewed deletes nothing.
  const view2 = cookieOf(second);
  assert.equal((await call(env, '/api/owner/view-as', { method: 'POST', body: { accountId: 99 }, cookie: `${view2}; ${owner}` })).status, 404);
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE viewed_by_owner = 1').first('n'), 1);
  // The owner is also a customer in this browser: the real session's row stays, only the cookie is replaced.
  const own = await signInCustomer(env, 1);
  const ownHash = await hashToken(env, own.split('=')[1]);
  const third = await call(env, '/api/owner/view-as', { method: 'POST', body: { accountId: 2 }, cookie: `${own}; ${owner}` });
  assert.deepEqual(await third.json(), { ok: true, accountId: 2, expiresInSeconds: 3600, replacedOwnCustomerSession: true });
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id_hash = ?').bind(ownHash).first('n'), 1);
  assert.equal((await call(env, '/api/auth/me', { cookie: own })).status, 200, 'still a working sign-in if its cookie comes back');
});

test('owner writes log the action, its targets and the owner’s position in OWNER_EMAILS, never an address', async () => {
  const env = makeEnv(); // OWNER_EMAILS ' Boss@Legible.TEST , ,second@legible.test': boss is 1, second is 2
  await withDraft(env);
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    const owner = await signInOwner(env, 'second@legible.test');
    await call(env, '/api/owner/account/setup', { method: 'POST', body: { accountId: 1, brands: SEED.brands }, cookie: owner });
    await call(env, '/api/owner/account/setup', { method: 'POST', body: { accountId: 1, tier: 'pro', brands: SEED.brands }, cookie: owner });
    await call(env, '/api/owner/notes', { method: 'POST', body: { brandId: 1, month: LAST_MONTH, readability: ['A finding.'] }, cookie: owner });
    await call(env, '/api/owner/report/send', { method: 'POST', body: { id: 1 }, cookie: owner });
    await call(env, '/api/owner/view-as', { method: 'POST', body: { accountId: 1 }, cookie: owner });
  } finally {
    console.log = realLog;
  }
  const actions = lines.filter(l => l.startsWith('owner_action'));
  assert.deepEqual(actions, [
    'owner_action setup account=1 owner=2 status=200',
    'owner_action setup account=1 owner=2 status=400',
    `owner_action notes brand=1 month=${LAST_MONTH} owner=2 status=200`,
    'owner_action report_send report=1 owner=2 status=200',
    'owner_action view_as account=1 owner=2 status=200',
  ]);
  assert.ok(lines.every(l => !l.includes('@')), 'no address in any log line');
});

// --- Notes, reports and the day's figures ---

test('notes: read and replace a brand’s notes for a month with the token API’s validation', async () => {
  const env = makeEnv();
  await adminSetup(env, SEED);
  const owner = await signInOwner(env);
  const month = monthOf(NOW);
  let res = await call(env, `/api/owner/notes?brandId=1&month=${month}`, { cookie: owner });
  assert.deepEqual(await res.json(), { ok: true, brand: { id: 1, name: 'Sample Ledger Co.', accountId: 1 }, month, readability: [], recommendations: [], descriptions: [] });
  const NOTES = {
    brandId: 1, month, readability: ['The services list is an image.'], recommendations: ['Say what you do in the first line.', 'Add an FAQ.'],
    descriptions: [{ engine: 'gemini', status: 'outdated', text: 'Lists payroll, which stopped this year.' }],
  };
  const counted = { ...env, DB: countD1(env.DB) };
  res = await call(counted, '/api/owner/notes', { method: 'POST', body: NOTES, cookie: owner });
  assert.equal(res.status, 200);
  assert.equal(counted.DB.counter.calls, 3);
  res = await call(env, `/api/owner/notes?brandId=1&month=${month}`, { cookie: owner });
  const stored = await res.json();
  assert.deepEqual([stored.readability, stored.recommendations, stored.descriptions], [NOTES.readability, NOTES.recommendations, NOTES.descriptions]);
  // The same refusals as POST /api/admin/notes.
  const future = monthOf(NOW + 40 * DAY);
  for (const body of [{ ...NOTES, month: future }, { ...NOTES, brandId: 'x' }, { ...NOTES, readability: [''] }, { ...NOTES, descriptions: [{ engine: 'nope', status: 'correct', text: 'x' }] }, { ...NOTES, brandId: 99 }]) {
    const viaOwner = await call(env, '/api/owner/notes', { method: 'POST', body, cookie: owner });
    const viaAdmin = await handleAdminNotes(new Request(`${ORIGIN}/api/admin/notes`, { method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: JSON.stringify(body) }), env, {}, { now: Date.now() });
    assert.deepEqual([viaOwner.status, await viaOwner.json()], [viaAdmin.status, await viaAdmin.json()], JSON.stringify(body).slice(0, 60));
  }
  for (const q of ['?brandId=1', `?month=${month}`, `?brandId=0&month=${month}`, '?brandId=1&month=2026-13']) {
    assert.equal((await call(env, `/api/owner/notes${q}`, { cookie: owner })).status, 400, q);
  }
  assert.equal((await call(env, `/api/owner/notes?brandId=9&month=${month}`, { cookie: owner })).status, 404);
});

test('reports: list across accounts, preview, and send once (a second send is 409 already_sent and emails nothing)', async () => {
  const env = makeEnv();
  await withDraft(env);
  const owner = await signInOwner(env);
  let res = await call(env, '/api/owner/reports', { cookie: owner });
  const list = await res.json();
  assert.deepEqual(list.reports.map(r => [r.id, r.month, r.status, r.account.email]), [[1, LAST_MONTH, 'draft', 'customer@brand.test']]);
  assert.equal((await (await call(env, `/api/owner/reports?month=${monthOf(NOW)}`, { cookie: owner })).json()).reports.length, 0);
  assert.equal((await call(env, '/api/owner/reports?month=nope', { cookie: owner })).status, 400);

  const counted = { ...env, DB: countD1(env.DB) };
  res = await call(counted, '/api/owner/report?id=1', { cookie: owner });
  assert.equal(counted.DB.counter.calls, 2);
  const preview = await res.json();
  assert.deepEqual([preview.status, preview.to, preview.sentAt], ['draft', 'customer@brand.test', null]);
  assert.ok(preview.text.includes('Sample Ledger Co.'));
  assert.equal((await call(env, '/api/owner/report?id=9', { cookie: owner })).status, 404);
  assert.equal((await call(env, '/api/owner/report?id=x', { cookie: owner })).status, 400);

  const before = net.mail.length;
  const sendCounted = { ...env, DB: countD1(env.DB) };
  res = await call(sendCounted, '/api/owner/report/send', { method: 'POST', body: { id: 1 }, cookie: owner });
  assert.equal(res.status, 200);
  assert.equal(sendCounted.DB.counter.calls, 4);
  assert.equal(net.mail.length, before + 1);
  assert.deepEqual(net.mail[net.mail.length - 1].to, ['customer@brand.test']);
  res = await call(env, '/api/owner/report/send', { method: 'POST', body: { id: 1 }, cookie: owner });
  assert.deepEqual([res.status, (await res.json()).error], [409, 'already_sent']);
  assert.equal(net.mail.length, before + 1, 'sent once');
  assert.equal((await rows(env, 'SELECT status FROM reports'))[0].status, 'sent');
  for (const body of [{}, { id: '1' }, { id: 0 }]) assert.equal((await call(env, '/api/owner/report/send', { method: 'POST', body, cookie: owner })).status, 400);
  assert.equal((await call(env, '/api/owner/report/send', { method: 'POST', body: { id: 9 }, cookie: owner })).status, 404);
});

test('today: the digest figures for today or an earlier day, as JSON; sends nothing; 3 D1 calls', async () => {
  const env = makeEnv();
  await adminSetup(env, SEED);
  const today = dayOf(NOW);
  await addCheck(env, { prompt: 1, kind: 'category', engine: 'anthropic', day: today });
  await addCheck(env, { prompt: 2, kind: 'brand', engine: 'anthropic', day: today, status: 'failed' });
  const owner = await signInOwner(env);
  const before = net.mail.length;
  const counted = { ...env, DB: countD1(env.DB) };
  const res = await call(counted, '/api/owner/today', { cookie: owner });
  assert.equal(counted.DB.counter.calls, 3);
  const out = await res.json();
  assert.equal(out.day, today);
  assert.equal(out.checks, 2);
  assert.equal(out.lines[0], `Daily checks for ${today} (UTC)`);
  assert.ok(out.lines.includes("Checks: 2 (ok 1, failed 1, skipped 0), all with live web search; citations: 0; checks citing the brand's own site: 0"));
  assert.equal(net.mail.length, before, 'no digest email');
  const yesterday = dayOf(NOW - DAY);
  assert.equal((await (await call(env, `/api/owner/today?day=${yesterday}`, { cookie: owner })).json()).checks, 0);
  for (const q of [`?day=${dayOf(NOW + DAY)}`, '?day=2026-02-30', '?day=today']) assert.equal((await call(env, `/api/owner/today${q}`, { cookie: owner })).status, 400, q);
});

// --- migrations/0010_owner_sessions.sql ---

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

test('0010: on a database with sign-in links and sessions, every row is kept as a customer row, with the indexes and the foreign key', async () => {
  assert.equal(migrationFiles().indexOf('0010_owner_sessions.sql'), 9, 'applied after 0009_search_failed.sql');
  const db = createD1({ migrate: false });
  for (const name of migrationFiles().filter(n => n < '0010')) db.sqlite.exec(readFileSync(join(MIGRATIONS, name), 'utf8'));
  db.sqlite.exec(`INSERT INTO accounts (id, email, normalised_email, tier, status, created_at, updated_at) VALUES (1, 'a@brand.test', 'a@brand.test', 'starter', 'active', 1, 1), (2, 'b@brand.test', 'b@brand.test', 'growth', 'canceled', 1, 1)`);
  db.sqlite.exec(`INSERT INTO login_tokens (token_hash, account_id, created_at, expires_at, used_at) VALUES ('t1', 1, 10, 20, NULL), ('t2', 2, 11, 21, 15)`);
  db.sqlite.exec(`INSERT INTO sessions (id_hash, account_id, created_at, expires_at) VALUES ('s1', 1, 10, 99), ('s2', 2, 12, 98), ('s3', 1, 13, 97)`);
  db.sqlite.exec(readFileSync(join(MIGRATIONS, '0010_owner_sessions.sql'), 'utf8'));

  assert.deepEqual(await rows({ DB: db }, 'SELECT * FROM login_tokens ORDER BY token_hash'), [
    { token_hash: 't1', kind: 'customer', account_id: 1, owner_email: null, created_at: 10, expires_at: 20, used_at: null },
    { token_hash: 't2', kind: 'customer', account_id: 2, owner_email: null, created_at: 11, expires_at: 21, used_at: 15 },
  ]);
  assert.deepEqual(await rows({ DB: db }, 'SELECT * FROM sessions ORDER BY id_hash'), [
    { id_hash: 's1', kind: 'customer', account_id: 1, owner_email: null, viewed_by_owner: 0, created_at: 10, expires_at: 99 },
    { id_hash: 's2', kind: 'customer', account_id: 2, owner_email: null, viewed_by_owner: 0, created_at: 12, expires_at: 98 },
    { id_hash: 's3', kind: 'customer', account_id: 1, owner_email: null, viewed_by_owner: 0, created_at: 13, expires_at: 97 },
  ]);
  const indexes = (await rows({ DB: db }, "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' AND tbl_name IN ('sessions', 'login_tokens') ORDER BY name"));
  assert.deepEqual(indexes, [
    { name: 'idx_login_tokens_account', tbl_name: 'login_tokens' }, { name: 'idx_login_tokens_expires', tbl_name: 'login_tokens' },
    { name: 'idx_sessions_account', tbl_name: 'sessions' }, { name: 'idx_sessions_expires', tbl_name: 'sessions' },
  ]);
  assert.deepEqual((await rows({ DB: db }, "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%0010%'")), [], 'no table left behind');
  const fk = table => db.sqlite.prepare(`PRAGMA foreign_key_list(${table})`).all().map(r => [r.table, r.from, r.to]);
  assert.deepEqual(fk('sessions'), [['accounts', 'account_id', 'id']]);
  assert.deepEqual(fk('login_tokens'), [['accounts', 'account_id', 'id']]);

  // The rules the new columns carry, foreign keys on (as on D1).
  const insert = (sql, ...args) => db.prepare(sql).bind(...args).run();
  await assert.rejects(insert('INSERT INTO sessions (id_hash, account_id, created_at, expires_at) VALUES (?, ?, 1, 2)', 'x1', 999), /FOREIGN KEY/);
  await assert.rejects(insert("INSERT INTO sessions (id_hash, kind, account_id, owner_email, created_at, expires_at) VALUES ('x2', 'owner', 1, 'o@x.test', 1, 2)"), /CHECK/, 'an owner row has no account');
  await assert.rejects(insert("INSERT INTO sessions (id_hash, kind, account_id, created_at, expires_at) VALUES ('x3', 'owner', NULL, 1, 2)"), /CHECK/, 'an owner row has its address');
  await assert.rejects(insert("INSERT INTO sessions (id_hash, kind, account_id, owner_email, viewed_by_owner, created_at, expires_at) VALUES ('x4', 'owner', NULL, 'o@x.test', 1, 1, 2)"), /CHECK/);
  await assert.rejects(insert("INSERT INTO sessions (id_hash, account_id, created_at, expires_at) VALUES ('x5', NULL, 1, 2)"), /CHECK/, 'a customer row has an account');
  await assert.rejects(insert("INSERT INTO sessions (id_hash, kind, account_id, created_at, expires_at) VALUES ('x6', 'admin', 1, 1, 2)"), /CHECK/);
  await assert.rejects(insert("INSERT INTO login_tokens (token_hash, kind, account_id, owner_email, created_at, expires_at) VALUES ('y1', 'customer', 1, 'o@x.test', 1, 2)"), /CHECK/);
  await insert("INSERT INTO sessions (id_hash, kind, account_id, owner_email, created_at, expires_at) VALUES ('o1', 'owner', NULL, 'o@x.test', 1, 2)");
  await insert("INSERT INTO login_tokens (token_hash, kind, account_id, owner_email, created_at, expires_at) VALUES ('o1', 'owner', NULL, 'o@x.test', 1, 2)");
  await assert.rejects(insert('DELETE FROM accounts WHERE id = 1'), /FOREIGN KEY/, 'an account with sessions cannot be deleted first');
});

// --- Retention ---

test('retention: the account purge leaves owner rows alone; expired owner sessions and links are deleted like any other', async () => {
  const env = makeEnv();
  const at = Date.now();
  await adminSetup(env, { ...SEED, status: 'canceled' });
  await run(env, 'UPDATE accounts SET inactive_since = ? WHERE id = 1', at - 31 * DAY);
  const owner = await signInOwner(env); // a live owner session and its (live) link
  // A live view session of the account being purged, and expired owner rows.
  await run(env, "INSERT INTO sessions (id_hash, kind, account_id, viewed_by_owner, created_at, expires_at) VALUES ('view', 'customer', 1, 1, ?, ?)", at, at + HOUR);
  await run(env, "INSERT INTO sessions (id_hash, kind, owner_email, created_at, expires_at) VALUES ('old-owner', 'owner', ?, ?, ?)", OWNER, at - DAY, at - 1);
  await run(env, "INSERT INTO login_tokens (token_hash, kind, owner_email, created_at, expires_at) VALUES ('old-link', 'owner', ?, ?, ?)", OWNER, at - DAY, at - 1);
  const out = await cleanupTracking(env, at);
  assert.equal(out.accounts, 1, 'the cancelled account is purged');
  assert.deepEqual([out.sessions, out.loginTokens], [1, 1], 'the expired owner session and link');
  assert.deepEqual(await rows(env, 'SELECT kind, account_id, owner_email FROM sessions'), [{ kind: 'owner', account_id: null, owner_email: OWNER }], 'the view session went with its account');
  assert.deepEqual(await rows(env, 'SELECT kind, owner_email FROM login_tokens'), [{ kind: 'owner', owner_email: OWNER }]);
  assert.equal((await call(env, '/api/owner/me', { cookie: owner })).status, 200);
});

// --- Help requests and "Change website" (Phase 11A-1) ---

const addHelp = (env, account, topic, message, at, resolvedAt = null) => env.DB.prepare(
  'INSERT INTO help_requests (account_id, topic, message, created_at, resolved_at, resolved_by) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
).bind(account, topic, message, at, resolvedAt, resolvedAt === null ? null : 1).first('id');

test('help: the accounts list flags open requests; the list across accounts and the account’s own; resolve stamps the owner’s number; 2, 4, 2 and 2 D1 calls', async () => {
  const env = makeEnv(); // OWNER_EMAILS: boss is 1, second is 2
  await adminSetup(env, SEED);
  await adminSetup(env, { ...SEED, email: 'other@brand.test', brands: [{ ...SEED.brands[0], domain: 'other.example' }] });
  const at = Date.UTC(2026, 10, 20, 9, 30);
  const h1 = await addHelp(env, 1, 'website', 'Please change my site to <new.example>', at);
  const h2 = await addHelp(env, 1, 'questions', null, at + 1000);
  const h3 = await addHelp(env, 2, 'other', 'Hello', at + 2000);
  await addHelp(env, 2, 'setup', 'Old and done', at - DAY, at - 1000);
  const owner = await signInOwner(env, 'second@legible.test');

  let counted = { ...env, DB: countD1(env.DB) };
  const list = await (await call(counted, '/api/owner/accounts', { cookie: owner })).json();
  assert.equal(counted.DB.counter.calls, 2);
  assert.deepEqual(list.accounts.map(a => [a.id, a.helpOpen]), [[2, 1], [1, 2]], 'resolved requests are not counted');

  counted = { ...env, DB: countD1(env.DB) };
  const open = await (await call(counted, '/api/owner/help', { cookie: owner })).json();
  assert.equal(counted.DB.counter.calls, 2);
  assert.deepEqual(open, { ok: true, truncated: false, requests: [
    { id: h3, accountId: 2, email: 'other@brand.test', topic: 'other', message: 'Hello', createdAt: new Date(at + 2000).toISOString() },
    { id: h2, accountId: 1, email: 'customer@brand.test', topic: 'questions', message: null, createdAt: new Date(at + 1000).toISOString() },
    { id: h1, accountId: 1, email: 'customer@brand.test', topic: 'website', message: 'Please change my site to <new.example>', createdAt: new Date(at).toISOString() },
  ] }, 'open only, newest first, the text as stored (the page shows it as text)');

  counted = { ...env, DB: countD1(env.DB) };
  const account = await (await call(counted, '/api/owner/account?id=1', { cookie: owner })).json();
  assert.equal(counted.DB.counter.calls, 4, 'still 4: the help requests ride in the figures batch');
  assert.equal(account.account.setupBy, 'token');
  assert.deepEqual(account.help.map(h => [h.id, h.topic, h.resolvedAt]), [[h2, 'questions', null], [h1, 'website', null]]);
  assert.ok(!JSON.stringify(account.help).includes('Hello'), 'another account’s requests are not shown');

  counted = { ...env, DB: countD1(env.DB) };
  let res = await call(counted, '/api/owner/help/resolve', { method: 'POST', body: { id: h1 }, cookie: owner });
  assert.equal(counted.DB.counter.calls, 2);
  assert.deepEqual([res.status, await res.json()], [200, { ok: true, id: h1 }]);
  const stamped = await rows(env, 'SELECT resolved_at, resolved_by FROM help_requests WHERE id = ?', h1);
  assert.ok(stamped[0].resolved_at > 0);
  assert.equal(stamped[0].resolved_by, 2, 'the owner’s position in OWNER_EMAILS, not the address');
  // Already resolved, or none: 404; malformed: 400.
  for (const id of [h1, 999]) assert.equal((await call(env, '/api/owner/help/resolve', { method: 'POST', body: { id }, cookie: owner })).status, 404, String(id));
  for (const id of [0, '1', null, 1.5]) assert.equal((await call(env, '/api/owner/help/resolve', { method: 'POST', body: { id }, cookie: owner })).status, 400, String(id));
  assert.deepEqual((await (await call(env, '/api/owner/help', { cookie: owner })).json()).requests.map(r => r.id), [h3, h2]);
  assert.deepEqual((await (await call(env, '/api/owner/accounts', { cookie: owner })).json()).accounts.map(a => [a.id, a.helpOpen]), [[2, 1], [1, 1]]);
});

test('change website: the brand keeps its id and its history; 404 and 409; only an active brand; 2 D1 calls', async () => {
  const env = makeEnv();
  await adminSetup(env, { ...SEED, tier: 'growth', brands: [SEED.brands[0], { name: 'Second Co.', domain: 'second.example' }] });
  await adminSetup(env, { ...SEED, email: 'other@brand.test', brands: [{ ...SEED.brands[0], domain: 'other.example' }] }); // brand 3, account 2
  const day = dayOf(NOW);
  await addCheck(env, { prompt: 1, kind: 'category', engine: 'anthropic', day, positive: 1 });
  const owner = await signInOwner(env);
  const change = (body, e = env) => call(e, '/api/owner/brand/domain', { method: 'POST', body, cookie: owner });

  const counted = { ...env, DB: countD1(env.DB) };
  const res = await change({ brandId: 1, domain: 'https://www.NewLedger.example/about' }, counted);
  assert.equal(counted.DB.counter.calls, 2);
  assert.deepEqual([res.status, await res.json()], [200, { ok: true, brand: { id: 1, accountId: 1, name: 'Sample Ledger Co.', domain: 'newledger.example' } }]);
  assert.deepEqual(await rows(env, 'SELECT id, domain, active FROM brands ORDER BY id'), [
    { id: 1, domain: 'newledger.example', active: 1 }, { id: 2, domain: 'second.example', active: 1 }, { id: 3, domain: 'other.example', active: 1 },
  ]);
  assert.deepEqual(await rows(env, 'SELECT brand_id, prompt_id FROM checks'), [{ brand_id: 1, prompt_id: 1 }], 'its checks stay with it');
  assert.deepEqual((await rows(env, 'SELECT brand_id, active FROM prompts WHERE account_id = 1 ORDER BY id')).map(p => [p.brand_id, p.active]), [[1, 1], [1, 1]]);
  // The next setup save matches the brand by its new domain, so its id and prompts carry on.
  const next = await adminSetup(env, { accountId: 1, brands: [{ ...SEED.brands[0], domain: 'newledger.example' }, { name: 'Second Co.', domain: 'second.example' }] });
  assert.deepEqual(next.body.brands.map(b => b.id), [1, 2]);
  assert.deepEqual(next.body.brands[0].prompts.map(p => p.id), [1, 2]);

  // Another active brand of the same account has that domain: 409. Another account's brand may have it.
  let r = await change({ brandId: 1, domain: 'second.example' });
  assert.deepEqual([r.status, (await r.json()).error], [409, 'duplicate_brand']);
  r = await change({ brandId: 1, domain: 'other.example' });
  assert.equal(r.status, 200);
  // The same domain again is fine.
  assert.equal((await change({ brandId: 1, domain: 'other.example' })).status, 200);
  // No such brand, or an inactive one: 404.
  await env.DB.prepare('UPDATE brands SET active = 0 WHERE id = 2').run();
  for (const brandId of [2, 99]) {
    r = await change({ brandId, domain: 'fresh.example' });
    assert.deepEqual([r.status, (await r.json()).error], [404, 'brand_not_found'], String(brandId));
  }
  assert.equal((await rows(env, 'SELECT domain FROM brands WHERE id = 2'))[0].domain, 'second.example');
  for (const [body, error] of [
    [{ brandId: '1', domain: 'a.example' }, 'invalid_brand_id'], [{ brandId: 0, domain: 'a.example' }, 'invalid_brand_id'],
    [{ brandId: 1, domain: 'not a domain' }, 'invalid_brand_domain'], [{ brandId: 1 }, 'invalid_brand_domain'],
    [{ brandId: 1, domain: 'a.example', accountId: 2 }, 'invalid_field'],
  ]) {
    r = await change(body);
    assert.deepEqual([r.status, (await r.json()).error], [400, error], JSON.stringify(body));
  }
});

test('help, resolve and change website: a customer session gets 401; each write logs its action and target, never text or an address', async () => {
  const env = makeEnv();
  await adminSetup(env, SEED);
  const h = await addHelp(env, 1, 'website', 'Secret zebra message', NOW);
  const customer = await signInCustomer(env, 1);
  for (const [path, method, body] of [['/api/owner/help', 'GET'], ['/api/owner/help/resolve', 'POST', { id: h }], ['/api/owner/brand/domain', 'POST', { brandId: 1, domain: 'zebra.example' }]]) {
    assert.equal((await call(env, path, { method, body, cookie: customer })).status, 401, path);
  }
  assert.deepEqual(await rows(env, 'SELECT resolved_at FROM help_requests'), [{ resolved_at: null }]);
  assert.deepEqual(await rows(env, 'SELECT domain FROM brands'), [{ domain: 'sampleledger.example' }]);
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    const owner = await signInOwner(env, 'second@legible.test');
    await call(env, '/api/owner/help', { cookie: owner });
    await call(env, '/api/owner/help/resolve', { method: 'POST', body: { id: h }, cookie: owner });
    await call(env, '/api/owner/help/resolve', { method: 'POST', body: { id: h }, cookie: owner });
    await call(env, '/api/owner/help/resolve', { method: 'POST', body: { id: 'x' }, cookie: owner });
    await call(env, '/api/owner/brand/domain', { method: 'POST', body: { brandId: 1, domain: 'zebra.example' }, cookie: owner });
    await call(env, '/api/owner/brand/domain', { method: 'POST', body: { brandId: 7, domain: 'zebra.example' }, cookie: owner });
  } finally {
    console.log = realLog;
  }
  assert.deepEqual(lines.filter(l => l.startsWith('owner_action')), [
    `owner_action help_resolve request=${h} owner=2 status=200`,
    `owner_action help_resolve request=${h} owner=2 status=404`,
    'owner_action help_resolve request=- owner=2 status=400',
    'owner_action brand_domain brand=1 owner=2 status=200',
    'owner_action brand_domain brand=7 owner=2 status=404',
  ]);
  assert.ok(lines.every(l => !l.includes('@') && !/zebra/i.test(l)), 'no address, message or domain in any log line');
});

// --- Security review fixes (2026-11-21): "Change website" and "Rename brand" ---

test('change website: refused onto any other brand row of the account, a switched-off one included; a save matches a domain to the active brand first', async () => {
  const env = makeEnv();
  await adminSetup(env, { ...SEED, tier: 'growth', brands: [{ ...SEED.brands[0], domain: 'a.example' }, { name: 'B Co.', domain: 'b.example' }] });
  await adminSetup(env, { accountId: 1, brands: [{ ...SEED.brands[0], domain: 'a.example' }] }); // brand 2 (b.example) switched off
  const owner = await signInOwner(env);
  for (const domain of ['b.example', 'WWW.B.example', 'https://www.b.example/']) {
    const r = await call(env, '/api/owner/brand/domain', { method: 'POST', body: { brandId: 1, domain }, cookie: owner });
    assert.deepEqual([r.status, (await r.json()).error], [409, 'duplicate_brand'], domain);
  }
  assert.deepEqual(await rows(env, 'SELECT id, domain, active FROM brands ORDER BY id'), [{ id: 1, domain: 'a.example', active: 1 }, { id: 2, domain: 'b.example', active: 0 }]);
  // The state the old rule could leave (brand 1 moved onto b.example): a save with b.example keeps brand 1 and its questions.
  await run(env, "UPDATE brands SET domain = 'b.example' WHERE id = 1");
  const before = (await rows(env, 'SELECT id FROM prompts WHERE brand_id = 1 AND active = 1')).map(p => p.id);
  const saved = await adminSetup(env, { accountId: 1, brands: [{ ...SEED.brands[0], domain: 'b.example' }] });
  assert.deepEqual(saved.body.brands.map(b => b.id), [1]);
  assert.deepEqual(saved.body.brands[0].prompts.map(p => p.id), before);
  assert.deepEqual(await rows(env, 'SELECT id, active FROM brands ORDER BY id'), [{ id: 1, active: 1 }, { id: 2, active: 0 }]);
});

test('change website and rename brand bump the setup version as Legible, so an editor opened before gets 409 setup_changed', async () => {
  const env = makeEnv();
  await adminSetup(env, SEED);
  const owner = await signInOwner(env);
  const customer = await signInCustomer(env, 1);
  for (const [path, body] of [['/api/owner/brand/domain', { brandId: 1, domain: 'moved.example' }], ['/api/owner/brand/name', { brandId: 1, name: 'Sample Ledger Group' }]]) {
    const seen = await (await call(env, '/api/dashboard/setup', { cookie: customer })).json();
    assert.equal((await call(env, path, { method: 'POST', body, cookie: owner })).status, 200, path);
    const now = await (await call(env, '/api/dashboard/setup', { cookie: customer })).json();
    assert.ok(now.version > seen.version, path);
    assert.equal(now.setupBy, 'owner');
    const brand = { ...SEED.brands[0], name: seen.brands[0].name, domain: seen.brands[0].domain };
    const res = await call(env, '/api/dashboard/setup', { method: 'POST', body: { version: seen.version, brands: [brand] }, cookie: customer });
    assert.deepEqual([res.status, (await res.json()).error], [409, 'setup_changed'], path);
  }
  const shown = await (await call(env, '/api/dashboard/setup', { cookie: customer })).json();
  assert.deepEqual([shown.brands[0].id, shown.brands[0].name, shown.brands[0].domain], [1, 'Sample Ledger Group', 'moved.example']);
});

test('rename brand: keeps the id; 409 for another active brand’s name in any case; 404, 400; logged; 2 D1 calls', async () => {
  const env = makeEnv();
  await adminSetup(env, { ...SEED, tier: 'growth', brands: [SEED.brands[0], { name: 'Second Co.', domain: 'second.example' }, { name: 'Old Co.', domain: 'old.example' }] });
  await adminSetup(env, { accountId: 1, brands: [SEED.brands[0], { name: 'Second Co.', domain: 'second.example' }] }); // brand 3 off
  await adminSetup(env, { ...SEED, email: 'other@brand.test', brands: [{ name: 'Elsewhere Co.', domain: 'elsewhere.example' }] }); // brand 4, account 2
  const owner = await signInOwner(env, 'second@legible.test');
  const rename = (body, e = env) => call(e, '/api/owner/brand/name', { method: 'POST', body, cookie: owner });
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    const counted = { ...env, DB: countD1(env.DB) };
    const r = await rename({ brandId: 1, name: '  Sample  Ledger Group ' }, counted);
    assert.equal(counted.DB.counter.calls, 2);
    assert.deepEqual([r.status, await r.json()], [200, { ok: true, brand: { id: 1, accountId: 1, name: 'Sample Ledger Group', domain: 'sampleledger.example' } }]);
    for (const [body, status, error] of [
      [{ brandId: 1, name: 'SECOND CO.' }, 409, 'duplicate_brand_name'],
      [{ brandId: 1, name: 'Old Co.' }, 200, null], // a switched-off brand's name is free
      [{ brandId: 1, name: 'Elsewhere Co.' }, 200, null], // another account's name is free
      [{ brandId: 3, name: 'Revived' }, 404, 'brand_not_found'],
      [{ brandId: 99, name: 'Nobody' }, 404, 'brand_not_found'],
      [{ brandId: 1, name: 'x'.repeat(81) }, 400, 'invalid_brand_name'],
      [{ brandId: 1, name: '' }, 400, 'invalid_brand_name'],
      [{ brandId: '1', name: 'A' }, 400, 'invalid_brand_id'],
      [{ brandId: 1, name: 'A', domain: 'x.example' }, 400, 'invalid_field'],
    ]) {
      const res = await rename(body);
      assert.deepEqual([res.status, (await res.json()).error ?? null], [status, error], JSON.stringify(body));
    }
  } finally {
    console.log = realLog;
  }
  assert.deepEqual(await rows(env, 'SELECT id, name FROM brands ORDER BY id'), [
    { id: 1, name: 'Elsewhere Co.' }, { id: 2, name: 'Second Co.' }, { id: 3, name: 'Old Co.' }, { id: 4, name: 'Elsewhere Co.' },
  ]);
  const actions = lines.filter(l => l.startsWith('owner_action'));
  assert.equal(actions[0], 'owner_action brand_name brand=1 owner=2 status=200');
  assert.ok(actions.includes('owner_action brand_name brand=1 owner=2 status=409'));
  assert.ok(lines.every(l => !/Elsewhere|Ledger Group/.test(l)), 'no name in any log line');
  assert.equal((await call(env, '/api/owner/brand/name', { method: 'POST', body: { brandId: 1, name: 'X' }, cookie: await signInCustomer(env, 1) })).status, 401);
});

test('owner setup: a stale version is 409 setup_changed and writes nothing; the loaded one saves; none given keeps the old behaviour', async () => {
  const env = makeEnv();
  await adminSetup(env, SEED);
  const owner = await signInOwner(env);
  const loaded = (await (await call(env, '/api/owner/account?id=1', { cookie: owner })).json()).account.setupAt;
  // The customer saves meanwhile.
  const customer = await signInCustomer(env, 1);
  assert.equal((await call(env, '/api/dashboard/setup', { method: 'POST', body: { version: loaded, brands: [{ ...SEED.brands[0], aliases: ['From the customer'] }] }, cookie: customer })).status, 200);
  const save = body => call(env, '/api/owner/account/setup', { method: 'POST', body: { accountId: 1, brands: [{ ...SEED.brands[0], aliases: ['From the owner'] }], ...body }, cookie: owner });
  const stale = await save({ version: loaded });
  assert.deepEqual([stale.status, (await stale.json()).error], [409, 'setup_changed']);
  assert.deepEqual(await rows(env, 'SELECT aliases_json FROM brands'), [{ aliases_json: '["From the customer"]' }]);
  const current = (await (await call(env, '/api/owner/account?id=1', { cookie: owner })).json()).account.setupAt;
  const ok = await save({ version: current });
  assert.equal(ok.status, 200);
  assert.equal((await save({ version: current })).status, 409, 'the same version twice');
  assert.equal((await save({})).status, 200, 'no version: as before');
  for (const version of ['1', 1.5, 0, -1]) assert.equal((await save({ version })).status, 400, String(version));
});

test('account engines (12D): the owner sets extraEngines in limits_json only; the account is then asked Google AI Overviews; bad input 400, 404; 2 D1 calls', async () => {
  const env = makeEnv();
  await adminSetup(env, { ...SEED, limits: { prompts: 30, costCapUsd: 12 } });
  await adminSetup(env, { ...SEED, email: 'plain@brand.test', brands: [{ ...SEED.brands[0], domain: 'plain.example' }] });
  const owner = await signInOwner(env);
  const set = (body, e = env) => call(e, '/api/owner/account/engines', { method: 'POST', body, cookie: owner });
  const setupAt = (await rows(env, 'SELECT setup_at FROM accounts WHERE id = 1'))[0].setup_at;

  const counted = { ...env, DB: countD1(env.DB) };
  const res = await set({ accountId: 1, extraEngines: ['aioverview'] }, counted);
  assert.equal(counted.DB.counter.calls, 2);
  assert.deepEqual([res.status, await res.json()], [200, { ok: true, accountId: 1, extraEngines: ['aioverview'], engines: ['anthropic', 'openai', 'gemini', 'aioverview'] }]);
  const [row] = await rows(env, 'SELECT limits_json, setup_at FROM accounts WHERE id = 1');
  assert.deepEqual(JSON.parse(row.limits_json), { prompts: 30, costCapUsd: 12, extraEngines: ['aioverview'] }, 'the other limits stay');
  assert.equal(row.setup_at, setupAt, 'the setup is not touched');
  // The owner area's account page shows it: the engines and the override.
  const page = await (await call(env, '/api/owner/account?id=1', { cookie: owner })).json();
  assert.deepEqual(page.account.engines, ['anthropic', 'openai', 'gemini', 'aioverview']);
  assert.deepEqual(page.account.limitsOverride.extraEngines, ['aioverview']);
  assert.ok(page.engineLabels.some(e => e.id === 'aioverview' && e.label === 'Google AI Overviews'));
  // The other account is untouched.
  assert.equal((await rows(env, 'SELECT limits_json FROM accounts WHERE id = 2'))[0].limits_json, null);

  // [] removes the key; with nothing else left limits_json goes back to NULL.
  assert.equal((await set({ accountId: 1, extraEngines: [] })).status, 200);
  assert.deepEqual(JSON.parse((await rows(env, 'SELECT limits_json FROM accounts WHERE id = 1'))[0].limits_json), { prompts: 30, costCapUsd: 12 });
  assert.equal((await set({ accountId: 2, extraEngines: ['aioverview'] })).status, 200);
  assert.equal((await set({ accountId: 2, extraEngines: [] })).status, 200);
  assert.equal((await rows(env, 'SELECT limits_json FROM accounts WHERE id = 2'))[0].limits_json, null);

  for (const [body, status, error] of [
    [{ accountId: 1, extraEngines: ['bing'] }, 400, 'invalid_engines'],
    [{ accountId: 1, extraEngines: 'aioverview' }, 400, 'invalid_engines'],
    [{ accountId: 1, extraEngines: ['aioverview', 'aioverview'] }, 400, 'invalid_engines'],
    [{ accountId: 1 }, 400, 'invalid_engines'],
    [{ accountId: 0, extraEngines: [] }, 400, 'invalid_account_id'],
    [{ accountId: 1, extraEngines: [], limits: {} }, 400, 'invalid_field'],
    [{ accountId: 99, extraEngines: ['aioverview'] }, 404, 'account_not_found'],
  ]) {
    const r = await set(body);
    assert.deepEqual([r.status, (await r.json()).error], [status, error], JSON.stringify(body));
  }
  // The token API's limits accept the same key (tools/admin.mjs setup with "limits": { "extraEngines": [...] }).
  const viaToken = await adminSetup(env, { accountId: 2, brands: [{ ...SEED.brands[0], domain: 'plain.example' }], limits: { extraEngines: ['aioverview'] } });
  assert.equal(viaToken.status, 200);
  assert.deepEqual(viaToken.body.account.engines, ['anthropic', 'openai', 'gemini', 'aioverview']);
  assert.equal((await adminSetup(env, { accountId: 2, brands: [{ ...SEED.brands[0], domain: 'plain.example' }], limits: { extraEngines: ['nope'] } })).body.error, 'invalid_limits');
});

// --- Plan and checks (owner decision, 2026-12-07) ---

test('account checks: pause sets limits_json.paused only, resume removes it; the list, the account page and the dashboard show it; 400, 404; 2 D1 calls; logged', async () => {
  const env = makeEnv();
  await adminSetup(env, { ...SEED, limits: { prompts: 30, extraEngines: ['aioverview'] } }); // account 1
  await adminSetup(env, { ...SEED, email: 'plain@brand.test', brands: [{ ...SEED.brands[0], domain: 'plain.example' }] }); // account 2, no limits_json
  await run(env, "UPDATE accounts SET customer_id = 'cus_billed' WHERE id = 2"); // pausing works on a Stripe-billed account too
  const owner = await signInOwner(env);
  const set = (body, e = env) => call(e, '/api/owner/account/checks', { method: 'POST', body, cookie: owner });
  const setupAt = (await rows(env, 'SELECT setup_at FROM accounts WHERE id = 1'))[0].setup_at;
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    const counted = { ...env, DB: countD1(env.DB) };
    const res = await set({ accountId: 1, paused: true }, counted);
    assert.equal(counted.DB.counter.calls, 2, 'the session and one UPDATE');
    assert.deepEqual([res.status, await res.json()], [200, { ok: true, accountId: 1, paused: true }]);
    const [row] = await rows(env, 'SELECT limits_json, setup_at, tier, status FROM accounts WHERE id = 1');
    assert.deepEqual(JSON.parse(row.limits_json), { prompts: 30, extraEngines: ['aioverview'], paused: true }, 'the other keys stay');
    assert.deepEqual([row.setup_at, row.tier, row.status], [setupAt, 'starter', 'active'], 'setup, plan and status untouched');
    // Pausing again is the same state.
    assert.equal((await set({ accountId: 1, paused: true })).status, 200);
    assert.deepEqual(JSON.parse((await rows(env, 'SELECT limits_json FROM accounts WHERE id = 1'))[0].limits_json), { prompts: 30, extraEngines: ['aioverview'], paused: true });

    // The accounts list flags it, the account page says so, and the limits still read (paused is a valid key).
    const list = (await (await call(env, '/api/owner/accounts', { cookie: owner })).json()).accounts;
    assert.deepEqual(list.map(a => [a.id, a.paused, a.promptsAllowed]), [[2, false, 15], [1, true, 30]]);
    const page = await (await call(env, '/api/owner/account?id=1', { cookie: owner })).json();
    assert.equal(page.account.paused, true);
    assert.deepEqual(page.account.limitsOverride, { prompts: 30, extraEngines: ['aioverview'], paused: true });
    assert.deepEqual(page.account.engines, ['anthropic', 'openai', 'gemini', 'aioverview']);

    // The customer still signs in and reads; the overview says checks are paused (the banner), at no extra D1 call.
    const customer = await signInCustomer(env, 1);
    const countedC = { ...env, DB: countD1(env.DB) };
    const over = await call(countedC, '/api/dashboard/overview', { cookie: customer });
    assert.equal(over.status, 200);
    const body = await over.json();
    assert.deepEqual([body.checksPaused, body.readOnly], [true, false]);
    assert.equal(countedC.DB.counter.calls, 3);

    // A Stripe-billed account can be paused (Stripe keeps billing; the page says so); from a NULL limits_json.
    assert.equal((await set({ accountId: 2, paused: true })).status, 200);
    assert.deepEqual(JSON.parse((await rows(env, 'SELECT limits_json FROM accounts WHERE id = 2'))[0].limits_json), { paused: true });

    // Resume removes the key; with nothing else left limits_json is NULL again.
    assert.deepEqual(await (await set({ accountId: 1, paused: false })).json(), { ok: true, accountId: 1, paused: false });
    assert.deepEqual(JSON.parse((await rows(env, 'SELECT limits_json FROM accounts WHERE id = 1'))[0].limits_json), { prompts: 30, extraEngines: ['aioverview'] });
    assert.equal((await set({ accountId: 2, paused: false })).status, 200);
    assert.equal((await rows(env, 'SELECT limits_json FROM accounts WHERE id = 2'))[0].limits_json, null);
    assert.equal((await (await call(env, '/api/dashboard/overview', { cookie: customer })).json()).checksPaused, false);

    // A limits_json that is not a JSON object is started over.
    await run(env, "UPDATE accounts SET limits_json = 'not json' WHERE id = 2");
    assert.equal((await set({ accountId: 2, paused: true })).status, 200);
    assert.deepEqual(JSON.parse((await rows(env, 'SELECT limits_json FROM accounts WHERE id = 2'))[0].limits_json), { paused: true });

    for (const [body, status, error] of [
      [{ accountId: 1, paused: 'yes' }, 400, 'invalid_paused'],
      [{ accountId: 1, paused: 1 }, 400, 'invalid_paused'],
      [{ accountId: 1 }, 400, 'invalid_paused'],
      [{ accountId: 0, paused: true }, 400, 'invalid_account_id'],
      [{ accountId: '1', paused: true }, 400, 'invalid_account_id'],
      [{ accountId: 1, paused: true, tier: 'pro' }, 400, 'invalid_field'],
      [{ accountId: 99, paused: true }, 404, 'account_not_found'],
    ]) {
      const r = await set(body);
      assert.deepEqual([r.status, (await r.json()).error], [status, error], JSON.stringify(body));
    }
    // A customer session is not the owner.
    assert.equal((await call(env, '/api/owner/account/checks', { method: 'POST', body: { accountId: 1, paused: true }, cookie: customer })).status, 401);
  } finally {
    console.log = realLog;
  }
  const actions = lines.filter(l => l.startsWith('owner_action account_checks'));
  assert.deepEqual(actions.slice(0, 3), ['owner_action account_checks account=1 owner=1 status=200', 'owner_action account_checks account=1 owner=1 status=200', 'owner_action account_checks account=2 owner=1 status=200']);
  assert.ok(actions.includes('owner_action account_checks account=99 owner=1 status=404'));
  assert.ok(actions.includes('owner_action account_checks account=- owner=1 status=400'));
  assert.ok(lines.every(l => !l.includes('@')), 'no address in any log line');

  // The token API's limits accept paused: true only.
  assert.equal((await adminSetup(env, { accountId: 1, brands: SEED.brands, limits: { paused: true } })).status, 200);
  for (const paused of [false, 'true', 1, null]) {
    assert.equal((await adminSetup(env, { accountId: 1, brands: SEED.brands, limits: { paused } })).body.error, 'invalid_limits', String(paused));
  }
});
