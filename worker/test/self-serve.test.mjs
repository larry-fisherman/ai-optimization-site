// Self-serve setup (Phase 11A-1): migrations/0011_self_serve.sql, the customer endpoints in worker/lib/self-serve.js
// (GET and POST /api/dashboard/setup, POST /api/dashboard/suggest, POST /api/dashboard/help) through the real router,
// and the day limits (worker/lib/limits.js withinDayLimit). In-memory SQLite with the real migrations; fake secrets
// only; a stubbed global fetch stands in for Anthropic and Resend, so nothing touches the network. The router reads
// Date.now(), so times here are relative to the real clock.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createD1, migrationFiles } from './_d1.mjs';
import { countD1, fakeQueue } from './_queue.mjs';
import { withinDayLimit } from '../lib/limits.js';
import worker, { cleanup, routes } from '../index.js';
import { createLoginToken, SESSION_COOKIE } from '../lib/auth.js';
import { handleAdminAccounts, setupAccount } from '../lib/admin.js';
import { handleSetupSave } from '../lib/self-serve.js';
import { templateQuestions } from '../lib/suggest.js';
import { SITEVERIFY_URL } from '../lib/turnstile.js';
import { RESEND_URL } from '../lib/resend.js';
import { ANTHROPIC_URL } from '../lib/anthropic.js';
import { dayOf, planDaily, handleFanout } from '../lib/pipeline.js';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
const rows = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
const ORIGIN = 'https://site.test';
const DAY_MS = 24 * 60 * 60 * 1000;

// Fake values only: never real secrets.
const makeEnv = (patch = {}) => ({
  SESSION_SECRET: 'fake-session-secret', TURNSTILE_SECRET: 'fake-turnstile-secret', RESEND_API_KEY: 'fake-resend-key',
  ANTHROPIC_API_KEY: 'fake-anthropic-key', SUGGEST_MODEL: 'claude-haiku-5-5', ADMIN_API_TOKEN: 'fake-admin-token',
  OWNER_EMAILS: 'boss@legible.test', OWNER_NOTIFY_EMAIL: 'notify@legible.test',
  COST_CAP_USD_STARTER: '30', COST_CAP_USD_GROWTH: '80', COST_CAP_USD_PRO: '230', DAILY_SPEND_CAP_USD: '3',
  ENGINES_STARTER: 'anthropic,openai,gemini', ENGINES_GROWTH: 'anthropic,openai,perplexity,gemini', ENGINES_PRO: 'anthropic,openai,perplexity,gemini',
  DB: createD1(), ...patch,
});

// The network: Turnstile passes any token; Resend records each email; Anthropic answers with net.claude().
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const SUGGESTED = [{ kind: 'category', text: 'Which bookkeepers in Anytown handle payroll for cafes?' }];
const net = { mail: [], claudeCalls: 0, claude: () => json({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ questions: SUGGESTED }) }], usage: { input_tokens: 400, output_tokens: 600 } }) };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (url === SITEVERIFY_URL) return json({ success: true });
  if (url === RESEND_URL) { net.mail.push(JSON.parse(init.body)); return json({ id: 'email-1' }); }
  if (url === ANTHROPIC_URL) { net.claudeCalls += 1; return net.claude(); }
  throw new Error('unexpected request');
};
after(() => { globalThis.fetch = realFetch; });

// A request through the real router. POSTs carry the site's Origin unless told otherwise.
async function call(env, path, { method = 'GET', body, cookie, origin = ORIGIN } = {}) {
  const headers = { 'CF-Connecting-IP': '203.0.113.9' };
  if (cookie) headers.Cookie = cookie;
  if (method !== 'GET') { headers['Content-Type'] = 'application/json'; if (origin) headers.Origin = origin; }
  const waits = [];
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  return res;
}
const out = async res => ({ status: res.status, body: await res.json() });
const cookieOf = res => res.headers.get('Set-Cookie').split(';')[0];
const save = (env, cookie, body) => call(env, '/api/dashboard/setup', { method: 'POST', body, cookie });

