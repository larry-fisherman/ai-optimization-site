// "Why them, not me?" (worker/lib/sources.js, Phase 12E) through the real router: cited sources only (cited_json),
// grouped by name and domain, the attribution counts, gaps, the own site, answers without cited sources left out,
// account scoping, the window clamp and the D1 call budget. In-memory SQLite with the real migrations; fake secrets only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './_d1.mjs';
import { countD1 } from './_queue.mjs';
import worker from '../index.js';
import { createLoginToken, handleAuthVerify } from '../lib/auth.js';
import { domainKey, sourcesFrom } from '../lib/sources.js';

const SITE = 'https://site.test';
const ENV = {
  ENGINES_STARTER: 'anthropic,openai,gemini',
  ENGINES_GROWTH: 'anthropic,openai,perplexity,gemini',
  SESSION_SECRET: 'fake-session-secret', SESSION_TTL_DAYS: '30',
};
const one = (db, sql, ...args) => db.prepare(sql).bind(...args).first();
const run = (db, sql, ...args) => db.prepare(sql).bind(...args).run();
const src = (url, title = 'A page') => ({ url, domain: new URL(url).hostname.replace(/^www\./, ''), title });

async function addAccount(db, email, tier = 'starter') {
  return (await one(db, "INSERT INTO accounts (email, normalised_email, tier, status, setup_at, created_at, updated_at) VALUES (?, ?, ?, 'active', 1, 1, 1) RETURNING id", email, email, tier)).id;
}
async function addBrand(db, accountId, name, domain) {
  return (await one(db, "INSERT INTO brands (account_id, name, domain, aliases_json, active, created_at) VALUES (?, ?, ?, '[]', 1, 1) RETURNING id", accountId, name, domain)).id;
}
async function addPrompt(db, accountId, brandId, kind = 'category') {
  return (await one(db, "INSERT INTO prompts (account_id, brand_id, kind, text, active, created_at) VALUES (?, ?, ?, 'Which firms?', 1, 1) RETURNING id", accountId, brandId, kind)).id;
}
// One check (answer 1) and its answers 2..N. Each answer: { named = 0, cited (array, or null for an answer stored
// before cited_json), returned (citations_json), names: [[name, tracked]], status = 'ok' }. `legacy`: answer 1's
// mentions are stored with run_no NULL, as before Phase 12B.
async function addCheck(db, { account, brand, prompt, engine = 'anthropic', day, mode = 'search', status = 'ok', answers, legacy = false }) {
  const [first, ...rest] = answers;
  const id = (await one(db, `INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, answer, named, mode, citations_json, cited_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'An answer.', ?, ?, ?, ?, 1) RETURNING id`, account, brand, prompt, engine, day, status, first.named ?? 0, mode,
  JSON.stringify(first.returned || first.cited || []), first.cited == null ? null : JSON.stringify(first.cited))).id;
  for (const [name, tracked] of first.names || []) {
    await run(db, 'INSERT INTO mentions (check_id, brand_id, run_date, name, tracked, run_no) VALUES (?, ?, ?, ?, ?, ?)', id, brand, day, name, tracked ? 1 : 0, legacy ? null : 1);
  }
  for (const [i, a] of rest.entries()) {
    await run(db, `INSERT INTO check_runs (check_id, run_no, status, answer, named, citations_json, cited_json, created_at) VALUES (?, ?, ?, 'Another answer.', ?, ?, ?, 1)`,
      id, i + 2, a.status || 'ok', a.named ?? 0, JSON.stringify(a.returned || a.cited || []), a.cited == null ? null : JSON.stringify(a.cited));
    for (const [name, tracked] of a.names || []) {
      await run(db, 'INSERT INTO mentions (check_id, brand_id, run_date, name, tracked, run_no) VALUES (?, ?, ?, ?, ?, ?)', id, brand, day, name, tracked ? 1 : 0, i + 2);
    }
  }
  return id;
}
async function signIn(env, accountId) {
  const now = Date.now();
  const res = await handleAuthVerify(new Request(`${SITE}/api/auth/verify`, {
    method: 'POST', headers: { Origin: SITE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: await createLoginToken(env, accountId, 15, now) }),
  }), env, {}, { now });
  assert.equal(res.status, 200);
  return res.headers.get('Set-Cookie').split(';')[0];
}
async function get(env, path, cookie) {
  const db = countD1(env.DB);
  const res = await worker.fetch(new Request(SITE + path, { headers: cookie ? { Cookie: cookie } : {} }), { ...env, DB: db }, {});
  return { status: res.status, body: await res.json(), calls: db.counter.calls };
}

