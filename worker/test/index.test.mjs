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

test('scheduled cleanup deletes old audit rows and prunes rate limits', async () => {
  const calls = [];
  const env = { DB: { prepare: (sql) => ({ bind: (...a) => ({ run: async () => calls.push([sql, a]) }) }) } };
  const now = Date.UTC(2027, 0, 1);
  await cleanup(env, now);
  assert.equal(calls.length, 2);
  assert.match(calls[0][0], /DELETE FROM audit_requests/);
  assert.ok(calls[0][1][0] < now - 360 * 86400000);
  assert.match(calls[1][0], /DELETE FROM rate_limits/);
});

test('the entry file exports only functions and handler objects (the Workers runtime refuses anything else)', async () => {
  const mod = await import('../index.js');
  for (const [name, value] of Object.entries(mod)) {
    assert.ok(typeof value === 'function' || (value && typeof value === 'object'), `export ${name} is a ${typeof value}`);
  }
});