async function signIn(env, accountId) {
  const token = await createLoginToken(env, accountId, 15, Date.now());
  const res = await call(env, '/api/auth/verify', { method: 'POST', body: { token } });
  assert.equal(res.status, 200);
  return cookieOf(res);
}
async function signInOwner(env) {
  const before = net.mail.length;
  assert.equal((await call(env, '/api/owner/auth/request', { method: 'POST', body: { email: 'boss@legible.test', turnstileToken: 'ok' } })).status, 200);
  const token = net.mail.slice(before).find(m => m.text.includes('/owner#t=')).text.match(/\/owner#t=([A-Za-z0-9_-]+)/)[1];
  const res = await call(env, '/api/owner/auth/verify', { method: 'POST', body: { token } });
  assert.equal(res.status, 200);
  return cookieOf(res);
}
// An account made as the Stripe webhook makes it: not set up yet (setup_at NULL).
async function newAccount(env, { email = 'buyer@brand.test', tier = 'starter', status = 'active' } = {}) {
  const r = await env.DB.prepare(`INSERT INTO accounts (customer_id, email, normalised_email, tier, status, limits_json, setup_at, inactive_since, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, 1, 1) RETURNING id`).bind(`cus_${email}`, email, email, tier, status).first();
  return r.id;
}
const BRAND = {
  name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['Sample Ledger'], category: 'bookkeepers', location: 'Anytown',
  prompts: [{ kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?' }, { kind: 'brand', text: 'What do you know about Sample Ledger Co.?' }],
  competitors: [{ name: 'Example Books & Tax', aliases: ['Example Books'] }],
};
const brand = (patch = {}) => ({ ...structuredClone(BRAND), ...patch });

// --- migrations/0011_self_serve.sql ---

test('0011: on a database with accounts and brands, every row is kept, the new columns read NULL, and help_requests takes its rows', async () => {
  assert.equal(migrationFiles().indexOf('0011_self_serve.sql'), 10, 'applied after 0010_owner_sessions.sql');
  const db = createD1({ migrate: false });
  for (const name of migrationFiles().filter(n => n < '0011')) db.sqlite.exec(readFileSync(join(MIGRATIONS, name), 'utf8'));
  db.sqlite.exec(`INSERT INTO accounts (id, customer_id, email, normalised_email, tier, status, limits_json, setup_at, inactive_since, created_at, updated_at)
    VALUES (1, 'cus_a', 'a@brand.test', 'a@brand.test', 'starter', 'active', NULL, 5, NULL, 1, 2), (2, NULL, 'b@brand.test', 'b@brand.test', 'pro', 'canceled', '{"prompts":9}', NULL, 7, 3, 4)`);
  db.sqlite.exec(`INSERT INTO brands (id, account_id, name, domain, aliases_json, active, created_at) VALUES (1, 1, 'A Co.', 'a.example', '["A Company"]', 1, 1), (2, 2, 'B Co.', 'b.example', '[]', 0, 2)`);
  const before = { accounts: await rows(db, 'SELECT * FROM accounts ORDER BY id'), brands: await rows(db, 'SELECT * FROM brands ORDER BY id') };
  db.sqlite.exec(readFileSync(join(MIGRATIONS, '0011_self_serve.sql'), 'utf8'));

  assert.deepEqual(await rows(db, 'SELECT * FROM accounts ORDER BY id'), before.accounts.map(a => ({ ...a, setup_by: null })));
  assert.deepEqual(await rows(db, 'SELECT * FROM brands ORDER BY id'), before.brands.map(b => ({ ...b, category: null, location: null })));
  const indexes = await rows(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'help_requests' AND name LIKE 'idx_%'");
  assert.deepEqual(indexes, [{ name: 'idx_help_requests_account' }]);
  assert.deepEqual(db.sqlite.prepare('PRAGMA index_info(idx_help_requests_account)').all().map(r => r.name), ['account_id', 'resolved_at']);
  assert.deepEqual(db.sqlite.prepare('PRAGMA foreign_key_list(help_requests)').all().map(r => [r.table, r.from, r.to]), [['accounts', 'account_id', 'id']]);

  // The rules the new columns carry, foreign keys on (as on D1).
  const run = (sql, ...args) => db.prepare(sql).bind(...args).run();
  for (const by of ['customer', 'owner', 'token', null]) await run('UPDATE accounts SET setup_by = ? WHERE id = 1', by);
  await assert.rejects(run("UPDATE accounts SET setup_by = 'admin' WHERE id = 1"), /CHECK/);
  await run("UPDATE brands SET category = 'family law solicitors', location = 'Anytown' WHERE id = 1");
  for (const topic of ['setup', 'questions', 'website', 'other']) {
    await run('INSERT INTO help_requests (account_id, topic, message, created_at) VALUES (1, ?, NULL, 10)', topic);
  }
  await assert.rejects(run("INSERT INTO help_requests (account_id, topic, created_at) VALUES (1, 'billing', 10)"), /CHECK/);
  await assert.rejects(run("INSERT INTO help_requests (account_id, topic, created_at) VALUES (99, 'other', 10)"), /FOREIGN KEY/);
  await assert.rejects(run("INSERT INTO help_requests (account_id, topic) VALUES (1, 'other')"), /NOT NULL/);
  await run('DELETE FROM brands WHERE account_id = 1');
  await assert.rejects(run('DELETE FROM accounts WHERE id = 1'), /FOREIGN KEY/, 'an account with help requests cannot be deleted first');
  await run('DELETE FROM help_requests WHERE account_id = 1');
  await run('DELETE FROM accounts WHERE id = 1');
});

// --- withinDayLimit (worker/lib/limits.js) ---

test('withinDayLimit: counts per key and UTC day; the limit holds; the window turns over at midnight UTC; cleanup prunes ended days', async () => {
  const db = createD1();
  const day = Date.UTC(2026, 10, 21);
  const late = day + 24 * 3600 * 1000 - 1; // 23:59:59.999 UTC
  const results = [];
  for (let i = 0; i < 4; i++) results.push(await withinDayLimit(db, 'help-day:7', 3, day + 1000 * i));
  assert.deepEqual(results, [true, true, true, false]);
  assert.equal(await withinDayLimit(db, 'help-day:7', 3, late), false, 'still the same day');
  assert.equal(await withinDayLimit(db, 'help-day:8', 3, late), true, 'another account has its own count');
  assert.equal(await withinDayLimit(db, 'suggest-day:7', 3, late), true, 'another kind has its own count');
  assert.equal(await withinDayLimit(db, 'help-day:7', 3, late + 1), true, 'midnight UTC starts a new day');
  assert.deepEqual(await rows(db, "SELECT window_start, count FROM rate_limits WHERE key = 'help-day:7' ORDER BY window_start"),
    [{ window_start: day, count: 5 }, { window_start: day + 24 * 3600 * 1000, count: 1 }]);
  // The 03:00 cleanup the next day removes the ended day's rows and keeps the current day's.
  await cleanup({ DB: db }, day + 27 * 3600 * 1000);
  assert.deepEqual(await rows(db, "SELECT key, window_start FROM rate_limits ORDER BY key"), [{ key: 'help-day:7', window_start: day + 24 * 3600 * 1000 }]);
});

// --- The routes ---

const SELF_SERVE = ['/api/dashboard/help', '/api/dashboard/setup', '/api/dashboard/suggest'];

test('routes: signed-in customers only (401), the wrong method is 405, every POST needs the site’s Origin (403); no-store, no CORS', async () => {
  for (const path of SELF_SERVE) assert.ok(routes[path].auth && !routes[path].owner && !routes[path].skipOrigin, path);
  assert.deepEqual(routes['/api/dashboard/setup'].methods, ['GET', 'POST']);
  assert.deepEqual(routes['/api/dashboard/suggest'].methods, ['POST']);
  assert.deepEqual(routes['/api/dashboard/help'].methods, ['POST']);
  const env = makeEnv();
  const id = await newAccount(env);
  const cookie = await signIn(env, id);
  for (const path of SELF_SERVE) {
    for (const method of routes[path].methods) {
      const res = await call(env, path, { method, body: method === 'POST' ? {} : undefined });
      assert.equal(res.status, 401, `${method} ${path} signed out`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('access-control-allow-origin'), null);
      if (method === 'POST') {
        for (const origin of [null, 'https://evil.test', 'http://site.test']) {
          assert.equal((await call(env, path, { method, body: {}, cookie, origin })).status, 403, `${path} with Origin ${origin}`);
        }
      }
    }
    for (const method of ['PUT', 'DELETE', ...(routes[path].methods.includes('GET') ? [] : ['GET'])]) {
      const res = await call(env, path, { method, cookie, body: method === 'GET' ? undefined : {} });
      assert.equal(res.status, 405, `${method} ${path}`);
      assert.equal(res.headers.get('allow'), routes[path].methods.join(', '));
    }
  }
  // Another site's request never reaches a handler, so nothing was counted or stored.
  assert.deepEqual(await rows(env.DB, 'SELECT key FROM rate_limits WHERE key NOT LIKE ?', 'login-%'), []);
  assert.deepEqual(await rows(env.DB, 'SELECT id FROM help_requests'), []);
});

// --- GET and POST /api/dashboard/setup ---

test('setup: a new account reads setup false; the first save sets it up as the customer, emails the owner once, and later saves need the new version; 2 and 5 D1 calls', async () => {
  const env = makeEnv();
  const id = await newAccount(env, { tier: 'growth' });
  const cookie = await signIn(env, id);
  const counted = { ...env, DB: countD1(env.DB) };
  let res = await out(await call(counted, '/api/dashboard/setup', { cookie }));
  assert.equal(counted.DB.counter.calls, 2, 'the session and one batch');
  assert.deepEqual(res, { status: 200, body: {
    setup: false, version: null, setupAt: null, setupBy: null, readOnly: false, limits: { prompts: 20, brands: 3, competitors: 10, promptsUsed: 0 },
    engines: [{ id: 'anthropic', label: 'Claude', shortLabel: 'Claude' }, { id: 'openai', label: 'ChatGPT (via API)', shortLabel: 'ChatGPT' },
      { id: 'perplexity', label: 'Perplexity', shortLabel: 'Perplexity' }, { id: 'gemini', label: 'Gemini', shortLabel: 'Gemini' }],
    savesLeftToday: 20, brands: [], removed: [],
  } });

  const mailBefore = net.mail.length;
  counted.DB.counter.calls = 0;
  res = await out(await save(counted, cookie, { version: null, brands: [brand()] }));
  assert.ok(counted.DB.counter.calls <= 5, `${counted.DB.counter.calls} D1 calls`);
  assert.equal(counted.DB.counter.calls, 5, 'the session, the day limit, the existing rows, the write batch, the read back');
  assert.equal(res.status, 200);
  assert.deepEqual([res.body.ok, res.body.created, res.body.account.id, res.body.account.promptsUsed], [true, false, id, 2]);
  const version = res.body.account.setupAt;
  assert.equal(typeof version, 'number');
  assert.deepEqual(await rows(env.DB, 'SELECT setup_at, setup_by FROM accounts WHERE id = ?', id), [{ setup_at: version, setup_by: 'customer' }]);
  const notices = net.mail.slice(mailBefore);
  assert.equal(notices.length, 1);
  assert.deepEqual([notices[0].to, notices[0].subject], [['notify@legible.test'], `Customer set up: account ${id}`]);
  assert.deepEqual(notices[0].text.split('\n'), [
    `Customer set up: account ${id}`, `Account id: ${id}`, 'Email: buyer@brand.test', 'Plan: Growth',
    'Brand: Sample Ledger Co. (sampleledger.example)', 'Questions: 2', `Review the setup in the owner area: ${ORIGIN}/owner`,
  ]);
  assert.ok(!notices[0].text.includes('Which bookkeepers') && !notices[0].html.includes('Which bookkeepers'), 'no question text');

  res = await out(await call(env, '/api/dashboard/setup', { cookie }));
  assert.deepEqual([res.body.setup, res.body.version, res.body.setupAt, res.body.setupBy, res.body.savesLeftToday, res.body.limits.promptsUsed],
    [true, version, new Date(version).toISOString(), 'customer', 19, 2]);
  // After the owner area saves it, the customer sees who changed it last.
  await env.DB.prepare("UPDATE accounts SET setup_by = 'owner' WHERE id = ?").bind(id).run();
  assert.equal((await out(await call(env, '/api/dashboard/setup', { cookie }))).body.setupBy, 'owner');
  await env.DB.prepare("UPDATE accounts SET setup_by = 'customer' WHERE id = ?").bind(id).run();
  assert.deepEqual(res.body.brands, [{
    id: 1, name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['Sample Ledger'], category: 'bookkeepers', location: 'Anytown', locked: true, lockedFields: ['name', 'domain'],
    prompts: [{ id: 1, kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?', checked: true }, { id: 2, kind: 'brand', text: 'What do you know about Sample Ledger Co.?', checked: true }],
    competitors: [{ name: 'Example Books & Tax', aliases: ['Example Books'] }],
  }]);

  // A stale version (null again, or any other) is 409 setup_changed; the right one saves, with no second email.
  for (const stale of [null, undefined, version - 1, String(version)]) {
    const r = await out(await save(env, cookie, { version: stale, brands: [brand()] }));
    assert.deepEqual([r.status, r.body.error], [409, 'setup_changed'], String(stale));
    assert.ok(r.body.message.includes('Reload'));
  }
  const edited = brand({ aliases: ['Sample Ledger', 'SLC'], prompts: [BRAND.prompts[0], { kind: 'category', text: 'Who does payroll in Anytown?' }] });
  res = await out(await save(env, cookie, { version, brands: [edited] }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.brands[0].prompts.map(p => p.id), [1, 3]);
  assert.equal(net.mail.length, mailBefore + 1, 'the owner is emailed after the first setup only');
  // The removed question is listed, with its brand; re-adding it brings back its id.
  res = await out(await call(env, '/api/dashboard/setup', { cookie }));
  assert.deepEqual(res.body.removed, [{ id: 2, brandId: 1, kind: 'brand', text: 'What do you know about Sample Ledger Co.?' }]);
  res = await out(await save(env, cookie, { version: res.body.version, brands: [brand()] }));
  assert.deepEqual(res.body.brands[0].prompts.map(p => p.id), [1, 2]);
  assert.deepEqual((await out(await call(env, '/api/dashboard/setup', { cookie }))).body.removed, [{ id: 3, brandId: 1, kind: 'category', text: 'Who does payroll in Anytown?' }]);
});

test('setup: invalid_field, setup_incomplete, brand_locked, over_limit and edit_limit; nothing is written by a refused save', async () => {
  const env = makeEnv();
  const id = await newAccount(env);
  const cookie = await signIn(env, id);
  const refused = async (body, status, error) => {
    const r = await out(await save(env, cookie, body));
    assert.deepEqual([r.status, r.body.error], [status, error], JSON.stringify(body).slice(0, 80));
    return r.body;
  };
  for (const extra of [{ accountId: id }, { accountId: 99 }, { email: 'buyer@brand.test' }, { customerId: 'cus_x' }, { tier: 'pro' }, { status: 'active' },
    { limits: { prompts: 999 } }, { overrideTier: true }, { confirmEmpty: true }, { setupBy: 'owner' }]) {
    const body = await refused({ version: null, brands: [brand()], ...extra }, 400, 'invalid_field');
    assert.deepEqual(body.allowed, ['version', 'brands']);
  }
  // A first setup needs a brand with a question.
  await refused({ version: null, brands: [] }, 400, 'setup_incomplete');
  await refused({ version: null, brands: [brand({ prompts: [] })] }, 400, 'setup_incomplete');
  await refused({ version: null }, 400, 'setup_incomplete');
  // setupAccount's own refusals come back as they are.
  await refused({ version: null, brands: [brand({ domain: 'not a domain' })] }, 400, 'invalid_brand_domain');
  const many = Array.from({ length: 16 }, (_, i) => ({ kind: 'category', text: `Question ${i}?` }));
  assert.deepEqual(await refused({ version: null, brands: [brand({ prompts: many })] }, 400, 'over_limit'), { ok: false, error: 'over_limit', limit: 'prompts', allowed: 15, got: 16, tier: 'starter' });
  await refused({ version: null, brands: [brand(), brand({ domain: 'second.example' })] }, 400, 'over_limit');
  assert.deepEqual(await rows(env.DB, 'SELECT setup_at FROM accounts WHERE id = ?', id), [{ setup_at: null }]);
  assert.equal((await rows(env.DB, 'SELECT id FROM brands')).length, 0);

  const first = await out(await save(env, cookie, { version: null, brands: [brand()] }));
  const version = first.body.account.setupAt;
  // Once set up, the brand cannot be removed or its website changed.
  assert.deepEqual(await refused({ version, brands: [] }, 400, 'brand_locked'), { ok: false, error: 'brand_locked', domain: 'sampleledger.example', field: 'domain' });
  assert.equal((await refused({ version, brands: [brand({ domain: 'www.newsite.example' })] }, 400, 'brand_locked')).field, 'domain');
  // Nor renamed (owner decision, 2026-11-21): renames go through Legible. Case and surrounding spaces are not a change.
  for (const name of ['Renamed Ledger', 'Sample Ledger Company']) {
    assert.deepEqual(await refused({ version, brands: [brand({ name })] }, 400, 'brand_locked'), { ok: false, error: 'brand_locked', domain: 'sampleledger.example', field: 'name' });
  }
  // Other names, category and location still change, and the brand keeps its id.
  const renamed = await out(await save(env, cookie, { version, brands: [brand({ name: '  sample LEDGER co. ', aliases: ['SLC Books'], category: 'tax adviser', location: 'online' })] }));
  assert.deepEqual([renamed.status, renamed.body.brands[0].id, renamed.body.brands[0].aliases, renamed.body.brands[0].category, renamed.body.brands[0].location],
    [200, 1, ['SLC Books'], 'tax adviser', 'online']);

  // 20 saves a day: the attempts so far count (every save that reached the day limit), then 429 edit_limit.
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const used = await env.DB.prepare('SELECT count FROM rate_limits WHERE key = ? AND window_start = ?').bind(`setup-day:${id}`, today).first('count');
  assert.equal(used, 9, 'the 7 refused by setupAccount and the 2 saved; the earlier refusals never reached the limit');
  await env.DB.prepare('UPDATE rate_limits SET count = 20 WHERE key = ?').bind(`setup-day:${id}`).run();
  assert.equal((await out(await call(env, '/api/dashboard/setup', { cookie }))).body.savesLeftToday, 0);
  const limited = await refused({ version: renamed.body.account.setupAt, brands: [brand()] }, 429, 'edit_limit');
  assert.match(limited.message, /20 times today/);
  assert.deepEqual(await rows(env.DB, 'SELECT aliases_json FROM brands'), [{ aliases_json: '["SLC Books"]' }], 'nothing written past the limit');
});

test('setup: a read-only account (canceled) reads its setup with readOnly true but cannot save (403 read_only)', async () => {
  const env = makeEnv();
  const id = await newAccount(env);
  const cookie = await signIn(env, id);
  const first = await out(await save(env, cookie, { version: null, brands: [brand()] }));
  await env.DB.prepare("UPDATE accounts SET status = 'canceled', inactive_since = 5 WHERE id = ?").bind(id).run();
  const read = await out(await call(env, '/api/dashboard/setup', { cookie }));
  assert.deepEqual([read.status, read.body.readOnly, read.body.brands.length], [200, true, 1]);
  const r = await out(await save(env, cookie, { version: first.body.account.setupAt, brands: [brand({ name: 'Changed' })] }));
  assert.deepEqual([r.status, r.body.error], [403, 'read_only']);
  assert.deepEqual(await rows(env.DB, 'SELECT name FROM brands'), [{ name: 'Sample Ledger Co.' }]);
  assert.deepEqual(await rows(env.DB, 'SELECT status, inactive_since FROM accounts WHERE id = ?', id), [{ status: 'canceled', inactive_since: 5 }], 'the status is left alone');
  // Suggestions are refused too; help is not.
  assert.equal((await call(env, '/api/dashboard/suggest', { method: 'POST', body: { name: 'A Co', domain: 'a.example' }, cookie })).status, 403);
  assert.equal((await call(env, '/api/dashboard/help', { method: 'POST', body: { topic: 'other' }, cookie })).status, 200);
});

test('isolation: account A’s setup, ids and help never reach B; ids in a body are refused, never used', async () => {
  const env = makeEnv();
  const a = await newAccount(env, { email: 'a@brand.test', tier: 'growth' });
  const b = await newAccount(env, { email: 'b@brand.test', tier: 'growth' });
  const ca = await signIn(env, a);
  const cb = await signIn(env, b);
  await save(env, ca, { version: null, brands: [brand()] });
  await save(env, ca, { version: (await out(await call(env, '/api/dashboard/setup', { cookie: ca }))).body.version, brands: [brand({ prompts: [BRAND.prompts[0]] })] });
  await call(env, '/api/dashboard/help', { method: 'POST', body: { topic: 'questions', message: 'A private note from A' }, cookie: ca });
  const seen = (await out(await call(env, '/api/dashboard/setup', { cookie: cb }))).body;
  assert.deepEqual([seen.setup, seen.brands, seen.removed, seen.limits.promptsUsed], [false, [], [], 0]);
  // B sends A's brand with its ids and A's domain: the ids are ignored, and the brand is a new one of B's own.
  const own = await out(await save(env, cb, { version: null, brands: [{ ...brand(), id: 1, prompts: BRAND.prompts.map((p, i) => ({ ...p, id: i + 1 })) }] }));
  assert.equal(own.status, 200);
  assert.notEqual(own.body.brands[0].id, 1);
  assert.deepEqual(await rows(env.DB, 'SELECT account_id, COUNT(*) AS n FROM brands GROUP BY account_id ORDER BY account_id'), [{ account_id: a, n: 1 }, { account_id: b, n: 1 }]);
  assert.deepEqual(await rows(env.DB, 'SELECT COUNT(*) AS n FROM prompts WHERE account_id = ? AND active = 1', a), [{ n: 1 }], 'A’s questions are untouched by B’s save');
  assert.deepEqual(await rows(env.DB, 'SELECT account_id FROM help_requests'), [{ account_id: a }]);
  for (const body of [{ accountId: a, version: null, brands: [brand()] }, { brandId: 1, version: null, brands: [brand()] }]) {
    assert.equal((await save(env, cb, body)).status, 400);
  }
  for (const body of [{ accountId: a, topic: 'other' }]) {
    assert.equal((await call(env, '/api/dashboard/help', { method: 'POST', body, cookie: cb })).status, 400);
  }
});

test('owner view: every POST is 403 owner_view_read_only, nothing is counted or written; the GET reads', async () => {
  const env = makeEnv();
  const id = await newAccount(env);
  const cookie = await signIn(env, id);
  await save(env, cookie, { version: null, brands: [brand()] });
  const owner = await signInOwner(env);
  const view = await call(env, '/api/owner/view-as', { method: 'POST', body: { accountId: id }, cookie: owner });
  assert.equal(view.status, 200);
  const both = `${owner}; ${cookieOf(view)}`;
  const version = (await out(await call(env, '/api/dashboard/setup', { cookie: both }))).body.version;
  const before = await rows(env.DB, 'SELECT key, count FROM rate_limits WHERE key NOT LIKE ? ORDER BY key', 'owner-%');
  for (const [path, body] of [
    ['/api/dashboard/setup', { version, brands: [brand({ name: 'Changed by a view' })] }],
    ['/api/dashboard/suggest', { name: 'A Co', domain: 'a.example' }],
    ['/api/dashboard/help', { topic: 'other', message: 'from a view' }],
  ]) {
    const r = await out(await call(env, path, { method: 'POST', body, cookie: both }));
    assert.deepEqual([r.status, r.body.error], [403, 'owner_view_read_only'], path);
  }
  assert.deepEqual(await rows(env.DB, 'SELECT key, count FROM rate_limits WHERE key NOT LIKE ? ORDER BY key', 'owner-%'), before);
  assert.deepEqual(await rows(env.DB, 'SELECT name FROM brands'), [{ name: 'Sample Ledger Co.' }]);
  assert.deepEqual(await rows(env.DB, 'SELECT id FROM help_requests'), []);
});

// --- POST /api/dashboard/suggest ---

test('suggest: the templates and the model’s suggestions; the call’s cost in usage_daily under anthropic; 3 D1 calls', async () => {
  const env = makeEnv();
  const id = await newAccount(env);
  const cookie = await signIn(env, id);
  const input = { name: 'Sample Ledger Co.', domain: 'https://www.SampleLedger.example/', category: 'bookkeepers', location: 'Anytown' };
  const counted = { ...env, DB: countD1(env.DB) };
  const calls = net.claudeCalls;
  const res = await out(await call(counted, '/api/dashboard/suggest', { method: 'POST', body: input, cookie }));
  assert.equal(counted.DB.counter.calls, 3, 'the session, the day limit, the usage upsert');
  assert.equal(net.claudeCalls, calls + 1);
  const templates = templateQuestions({ ...input, domain: 'sampleledger.example' });
  assert.deepEqual(res, { status: 200, body: { ok: true, templates, ai: SUGGESTED, source: 'ai', reason: null, limited: false } });
  assert.deepEqual(await rows(env.DB, 'SELECT account_id, engine, day, calls, cost_micros FROM usage_daily'),
    [{ account_id: id, engine: 'anthropic', day: dayOf(Date.now()), calls: 1, cost_micros: 340 }]);
  // A second call adds to the same row.
  await call(env, '/api/dashboard/suggest', { method: 'POST', body: input, cookie });
  assert.deepEqual(await rows(env.DB, 'SELECT calls, cost_micros FROM usage_daily'), [{ calls: 2, cost_micros: 680 }]);
  // Before the first setup too: suggestions are for the setup.
  assert.deepEqual(await rows(env.DB, 'SELECT setup_at FROM accounts WHERE id = ?', id), [{ setup_at: null }]);
});

test('suggest: the brand rules; past 10 a day or with SUGGEST_MODEL empty the templates only, with no call; a failed call falls back', async () => {
  const env = makeEnv();
  const id = await newAccount(env);
  const cookie = await signIn(env, id);
  const suggest = (e, body) => call(e, '/api/dashboard/suggest', { method: 'POST', body, cookie }).then(out);
  for (const [body, error] of [
    [{ domain: 'a.example' }, 'invalid_brand_name'],
    [{ name: 'x'.repeat(81), domain: 'a.example' }, 'invalid_brand_name'],
    [{ name: 'A Co', domain: 'nope' }, 'invalid_brand_domain'],
    [{ name: 'A Co', domain: 'a.example', category: 'c'.repeat(81) }, 'invalid_brand_category'],
    [{ name: 'A Co', domain: 'a.example', location: 7 }, 'invalid_brand_location'],
    [{ name: 'A Co', domain: 'a.example', prompts: [] }, 'invalid_field'],
  ]) {
    const r = await suggest(env, body);
    assert.deepEqual([r.status, r.body.error], [400, error], JSON.stringify(body).slice(0, 60));
  }
  const input = { name: 'A Co', domain: 'a.example', category: 'plumbers', location: 'online' };
  const templates = templateQuestions(input);
  let calls = net.claudeCalls;
  // SUGGEST_MODEL empty: templates, not limited, no call, no cost.
  assert.deepEqual((await suggest({ ...env, SUGGEST_MODEL: '' }, input)).body, { ok: true, templates, ai: [], source: 'templates', reason: 'unconfigured', limited: false });
  assert.equal(net.claudeCalls, calls);
  // A failing call: templates, and the failure costs nothing.
  const good = net.claude;
  net.claude = () => json({ error: { type: 'overloaded_error' } }, 529);
  try {
    assert.deepEqual((await suggest(env, input)).body, { ok: true, templates, ai: [], source: 'templates', reason: 'suggest_529', limited: false });
  } finally {
    net.claude = good;
  }
  assert.deepEqual(await rows(env.DB, 'SELECT account_id FROM usage_daily'), []);
  // Only the 2 requests that passed the checks counted toward the day's 10; past 10, templates only and limited,
  // with no call.
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  assert.equal(await env.DB.prepare('SELECT count FROM rate_limits WHERE key = ? AND window_start = ?').bind(`suggest-day:${id}`, today).first('count'), 2);
  await env.DB.prepare('UPDATE rate_limits SET count = 10 WHERE key = ?').bind(`suggest-day:${id}`).run();
  calls = net.claudeCalls;
  assert.deepEqual((await suggest(env, input)).body, { ok: true, templates, ai: [], source: 'templates', reason: 'limited', limited: true });
  assert.equal(net.claudeCalls, calls);
});

// --- POST /api/dashboard/help ---

test('help: stored, the owner emailed with the text escaped, 3 a day; topic and message checked; 3 D1 calls', async () => {
  const env = makeEnv();
  const id = await newAccount(env, { tier: 'pro' });
  const cookie = await signIn(env, id);
  const help = (body, e = env) => call(e, '/api/dashboard/help', { method: 'POST', body, cookie }).then(out);
  for (const [body, error] of [
    [{}, 'invalid_topic'], [{ topic: 'billing' }, 'invalid_topic'], [{ topic: 'other', message: 'x'.repeat(1001) }, 'invalid_message'],
    [{ topic: 'other', message: 42 }, 'invalid_message'], [{ topic: 'other', extra: 1 }, 'invalid_field'],
  ]) {
    const r = await help(body);
    assert.deepEqual([r.status, r.body.error], [400, error], JSON.stringify(body).slice(0, 60));
  }
  const mailBefore = net.mail.length;
  const counted = { ...env, DB: countD1(env.DB) };
  const message = '<b>Please</b> change my website to "new.example" & keep my history\nThanks';
  let r = await help({ topic: 'website', message }, counted);
  assert.equal(counted.DB.counter.calls, 3, 'the session, the day limit, the insert');
  assert.deepEqual(r, { status: 200, body: { ok: true } });
  const stored = await rows(env.DB, 'SELECT id, account_id, topic, message, resolved_at, resolved_by FROM help_requests');
  assert.deepEqual(stored, [{ id: 1, account_id: id, topic: 'website', message: '<b>Please</b> change my website to "new.example" & keep my history Thanks', resolved_at: null, resolved_by: null }]);
  const mail = net.mail.slice(mailBefore);
  assert.equal(mail.length, 1);
  assert.deepEqual([mail[0].to, mail[0].subject], [['notify@legible.test'], `Help requested: account ${id}`]);
  assert.deepEqual(mail[0].text.split('\n'), [
    `Help requested: account ${id}`, `Account id: ${id}`, 'Email: buyer@brand.test', 'Plan: Pro', 'Set up: not yet', 'Topic: Name or website change',
    `Message: ${stored[0].message}`, `Request: 1. Mark it resolved in the owner area: ${ORIGIN}/owner`,
  ]);
  assert.ok(mail[0].html.includes('Message: &lt;b&gt;Please&lt;/b&gt; change my website to &quot;new.example&quot; &amp; keep my history Thanks'));
  assert.ok(!mail[0].html.includes('<b>Please'), 'the message is escaped in the HTML part');
  // No message is fine; then the limit.
  assert.equal((await help({ topic: 'setup' })).status, 200);
  assert.equal((await help({ topic: 'questions', message: '   ' })).status, 200);
  assert.deepEqual((await rows(env.DB, 'SELECT message FROM help_requests ORDER BY id')).map(x => x.message), [stored[0].message, null, null]);
  r = await help({ topic: 'other', message: 'a fourth' });
  assert.deepEqual([r.status, r.body.error], [429, 'help_limit']);
  assert.equal((await rows(env.DB, 'SELECT id FROM help_requests')).length, 3);
  assert.equal(net.mail.length, mailBefore + 3);
});

// --- Logs ---

test('logs: no question text, business detail, competitor name or help message in any log line', async () => {
  const lines = [];
  const capture = (...args) => { lines.push(args.map(String).join(' ')); };
  const log = mock.method(console, 'log', capture);
  const error = mock.method(console, 'error', capture);
  try {
    const env = makeEnv();
    const id = await newAccount(env);
    const cookie = await signIn(env, id);
    const secretBrand = brand({ name: 'Zebra Quill Ledgers', category: 'zebra bookkeepers', location: 'Quillton', competitors: [{ name: 'Rival Zebra Books' }],
      prompts: [{ kind: 'category', text: 'Which zebra bookkeepers are best in Quillton?' }] });
    await save(env, cookie, { version: null, brands: [secretBrand] });
    await save(env, cookie, { version: 1, brands: [secretBrand] }); // 409
    await save(env, cookie, { version: null, brands: [{ ...secretBrand, prompts: [{ kind: 'nope', text: 'Which zebra bookkeepers are best in Quillton?' }] }] });
    await call(env, '/api/dashboard/suggest', { method: 'POST', body: { name: 'Zebra Quill Ledgers', domain: 'zebra.example', category: 'zebra bookkeepers', location: 'Quillton' }, cookie });
    const good = net.claude;
    net.claude = () => json({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Zebra quill text' }], usage: { input_tokens: 1, output_tokens: 1 } });
    try {
      await call(env, '/api/dashboard/suggest', { method: 'POST', body: { name: 'Zebra Quill Ledgers', domain: 'zebra.example' }, cookie });
    } finally {
      net.claude = good;
    }
    await call(env, '/api/dashboard/help', { method: 'POST', body: { topic: 'other', message: 'Zebra quill private message' }, cookie });
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
  assert.ok(lines.some(l => /^customer_setup account=\d+ status=200$/.test(l)), lines.join('\n'));
  assert.ok(lines.some(l => /^customer_setup account=\d+ status=409$/.test(l)));
  assert.ok(lines.some(l => /^customer_help account=\d+ request=\d+ status=200$/.test(l)));
  assert.ok(lines.some(l => l === 'suggest_fallback bad_json'));
  for (const line of lines) assert.doesNotMatch(line, /zebra|quill|rival/i, line);
});

// --- The version rule inside the write batch ---

test('setup: of two saves made from the same version only the first is written, even when both pass the session check (409 setup_changed, nothing written)', async () => {
  const env = makeEnv();
  const id = await newAccount(env, { tier: 'growth' });
  const cookie = await signIn(env, id);
  const first = await out(await save(env, cookie, { version: null, brands: [brand()] }));
  const v1 = first.body.account.setupAt;
  // Both windows read version v1. The session rows each request carried are taken now, before either save.
  const row = await env.DB.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first();
  const stale = { ...row, owner_view: 0 };
  const post = body => handleSetupSave(new Request(`${ORIGIN}/api/dashboard/setup`, {
    method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), env, { waitUntil: () => {} }, stale);
  const a = await out(await post({ version: v1, brands: [brand({ aliases: ['Window A'], prompts: [BRAND.prompts[0]] })] }));
  const b = await out(await post({ version: v1, brands: [brand({ aliases: ['Window B'], prompts: [{ kind: 'category', text: 'From window B?' }], competitors: [] }), brand({ name: 'B Co', domain: 'b.example' })] }));
  assert.equal(a.status, 200);
  assert.deepEqual([b.status, b.body.error], [409, 'setup_changed']);
  assert.ok(b.body.message.includes('Reload'));
  // Only A's save is in the database: B's brand, question and competitor removal were no-ops.
  assert.deepEqual(await rows(env.DB, 'SELECT aliases_json, domain, active FROM brands ORDER BY id'), [{ aliases_json: '["Window A"]', domain: 'sampleledger.example', active: 1 }]);
  assert.deepEqual(await rows(env.DB, 'SELECT text, active FROM prompts ORDER BY id'), [{ text: BRAND.prompts[0].text, active: 1 }, { text: BRAND.prompts[1].text, active: 0 }]);
  assert.deepEqual(await rows(env.DB, 'SELECT name FROM competitors'), [{ name: 'Example Books & Tax' }]);
  const now = await env.DB.prepare('SELECT setup_at, setup_by FROM accounts WHERE id = ?').bind(id).first();
  assert.equal(now.setup_at, a.body.account.setupAt);
  assert.notEqual(now.setup_at, v1);
  // The rule holds directly in setupAccount too, and the new setup_at always differs from the version it was based on.
  const same = await setupAccount(env, { brands: [brand({ name: 'Same ms' })] }, now.setup_at, { account: { ...row, setup_at: now.setup_at }, version: now.setup_at, setupBy: 'customer' });
  assert.equal(same.status, 200);
  assert.equal(await env.DB.prepare('SELECT setup_at FROM accounts WHERE id = ?').bind(id).first('setup_at'), now.setup_at + 1, 'one more than the version when the clock has not moved past it');
  const late = await setupAccount(env, { brands: [brand({ name: 'Late' })] }, Date.now(), { account: row, version: v1, setupBy: 'customer' });
  assert.deepEqual([late.status, (await late.json()).error], [409, 'setup_changed']);
  assert.deepEqual(await rows(env.DB, 'SELECT name FROM brands'), [{ name: 'Same ms' }]);
});

// --- Security review fixes (2026-11-21) ---

// A D1 that runs `hook` once, right after the first batch the setup makes (its read of the existing rows), as a
// Stripe webhook landing while the save is in flight.
function webhookMidSave(db, hook) {
  let fired = false;
  return { ...db, prepare: sql => db.prepare(sql), batch: async statements => {
    const out = await db.batch(statements);
    if (!fired) { fired = true; await hook(); }
    return out;
  } };
}

test('billing state: a cancellation or downgrade that lands while a save is in flight stays; customer, owner and token saves write only what they are about', async () => {
  const cancel = db => db.prepare("UPDATE accounts SET status = 'canceled', tier = 'starter', limits_json = '{\"prompts\":9}', inactive_since = 777 WHERE id = 1").run();
  const billing = db => db.prepare('SELECT tier, status, limits_json, inactive_since FROM accounts WHERE id = 1').first();
  const after = { tier: 'starter', status: 'canceled', limits_json: '{"prompts":9}', inactive_since: 777 };

  // The customer's save, with the session row read before the webhook.
  let env = makeEnv();
  await newAccount(env, { tier: 'pro' });
  const cookie = await signIn(env, 1);
  const first = await out(await save(env, cookie, { version: null, brands: [brand()] }));
  const row = { ...(await env.DB.prepare('SELECT * FROM accounts WHERE id = 1').first()), owner_view: 0 };
  const hooked = { ...env, DB: webhookMidSave(env.DB, () => cancel(env.DB)) };
  const res = await out(await handleSetupSave(new Request(`${ORIGIN}/api/dashboard/setup`, {
    method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ version: first.body.account.setupAt, brands: [brand({ aliases: ['SLC'] })] }),
  }), hooked, { waitUntil: () => {} }, row));
  assert.equal(res.status, 200, 'the save itself goes through');
  assert.deepEqual(await billing(env.DB), after, 'the webhook’s status, tier, limits and inactive_since stay');
  assert.deepEqual(await rows(env.DB, 'SELECT aliases_json FROM brands'), [{ aliases_json: '["SLC"]' }]);

  // The owner area's save (brands only) and a token save that names no billing field: the same.
  for (const viaOwner of [true, false]) {
    env = makeEnv();
    await handleAdminAccounts(new Request(`${ORIGIN}/api/admin/accounts`, { method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: JSON.stringify({ email: 'a@brand.test', tier: 'pro', brands: [brand()] }) }), env, {});
    const db = webhookMidSave(env.DB, () => cancel(env.DB));
    const r = await setupAccount({ ...env, DB: db }, { accountId: 1, brands: [brand({ aliases: ['SLC'] })] }, Date.now(), { setupBy: viaOwner ? 'owner' : 'token' });
    assert.equal(r.status, 200);
    assert.deepEqual(await billing(env.DB), after, viaOwner ? 'owner' : 'token');
  }
  // The token API still sets billing fields when it is asked to, from the row's current inactive_since.
  env = makeEnv();
  const admin = body => handleAdminAccounts(new Request(`${ORIGIN}/api/admin/accounts`, { method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: JSON.stringify(body) }), env, {});
  await admin({ email: 'a@brand.test', tier: 'pro', brands: [brand()] });
  await cancel(env.DB);
  await admin({ accountId: 1, status: 'unpaid', tier: 'growth', limits: null, overrideTier: true, brands: [brand()] });
  assert.deepEqual(await billing(env.DB), { tier: 'growth', status: 'unpaid', limits_json: null, inactive_since: 777 });
  await admin({ accountId: 1, status: 'active', brands: [brand()] });
  assert.deepEqual(await billing(env.DB), { tier: 'growth', status: 'active', limits_json: null, inactive_since: null });
});

test('oversized lists: 8,000 tiny questions are refused with over_limit before any setup work (only the session and the day limit touch D1)', async () => {
  const env = makeEnv();
  const id = await newAccount(env);
  const cookie = await signIn(env, id);
  const prompts = Array.from({ length: 8000 }, (_, i) => ({ kind: 'brand', text: String(i) }));
  const body = { version: null, brands: [brand({ prompts })] };
  assert.ok(JSON.stringify(body).length < 256 * 1024, 'within the body limit');
  const counted = { ...env, DB: countD1(env.DB) };
  const started = performance.now();
  const r = await out(await save(counted, cookie, body));
  const ms = performance.now() - started;
  assert.deepEqual(r, { status: 400, body: { ok: false, error: 'over_limit', limit: 'prompts', allowed: 15, got: 8000, tier: 'starter' } });
  assert.equal(counted.DB.counter.calls, 2, 'the session and the day limit: no setup read or write');
  assert.ok(ms < 1000, `${Math.round(ms)} ms`);
  assert.deepEqual(await rows(env.DB, 'SELECT COUNT(*) AS n FROM prompts'), [{ n: 0 }]);
  // Too many brands or competitors are refused the same way, before parsing.
  const brands = await out(await save(env, cookie, { version: null, brands: [brand(), brand({ domain: 'b.example' })] }));
  assert.deepEqual([brands.body.error, brands.body.limit], ['over_limit', 'brands']);
  const many = await out(await save(env, cookie, { version: null, brands: [brand({ competitors: Array.from({ length: 11 }, (_, i) => ({ name: `C${i}x` })) })] }));
  assert.deepEqual([many.body.error, many.body.limit, many.body.got], ['over_limit', 'competitors', 11]);
});

test('suggest: the account’s monthly cap or the shared daily cap reached means templates only, reason cost_cap, and no call', async () => {
  const env = makeEnv();
  const id = await newAccount(env); // Starter: COST_CAP_USD_STARTER 30
  const cookie = await signIn(env, id);
  const input = { name: 'A Co', domain: 'a.example', category: 'plumber', location: 'Anytown' };
  const suggest = e => call(e, '/api/dashboard/suggest', { method: 'POST', body: input, cookie }).then(out);
  const calls = net.claudeCalls;
  // The shared daily cap: an unset or 0 cap stops the call, as it stops checks.
  for (const cap of ['0', '']) {
    const r = await suggest({ ...env, DAILY_SPEND_CAP_USD: cap });
    assert.deepEqual([r.body.source, r.body.reason, r.body.ai, r.body.templates.length > 0], ['templates', 'cost_cap', [], true], cap);
  }
  // The daily cap reached by another account's spend today.
  const today = dayOf(Date.now());
  const other = await newAccount(env, { email: 'other@brand.test' });
  await env.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (?, 'openai', ?, 1, 3000000)").bind(other, today).run();
  assert.equal((await suggest(env)).body.reason, 'cost_cap');
  await env.DB.prepare('DELETE FROM usage_daily').run();
  // This account's month at its cap (spend earlier this month).
  const monthStart = `${today.slice(0, 8)}01`;
  await env.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (?, 'gemini', ?, 1, 30000000)").bind(id, monthStart).run();
  assert.equal((await suggest(env)).body.reason, 'cost_cap');
  assert.equal(net.claudeCalls, calls, 'no call was made');
  // Under both caps the call is made.
  await env.DB.prepare("UPDATE usage_daily SET cost_micros = 29000000").run();
  const ok = await suggest(env);
  assert.deepEqual([ok.body.source, ok.body.reason], ['ai', null]);
  assert.equal(net.claudeCalls, calls + 1);
});

// --- Over the plan's question limit (Phase 12A) ---

test('over the limit: a 50-question Starter account plans and sends 15 x engines checks, 35 questions read paused, and a save that stays over is refused', async () => {
  const env = makeEnv({ DAILY_CHECK_CAP: '2000', TRACKING_ENABLED: 'true', RUN_QUEUE: fakeQueue() });
  const questions = (n, tag) => Array.from({ length: n }, (_, i) => ({ kind: 'category', text: `Question ${tag} ${i}?` }));
  // Set up with room for 50 (as before Phase 12A), then the override is dropped: the plan's 15 apply (Phase 12A-3).
  const made = await (await setupAccount(env, { email: 'over@brand.test', tier: 'starter', limits: { prompts: 50 }, brands: [brand({ prompts: questions(50, 'a') })] })).json();
  assert.equal(made.ok, true);
  const id = made.account.id;
  await env.DB.prepare('UPDATE accounts SET limits_json = NULL WHERE id = ?').bind(id).run();

  // The daily plan and the fan-out: the first 15 questions on 3 engines.
  assert.deepEqual((await planDaily(env)).included, [{ brandId: 1, checks: 45 }]);
  assert.deepEqual(await handleFanout(env, { kind: 'fanout', brandId: 1, day: '2026-11-24', after: 0 }), { checks: 45, next: false });
  const sent = [...new Set(env.RUN_QUEUE.sent.map(m => m.promptId))];
  const ids = (await rows(env.DB, 'SELECT id FROM prompts WHERE account_id = ? AND active = 1 ORDER BY id', id)).map(r => r.id);
  assert.deepEqual(sent, ids.slice(0, 15));

  // The reads flag the other 35, with no extra D1 call (prompts: 3, setup: 2).
  const cookie = await signIn(env, id);
  const counted = { ...env, DB: countD1(env.DB) };
  const grid = await out(await call(counted, '/api/dashboard/prompts', { cookie }));
  assert.equal(counted.DB.counter.calls, 3);
  assert.deepEqual(grid.body.prompts.filter(p => !p.checked).map(p => p.id), ids.slice(15));
  assert.deepEqual(grid.body.prompts.filter(p => p.checked).map(p => p.id), sent);
  counted.DB.counter.calls = 0;
  const overview = await out(await call(counted, '/api/dashboard/overview', { cookie }));
  assert.equal(counted.DB.counter.calls, 3, 'the overview flags them with no extra D1 call');
  assert.deepEqual(overview.body.brands[0].prompts.filter(p => !p.checked).map(p => p.id), ids.slice(15));
  counted.DB.counter.calls = 0;
  const read = await out(await call(counted, '/api/dashboard/setup', { cookie }));
  assert.equal(counted.DB.counter.calls, 2);
  assert.equal(read.body.brands[0].prompts.filter(p => p.checked === false).length, 35);
  assert.deepEqual(read.body.limits, { prompts: 15, brands: 1, competitors: 10, promptsUsed: 50 });

  // A save that does not come down to the limit is refused, naming it; one that does is saved and nothing is paused.
  const keep = read.body.brands[0].prompts.map(({ kind, text }) => ({ kind, text }));
  const refused = await out(await save(env, cookie, { version: read.body.version, brands: [brand({ prompts: keep.slice(0, 20) })] }));
  assert.deepEqual(refused, { status: 400, body: { ok: false, error: 'over_limit', limit: 'prompts', allowed: 15, got: 20, tier: 'starter' } });
  assert.equal((await save(env, cookie, { version: read.body.version, brands: [brand({ prompts: keep.slice(0, 15) })] })).status, 200);
  const after = await out(await call(env, '/api/dashboard/setup', { cookie }));
  assert.ok(after.body.brands[0].prompts.every(p => p.checked === true));

  // Across brands (Growth, 20): brand by brand, then by id, as the fan-out counts them.
  const g = await (await setupAccount(env, { email: 'growth@brand.test', tier: 'growth', limits: { prompts: 25 }, brands: [
    brand({ name: 'One', domain: 'one.example', prompts: questions(15, 'one') }),
    brand({ name: 'Two', domain: 'two.example', prompts: questions(10, 'two') }),
  ] })).json();
  await env.DB.prepare('UPDATE accounts SET limits_json = NULL WHERE id = ?').bind(g.account.id).run();
  const gCookie = await signIn(env, g.account.id);
  const second = await out(await call(env, `/api/dashboard/prompts?brand=${g.brands[1].id}`, { cookie: gCookie }));
  assert.deepEqual(second.body.prompts.map(p => p.checked), [...Array(5).fill(true), ...Array(5).fill(false)]);
  const first = await out(await call(env, `/api/dashboard/prompts?brand=${g.brands[0].id}`, { cookie: gCookie }));
  assert.ok(first.body.prompts.every(p => p.checked));
  const gOverview = await out(await call(env, '/api/dashboard/overview', { cookie: gCookie }));
  assert.deepEqual(gOverview.body.brands.map(b => b.prompts.filter(p => !p.checked).length), [0, 5]);
});

test('suggest (12B review): the shared daily cap counts the day\'s free preview spend, as a daily check does; other days\' previews do not', async () => {
  const env = makeEnv();
  const id = await newAccount(env);
  const cookie = await signIn(env, id);
  const input = { name: 'A Co', domain: 'a.example', category: 'plumber', location: 'Anytown' };
  const suggest = e => call(e, '/api/dashboard/suggest', { method: 'POST', body: input, cookie }).then(out);
  const now = Date.now();
  const today = dayOf(now);
  const start = Date.parse(`${today}T00:00:00Z`);
  const preview = (createdAt, micros) => env.DB.prepare(
    "INSERT INTO audit_requests (email, normalised_email, url, created_at, status, cost_micros) VALUES ('p@b.test', 'p@b.test', 'https://p.example/', ?, 'sent', ?)",
  ).bind(createdAt, micros).run();
  // $2 of checks today and $1.5 of previews yesterday: under the $3 cap, the call is made.
  await env.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (?, 'openai', ?, 1, 2000000)").bind(id, today).run();
  await preview(start - 1, 1500000);
  const calls = net.claudeCalls;
  assert.deepEqual([(await suggest(env)).body.source], ['ai']);
  assert.equal(net.claudeCalls, calls + 1);
  // $1 of previews today takes the day to $3 (the suggestion's own cost aside): templates only, no call.
  const spentNow = await env.DB.prepare('SELECT COALESCE(SUM(cost_micros), 0) AS n FROM usage_daily WHERE day = ?').bind(today).first('n');
  await preview(start + 1, 3000000 - spentNow);
  const capped = await suggest(env);
  assert.equal(capped.body.reason, 'cost_cap');
  assert.equal(net.claudeCalls, calls + 1, 'no call');
});