const YELP = src('https://www.yelp.com/biz/harbour-lane', 'Harbour Lane - Yelp');
const YELP_M = src('https://m.yelp.com/search?q=accountants', 'Accountants - Yelp');
const LIST = src('https://bestof.example/top-10-accountants', 'Top 10 accountants');
const OWN = src('https://blog.sampleledger.example/post', 'Our blog');
const ONLY_FOUND = src('https://found-not-cited.example/x', 'Found, not cited');

async function world() {
  const env = { ...ENV, DB: createD1() };
  const db = env.DB;
  const a = await addAccount(db, 'a@brand.test');
  const brand = await addBrand(db, a, 'Sample Ledger Co.', 'sampleledger.example');
  const p = await addPrompt(db, a, brand);
  const g = { account: a, brand, prompt: p };
  // Day 1, Claude: three answers. 1 names Harbour Lane (cites yelp and the listicle; returned also a source it did not
  // cite); 2 names Harbour Lane and the brand (cites yelp twice, two subdomains, and the brand's blog); 3 names Quayside
  // (cites the listicle).
  await addCheck(db, { ...g, day: '2026-11-20', answers: [
    { cited: [YELP, LIST], returned: [YELP, LIST, ONLY_FOUND], names: [['Harbour Lane Accounts', false]] },
    { named: 1, cited: [YELP, YELP_M, OWN], names: [['Harbour Lane Accounts', false]] },
    { cited: [LIST], names: [['Quayside Tax Help', true]] },
  ] });
  // Day 2, Google AI Overviews is not on this account: never read. ChatGPT, legacy run_no NULL mentions, one answer.
  await addCheck(db, { ...g, engine: 'openai', day: '2026-11-21', legacy: true, answers: [{ cited: [LIST], names: [['Harbour Lane Accounts', false]] }] });
  // A plain row from before the switch, with cited sources: never counted.
  await addCheck(db, { ...g, engine: 'gemini', day: '2026-11-21', mode: 'plain', answers: [{ cited: [YELP], names: [['Harbour Lane Accounts', false]] }] });
  // An answer stored before cited_json existed: left out, counted in `excluded`.
  await addCheck(db, { ...g, engine: 'gemini', day: '2026-11-19', answers: [{ cited: null, returned: [YELP], names: [['Harbour Lane Accounts', false]] }] });
  // A failed check, and a failed answer 2: never counted.
  await addCheck(db, { ...g, engine: 'gemini', day: '2026-11-22', status: 'failed', answers: [{ cited: [YELP], names: [] }] });
  // Another account's brand.
  const b = await addAccount(db, 'b@brand.test', 'growth');
  const otherBrand = await addBrand(db, b, 'Other Co', 'other.example');
  return { env, a, b, brand, otherBrand };
}

test('domainKey: subdomains fold to the registrable domain; the brand\'s own domain and its subdomains stay the brand\'s', () => {
  assert.equal(domainKey('m.yelp.com', 'sampleledger.example'), 'yelp.com');
  assert.equal(domainKey('www.yelp.co.uk', 'sampleledger.example'), 'yelp.co.uk');
  assert.equal(domainKey('blog.sampleledger.example', 'www.sampleledger.example'), 'sampleledger.example');
  assert.equal(domainKey('', 'x.example'), '');
});

