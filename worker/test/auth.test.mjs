// Customer sign-in: the 0005 migration, retention of sign-in rows, tokens, sessions, the four /api/auth
// endpoints and the router's auth flag. Fake secrets only; nothing touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1, migrationFiles } from './_d1.mjs';
import { countD1 } from './_queue.mjs';
import { cleanupTracking } from '../lib/retention.js';
import {
  SESSION_COOKIE, LOGIN_SUBJECT, LOGIN_IP_LIMIT, LOGIN_EMAIL_LIMIT, randomToken, hashToken, sessionCookie, clearedCookie,
  readSessionCookie, sessionTtlDays, linkTtlMinutes, getSession, requireSession, createLoginToken, findLoginAccount,
  renderLoginEmail, handleAuthRequest, handleAuthVerify, handleAuthLogout, handleAuthMe,
} from '../lib/auth.js';
import { hmacHex } from '../lib/stripe.js';
import { SITEVERIFY_URL } from '../lib/turnstile.js';
import { RESEND_URL } from '../lib/resend.js';
import { READ_STATUSES } from '../lib/plans.js';
import worker, { routes } from '../index.js';

const NOW = Date.UTC(2026, 10, 16, 9, 0, 0);
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const RETENTION = { RAW_RETENTION_DAYS: '90', ROLLUP_RETENTION_DAYS: '730', CANCELLED_RETENTION_DAYS: '30' };

const rows = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n');

// An account row written directly. Returns its id.
async function addAccount(db, { email = 'owner@brand.test', status = 'active', tier = 'starter', setupAt = NOW, updatedAt = NOW, inactiveSince = null } = {}) {
  const row = await db.prepare(
    'INSERT INTO accounts (customer_id, email, normalised_email, tier, status, limits_json, setup_at, inactive_since, created_at, updated_at) VALUES (NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?) RETURNING id'
  ).bind(email, email.trim().toLowerCase(), tier, status, setupAt, inactiveSince, updatedAt, updatedAt).first();
  return row.id;
}

// --- Schema (migrations/0005_auth.sql) ---

