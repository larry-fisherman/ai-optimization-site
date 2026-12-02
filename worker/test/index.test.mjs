import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { originAllowed, cleanup, routes } from '../index.js';

const req = (path, init = {}) => new Request('https://site.test' + path, init);

test('unknown /api path returns no-store JSON 404', async () => {
  const res = await worker.fetch(req('/api/nope'), {}, {});
  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(await res.json(), { error: 'not_found' });
});

test('origin check', () => {
  assert.equal(originAllowed(req('/api/x', { method: 'POST' })), false);
  assert.equal(originAllowed(req('/api/x', { method: 'POST', headers: { Origin: 'https://evil.test' } })), false);
  assert.equal(originAllowed(req('/api/x', { method: 'POST', headers: { Origin: 'https://site.test' } })), true);
});

test('method handling and origin enforcement on routes', async () => {
  routes['/api/t'] = { methods: ['POST'], handler: async () => new Response('ok') };
  assert.equal((await worker.fetch(req('/api/t'), {}, {})).status, 405);
  assert.equal((await worker.fetch(req('/api/t', { method: 'POST' }), {}, {})).status, 403);
  const ok = await worker.fetch(req('/api/t', { method: 'POST', headers: { Origin: 'https://site.test' } }), {}, {});
  assert.equal(ok.status, 200);
  routes['/api/h'] = { methods: ['POST'], skipOrigin: true, handler: async () => new Response('ok') };
  assert.equal((await worker.fetch(req('/api/h', { method: 'POST' }), {}, {})).status, 200);
  delete routes['/api/t'];
  delete routes['/api/h'];
});

test('scheduled cleanup deletes old audit rows, marks stale preview rows stale, and prunes rate limits', async () => {
  const calls = [];
  const stmt = (sql, a) => ({ sql, a, run: async () => calls.push([[sql, a]]) });
  const env = { DB: { prepare: sql => ({ bind: (...a) => stmt(sql, a) }), batch: async list => { calls.push(list.map(x => [x.sql, x.a])); return []; } } };
  const now = Date.UTC(2027, 0, 1);
  await cleanup(env, now);
  assert.equal(calls.length, 2, 'two D1 calls');
  assert.match(calls[0][0][0], /DELETE FROM audit_requests/);
  assert.ok(calls[0][0][1][0] < now - 360 * 86400000);
  // Phase 12A-2: processing over an hour, pending over a day, become stale (they still count toward the limits).
  assert.match(calls[0][1][0], /UPDATE audit_requests SET status = 'stale'/);
  assert.deepEqual(calls[0][1][1], [now - 3600000, now - 86400000]);
  assert.match(calls[1][0][0], /DELETE FROM rate_limits/);
});

test('the entry file exports only functions and handler objects (the Workers runtime refuses anything else)', async () => {
  const mod = await import('../index.js');
  for (const [name, value] of Object.entries(mod)) {
    assert.ok(typeof value === 'function' || (value && typeof value === 'object'), `export ${name} is a ${typeof value}`);
  }
});

test('the self-serve routes (Phase 11A): customer-only, Origin-checked, with their methods; the owner’s new routes', async () => {
  assert.deepEqual(routes['/api/dashboard/setup'].methods, ['GET', 'POST']);
  assert.deepEqual(routes['/api/dashboard/suggest'].methods, ['POST']);
  assert.deepEqual(routes['/api/dashboard/help'].methods, ['POST']);
  for (const path of ['/api/dashboard/setup', '/api/dashboard/suggest', '/api/dashboard/help']) {
    assert.equal(routes[path].auth, true, path);
    assert.ok(!routes[path].owner && !routes[path].skipOrigin, path);
    assert.equal((await worker.fetch(req(path, { method: 'PUT' }), {}, {})).status, 405, path);
    assert.equal((await worker.fetch(req(path, { method: 'POST' }), {}, {})).status, 403, `${path} without Origin`);
    // Signed out (here, sign-in not configured at all): the router answers before the handler.
    assert.equal((await worker.fetch(req(path, { method: 'POST', headers: { Origin: 'https://site.test' } }), {}, {})).status, 503, path);
  }
  // The owner area's help requests and "Change website": owner-only, Origin-checked.
  for (const path of ['/api/owner/help', '/api/owner/help/resolve', '/api/owner/brand/domain', '/api/owner/brand/name']) {
    assert.ok(routes[path] && routes[path].owner && !routes[path].auth && !routes[path].skipOrigin, path);
  }
  assert.deepEqual(routes['/api/owner/help'].methods, ['GET']);
  assert.deepEqual(routes['/api/owner/help/resolve'].methods, ['POST']);
  assert.deepEqual(routes['/api/owner/brand/domain'].methods, ['POST']);
  assert.deepEqual(routes['/api/owner/brand/name'].methods, ['POST']);
});

test('cleanup (12B): a processing row goes stale an hour after its last claim (claimed_at), or after the request when it has none', async () => {
  const { createD1 } = await import('./_d1.mjs');
  const db = createD1();
  const now = Date.UTC(2026, 10, 25, 3, 0, 0);
  const HOUR = 3600000;
  const add = (id, status, created_at, claimed_at) => db.prepare(
    "INSERT INTO audit_requests (id, email, normalised_email, url, created_at, status, claimed_at) VALUES (?, 'a@b.test', 'a@b.test', 'https://a.example/', ?, ?, ?)",
  ).bind(id, created_at, status, claimed_at).run();
  await add(1, 'processing', now - 3 * HOUR, now - 2 * HOUR); // claimed two hours ago: stale
  await add(2, 'processing', now - 3 * HOUR, now - 30 * 60000); // reclaimed half an hour ago: still processing
  await add(3, 'processing', now - 2 * HOUR, null); // claimed before migration 0012: measured from the request
  await add(4, 'processing', now - 30 * 60000, null);
  await add(5, 'pending', now - 25 * HOUR, null);
  await add(6, 'sent', now - 3 * HOUR, now - 3 * HOUR);
  await cleanup({ DB: db }, now);
  const statuses = (await db.prepare('SELECT id, status FROM audit_requests ORDER BY id').all()).results.map(r => r.status);
  assert.deepEqual(statuses, ['stale', 'processing', 'stale', 'processing', 'stale', 'sent']);
});

test('the sources route (12E): a customer-only GET, not Origin-exempt; signed out, the router answers before the handler', async () => {
  const r = routes['/api/dashboard/sources'];
  assert.ok(r, 'registered');
  assert.deepEqual(r.methods, ['GET']);
  assert.equal(r.auth, true);
  assert.ok(!r.owner && !r.skipOrigin);
  assert.equal((await worker.fetch(req('/api/dashboard/sources', { method: 'POST', headers: { Origin: 'https://site.test' } }), {}, {})).status, 405);
  assert.equal((await worker.fetch(req('/api/dashboard/sources'), {}, {})).status, 503, 'sign-in not configured');
});

test('the crawlers route (12G): a customer-only GET, not Origin-exempt; signed out, the router answers before the handler', async () => {
  const r = routes['/api/dashboard/crawlers'];
  assert.ok(r, 'registered');
  assert.deepEqual(r.methods, ['GET']);
  assert.equal(r.auth, true);
  assert.ok(!r.owner && !r.skipOrigin);
  assert.equal((await worker.fetch(req('/api/dashboard/crawlers', { method: 'POST', headers: { Origin: 'https://site.test' } }), {}, {})).status, 405);
  assert.equal((await worker.fetch(req('/api/dashboard/crawlers'), {}, {})).status, 503, 'sign-in not configured');
});