test('sources (12E): names and the domains cited in the answers that named them, alsoNamedYou, gaps, own site; cited sources only; 3 D1 calls', async () => {
  const { env, a, brand } = await world();
  const cookie = await signIn(env, a);
  const { status, body, calls } = await get(env, `/api/dashboard/sources?brand=${brand}&from=2026-11-01&to=2026-11-30`, cookie);
  assert.equal(status, 200);
  assert.equal(calls, 3, 'session, brands, one batch');
  assert.equal(body.brand, brand);
  assert.deepEqual(body.window, { from: '2026-11-01', to: '2026-11-30', clipped: false });
  // Claude's three answers and ChatGPT's one; the plain row, the failed check and the answer without cited sources left out.
  assert.equal(body.answers, 4);
  assert.equal(body.excluded, 1);
  assert.equal(body.citedFrom, '2026-11-20');
  assert.deepEqual(body.ownSite, { domain: 'sampleledger.example', answersCiting: 1 });
  assert.deepEqual(body.names.map(n => [n.name, n.tracked, n.answers, n.alsoNamedYou]), [
    ['Harbour Lane Accounts', false, 3, 1],
    ['Quayside Tax Help', true, 1, 0],
  ]);
  const harbour = body.names[0];
  // yelp.com: answers 1 and 2 (answer 2 cited two of its subdomains: one answer); the listicle: answer 1 and the
  // legacy ChatGPT answer. The source returned but not cited is not there; the brand's own blog is not a domain here.
  assert.deepEqual(harbour.domains.map(d => [d.domain, d.answersCiting, d.alsoNamedYou]), [['bestof.example', 2, 0], ['yelp.com', 2, 1]]);
  assert.deepEqual(harbour.domains.find(d => d.domain === 'yelp.com').examples, [
    { title: 'Harbour Lane - Yelp', url: 'https://www.yelp.com/biz/harbour-lane' },
    { title: 'Accountants - Yelp', url: 'https://m.yelp.com/search?q=accountants' },
  ]);
  assert.deepEqual(body.names[1].domains.map(d => [d.domain, d.answersCiting]), [['bestof.example', 1]]);
  // Gaps: answers 1 and 3 and the ChatGPT answer named others but not the brand.
  assert.equal(body.gapAnswers, 3);
  assert.deepEqual(body.gaps.map(g => [g.domain, g.answersCiting]), [['bestof.example', 3], ['yelp.com', 1]]);
  assert.ok(!JSON.stringify(body).includes('found-not-cited'), 'citations_json is never read');
});

test('sources (12E): one name with `name`; an unknown name has zero answers; a bad name is 400', async () => {
  const { env, a, brand } = await world();
  const cookie = await signIn(env, a);
  const q = `/api/dashboard/sources?brand=${brand}&from=2026-11-01&to=2026-11-30&name=`;
  const r = await get(env, q + encodeURIComponent('Quayside Tax Help'), cookie);
  assert.deepEqual(r.body.names.map(n => [n.name, n.answers]), [['Quayside Tax Help', 1]]);
  const none = await get(env, q + 'Nobody', cookie);
  assert.deepEqual(none.body.names, [{ name: 'Nobody', tracked: false, answers: 0, alsoNamedYou: 0, domains: [] }]);
  assert.equal((await get(env, q, cookie)).status, 400);
  assert.equal((await get(env, q + 'x'.repeat(201), cookie)).status, 400);
});

test('sources (12E): another account\'s brand is 404, a malformed brand or day 400, signed out 401', async () => {
  const { env, a, otherBrand } = await world();
  const cookie = await signIn(env, a);
  assert.equal((await get(env, `/api/dashboard/sources?brand=${otherBrand}`, cookie)).status, 404);
  assert.equal((await get(env, '/api/dashboard/sources?brand=abc', cookie)).status, 400);
  assert.equal((await get(env, '/api/dashboard/sources?from=2026-13-01', cookie)).status, 400);
  assert.equal((await get(env, '/api/dashboard/sources')).status, 401);
});