test('0005: login_tokens and sessions take a row, are keyed on the hash and are indexed on expires_at', async () => {
  assert.ok(migrationFiles().includes('0005_auth.sql'));
  assert.equal(migrationFiles().indexOf('0005_auth.sql'), 4, 'applied after 0004_pipeline_indexes.sql');
  const db = createD1();
  const id = await addAccount(db);
  await db.prepare('INSERT INTO login_tokens (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind('aa', id, NOW, NOW + 15 * MIN).run();
  await db.prepare('INSERT INTO sessions (id_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind('bb', id, NOW, NOW + 30 * DAY).run();
  assert.deepEqual(await rows(db, 'SELECT * FROM login_tokens'), [{ token_hash: 'aa', kind: 'customer', account_id: id, owner_email: null, created_at: NOW, expires_at: NOW + 15 * MIN, used_at: null }]);
  assert.deepEqual(await rows(db, 'SELECT * FROM sessions'), [{ id_hash: 'bb', kind: 'customer', account_id: id, owner_email: null, viewed_by_owner: 0, created_at: NOW, expires_at: NOW + 30 * DAY }]);
  await assert.rejects(db.prepare('INSERT INTO login_tokens (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind('aa', id, NOW, NOW).run(), /UNIQUE|PRIMARY/);
  await assert.rejects(db.prepare('INSERT INTO sessions (id_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind('bb', id, NOW, NOW).run(), /UNIQUE|PRIMARY/);
  // Foreign keys are enforced: no row for an account that does not exist, and no deleting an account that has rows.
  await assert.rejects(db.prepare('INSERT INTO sessions (id_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind('cc', 999, NOW, NOW).run(), /FOREIGN KEY/);
  await assert.rejects(db.prepare('DELETE FROM accounts WHERE id = ?').bind(id).run(), /FOREIGN KEY/);
  const indexes = (await rows(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")).map(r => r.name);
  for (const name of ['idx_login_tokens_expires', 'idx_login_tokens_account', 'idx_sessions_expires', 'idx_sessions_account']) assert.ok(indexes.includes(name), name);
});

// --- Retention (worker/lib/retention.js) ---

test('retention: expired sign-in links and sessions are deleted, live ones kept, with no D1 call of their own', async () => {
  const d1 = createD1();
  const id = await addAccount(d1);
  const token = (hash, expires, used = null) => d1.prepare('INSERT INTO login_tokens (token_hash, account_id, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?)').bind(hash, id, NOW - DAY, expires, used).run();
  const session = (hash, expires) => d1.prepare('INSERT INTO sessions (id_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(hash, id, NOW - DAY, expires).run();
  await token('expired', NOW - 1);
  await token('expired-used', NOW - MIN, NOW - 2 * MIN);
  await token('live', NOW + MIN);
  await token('live-used', NOW + MIN, NOW - MIN); // a spent link stays until it expires
  await session('expired', NOW - 1);
  await session('live', NOW + DAY);

  const db = countD1(d1);
  const out = await cleanupTracking({ ...RETENTION, DB: db }, NOW);
  assert.deepEqual(out, { rawChecks: 0, rollups: 0, usage: 0, reports: 0, subscriptions: 0, loginTokens: 2, sessions: 1, accounts: 0, rounds: 3 });
  assert.equal(db.counter.calls, 3, 'raw round, daily counts with the sign-in rows, account list: the same three calls as before');
  assert.deepEqual((await rows(d1, 'SELECT token_hash FROM login_tokens ORDER BY token_hash')).map(r => r.token_hash), ['live', 'live-used']);
  assert.deepEqual((await rows(d1, 'SELECT id_hash FROM sessions')).map(r => r.id_hash), ['live']);

  // With every retention period off the sign-in rows are still cleaned, in one call.
  await token('expired-2', NOW - 1);
  const off = countD1(d1);
  const again = await cleanupTracking({ DB: off }, NOW);
  assert.deepEqual([again.loginTokens, again.sessions, again.rounds], [1, 0, 1]);
  assert.equal(off.counter.calls, 1);
});

test('retention: the account purge deletes the account’s sessions and sign-in links before the account row', async () => {
  const db = createD1();
  const gone = await addAccount(db, { email: 'gone@brand.test', status: 'canceled', inactiveSince: NOW - 31 * DAY });
  const kept = await addAccount(db, { email: 'kept@brand.test' });
  for (const [hash, account] of [['g1', gone], ['g2', gone], ['k1', kept]]) {
    // Still unexpired, so only the purge can remove them.
    await db.prepare('INSERT INTO login_tokens (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(hash, account, NOW, NOW + DAY).run();
    await db.prepare('INSERT INTO sessions (id_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(hash, account, NOW, NOW + DAY).run();
  }
  const out = await cleanupTracking({ ...RETENTION, DB: db }, NOW);
  assert.equal(out.accounts, 1);
  assert.deepEqual((await rows(db, 'SELECT email FROM accounts')).map(r => r.email), ['kept@brand.test']);
  assert.deepEqual((await rows(db, 'SELECT token_hash FROM login_tokens')).map(r => r.token_hash), ['k1']);
  assert.deepEqual((await rows(db, 'SELECT id_hash FROM sessions')).map(r => r.id_hash), ['k1']);
  assert.equal(await count(db, 'accounts'), 1);
});

// --- Helpers for the sign-in tests ---

const ORIGIN = 'https://site.test';
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const HEX = /^[0-9a-f]{64}$/;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Fake values only: never real secrets.
function makeEnv(patch = {}) {
  return {
    SESSION_SECRET: 'fake-session-secret', TURNSTILE_SECRET: 'fake-turnstile-secret', RESEND_API_KEY: 'fake-resend-key',
    SESSION_TTL_DAYS: '30', LOGIN_LINK_TTL_MIN: '15', DB: createD1(), ...patch,
  };
}
// Stands in for Turnstile (any token but "bad" passes) and Resend (captured in net.mail).
function makeNet({ resendStatus = 200 } = {}) {
  const net = { mail: [], turnstile: 0 };
  net.fetch = async (url, init) => {
    if (url === SITEVERIFY_URL) { net.turnstile += 1; return json({ success: init.body.get('response') !== 'bad' }); }
    if (url === RESEND_URL) {
      if (resendStatus !== 200) return json({ message: 'no' }, resendStatus);
      net.mail.push(JSON.parse(init.body));
      return json({ id: 'email-1' });
    }
    throw new Error('unexpected request');
  };
  return net;
}
const post = (path, body, { origin = ORIGIN, base = ORIGIN, headers = {} } = {}) => new Request(base + path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}), ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const get = (path, cookie) => new Request(ORIGIN + path, { headers: cookie ? { Cookie: cookie } : {} });
const waiter = () => { const waits = []; return { waits, waitUntil: p => waits.push(p), done: () => Promise.all(waits) }; };

// Asks for a link through the handler and waits for the background work. Returns the response.
async function requestLink(env, net, email, { now = NOW, ip = '203.0.113.5', turnstileToken = 'ok', opts = {} } = {}) {
  const ctx = waiter();
  const res = await handleAuthRequest(post('/api/auth/request', { email, turnstileToken }, { ...opts, headers: { 'CF-Connecting-IP': ip, ...(opts.headers || {}) } }), env, ctx, { fetch: net.fetch, now });
  await ctx.done();
  return res;
}
const tokenIn = mail => mail.text.match(/\/login#t=([A-Za-z0-9_-]+)/)[1];
const verify = (env, token, now = NOW) => handleAuthVerify(post('/api/auth/verify', { token }), env, {}, { now });
const cookieOf = res => res.headers.get('Set-Cookie').split(';')[0];
// A signed-in session for the account, made the way a customer would. Returns the Cookie header value.
async function signIn(env, accountId, now = NOW) {
  const res = await verify(env, await createLoginToken(env, accountId, 15, now), now);
  assert.equal(res.status, 200);
  return cookieOf(res);
}

// --- Tokens, cookies and sessions (step 2) ---

test('tokens are 32 random bytes in base64url, and only their HMAC is stored', async () => {
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const t = randomToken();
    assert.match(t, TOKEN);
    assert.equal(atob(t.replace(/-/g, '+').replace(/_/g, '/')).length, 32);
    seen.add(t);
  }
  assert.equal(seen.size, 50);

  const env = makeEnv();
  const id = await addAccount(env.DB);
  const token = await createLoginToken(env, id, 15, NOW);
  assert.match(token, TOKEN);
  const stored = await rows(env.DB, 'SELECT * FROM login_tokens');
  assert.deepEqual(stored, [{ token_hash: await hmacHex('fake-session-secret', token), kind: 'customer', account_id: id, owner_email: null, created_at: NOW, expires_at: NOW + 15 * MIN, used_at: null }]);
  assert.match(stored[0].token_hash, HEX);
  assert.equal(await hashToken(env, token), stored[0].token_hash);
  assert.ok(!JSON.stringify(stored).includes(token), 'the token itself is not in the database');
});

test('the session cookie: __Host- prefix, HttpOnly, Secure, SameSite=Lax, Path=/, Max-Age, no Domain', () => {
  assert.equal(SESSION_COOKIE, '__Host-legible_session');
  assert.equal(sessionCookie('abc', 2592000), '__Host-legible_session=abc; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax');
  assert.equal(clearedCookie(), '__Host-legible_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
  assert.ok(!/domain/i.test(sessionCookie('abc', 1)));
  const id = randomToken();
  assert.equal(readSessionCookie(get('/api/auth/me', `other=1; ${SESSION_COOKIE}=${id}; theme=dark`)), id);
  assert.equal(readSessionCookie(get('/api/auth/me')), '');
  assert.equal(readSessionCookie(get('/api/auth/me', `${SESSION_COOKIE}=short`)), '');
  assert.equal(readSessionCookie(get('/api/auth/me', `legible_session=${id}`)), '', 'a cookie without the prefix is not the session');
});

test('SESSION_TTL_DAYS and LOGIN_LINK_TTL_MIN: whole positive numbers, otherwise 30 days and 15 minutes', () => {
  assert.equal(sessionTtlDays({ SESSION_TTL_DAYS: '7' }), 7);
  assert.equal(linkTtlMinutes({ LOGIN_LINK_TTL_MIN: '30' }), 30);
  for (const v of ['', undefined, '0', '-1', '1e3', '15min', 'abc']) {
    assert.equal(sessionTtlDays({ SESSION_TTL_DAYS: v }), 30, String(v));
    assert.equal(linkTtlMinutes({ LOGIN_LINK_TTL_MIN: v }), 15, String(v));
  }
  assert.equal(sessionTtlDays({ SESSION_TTL_DAYS: '99999' }), 365);
  assert.equal(linkTtlMinutes({ LOGIN_LINK_TTL_MIN: '99999' }), 1440);
});

test('getSession: the account for a live session; null for none, unknown, expired, an unreadable account or no secret', async () => {
  const env = makeEnv();
  const id = await addAccount(env.DB, { email: 'Owner@Brand.test', tier: 'growth' });
  const cookie = await signIn(env, id);

  const counted = countD1(env.DB);
  const account = await getSession(get('/api/auth/me', cookie), { ...env, DB: counted }, NOW);
  assert.equal(counted.counter.calls, 1);
  assert.deepEqual([account.id, account.email, account.normalised_email, account.tier, account.status, account.setup_at], [id, 'Owner@Brand.test', 'owner@brand.test', 'growth', 'active', NOW]);

  // No cookie or a malformed one: no D1 call at all.
  const none = countD1(env.DB);
  assert.equal(await getSession(get('/api/auth/me'), { ...env, DB: none }, NOW), null);
  assert.equal(await getSession(get('/api/auth/me', `${SESSION_COOKIE}=nope`), { ...env, DB: none }, NOW), null);
  assert.equal(none.counter.calls, 0);

  assert.equal(await getSession(get('/api/auth/me', `${SESSION_COOKIE}=${randomToken()}`), env, NOW), null, 'unknown id');
  assert.equal(await getSession(get('/api/auth/me', cookie), env, NOW + 30 * DAY - 1) !== null, true, 'the last millisecond');
  assert.equal(await getSession(get('/api/auth/me', cookie), env, NOW + 30 * DAY), null, 'expired');
  assert.equal(await getSession(get('/api/auth/me', cookie), { ...env, SESSION_SECRET: '' }, NOW), null, 'no secret');
  assert.equal(await getSession(get('/api/auth/me', cookie), { ...env, SESSION_SECRET: 'another-fake-secret' }, NOW), null, 'another secret');

  for (const status of READ_STATUSES) {
    await env.DB.prepare('UPDATE accounts SET status = ? WHERE id = ?').bind(status, id).run();
    assert.equal((await getSession(get('/api/auth/me', cookie), env, NOW)).status, status);
  }
  for (const status of ['incomplete', 'incomplete_expired', 'something_new']) {
    await env.DB.prepare('UPDATE accounts SET status = ? WHERE id = ?').bind(status, id).run();
    assert.equal(await getSession(get('/api/auth/me', cookie), env, NOW), null, status);
  }
});

test('findLoginAccount: the exact address; a runnable account first, then the most recently updated readable one', async () => {
  const db = createD1();
  assert.equal(await findLoginAccount(db, 'owner@brand.test'), null);
  const older = await addAccount(db, { email: 'owner@brand.test', status: 'canceled', updatedAt: NOW - 3 * DAY });
  const newer = await addAccount(db, { email: 'owner@brand.test', status: 'unpaid', updatedAt: NOW - 2 * DAY });
  await addAccount(db, { email: 'owner@brand.test', status: 'incomplete', updatedAt: NOW });
  const tagged = await addAccount(db, { email: 'owner+client@brand.test' });
  assert.equal((await findLoginAccount(db, 'owner@brand.test')).id, newer, 'no runnable account: the most recently updated readable one');
  const running = await addAccount(db, { email: 'owner@brand.test', status: 'past_due', updatedAt: NOW - 9 * DAY });
  assert.equal((await findLoginAccount(db, 'owner@brand.test')).id, running, 'a runnable account wins over a newer read-only one');
  const running2 = await addAccount(db, { email: 'owner@brand.test', status: 'active', updatedAt: NOW - 8 * DAY });
  assert.equal((await findLoginAccount(db, 'owner@brand.test')).id, running2, 'among runnable ones, the most recently updated');
  assert.equal((await findLoginAccount(db, 'owner+client@brand.test')).id, tagged, '"+tag" is another account');
  assert.equal(await findLoginAccount(db, 'owner.x@brand.test'), null);
  assert.ok(older < newer);
});

// --- POST /api/auth/request (step 3) ---

test('request: an account’s address gets one email with a /login#t= link on the request’s own origin', async () => {
  const env = makeEnv();
  const net = makeNet();
  const id = await addAccount(env.DB, { email: 'Owner@Brand.test' });
  const res = await requestLink(env, net, '  owner@BRAND.test ');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(net.mail.length, 1);
  const mail = net.mail[0];
  assert.deepEqual(mail.to, ['Owner@Brand.test'], 'sent to the stored address');
  assert.equal(mail.subject, 'Your Legible sign-in link');
  assert.equal(mail.subject, LOGIN_SUBJECT);
  const token = tokenIn(mail);
  assert.match(token, TOKEN);
  assert.deepEqual(mail.text.split('\n'), [
    'Sign in to Legible',
    '',
    'Use the link below to sign in to your Legible dashboard on this device.',
    'You’ll stay signed in there for 30 days, so you won’t need a new link each time you visit.',
    '',
    `https://site.test/login#t=${token}`,
    '',
    'The link expires in 15 minutes.',
    'It works until then, so don’t forward this email: anyone with the link can sign in.',
    'If you didn’t ask for this, you can ignore it.',
    '',
    '--',
    'Legible Technologies',
    '7920 Minnetonka Blvd, St. Louis Park, MN 55426, United States',
    'Your dashboard: https://legibletechnologies.com/dashboard',
    'Questions: contact@legibletechnologies.com',
    'You’re receiving this because someone asked to sign in to Legible with this email address.',
  ]);
  // The HTML part: the shared layout, the button and the plain address both carry the link.
  assert.ok(mail.html.startsWith('<!doctype html>'));
  assert.equal(mail.html.split(`href="https://site.test/login#t=${token}"`).length - 1, 2, 'the button and the fallback address');
  assert.ok(mail.html.includes('Sign in to your dashboard</a>'));
  assert.ok(mail.html.includes('You’ll stay signed in there for 30 days'));
  assert.ok(mail.html.includes('The link expires in 15 minutes.'));
  assert.ok(!/works once|single use|one-time/i.test(mail.text + mail.html), 'the link is not described as single use');
  assert.ok(!/<script|<link\b|<img\b/i.test(mail.html), 'no script, external CSS or image');
  assert.ok(!/lucas|founder/i.test(mail.text + mail.html + mail.subject));
  // Only the hash is stored, with the 15 minute expiry.
  assert.deepEqual(await rows(env.DB, 'SELECT * FROM login_tokens'), [{ token_hash: await hmacHex('fake-session-secret', token), kind: 'customer', account_id: id, owner_email: null, created_at: NOW, expires_at: NOW + 15 * MIN, used_at: null }]);
});

test('request: the email values are escaped and the lifetime follows LOGIN_LINK_TTL_MIN', async () => {
  const mail = renderLoginEmail('https://site.test/login#t=a"b<c>&d', 1);
  assert.ok(mail.html.includes('href="https://site.test/login#t=a&quot;b&lt;c&gt;&amp;d"'));
  assert.ok(!mail.html.includes('a"b<c>'));
  assert.ok(mail.text.includes('expires in 1 minute.'));
  const env = makeEnv({ LOGIN_LINK_TTL_MIN: '30', SESSION_TTL_DAYS: '7', SITE_URL: 'https://staging.site.test' });
  const net = makeNet();
  await addAccount(env.DB);
  await requestLink(env, net, 'owner@brand.test');
  assert.ok(net.mail[0].text.includes('expires in 30 minutes.'));
  assert.ok(net.mail[0].text.includes('stay signed in there for 7 days'), 'the session length follows SESSION_TTL_DAYS');
  assert.ok(net.mail[0].text.includes('Your dashboard: https://staging.site.test/dashboard'));
  assert.equal(await env.DB.prepare('SELECT expires_at FROM login_tokens').first('expires_at'), NOW + 30 * MIN);
});

test('request: an unknown address, and an account that cannot read, answer exactly as a known one and send nothing', async () => {
  const env = makeEnv();
  const net = makeNet();
  await addAccount(env.DB, { email: 'owner@brand.test' });
  await addAccount(env.DB, { email: 'unfinished@brand.test', status: 'incomplete' });
  const shape = async res => ({ status: res.status, headers: [...res.headers.entries()].sort(), body: await res.text() });

  const known = await shape(await requestLink(env, net, 'owner@brand.test', { ip: '203.0.113.1' }));
  assert.equal(net.mail.length, 1);
  const unknown = await shape(await requestLink(env, net, 'nobody@brand.test', { ip: '203.0.113.2' }));
  const unreadable = await shape(await requestLink(env, net, 'unfinished@brand.test', { ip: '203.0.113.3' }));
  const tagged = await shape(await requestLink(env, net, 'owner+other@brand.test', { ip: '203.0.113.4' }));
  assert.deepEqual(unknown, known);
  assert.deepEqual(unreadable, known);
  assert.deepEqual(tagged, known);
  assert.equal(known.body, '{"ok":true}');
  assert.equal(net.mail.length, 1, 'only the account’s own address was emailed');
  assert.equal(await count(env.DB, 'login_tokens'), 1);
});

test('request: the answer is fixed before the lookup; 2 D1 calls before it, then the lookup and the insert', async () => {
  for (const [email, total, mails] of [['owner@brand.test', 4, 1], ['nobody@brand.test', 3, 0]]) {
    const env = makeEnv();
    const net = makeNet();
    await addAccount(env.DB);
    // Every D1 call waits a turn, so the handler cannot finish the background work before it answers.
    const counted = countD1(env.DB);
    const ctx = waiter();
    const res = await handleAuthRequest(post('/api/auth/request', { email, turnstileToken: 'ok' }), { ...env, DB: counted }, ctx, { fetch: net.fetch, now: NOW });
    assert.equal(ctx.waits.length, 1, 'the lookup, the token and the email are handed to waitUntil');
    assert.equal(net.mail.length, 0, 'nothing is sent before the answer');
    assert.equal(await count(env.DB, 'login_tokens'), 0);
    assert.deepEqual(await res.json(), { ok: true });
    await ctx.done();
    assert.equal(counted.counter.calls, total, email);
    assert.equal(net.mail.length, mails, email);
  }
});

test('request: the link’s origin is the request’s own URL, never a header', async () => {
  const env = makeEnv();
  const net = makeNet();
  await addAccount(env.DB);
  const res = await requestLink(env, net, 'owner@brand.test', {
    opts: { base: 'https://staging.site.test', origin: 'https://staging.site.test', headers: { Host: 'evil.test', 'X-Forwarded-Host': 'evil.test', Referer: 'https://evil.test/login' } },
  });
  assert.equal(res.status, 200);
  assert.ok(net.mail[0].text.includes('\nhttps://staging.site.test/login#t='));
  assert.ok(!(net.mail[0].text + net.mail[0].html).includes('evil.test'));

  // A foreign or missing Origin is refused by the handler itself, before Turnstile, D1 or any email.
  for (const origin of ['https://evil.test', null]) {
    const before = net.turnstile;
    const refused = await requestLink(env, net, 'owner@brand.test', { opts: { origin } });
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: 'forbidden' });
    assert.equal(net.turnstile, before);
  }
  assert.equal(net.mail.length, 1);
});

test('request: 503 without SESSION_SECRET; 400 for bad JSON, a bad address or a failed Turnstile; nothing stored or sent', async () => {
  const net = makeNet();
  const off = makeEnv({ SESSION_SECRET: '' });
  await addAccount(off.DB);
  let res = await requestLink(off, net, 'owner@brand.test');
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'auth_unconfigured');
  assert.equal(net.turnstile, 0);

  const env = makeEnv();
  await addAccount(env.DB);
  const call = body => handleAuthRequest(post('/api/auth/request', body), env, waiter(), { fetch: net.fetch, now: NOW });
  for (const [body, error, status] of [
    ['{not json', 'invalid_json', 400], ['[]', 'invalid_json', 400], ['null', 'invalid_json', 400],
    [{ turnstileToken: 'ok' }, 'invalid_email', 400], [{ email: 'not-an-address', turnstileToken: 'ok' }, 'invalid_email', 400],
    [{ email: 'owner@brand.test' }, 'turnstile_failed', 400], [{ email: 'owner@brand.test', turnstileToken: 'bad' }, 'turnstile_failed', 400],
    [JSON.stringify({ email: 'owner@brand.test', turnstileToken: 'x'.repeat(5000) }), 'too_large', 413],
  ]) {
    res = await call(body);
    assert.equal(res.status, status, error);
    const out = await res.json();
    assert.equal(out.ok, false);
    assert.equal(out.error, error);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.equal(net.mail.length, 0);
  assert.equal(await count(env.DB, 'login_tokens'), 0);
  assert.equal(await count(env.DB, 'rate_limits'), 0, 'a request that fails Turnstile is not counted');
  // No Turnstile secret means no sign-in requests, not unchecked ones.
  res = await requestLink(makeEnv({ TURNSTILE_SECRET: '' }), net, 'owner@brand.test');
  assert.equal(res.status, 400);
});

test('request: rate limits per IP and per address, for any address, with only hashes stored', async () => {
  const env = makeEnv();
  const net = makeNet();
  await addAccount(env.DB, { email: 'owner@gmail.com' });
  // Per IP: the 11th request in the hour from one IP is refused, whatever the addresses.
  for (let i = 0; i < LOGIN_IP_LIMIT; i++) {
    assert.equal((await requestLink(env, net, `nobody${i}@brand.test`, { ip: '198.51.100.7' })).status, 200, `request ${i + 1}`);
  }
  let res = await requestLink(env, net, 'nobody-more@brand.test', { ip: '198.51.100.7' });
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { ok: false, error: 'rate_limited', message: 'Too many sign-in requests. Please try again in an hour.' });
  assert.equal((await requestLink(env, net, 'nobody-more@brand.test', { ip: '198.51.100.8' })).status, 200, 'another IP is not affected');

  // Per address: after 5 requests in the hour for one mailbox, from any IP, nothing more is sent, and "+tag" or
  // Gmail dots do not get round it. The answer stays the generic 200, byte for byte (headers included), so
  // someone asking for links to a customer's address cannot change what the customer's own request sees.
  const shape = async r => ({ status: r.status, headers: [...r.headers.entries()].sort(), body: await r.text() });
  const variants = ['owner@gmail.com', 'OWNER@gmail.com', 'o.wner@gmail.com', 'owner+a@gmail.com', 'owner@googlemail.com'];
  assert.equal(variants.length, LOGIN_EMAIL_LIMIT);
  let normal;
  for (const [i, email] of variants.entries()) normal = await shape(await requestLink(env, net, email, { ip: `192.0.2.${i + 1}` }));
  assert.equal(normal.status, 200);
  const mailsBefore = net.mail.length;
  const tokensBefore = await count(env.DB, 'login_tokens');
  const ctx = waiter();
  res = await handleAuthRequest(post('/api/auth/request', { email: 'owner@gmail.com', turnstileToken: 'ok' }, { headers: { 'CF-Connecting-IP': '192.0.2.99' } }), env, ctx, { fetch: net.fetch, now: NOW });
  assert.deepEqual(await shape(res), normal, 'over the address limit: the same answer as a normal request');
  assert.equal(ctx.waits.length, 0, 'no background work is started');
  await ctx.done();
  assert.equal(net.mail.length, mailsBefore, 'no email');
  assert.equal(await count(env.DB, 'login_tokens'), tokensBefore, 'no token');
  // An address with no account is limited the same way, so the limit says nothing about accounts.
  for (let i = 0; i < LOGIN_EMAIL_LIMIT; i++) assert.equal((await requestLink(env, net, 'ghost@brand.test', { ip: `192.0.2.${i + 101}` })).status, 200);
  assert.deepEqual(await shape(await requestLink(env, net, 'ghost@brand.test', { ip: '192.0.2.200' })), normal);
  // The next hour starts again: the account's address gets its email.
  const nextHour = net.mail.length;
  assert.equal((await requestLink(env, net, 'owner@gmail.com', { ip: '192.0.2.99', now: NOW + 60 * MIN })).status, 200);
  assert.equal(net.mail.length, nextHour + 1);

  const keys = (await rows(env.DB, 'SELECT key FROM rate_limits')).map(r => r.key);
  assert.ok(keys.length > 0);
  for (const key of keys) assert.match(key, /^login-(?:ip|email):[0-9a-f]{64}$/);
  assert.ok(!keys.join(' ').match(/gmail|brand\.test|198\.51|192\.0/), 'no address or IP in the keys');
});

test('nothing logged holds a token, a session id or an address', async () => {
  const logged = [];
  const realError = console.error;
  const realLog = console.log;
  console.error = (...args) => logged.push(args.join(' '));
  console.log = (...args) => logged.push(args.join(' '));
  try {
    const env = makeEnv();
    const id = await addAccount(env.DB, { email: 'owner@brand.test' });
    // Resend refuses: the answer is still the generic one, and one code is logged.
    const res = await requestLink(env, makeNet({ resendStatus: 500 }), 'owner@brand.test');
    assert.deepEqual(await res.json(), { ok: true });
    assert.deepEqual(logged, ['login_link_failed resend_500']);

    const token = await createLoginToken(env, id, 15, NOW);
    const cookie = cookieOf(await verify(env, token));
    await verify(env, token); // a spent link
    // The database fails under every endpoint.
    const broken = { ...env, DB: { prepare: () => { throw new Error(`D1_ERROR: near "${token}" for owner@brand.test`); } } };
    assert.equal((await requestLink(broken, makeNet(), 'owner@brand.test')).status, 500);
    assert.equal((await verify(broken, randomToken())).status, 500);
    assert.equal((await handleAuthLogout(new Request(ORIGIN + '/api/auth/logout', { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie } }), broken, {})).status, 500);
    assert.equal((await requireSession(get('/api/auth/me', cookie), broken, NOW)).response.status, 500);
    assert.deepEqual(logged.slice(1), ['login_limit_failed D1_ERROR', 'login_verify_failed D1_ERROR', 'logout_failed D1_ERROR', 'session_lookup_failed D1_ERROR']);
    const all = logged.join('\n');
    assert.ok(!all.includes(token) && !all.includes(cookie.split('=')[1]) && !all.includes('owner@'), all);
  } finally {
    console.error = realError;
    console.log = realLog;
  }
});

// --- POST /api/auth/verify, POST /api/auth/logout, GET /api/auth/me (step 4) ---

test('verify: a fresh link signs in, sets the cookie and stores only the session’s hash; 1 D1 call', async () => {
  const env = makeEnv();
  const net = makeNet();
  const id = await addAccount(env.DB);
  await requestLink(env, net, 'owner@brand.test');
  const token = tokenIn(net.mail[0]);

  const counted = countD1(env.DB);
  const res = await handleAuthVerify(post('/api/auth/verify', { token }), { ...env, DB: counted }, {}, { now: NOW + MIN });
  assert.equal(counted.counter.calls, 1, 'the session insert and the first-use mark in one db.batch');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const setCookie = res.headers.get('Set-Cookie');
  assert.match(setCookie, /^__Host-legible_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/);
  const sessionId = setCookie.split(';')[0].split('=')[1];
  assert.notEqual(sessionId, token);
  assert.deepEqual(await rows(env.DB, 'SELECT * FROM sessions'), [{ id_hash: await hmacHex('fake-session-secret', sessionId), kind: 'customer', account_id: id, owner_email: null, viewed_by_owner: 0, created_at: NOW + MIN, expires_at: NOW + MIN + 30 * DAY }]);
  assert.equal(await env.DB.prepare('SELECT used_at FROM login_tokens').first('used_at'), NOW + MIN);
});

test('verify: the same link signs in again until it expires, each time with its own session; used_at keeps the first use', async () => {
  const env = makeEnv();
  const id = await addAccount(env.DB);
  const token = await createLoginToken(env, id, 15, NOW);
  // First use (a mail scanner, say), then the customer a few minutes later: two sessions, two different cookies.
  const first = await verify(env, token, NOW + MIN);
  const second = await verify(env, token, NOW + 5 * MIN);
  assert.deepEqual([first.status, second.status], [200, 200]);
  const ids = [first, second].map(r => r.headers.get('Set-Cookie').split(';')[0].split('=')[1]);
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(await rows(env.DB, 'SELECT id_hash, account_id, created_at FROM sessions ORDER BY created_at'), [
    { id_hash: await hmacHex('fake-session-secret', ids[0]), account_id: id, created_at: NOW + MIN },
    { id_hash: await hmacHex('fake-session-secret', ids[1]), account_id: id, created_at: NOW + 5 * MIN },
  ]);
  assert.equal(await env.DB.prepare('SELECT used_at FROM login_tokens').first('used_at'), NOW + MIN, 'the first use, not the latest');
  // Both sessions read the account.
  for (const sid of ids) assert.equal((await getSession(get('/api/auth/me', `${SESSION_COOKIE}=${sid}`), env, NOW + 6 * MIN)).id, id);
  // In its last millisecond the link still works; at the expiry time it does not, and makes no session.
  assert.equal((await verify(env, token, NOW + 15 * MIN - 1)).status, 200);
  const late = await verify(env, token, NOW + 15 * MIN);
  assert.equal(late.status, 400);
  assert.deepEqual(await late.json(), { ok: false, error: 'invalid_link', message: 'This sign-in link has expired or is no longer valid. Ask for a new one below.' });
  assert.equal(late.headers.get('Set-Cookie'), null);
  assert.equal(await count(env.DB, 'sessions'), 3);
  assert.equal(await env.DB.prepare('SELECT used_at FROM login_tokens').first('used_at'), NOW + MIN);
});

test('verify: expired, tampered, unknown and malformed tokens all answer the same 400 and set no cookie', async () => {
  const env = makeEnv();
  const id = await addAccount(env.DB);
  const token = await createLoginToken(env, id, 15, NOW);
  const flipped = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
  const bodies = [];
  const failed = async (res, label) => {
    assert.equal(res.status, 400, label);
    assert.equal(res.headers.get('Set-Cookie'), null, label);
    bodies.push(await res.text());
  };
  await failed(await verify(env, token, NOW + 15 * MIN), 'at the expiry time');
  await failed(await verify(env, token, NOW + 16 * MIN), 'after it');
  await failed(await verify(env, flipped), 'tampered');
  await failed(await verify(env, randomToken()), 'unknown');
  await failed(await verify(env, await hashToken(env, token)), 'the stored hash is not a token');
  for (const bad of ['', 'short', token + 'x', `${token.slice(0, 42)}=`, 42, null, undefined, { token }, [token]]) await failed(await verify(env, bad), JSON.stringify(bad));
  assert.equal(new Set(bodies).size, 1, 'one answer for every kind of failure');
  assert.equal(JSON.parse(bodies[0]).error, 'invalid_link');
  assert.equal(await count(env.DB, 'sessions'), 0);
  // None of that spent the real link: it still works in its last millisecond.
  assert.equal((await verify(env, token, NOW + 15 * MIN - 1)).status, 200);
});

test('verify: concurrent uses of one link each get their own session, and the first-use time is set once', async () => {
  const env = makeEnv();
  const id = await addAccount(env.DB);
  const token = await createLoginToken(env, id, 15, NOW);
  const results = await Promise.all(Array.from({ length: 4 }, () => verify(env, token)));
  assert.deepEqual(results.map(r => r.status), [200, 200, 200, 200]);
  const cookies = results.map(r => r.headers.get('Set-Cookie'));
  assert.equal(new Set(cookies).size, 4, 'four different session ids');
  assert.equal(await count(env.DB, 'sessions'), 4);
  assert.equal(await env.DB.prepare('SELECT used_at FROM login_tokens').first('used_at'), NOW);

  // The first-use mark only touches a token that has not been used, and only when the session it names exists.
  const second = await createLoginToken(env, id, 15, NOW);
  const hash = await hmacHex('fake-session-secret', second);
  const mark = (at, sessionHash) => env.DB.prepare('UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM sessions WHERE id_hash = ?)').bind(at, hash, sessionHash).run();
  assert.equal((await mark(NOW, 'no-such-session')).meta.changes, 0);
  const existing = (await rows(env.DB, 'SELECT id_hash FROM sessions LIMIT 1'))[0].id_hash;
  assert.equal((await mark(NOW + 1, existing)).meta.changes, 1);
  assert.equal((await mark(NOW + 2, existing)).meta.changes, 0);
  assert.equal(await env.DB.prepare('SELECT used_at FROM login_tokens WHERE token_hash = ?').bind(hash).first('used_at'), NOW + 1);
});

test('verify: a failed session insert rolls the claim back, so the link still works', async () => {
  const env = makeEnv();
  const id = await addAccount(env.DB);
  const token = await createLoginToken(env, id, 15, NOW);
  // The sessions table refuses the next insert, as a D1 error part way through the batch would.
  env.DB.sqlite.exec("CREATE TRIGGER refuse_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'D1_ERROR: refused'); END");
  const realError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  let res;
  try {
    res = await verify(env, token);
  } finally {
    console.error = realError;
  }
  assert.equal(res.status, 500);
  assert.deepEqual(logged, ['login_verify_failed D1_ERROR']);
  assert.equal(await env.DB.prepare('SELECT used_at FROM login_tokens').first('used_at'), null, 'the claim was rolled back');
  assert.equal(await count(env.DB, 'sessions'), 0);
  env.DB.sqlite.exec('DROP TRIGGER refuse_session');
  assert.equal((await verify(env, token, NOW + MIN)).status, 200, 'the same link then signs in');
  assert.equal(await env.DB.prepare('SELECT used_at FROM login_tokens').first('used_at'), NOW + MIN);
});

test('verify: 503 without the secret, 403 without the site’s Origin, and no session for an account that can no longer read', async () => {
  const env = makeEnv();
  const id = await addAccount(env.DB);
  const token = await createLoginToken(env, id, 15, NOW);
  assert.equal((await handleAuthVerify(post('/api/auth/verify', { token }), { ...env, SESSION_SECRET: ' ' }, {}, { now: NOW })).status, 503);
  for (const origin of [null, 'https://evil.test']) {
    assert.equal((await handleAuthVerify(post('/api/auth/verify', { token }, { origin }), env, {}, { now: NOW })).status, 403);
  }
  assert.equal(await env.DB.prepare('SELECT used_at FROM login_tokens').first('used_at'), null, 'a refused request does not spend the link');
  await env.DB.prepare("UPDATE accounts SET status = 'incomplete_expired' WHERE id = ?").bind(id).run();
  const res = await verify(env, token);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_link');
  assert.equal(res.headers.get('Set-Cookie'), null);
  assert.equal(await count(env.DB, 'sessions'), 0);
  assert.equal(await env.DB.prepare('SELECT used_at FROM login_tokens').first('used_at'), null, 'no session, so no first use recorded');
  // The account check is made at verify time: readable again, the same unexpired link signs in.
  await env.DB.prepare("UPDATE accounts SET status = 'active' WHERE id = ?").bind(id).run();
  assert.equal((await verify(env, token, NOW + MIN)).status, 200);
  // SESSION_TTL_DAYS sets both the row's expiry and the cookie's Max-Age.
  const week = makeEnv({ SESSION_TTL_DAYS: '7' });
  const other = await addAccount(week.DB);
  const ok = await verify(week, await createLoginToken(week, other, 15, NOW));
  assert.match(ok.headers.get('Set-Cookie'), /; Max-Age=604800; /);
  assert.equal(await week.DB.prepare('SELECT expires_at FROM sessions').first('expires_at'), NOW + 7 * DAY);
});

test('logout: deletes the session row, clears the cookie, and the session is gone', async () => {
  const env = makeEnv();
  const id = await addAccount(env.DB);
  const cookie = await signIn(env, id);
  const other = await signIn(env, id); // a second device
  assert.equal(await count(env.DB, 'sessions'), 2);
  const logout = (headers = {}) => handleAuthLogout(new Request(ORIGIN + '/api/auth/logout', { method: 'POST', headers }), env, {});

  assert.equal((await logout({ Cookie: cookie })).status, 403, 'no Origin');
  assert.equal((await logout({ Cookie: cookie, Origin: 'https://evil.test' })).status, 403, 'a foreign Origin cannot sign a customer out');
  assert.equal(await count(env.DB, 'sessions'), 2);

  const counted = countD1(env.DB);
  const res = await handleAuthLogout(new Request(ORIGIN + '/api/auth/logout', { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie } }), { ...env, DB: counted }, {});
  assert.equal(counted.counter.calls, 1);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(res.headers.get('Set-Cookie'), '__Host-legible_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(await count(env.DB, 'sessions'), 1);
  assert.equal(await getSession(get('/api/auth/me', cookie), env, NOW), null);
  assert.notEqual(await getSession(get('/api/auth/me', other), env, NOW), null, 'the other device stays signed in');

  // Without a session it still answers 200 and clears the cookie, with no D1 call.
  const none = countD1(env.DB);
  const again = await handleAuthLogout(new Request(ORIGIN + '/api/auth/logout', { method: 'POST', headers: { Origin: ORIGIN } }), { ...env, DB: none }, {});
  assert.equal(again.status, 200);
  assert.match(again.headers.get('Set-Cookie'), /Max-Age=0/);
  assert.equal(none.counter.calls, 0);
});

test('me: { email, tier, status, setup } for the account the handler is given, or resolved from the cookie', async () => {
  const env = makeEnv();
  const id = await addAccount(env.DB, { email: 'Owner@Brand.test', tier: 'pro', status: 'past_due', setupAt: null });
  const cookie = await signIn(env, id);
  let res = await handleAuthMe(get('/api/auth/me'), env, {}, { account: { email: 'a@b.test', tier: 'starter', status: 'active', setup_at: 5 } });
  assert.deepEqual(await res.json(), { email: 'a@b.test', tier: 'starter', status: 'active', setup: true });
  res = await handleAuthMe(get('/api/auth/me', cookie), env, {}, { now: NOW });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { email: 'Owner@Brand.test', tier: 'pro', status: 'past_due', setup: false });
  assert.equal((await handleAuthMe(get('/api/auth/me'), env, {}, { now: NOW })).status, 401);
});

// --- The router's auth flag (step 5) ---

const call = (request, env) => worker.fetch(request, env, waiter());

test('router: an auth route answers 401 JSON without a session and passes the account to the handler with one', async () => {
  const env = makeEnv();
  const id = await addAccount(env.DB, { email: 'owner@brand.test', tier: 'growth' });
  const cookie = await signIn(env, id, Date.now());
  const seen = [];
  routes['/api/t-auth'] = { methods: ['GET', 'POST'], auth: true, handler: async (request, e, ctx, account) => { seen.push(account); return new Response('ok'); } };
  routes['/api/t-open'] = { methods: ['GET'], handler: async (request, e, ctx, account) => { seen.push(account); return new Response('ok'); } };
  try {
    let res = await call(get('/api/t-auth'), env);
    assert.equal(res.status, 401);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { error: 'unauthorized' });
    assert.equal((await call(get('/api/t-auth', `${SESSION_COOKIE}=${randomToken()}`), env)).status, 401);
    assert.equal(seen.length, 0, 'the handler is not reached');

    res = await call(get('/api/t-auth', cookie), env);
    assert.equal(res.status, 200);
    assert.equal(seen.length, 1);
    assert.deepEqual([seen[0].id, seen[0].email, seen[0].tier, seen[0].status], [id, 'owner@brand.test', 'growth', 'active']);

    // Method and Origin are checked before the session; a route without the flag gets no account and needs none.
    assert.equal((await call(new Request(ORIGIN + '/api/t-auth', { method: 'DELETE', headers: { Cookie: cookie } }), env)).status, 405);
    assert.equal((await call(new Request(ORIGIN + '/api/t-auth', { method: 'POST', headers: { Cookie: cookie } }), env)).status, 403);
    assert.equal((await call(new Request(ORIGIN + '/api/t-auth', { method: 'POST', headers: { Cookie: cookie, Origin: ORIGIN } }), env)).status, 200);
    assert.equal((await call(get('/api/t-open'), env)).status, 200);
    assert.equal(seen[2], undefined);

    // Unconfigured means off: 503, not 401, while SESSION_SECRET is unset.
    res = await call(get('/api/t-auth', cookie), { ...env, SESSION_SECRET: '' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'auth_unconfigured');
  } finally {
    delete routes['/api/t-auth'];
    delete routes['/api/t-open'];
  }
});

test('router: the full sign-in through /api/auth/*, and a session stops working when the account stops being readable', async () => {
  const env = makeEnv();
  const net = makeNet();
  const realFetch = globalThis.fetch;
  globalThis.fetch = net.fetch;
  try {
    const id = await addAccount(env.DB, { email: 'owner@brand.test' });
    const ctx = waiter();
    let res = await worker.fetch(post('/api/auth/request', { email: 'owner@brand.test', turnstileToken: 'ok' }), env, ctx);
    await ctx.done();
    assert.equal(res.status, 200);
    res = await call(post('/api/auth/verify', { token: tokenIn(net.mail[0]) }), env);
    assert.equal(res.status, 200);
    const cookie = cookieOf(res);

    res = await call(get('/api/auth/me', cookie), env);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { email: 'owner@brand.test', tier: 'starter', status: 'active', setup: true });
    assert.equal(res.headers.get('cache-control'), 'no-store');

    assert.equal((await call(get('/api/auth/me'), env)).status, 401);
    assert.equal((await call(new Request(ORIGIN + '/api/auth/me', { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie } }), env)).status, 405);
    for (const path of ['/api/auth/request', '/api/auth/verify', '/api/auth/logout']) {
      assert.equal((await call(get(path, cookie), env)).status, 405, `${path} is POST only`);
      assert.equal((await call(post(path, {}, { origin: null, headers: { Cookie: cookie } }), env)).status, 403, `${path} needs the site’s Origin`);
      assert.equal((await call(post(path, {}, { origin: 'https://evil.test', headers: { Cookie: cookie } }), env)).status, 403);
    }

    await env.DB.prepare("UPDATE accounts SET status = 'incomplete' WHERE id = ?").bind(id).run();
    assert.equal((await call(get('/api/auth/me', cookie), env)).status, 401);
    await env.DB.prepare("UPDATE accounts SET status = 'canceled' WHERE id = ?").bind(id).run();
    assert.equal((await call(get('/api/auth/me', cookie), env)).status, 200, 'a cancelled account still reads');

    res = await call(new Request(ORIGIN + '/api/auth/logout', { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie } }), env);
    assert.equal(res.status, 200);
    assert.equal((await call(get('/api/auth/me', cookie), env)).status, 401);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('no auth response ever carries a CORS header, and every one is no-store', async () => {
  const env = makeEnv();
  const net = makeNet();
  const realFetch = globalThis.fetch;
  globalThis.fetch = net.fetch;
  try {
    const id = await addAccount(env.DB);
    const cookie = await signIn(env, id, Date.now());
    const token = await createLoginToken(env, id, 15, Date.now());
    const evil = { Origin: 'https://evil.test', Cookie: cookie };
    const own = { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/json' };
    const requests = [];
    for (const path of ['/api/auth/request', '/api/auth/verify', '/api/auth/logout', '/api/auth/me']) {
      // A preflight, a cross-site read and a cross-site write, each with the customer's cookie attached.
      requests.push(new Request(ORIGIN + path, { method: 'OPTIONS', headers: { ...evil, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } }));
      requests.push(new Request(ORIGIN + path, { headers: evil }));
      requests.push(new Request(ORIGIN + path, { method: 'POST', headers: { ...evil, 'Content-Type': 'application/json' }, body: '{}' }));
      requests.push(new Request(ORIGIN + path, { headers: { Cookie: cookie } }));
    }
    requests.push(new Request(ORIGIN + '/api/auth/request', { method: 'POST', headers: own, body: JSON.stringify({ email: 'owner@brand.test', turnstileToken: 'ok' }) }));
    requests.push(new Request(ORIGIN + '/api/auth/request', { method: 'POST', headers: own, body: JSON.stringify({ email: 'owner@brand.test', turnstileToken: 'bad' }) }));
    requests.push(new Request(ORIGIN + '/api/auth/verify', { method: 'POST', headers: own, body: JSON.stringify({ token }) }));
    requests.push(new Request(ORIGIN + '/api/auth/verify', { method: 'POST', headers: own, body: JSON.stringify({ token }) }));
    requests.push(new Request(ORIGIN + '/api/auth/logout', { method: 'POST', headers: own }));
    requests.push(new Request(ORIGIN + '/api/auth/me', { headers: { Cookie: cookie } }));
    const statuses = new Set();
    for (const request of requests) {
      const res = await call(request, env);
      statuses.add(res.status);
      const label = `${request.method} ${new URL(request.url).pathname} -> ${res.status}`;
      for (const [name] of res.headers) assert.ok(!name.toLowerCase().startsWith('access-control-'), `${label} sends ${name}`);
      assert.equal(res.headers.get('Access-Control-Allow-Origin'), null, label);
      assert.equal(res.headers.get('cache-control'), 'no-store', label);
      assert.match(res.headers.get('content-type'), /application\/json/, label);
    }
    // The set covers success, refusals and the signed-out answer.
    for (const status of [200, 400, 401, 403, 405]) assert.ok(statuses.has(status), String(status));
    // A cross-site GET with the cookie reads the account only if the browser lets the page see the response,
    // and with no Access-Control-Allow-Origin it does not; a cross-site POST is refused outright.
    assert.equal((await call(new Request(ORIGIN + '/api/auth/logout', { method: 'POST', headers: evil }), env)).status, 403);
  } finally {
    globalThis.fetch = realFetch;
  }
});