test('sources (12E): the window is clamped to its latest 31 days; earlier answers are not read', async () => {
  const { env, a, brand } = await world();
  const cookie = await signIn(env, a);
  const r = await get(env, `/api/dashboard/sources?brand=${brand}&from=2026-09-01&to=2026-12-21`, cookie);
  assert.deepEqual(r.body.window, { from: '2026-11-21', to: '2026-12-21', clipped: true });
  // Only ChatGPT's answer of 21 Nov is inside.
  assert.equal(r.body.answers, 1);
  assert.equal(r.body.excluded, 0);
  assert.deepEqual(r.body.names.map(n => n.name), ['Harbour Lane Accounts']);
});

test('sources (12E): Google AI Overviews answers count with their references for an extraEngines account; not-shown rows do not', async () => {
  const env = { ...ENV, DB: createD1() };
  const db = env.DB;
  const a = await addAccount(db, 'pilot@brand.test');
  await run(db, `UPDATE accounts SET limits_json = '{"extraEngines":["aioverview"]}' WHERE id = ?`, a);
  const brand = await addBrand(db, a, 'Pilot Co', 'pilot.example');
  const p = await addPrompt(db, a, brand);
  await addCheck(db, { account: a, brand, prompt: p, engine: 'aioverview', day: '2026-11-20', answers: [{ cited: [YELP], names: [['Harbour Lane Accounts', false]] }] });
  await addCheck(db, { account: a, brand, prompt: p, engine: 'aioverview', day: '2026-11-21', status: 'skipped', answers: [{ cited: null, names: [] }] });
  const cookie = await signIn(env, a);
  const r = await get(env, `/api/dashboard/sources?brand=${brand}&from=2026-11-01&to=2026-11-30`, cookie);
  assert.equal(r.body.answers, 1);
  assert.equal(r.body.excluded, 0);
  assert.deepEqual(r.body.names[0].domains.map(d => d.domain), ['yelp.com']);
  assert.ok(r.body.engines.some(e => e.id === 'aioverview'));
  // The same rows on an account without the engine: not read.
  await run(db, 'UPDATE accounts SET limits_json = NULL WHERE id = ?', a);
  assert.equal((await get(env, `/api/dashboard/sources?brand=${brand}&from=2026-11-01&to=2026-11-30`, cookie)).body.answers, 0);
});

test('sources (12E): no brand, no answers; every answer from before cited sources were recorded', async () => {
  const env = { ...ENV, DB: createD1() };
  const db = env.DB;
  const a = await addAccount(db, 'new@brand.test');
  const cookie = await signIn(env, a);
  const none = await get(env, '/api/dashboard/sources?from=2026-11-01&to=2026-11-30', cookie);
  assert.equal(none.status, 200);
  assert.equal(none.body.brand, null);
  assert.equal(none.body.answers, 0);
  const brand = await addBrand(db, a, 'New Co', 'new.example');
  const p = await addPrompt(db, a, brand);
  await addCheck(db, { account: a, brand, prompt: p, day: '2026-11-20', answers: [{ cited: null, names: [['X Co', false]] }, { cited: null, names: [] }] });
  const old = await get(env, '/api/dashboard/sources?from=2026-11-01&to=2026-11-30', cookie);
  assert.deepEqual([old.body.answers, old.body.excluded, old.body.citedFrom, old.body.names, old.body.gaps], [0, 2, null, [], []]);
});

test('sourcesFrom: a malformed row is skipped; an answer naming only the brand is not a gap', () => {
  const out = sourcesFrom({ domain: 'b.example' }, [
    { check_id: 1, run_no: 1, day: '2026-11-20', named: 1, has: 1 },
    { check_id: 2, run_no: 1, day: '2026-11-20', named: 0, has: 1 },
  ], [
    { check_id: 1, run_no: 1, domain: 'yelp.com', url: 'https://yelp.com/', title: null },
    { check_id: 2, run_no: 1, domain: null, url: null, title: null },
    { check_id: 9, run_no: 1, domain: 'ghost.example', url: 'https://ghost.example/', title: 'x' },
  ], [{ check_id: 9, run_no: 1, name: 'Ghost', tracked: 0 }]);
  assert.deepEqual([out.answers, out.gapAnswers, out.gaps, out.names], [2, 0, [], []]);
});
