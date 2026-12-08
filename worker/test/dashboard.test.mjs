// The dashboard read API (worker/lib/dashboard.js) through the real router: sessions, account scoping on every
// id parameter, the response shapes, plan engine order and the D1 call budget. In-memory SQLite with the real
// migrations; fake secrets only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './_d1.mjs';
import { countD1 } from './_queue.mjs';
import worker from '../index.js';
import { createLoginToken, handleAuthVerify } from '../lib/auth.js';
import { scope, TOP_OTHER_NAMES, MAX_WINDOW_DAYS } from '../lib/dashboard.js';

const SITE = 'https://site.test';
const FROM = '2026-11-01';
const TO = '2026-11-30';
const ENV = {
  ENGINES_STARTER: 'anthropic,openai,gemini',
  ENGINES_GROWTH: 'anthropic,openai,perplexity,gemini',
  ENGINES_PRO: 'anthropic,openai,perplexity,gemini',
  SESSION_SECRET: 'fake-session-secret', SESSION_TTL_DAYS: '30',
  CHECK_DAYS_STARTER: '1,3,5',
};
const ENGINE_LIST = {
  starter: [
    { id: 'anthropic', label: 'Claude', shortLabel: 'Claude' },
    { id: 'openai', label: 'ChatGPT (via API)', shortLabel: 'ChatGPT' },
    { id: 'gemini', label: 'Gemini', shortLabel: 'Gemini' },
  ],
};
ENGINE_LIST.growth = [ENGINE_LIST.starter[0], ENGINE_LIST.starter[1], { id: 'perplexity', label: 'Perplexity', shortLabel: 'Perplexity' }, ENGINE_LIST.starter[2]];

const run = (db, sql, ...args) => db.prepare(sql).bind(...args).run();
// A day-view entry of a check with one answer (Phase 12C): `runs` holds that answer alone; none without a check.
// Phase 12F: `citedSources` null on the entry and its run when no cited sources were stored (every fixture here).
const withRuns = a => ({
  citedSources: null, ...a,
  runs: a.status === null ? [] : [{ run: 1, status: a.status, error: a.error, answer: a.answer, named: a.named, recognised: a.recognised, position: null, citations: a.citations, citedSources: a.citedSources ?? null, otherNames: a.otherNames }],
});
// A daily or totals row of one answer per check (Phase 12C): its answer counts equal its check counts.
const oneAnswer = r => ({
  ...r, categoryAnswers: r.categoryChecks, namedAnswers: r.named, brandAnswers: r.brandChecks, recognisedAnswers: r.recognised,
  citedAnswers: r.cited, positionSum: 0, positionN: 0, answers: r.categoryChecks + r.brandChecks, positiveAnswers: r.named + r.recognised,
  // Phase 12D: Google's not-shown and monthly-limit skips (none outside the Google tests).
  notShown: 0, quota: 0,
});
const one = (db, sql, ...args) => db.prepare(sql).bind(...args).first();

async function addAccount(db, { email, tier = 'starter', status = 'active', setupAt = 1 }) {
  return (await one(db, 'INSERT INTO accounts (customer_id, email, normalised_email, tier, status, setup_at, created_at, updated_at) VALUES (NULL, ?, ?, ?, ?, ?, 1, 1) RETURNING id',
    email, email, tier, status, setupAt)).id;
}
async function addBrand(db, accountId, name, { active = 1 } = {}) {
  return (await one(db, "INSERT INTO brands (account_id, name, domain, aliases_json, active, created_at) VALUES (?, ?, ?, '[]', ?, 1) RETURNING id",
    accountId, name, `${name.toLowerCase().replace(/\W+/g, '')}.example`, active)).id;
}
async function addPrompt(db, accountId, brandId, kind, text, active = 1) {
  return (await one(db, 'INSERT INTO prompts (account_id, brand_id, kind, text, active, created_at) VALUES (?, ?, ?, ?, ?, 1) RETURNING id', accountId, brandId, kind, text, active)).id;
}
// One check row with its mentions and rollup, as the pipeline stores them.
// `mode` is 'search' (every check since Phase 12A-2, the default), 'plain' or null (rows from before the switch, and
// from before migrations/0008); a search check may carry `citations` and `cited` (0 or 1), counted in the rollup's
// search columns as the pipeline does. Its answer counters (migrations/0012) count one answer per search check, as the
// 0012 backfill and RUNS_PER_CHECK=1 store them; multi-answer rows are added by addRuns.
async function addCheck(db, { account, brand, prompt, kind, engine, day, status = 'ok', error = null, answer = 'An answer.', positive = 0, names = [], at,
  mode = 'search', citations = null, cited = null }) {
  const category = kind === 'category';
  const ok = status === 'ok';
  const id = (await one(db, `INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, model, status, error, answer, named, recognised, latency_ms, cost_micros, created_at, mode, citations_json, cited)
    VALUES (?, ?, ?, ?, ?, 'model-x', ?, ?, ?, ?, ?, 10, 5, ?, ?, ?, ?) RETURNING id`,
  account, brand, prompt, engine, day, status, error, ok ? answer : null, ok && category ? positive : null, ok && !category ? positive : null,
  at ?? Date.parse(`${day}T06:00:00Z`), mode, citations === null ? null : JSON.stringify(citations), cited)).id;
  for (const [name, tracked] of names) await run(db, 'INSERT INTO mentions (check_id, brand_id, run_date, name, tracked) VALUES (?, ?, ?, ?, ?)', id, brand, day, name, tracked ? 1 : 0);
  const s = ok && mode === 'search';
  await run(db, `INSERT INTO daily_rollups (brand_id, engine, day, category_checks, named, brand_checks, recognised, failed, skipped,
      search_category_checks, search_named, search_brand_checks, search_recognised, cited, search_failed, search_skipped,
      category_runs, named_runs, brand_runs, recognised_runs, cited_runs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(brand_id, engine, day) DO UPDATE SET category_checks = category_checks + excluded.category_checks, named = named + excluded.named,
    brand_checks = brand_checks + excluded.brand_checks, recognised = recognised + excluded.recognised, failed = failed + excluded.failed, skipped = skipped + excluded.skipped,
    search_category_checks = search_category_checks + excluded.search_category_checks, search_named = search_named + excluded.search_named,
    search_brand_checks = search_brand_checks + excluded.search_brand_checks, search_recognised = search_recognised + excluded.search_recognised, cited = cited + excluded.cited,
    search_failed = search_failed + excluded.search_failed, search_skipped = search_skipped + excluded.search_skipped,
    category_runs = category_runs + excluded.category_runs, named_runs = named_runs + excluded.named_runs, brand_runs = brand_runs + excluded.brand_runs,
    recognised_runs = recognised_runs + excluded.recognised_runs, cited_runs = cited_runs + excluded.cited_runs`,
  brand, engine, day, ok && category ? 1 : 0, ok && category ? positive : 0, ok && !category ? 1 : 0, ok && !category ? positive : 0,
  status === 'failed' ? 1 : 0, status === 'skipped' ? 1 : 0,
  s && category ? 1 : 0, s && category ? positive : 0, s && !category ? 1 : 0, s && !category ? positive : 0, s && cited === 1 ? 1 : 0,
  mode === 'search' && status === 'failed' ? 1 : 0, mode === 'search' && status === 'skipped' ? 1 : 0,
  s && category ? 1 : 0, s && category ? positive : 0, s && !category ? 1 : 0, s && !category ? positive : 0, s && cited === 1 ? 1 : 0);
  return id;
}

// Phase 12B's extra answers on a check addCheck stored (ok, search): `answers` is answers 2..N, each { status = 'ok',
// positive = 0, position = null, cited = 0, answer, names = [[name, tracked]] }; answer 1's `position1` too. Sets the
// check's run columns and adds the answers to the day's rollup answer counters, as the pipeline does.
async function addRuns(db, checkId, { answers, position1 = null }) {
  const c = await one(db, 'SELECT brand_id, engine, run_date, named, recognised, cited FROM checks WHERE id = ?', checkId);
  const category = c.named !== null;
  const first = { status: 'ok', positive: category ? c.named : c.recognised, position: position1, cited: c.cited || 0 };
  const all = [first, ...answers.map(a => ({ status: 'ok', positive: 0, position: null, cited: 0, ...a }))];
  for (const [i, a] of answers.entries()) {
    const r = all[i + 1];
    await run(db, `INSERT INTO check_runs (check_id, run_no, status, error, answer, named, recognised, position, citations_json, cited, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`, checkId, i + 2, r.status, r.status === 'ok' ? null : 'x_500', r.status === 'ok' ? (a.answer ?? `Answer ${i + 2}.`) : null,
    r.status === 'ok' && category ? r.positive : null, r.status === 'ok' && !category ? r.positive : null, r.position, r.status === 'ok' ? '[]' : null, r.status === 'ok' ? r.cited : null);
    for (const [name, tracked] of a.names || []) {
      await run(db, 'INSERT INTO mentions (check_id, brand_id, run_date, name, tracked, run_no) VALUES (?, ?, ?, ?, ?, ?)', checkId, c.brand_id, c.run_date, name, tracked ? 1 : 0, i + 2);
    }
  }
  const oks = all.filter(a => a.status === 'ok');
  const placed = oks.filter(a => a.position !== null);
  const sum = f => oks.reduce((n, a) => n + f(a), 0);
  const positionSum = placed.reduce((n, a) => n + a.position, 0);
  await run(db, `UPDATE checks SET runs = ?, runs_ok = ?, runs_named = ?, runs_recognised = ?, runs_cited = ?, position = ?, position_sum = ?, position_n = ? WHERE id = ?`,
    all.length, oks.length, category ? sum(a => a.positive) : null, category ? null : sum(a => a.positive), sum(a => a.cited), position1, positionSum, placed.length, checkId);
  const extra = oks.slice(1);
  await run(db, `UPDATE daily_rollups SET category_runs = category_runs + ?, named_runs = named_runs + ?, brand_runs = brand_runs + ?, recognised_runs = recognised_runs + ?,
      cited_runs = cited_runs + ?, position_sum = position_sum + ?, position_n = position_n + ? WHERE brand_id = ? AND engine = ? AND day = ?`,
  category ? extra.length : 0, category ? extra.reduce((n, a) => n + a.positive, 0) : 0, category ? 0 : extra.length, category ? 0 : extra.reduce((n, a) => n + a.positive, 0),
  extra.reduce((n, a) => n + a.cited, 0), positionSum, placed.length, c.brand_id, c.engine, c.run_date);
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
const get = (env, path, cookie, method = 'GET') => worker.fetch(new Request(SITE + path, {
  method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(method === 'POST' ? { Origin: SITE } : {}) },
}), env, {});
// A request through the router with every D1 call counted (the session lookup included).
async function counted(env, path, cookie) {
  const db = countD1(env.DB);
  const res = await get({ ...env, DB: db }, path, cookie);
  return { res, calls: db.counter.calls, body: await res.json() };
}

// Two accounts. A (Starter) has two brands, B (Growth) one. Checks on three days for A's first brand.
async function world() {
  const env = { ...ENV, DB: createD1() };
  const db = env.DB;
  const a = await addAccount(db, { email: 'a@brand.test' });
  const brandA = await addBrand(db, a, 'Sample Ledger Co');
  const brandA2 = await addBrand(db, a, 'Second Ledger');
  const oldBrand = await addBrand(db, a, 'Old Ledger', { active: 0 });
  const p1 = await addPrompt(db, a, brandA, 'category', 'Which bookkeepers would you recommend in Anytown?');
  const p2 = await addPrompt(db, a, brandA, 'brand', 'What do you know about Sample Ledger Co?');
  const off = await addPrompt(db, a, brandA, 'category', 'An old question', 0);
  const p3 = await addPrompt(db, a, brandA2, 'category', 'Who does payroll in Anytown?');
  await run(db, "INSERT INTO competitors (brand_id, name, aliases_json, created_at) VALUES (?, 'Example Books', '[]', 1)", brandA);
  const b = await addAccount(db, { email: 'b@brand.test', tier: 'growth' });
  const brandB = await addBrand(db, b, 'Other Firm');
  const pB = await addPrompt(db, b, brandB, 'category', 'Secret question of account B');
  const ids = { a, b, brandA, brandA2, oldBrand, brandB, p1, p2, p3, off, pB };

  const base = { account: a, brand: brandA };
  // 2026-11-10: p1 named by Claude (with two other names), not by ChatGPT; Gemini failed. p2 recognised by Claude.
  ids.c1 = await addCheck(db, { ...base, prompt: p1, kind: 'category', engine: 'anthropic', day: '2026-11-10', positive: 1, names: [['Example Books', true], ['Harbour Lane', false]] });
  await addCheck(db, { ...base, prompt: p1, kind: 'category', engine: 'openai', day: '2026-11-10', positive: 0, names: [['Harbour Lane', false]] });
  await addCheck(db, { ...base, prompt: p1, kind: 'category', engine: 'gemini', day: '2026-11-10', status: 'failed', error: 'gemini_500' });
  await addCheck(db, { ...base, prompt: p2, kind: 'brand', engine: 'anthropic', day: '2026-11-10', positive: 1 });
  // 2026-11-11: p1 on Claude skipped by the cost cap; Gemini skipped as unconfigured.
  await addCheck(db, { ...base, prompt: p1, kind: 'category', engine: 'anthropic', day: '2026-11-11', status: 'skipped', error: 'cost_cap' });
  await addCheck(db, { ...base, prompt: p1, kind: 'category', engine: 'gemini', day: '2026-11-11', status: 'skipped', error: 'unconfigured' });
  // 2026-11-12: p1 not named by Claude (a long answer), named by Gemini.
  await addCheck(db, { ...base, prompt: p1, kind: 'category', engine: 'anthropic', day: '2026-11-12', positive: 0, answer: 'x'.repeat(5000), at: Date.UTC(2026, 10, 12, 6, 7, 8) });
  await addCheck(db, { ...base, prompt: p1, kind: 'category', engine: 'gemini', day: '2026-11-12', positive: 1, names: [['Harbour Lane', false]], at: Date.UTC(2026, 10, 12, 6, 5, 0) });
  // Account B's data, which A must never see.
  await addCheck(db, { account: b, brand: brandB, prompt: pB, kind: 'category', engine: 'perplexity', day: '2026-11-10', positive: 1, answer: 'Account B secret answer', names: [['B Only Name', false]] });
  return { env, ids };
}

test('scope: defaults to the 30 days ending today, caps the window at 24 months, refuses malformed values', () => {
  const now = Date.UTC(2026, 10, 16, 12);
  const at = qs => scope(new Request(`${SITE}/api/dashboard/overview${qs}`), {}, now);
  assert.deepEqual(at(''), { brandId: null, from: '2026-10-18', to: '2026-11-16' });
  assert.deepEqual(at('?to=2026-11-30&brand=7'), { brandId: 7, from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual(at('?from=2020-01-01&to=2026-11-16'), { brandId: null, from: '2024-11-16', to: '2026-11-16' });
  assert.equal(MAX_WINDOW_DAYS, 731);
  for (const [qs, error] of [['?brand=0', 'invalid_brand'], ['?brand=1e3', 'invalid_brand'], ['?brand=-1', 'invalid_brand'], ['?brand=', 'invalid_brand'],
    ['?from=2026-02-30', 'invalid_day'], ['?to=yesterday', 'invalid_day'], ['?from=2026-11-20&to=2026-11-10', 'invalid_range']]) {
    assert.equal(at(qs).response.status, 400, qs);
  }
});

test('both endpoints: 401 without a session, 405 on POST, and no CORS header', async () => {
  const { env, ids } = await world();
  const cookie = await signIn(env, ids.a);
  for (const path of ['/api/dashboard/overview', '/api/dashboard/prompts']) {
    const anon = await get(env, path);
    assert.equal(anon.status, 401, path);
    assert.deepEqual(await anon.json(), { error: 'unauthorized' });
    const forged = await get(env, path, '__Host-legible_session=' + 'A'.repeat(43));
    assert.equal(forged.status, 401);
    const post = await get(env, path, cookie, 'POST');
    assert.equal(post.status, 405, path);
    assert.equal(post.headers.get('Allow'), 'GET');
    const ok = await get(env, path, cookie);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.equal(ok.headers.get('Access-Control-Allow-Origin'), null);
  }
});

test('overview: the shape, engines in plan order, counts from daily_rollups, other names, last check and cost cap; 3 D1 calls', async () => {
  const { env, ids } = await world();
  const cookie = await signIn(env, ids.a);
  const { res, calls, body } = await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, cookie);
  assert.equal(res.status, 200);
  assert.equal(calls, 3, 'the session, the account batch, the brand batch');
  // The search counters under the unprefixed names (Phase 12A-2).
  const zero = { categoryChecks: 0, named: 0, brandChecks: 0, recognised: 0, cited: 0, failed: 0, skipped: 0 };
  assert.deepEqual(body, {
    account: { email: 'a@brand.test', tier: 'starter', status: 'active' },
    setup: true,
    readOnly: false,
    checksPaused: false,
    costCapped: true,
    lastCheckAt: '2026-11-12T06:07:08.000Z',
    window: { from: FROM, to: TO },
    namesWindow: { from: FROM, to: TO, clipped: false },
    brand: ids.brandA,
    engines: ENGINE_LIST.starter,
    // Phase 12A-3: Starter is checked on Mondays, Wednesdays and Fridays.
    checkDays: [1, 3, 5],
    limits: { promptsUsed: 3, promptsAllowed: 15, brandsUsed: 2, brandsAllowed: 1 },
    brands: [
      { id: ids.brandA, name: 'Sample Ledger Co', domain: 'sampleledgerco.example', competitors: ['Example Books'], prompts: [
        { id: ids.p1, kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?', checked: true },
        { id: ids.p2, kind: 'brand', text: 'What do you know about Sample Ledger Co?', checked: true },
      ] },
      { id: ids.brandA2, name: 'Second Ledger', domain: 'secondledger.example', competitors: [], prompts: [{ id: ids.p3, kind: 'category', text: 'Who does payroll in Anytown?', checked: true }] },
    ],
    // Phase 12C: the answer counts beside the check counts; world()'s checks are one answer each.
    daily: [
      { day: '2026-11-10', engine: 'anthropic', ...zero, categoryChecks: 1, named: 1, brandChecks: 1, recognised: 1 },
      { day: '2026-11-10', engine: 'openai', ...zero, categoryChecks: 1 },
      { day: '2026-11-10', engine: 'gemini', ...zero, failed: 1 },
      { day: '2026-11-11', engine: 'anthropic', ...zero, skipped: 1 },
      { day: '2026-11-11', engine: 'gemini', ...zero, skipped: 1 },
      { day: '2026-11-12', engine: 'anthropic', ...zero, categoryChecks: 1 },
      { day: '2026-11-12', engine: 'gemini', ...zero, categoryChecks: 1, named: 1 },
    ].map(oneAnswer),
    totals: [
      { engine: 'anthropic', ...zero, categoryChecks: 2, named: 1, brandChecks: 1, recognised: 1, skipped: 1 },
      { engine: 'openai', ...zero, categoryChecks: 1 },
      { engine: 'gemini', ...zero, categoryChecks: 1, named: 1, failed: 1, skipped: 1 },
    ].map(oneAnswer),
    multiRunFrom: null,
    // One list, from web search answers.
    otherNames: [{ name: 'Harbour Lane', count: 3, tracked: false }, { name: 'Example Books', count: 1, tracked: true }],
    notes: null,
  });
  assert.ok(!JSON.stringify(body).includes('Account B') && !JSON.stringify(body).includes('B Only Name'), 'nothing of account B');

  // A window without the cost-cap day: costCapped is false (the unconfigured skip on the 11th is not a cost cap).
  const later = (await counted(env, `/api/dashboard/overview?from=2026-11-12&to=${TO}`, cookie)).body;
  assert.equal(later.costCapped, false);
  assert.deepEqual(later.otherNames, [{ name: 'Harbour Lane', count: 1, tracked: false }]);
  await run(env.DB, "UPDATE checks SET error = 'unconfigured' WHERE error = 'cost_cap'");
  assert.equal((await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, cookie)).body.costCapped, false);

  // The second brand: no checks yet.
  const second = (await counted(env, `/api/dashboard/overview?brand=${ids.brandA2}&from=${FROM}&to=${TO}`, cookie)).body;
  assert.equal(second.brand, ids.brandA2);
  assert.deepEqual([second.daily, second.otherNames, second.lastCheckAt, second.costCapped], [[], [], null, false]);
  assert.deepEqual(second.totals.map(t => t.engine), ['anthropic', 'openai', 'gemini']);
});

test('overview: the 15 most frequent other names of web search answers, counted and ranked in SQL; plain answers\' names are left out', async () => {
  const { env, ids } = await world();
  for (let i = 0; i < 20; i++) {
    const names = Array.from({ length: i + 1 }, (_, k) => [`Firm ${String(k).padStart(2, '0')}`, false]);
    await addCheck(env.DB, { account: ids.a, brand: ids.brandA, prompt: ids.p1, kind: 'category', engine: 'openai', day: `2026-11-${String(i + 11).padStart(2, '0')}`, names }); // 11th to 30th: real days inside FROM..TO, clear of world()'s ChatGPT check on the 10th
  }
  const body = (await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, await signIn(env, ids.a))).body;
  assert.equal(body.otherNames.length, TOP_OTHER_NAMES);
  assert.deepEqual(body.otherNames.slice(0, 3), [{ name: 'Firm 00', count: 20, tracked: false }, { name: 'Firm 01', count: 19, tracked: false }, { name: 'Firm 02', count: 18, tracked: false }]);
  assert.deepEqual(body.otherNames.at(-1), { name: 'Firm 14', count: 6, tracked: false });
  // Plain answers from before the switch (mode 'plain', or NULL from before 0008) never add to the list.
  for (let i = 0; i < 18; i++) {
    const names = [...Array.from({ length: i + 1 }, (_, k) => [`Plain ${String(k).padStart(2, '0')}`, false]), ['Firm 14', false]];
    await addCheck(env.DB, { account: ids.a, brand: ids.brandA, prompt: ids.p2, kind: 'brand', engine: 'gemini', day: `2026-11-${String(i + 11).padStart(2, '0')}`, names, mode: i % 2 ? 'plain' : null });
  }
  const both = (await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, await signIn(env, ids.a))).body;
  assert.deepEqual(both.otherNames, body.otherNames);
});

test('overview: an account not set up yet, with no brands: setup false, empty lists, 2 D1 calls', async () => {
  const env = { ...ENV, DB: createD1() };
  const id = await addAccount(env.DB, { email: 'new@brand.test', tier: 'growth', setupAt: null });
  const { res, calls, body } = await counted(env, '/api/dashboard/overview', await signIn(env, id));
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  assert.equal(body.setup, false);
  assert.equal(body.brand, null);
  assert.deepEqual(body.engines, ENGINE_LIST.growth);
  assert.deepEqual(body.limits, { promptsUsed: 0, promptsAllowed: 20, brandsUsed: 0, brandsAllowed: 3 });
  assert.equal(body.checkDays, null, 'Growth is checked every day (Phase 12A-3)');
  assert.deepEqual([body.brands, body.daily, body.totals, body.otherNames, body.lastCheckAt, body.costCapped], [[], [], [], [], null, false]);
});

test('a read-only account (canceled) still reads, with readOnly true; an incomplete one cannot', async () => {
  const { env, ids } = await world();
  const cookie = await signIn(env, ids.a);
  await run(env.DB, "UPDATE accounts SET status = 'canceled', inactive_since = 5 WHERE id = ?", ids.a);
  const over = await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, cookie);
  assert.equal(over.res.status, 200);
  assert.equal(over.body.readOnly, true);
  assert.equal(over.body.account.status, 'canceled');
  assert.equal(over.body.totals[0].categoryChecks, 2);
  assert.equal((await counted(env, `/api/dashboard/prompts?from=${FROM}&to=${TO}`, cookie)).res.status, 200);
  assert.equal((await counted(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-10`, cookie)).res.status, 200);
  await run(env.DB, "UPDATE accounts SET status = 'incomplete_expired' WHERE id = ?", ids.a);
  assert.equal((await get(env, '/api/dashboard/overview', cookie)).status, 401);
});

test('prompts: one row per prompt and engine in plan order, counted in SQL; 3 D1 calls', async () => {
  const { env, ids } = await world();
  const cookie = await signIn(env, ids.a);
  const { res, calls, body } = await counted(env, `/api/dashboard/prompts?from=${FROM}&to=${TO}`, cookie);
  assert.equal(res.status, 200);
  assert.equal(calls, 3);
  // Each row counts web search checks only (Phase 12A-2); world()'s checks are all search checks.
  const modes = r => ({ cited: 0, skippedNoSearchUsed: 0, skippedNoSearch: 0, skippedNotShown: 0, skippedQuota: 0, ...r, answers: r.checked, positiveAnswers: r.positive, citedAnswers: r.cited ?? 0, positionAvg: null });
  const none = { checked: 0, positive: 0, cited: 0, failed: 0, skipped: 0, skippedNoSearchUsed: 0, skippedNoSearch: 0, skippedNotShown: 0, skippedQuota: 0, latest: null };
  const latest = (day, positive) => ({ day, positive, answers: 1, positiveAnswers: positive ? 1 : 0, positionAvg: null });
  assert.deepEqual(body, {
    window: { from: FROM, to: TO, clipped: false },
    brand: ids.brandA,
    engines: ENGINE_LIST.starter,
    prompts: [
      { id: ids.p1, kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?', active: true, checked: true },
      { id: ids.p2, kind: 'brand', text: 'What do you know about Sample Ledger Co?', active: true, checked: true },
    ],
    // Phase 12C: one answer per check here, so answers and positiveAnswers equal checked and positive, and no position
    // (world()'s rows are from before 12B); latest carries the day's answer counts.
    rows: [
      { promptId: ids.p1, engine: 'anthropic', checked: 2, positive: 1, failed: 0, skipped: 1, latest: latest('2026-11-12', false) },
      { promptId: ids.p1, engine: 'openai', ...none, checked: 1, latest: latest('2026-11-10', false) },
      { promptId: ids.p1, engine: 'gemini', ...none, checked: 1, positive: 1, failed: 1, skipped: 1, latest: latest('2026-11-12', true) },
      { promptId: ids.p2, engine: 'anthropic', ...none, checked: 1, positive: 1, latest: latest('2026-11-10', true) },
      { promptId: ids.p2, engine: 'openai', ...none },
      { promptId: ids.p2, engine: 'gemini', ...none },
    ].map(modes),
  });
  // A narrower window counts only its days.
  const one = (await counted(env, `/api/dashboard/prompts?from=2026-11-12&to=2026-11-12`, cookie)).body;
  assert.deepEqual(one.rows[0], modes({ promptId: ids.p1, engine: 'anthropic', checked: 1, positive: 0, failed: 0, skipped: 0, latest: latest('2026-11-12', false) }));
  // The second brand.
  const second = (await counted(env, `/api/dashboard/prompts?brand=${ids.brandA2}`, cookie)).body;
  assert.deepEqual(second.rows.map(r => [r.promptId, r.engine, r.checked]), [[ids.p3, 'anthropic', 0], [ids.p3, 'openai', 0], [ids.p3, 'gemini', 0]]);
});

test('prompts drill-down: a day’s answers and other names per engine, plan order, plain strings cut to 4,000; 2 D1 calls', async () => {
  const { env, ids } = await world();
  const cookie = await signIn(env, ids.a);
  const { res, calls, body } = await counted(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-10`, cookie);
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  assert.deepEqual(body, {
    prompt: { id: ids.p1, brand: ids.brandA, kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?' },
    day: '2026-11-10',
    engines: ENGINE_LIST.starter,
    answers: [
      { engine: 'anthropic', status: 'ok', error: null, answer: 'An answer.', named: true, recognised: null, model: 'model-x', mode: 'search', citations: [],
        otherNames: [{ name: 'Example Books', tracked: true }, { name: 'Harbour Lane', tracked: false }] },
      { engine: 'openai', status: 'ok', error: null, answer: 'An answer.', named: false, recognised: null, model: 'model-x', mode: 'search', citations: [], otherNames: [{ name: 'Harbour Lane', tracked: false }] },
      { engine: 'gemini', status: 'failed', error: 'gemini_500', answer: null, named: null, recognised: null, model: 'model-x', mode: 'search', citations: [], otherNames: [] },
    ].map(withRuns),
  });
  const long = (await counted(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-12`, cookie)).body;
  assert.equal(long.answers[0].answer, 'x'.repeat(4000));
  assert.equal(typeof long.answers[0].answer, 'string');
  // A day with no checks: one empty entry per engine.
  const empty = (await counted(env, `/api/dashboard/prompts?prompt=${ids.p2}&day=2026-11-20`, cookie)).body;
  assert.deepEqual(empty.answers.map(a => [a.engine, a.status, a.answer]), [['anthropic', null, null], ['openai', null, null], ['gemini', null, null]]);
  // The brand prompt's recognised result.
  const brandPrompt = (await counted(env, `/api/dashboard/prompts?prompt=${ids.p2}&day=2026-11-10`, cookie)).body;
  assert.deepEqual([brandPrompt.answers[0].named, brandPrompt.answers[0].recognised], [null, true]);
  // A removed (inactive) prompt of an active brand still opens (Phase 11A: its past answers stay readable); a prompt
  // of an inactive brand answers 404 like an inactive brand does elsewhere.
  assert.equal((await get(env, `/api/dashboard/prompts?prompt=${ids.off}&day=2026-11-10`, cookie)).status, 200);
  const oldPrompt = await addPrompt(env.DB, ids.a, ids.oldBrand, 'category', 'A question of the old brand');
  assert.equal((await get(env, `/api/dashboard/prompts?prompt=${oldPrompt}&day=2026-11-10`, cookie)).status, 404);
  await env.DB.prepare('UPDATE brands SET active = 0 WHERE id = ?').bind(ids.brandA).run();
  assert.equal((await get(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-10`, cookie)).status, 404);
  // Malformed values.
  for (const qs of ['?prompt=x&day=2026-11-10', `?prompt=${ids.p1}`, `?day=2026-11-10`, `?prompt=${ids.p1}&day=2026-11-31`]) {
    assert.equal((await get(env, `/api/dashboard/prompts${qs}`, cookie)).status, 400, qs);
  }
});

test('removed questions (Phase 11A): listed after the active ones with their counts while they have checks in the raw window, and their day view opens; still 3 and 2 D1 calls', async () => {
  const { env, ids } = await world();
  const cookie = await signIn(env, ids.a);
  // `off` was checked on 2026-11-11 before it was removed; another removed question was checked only long ago.
  await addCheck(env.DB, { account: ids.a, brand: ids.brandA, prompt: ids.off, kind: 'category', engine: 'openai', day: '2026-11-11', positive: 1, answer: 'An old answer.', names: [['Harbour Lane', false]] });
  const older = await addPrompt(env.DB, ids.a, ids.brandA, 'category', 'A question removed long ago', 0);
  await addCheck(env.DB, { account: ids.a, brand: ids.brandA, prompt: older, kind: 'category', engine: 'openai', day: '2026-09-01', positive: 1 });
  // Account B's removed question, with a check in the window.
  const offB = await addPrompt(env.DB, ids.b, ids.brandB, 'category', 'A removed question of account B', 0);
  await addCheck(env.DB, { account: ids.b, brand: ids.brandB, prompt: offB, kind: 'category', engine: 'openai', day: '2026-11-11', answer: 'Account B removed answer' });

  const { calls, body } = await counted(env, `/api/dashboard/prompts?from=${FROM}&to=${TO}`, cookie);
  assert.equal(calls, 3);
  assert.deepEqual(body.prompts, [
    { id: ids.p1, kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?', active: true, checked: true },
    { id: ids.p2, kind: 'brand', text: 'What do you know about Sample Ledger Co?', active: true, checked: true },
    { id: ids.off, kind: 'category', text: 'An old question', active: false, checked: false },
  ], 'the removed question follows the active ones; the one checked only before the window is left out');
  const offRows = body.rows.filter(r => r.promptId === ids.off);
  assert.deepEqual(offRows.map(r => [r.engine, r.checked, r.positive, r.latest]), [
    ['anthropic', 0, 0, null], ['openai', 1, 1, { day: '2026-11-11', positive: true, answers: 1, positiveAnswers: 1, positionAvg: null }], ['gemini', 0, 0, null],
  ]);
  // A window that holds none of its checks leaves it out.
  assert.deepEqual((await counted(env, '/api/dashboard/prompts?from=2026-11-12&to=2026-11-12', cookie)).body.prompts.map(p => p.id), [ids.p1, ids.p2]);

  const day = await counted(env, `/api/dashboard/prompts?prompt=${ids.off}&day=2026-11-11`, cookie);
  assert.equal(day.calls, 2);
  assert.deepEqual(day.body.prompt, { id: ids.off, brand: ids.brandA, kind: 'category', text: 'An old question' });
  assert.deepEqual(day.body.answers[1], withRuns({ engine: 'openai', status: 'ok', error: null, answer: 'An old answer.', named: true, recognised: null, model: 'model-x', mode: 'search', citations: [], otherNames: [{ name: 'Harbour Lane', tracked: false }] }));

  // Another account's removed question stays 404 and out of the list, both ways.
  assert.equal((await get(env, `/api/dashboard/prompts?prompt=${offB}&day=2026-11-11`, cookie)).status, 404);
  const cookieB = await signIn(env, ids.b);
  assert.equal((await get(env, `/api/dashboard/prompts?prompt=${ids.off}&day=2026-11-11`, cookieB)).status, 404);
  const listB = await (await get(env, `/api/dashboard/prompts?from=${FROM}&to=${TO}`, cookieB)).json();
  assert.deepEqual(listB.prompts.map(p => [p.id, p.active]), [[ids.pB, true], [offB, false]]);
  assert.ok(!JSON.stringify(body).includes('account B'));
});

test('cross-account: every id parameter of another account answers 404 and reveals nothing; no account id is read from the client', async () => {
  const { env, ids } = await world();
  const cookieA = await signIn(env, ids.a);
  const cookieB = await signIn(env, ids.b);
  const notFound = async (path, cookie) => {
    const res = await get(env, path, cookie);
    assert.equal(res.status, 404, path);
    assert.deepEqual(await res.json(), { error: 'not_found' });
  };
  // A reads with B's brand and B's prompt, and B with A's.
  await notFound(`/api/dashboard/overview?brand=${ids.brandB}`, cookieA);
  await notFound(`/api/dashboard/prompts?brand=${ids.brandB}`, cookieA);
  await notFound(`/api/dashboard/prompts?prompt=${ids.pB}&day=2026-11-10`, cookieA);
  await notFound(`/api/dashboard/overview?brand=${ids.brandA}`, cookieB);
  await notFound(`/api/dashboard/prompts?brand=${ids.brandA}`, cookieB);
  await notFound(`/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-10`, cookieB);
  // A brand id that does not exist, and A's own deactivated brand, answer the same.
  await notFound('/api/dashboard/overview?brand=999', cookieA);
  await notFound(`/api/dashboard/prompts?brand=${ids.oldBrand}`, cookieA);
  // A's own prompt with a brand that is not the prompt's: 404 too.
  await notFound(`/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-10&brand=${ids.brandA2}`, cookieA);
  await notFound(`/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-10&brand=${ids.brandB}`, cookieA);
  assert.equal((await get(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-10&brand=${ids.brandA}`, cookieA)).status, 200);

  // An account id in the query string is ignored: each session reads its own account.
  for (const param of ['account', 'accountId', 'account_id']) {
    const asA = await (await get(env, `/api/dashboard/overview?${param}=${ids.b}`, cookieA)).json();
    assert.equal(asA.account.email, 'a@brand.test');
    assert.equal(asA.brand, ids.brandA);
    const asB = await (await get(env, `/api/dashboard/prompts?${param}=${ids.a}`, cookieB)).json();
    assert.equal(asB.brand, ids.brandB);
    assert.deepEqual(asB.prompts.map(p => p.id), [ids.pB]);
  }
  // B's own reads hold only B's data, with B's plan engines (Growth: Perplexity third).
  const b = await (await get(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, cookieB)).json();
  assert.deepEqual(b.engines, ENGINE_LIST.growth);
  assert.deepEqual(b.brands.map(x => x.id), [ids.brandB]);
  assert.deepEqual(b.otherNames, [{ name: 'B Only Name', count: 1, tracked: false }]);
  assert.ok(!JSON.stringify(b).includes('Sample Ledger') && !JSON.stringify(b).includes('Harbour Lane'));
  const day = await (await get(env, `/api/dashboard/prompts?prompt=${ids.pB}&day=2026-11-10`, cookieB)).json();
  assert.deepEqual(day.answers.map(x => x.engine), ['anthropic', 'openai', 'perplexity', 'gemini']);
  assert.equal(day.answers[2].answer, 'Account B secret answer');
});

test('a D1 failure answers JSON 500 with the code logged and nothing else', async () => {
  const { env, ids } = await world();
  const cookie = await signIn(env, ids.a);
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const broken = { ...env, DB: { ...env.DB, batch: () => Promise.reject(new Error('D1_ERROR: a@brand.test')), prepare: env.DB.prepare } };
    for (const path of ['/api/dashboard/overview', `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-10`]) {
      const res = await get(broken, path, cookie);
      assert.equal(res.status, 500);
      assert.deepEqual(await res.json(), { error: 'server_error' });
    }
  } finally {
    console.error = realError;
  }
  assert.deepEqual(logged, ['dashboard_overview_failed D1_ERROR', 'dashboard_prompt_day_failed D1_ERROR']);
});

test('raw-row reads are capped at the latest 31 days and say so; daily and engine counts keep the full window', async () => {
  const { env, ids } = await world();
  const cookie = await signIn(env, ids.a);
  // A rollup and a check 60 days before TO: inside the 24-month window, outside the 31-day raw cap.
  await addCheck(env.DB, { account: ids.a, brand: ids.brandA, prompt: ids.p1, kind: 'category', engine: 'openai', day: '2026-10-01', positive: 1, names: [['Old Name', false]] });
  const over = (await counted(env, `/api/dashboard/overview?from=2026-09-01&to=${TO}`, cookie)).body;
  assert.deepEqual(over.window, { from: '2026-09-01', to: TO });
  assert.deepEqual(over.namesWindow, { from: '2026-10-31', to: TO, clipped: true });
  assert.equal(over.daily[0].day, '2026-10-01', 'the rollups keep the whole window');
  assert.equal(over.totals.find(t => t.engine === 'openai').named, 1);
  assert.ok(!over.otherNames.some(o => o.name === 'Old Name'), 'names come from the 31-day cap only');
  const grid = (await counted(env, `/api/dashboard/prompts?from=2026-09-01&to=${TO}`, cookie)).body;
  assert.deepEqual(grid.window, { from: '2026-10-31', to: TO, clipped: true });
  assert.equal(grid.rows.find(r => r.promptId === ids.p1 && r.engine === 'openai').checked, 1, 'the October check is outside the cap');
  // Exactly 31 days is not clipped.
  assert.deepEqual((await counted(env, `/api/dashboard/prompts?from=2026-10-31&to=${TO}`, cookie)).body.window, { from: '2026-10-31', to: TO, clipped: false });
});

test('other names come from the plan’s engines only', async () => {
  const { env, ids } = await world();
  // A Perplexity check from before a downgrade to Starter: its names are not counted.
  await addCheck(env.DB, { account: ids.a, brand: ids.brandA, prompt: ids.p1, kind: 'category', engine: 'perplexity', day: '2026-11-15', names: [['Perplexity Only', false], ['Harbour Lane', false]] });
  const body = (await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, await signIn(env, ids.a))).body;
  assert.deepEqual(body.otherNames, [{ name: 'Harbour Lane', count: 3, tracked: false }, { name: 'Example Books', count: 1, tracked: true }]);
});

// --- Web search only (Phase 12A-2): a window mixing old plain, old search and new search rows ---

// world() (search checks) plus more search checks on Monday 16 Nov: p1 on Claude named with the brand's own site
// among 2 sources, on ChatGPT not named with no own source; p2 on Claude recognised with no sources; Gemini failed.
// Then checks from before the switch that must never count: on Tuesday 17 Nov plain checks (mode 'plain': Claude
// with other names, Gemini failed) and on Wednesday 18 Nov a row from before 0008 (mode NULL, Gemini skipped), and a
// removed question checked only in plain mode. Account B: a search check with its own source.
async function searchWorld() {
  const w = await world();
  const { env, ids } = w;
  const base = { account: ids.a, brand: ids.brandA, mode: 'search' };
  ids.s1 = await addCheck(env.DB, { ...base, prompt: ids.p1, kind: 'category', engine: 'anthropic', day: '2026-11-16', positive: 1, cited: 1,
    names: [['Search Only Firm', false], ['Harbour Lane', false]],
    citations: [{ url: 'https://www.sampleledgerco.example/services', domain: 'www.sampleledgerco.example', title: 'Services' }, { url: 'https://directory.example/x', domain: 'directory.example', title: 'A directory' }] });
  await addCheck(env.DB, { ...base, prompt: ids.p1, kind: 'category', engine: 'openai', day: '2026-11-16', positive: 0, cited: 0,
    citations: [{ url: 'https://directory.example/y', domain: 'directory.example', title: 'Another page' }] });
  await addCheck(env.DB, { ...base, prompt: ids.p2, kind: 'brand', engine: 'anthropic', day: '2026-11-16', positive: 1, citations: [] });
  await addCheck(env.DB, { ...base, prompt: ids.p1, kind: 'category', engine: 'gemini', day: '2026-11-16', status: 'failed', error: 'gemini_500' });
  // Before the switch: plain and NULL-mode rows.
  const old = { account: ids.a, brand: ids.brandA };
  await addCheck(env.DB, { ...old, prompt: ids.p1, kind: 'category', engine: 'anthropic', day: '2026-11-17', positive: 1, mode: 'plain', names: [['Plain Only Firm', false], ['Harbour Lane', false]] });
  await addCheck(env.DB, { ...old, prompt: ids.p1, kind: 'category', engine: 'gemini', day: '2026-11-17', status: 'failed', error: 'gemini_500', mode: 'plain' });
  await addCheck(env.DB, { ...old, prompt: ids.p1, kind: 'category', engine: 'gemini', day: '2026-11-18', status: 'skipped', error: 'cost_cap', mode: null });
  ids.offPlain = await addPrompt(env.DB, ids.a, ids.brandA, 'category', 'A removed question checked only without web search', 0);
  await addCheck(env.DB, { ...old, prompt: ids.offPlain, kind: 'category', engine: 'openai', day: '2026-11-17', positive: 1, mode: 'plain' });
  await addCheck(env.DB, { account: ids.b, brand: ids.brandB, prompt: ids.pB, kind: 'category', engine: 'perplexity', day: '2026-11-16', positive: 1, mode: 'search', cited: 1,
    answer: 'Account B search answer', names: [['B Search Name', false]], citations: [{ url: 'https://otherfirm.example/secret', domain: 'otherfirm.example', title: 'B secret source' }] });
  return w;
}

test('overview: search counters only, under the unprefixed names; plain-only days read as no checks; no searchDays; still 3 D1 calls', async () => {
  const { env, ids } = await searchWorld();
  const { calls, body } = await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, await signIn(env, ids.a));
  assert.equal(calls, 3);
  assert.equal('searchDays' in body, false);
  const claude = body.totals.find(t => t.engine === 'anthropic');
  assert.deepEqual(claude, oneAnswer({ engine: 'anthropic', categoryChecks: 3, named: 2, brandChecks: 2, recognised: 2, cited: 1, failed: 0, skipped: 1 }));
  // Gemini: the search failures and skip only; the plain failure and the NULL-mode skip are not counted.
  const gemini = body.totals.find(t => t.engine === 'gemini');
  assert.deepEqual([gemini.failed, gemini.skipped], [2, 1]);
  // One list of other names, from web search answers only: the plain answer's names never show.
  assert.deepEqual(body.otherNames, [
    { name: 'Harbour Lane', count: 4, tracked: false }, { name: 'Example Books', count: 1, tracked: true }, { name: 'Search Only Firm', count: 1, tracked: false },
  ]);
  const chatgpt = body.totals.find(t => t.engine === 'openai');
  assert.deepEqual([chatgpt.categoryChecks, chatgpt.named, chatgpt.cited], [2, 0, 0]);
  const monday = body.daily.filter(d => d.day === '2026-11-16');
  assert.deepEqual(monday.map(d => [d.engine, d.categoryChecks, d.brandChecks, d.cited, d.failed]), [['anthropic', 1, 1, 1, 0], ['openai', 1, 0, 0, 0], ['gemini', 0, 0, 0, 1]]);
  // The plain-only Tuesday and the NULL-mode Wednesday have no daily rows: they read as days with no checks.
  assert.deepEqual(body.daily.filter(d => d.day === '2026-11-17' || d.day === '2026-11-18'), []);
  // The cost-cap flag still reads the stored skips (the probe is unchanged).
  assert.equal(body.costCapped, true);
  // The last check is the latest web search row: the plain 17th and NULL-mode 18th are later, but not checks here.
  assert.equal(body.lastCheckAt, '2026-11-16T06:00:00.000Z');
  // An old SEARCH_DAYS var left in an environment changes nothing.
  const withVar = (await counted({ ...env, SEARCH_DAYS: '1,5' }, `/api/dashboard/overview?from=${FROM}&to=${TO}`, await signIn(env, ids.a))).body;
  assert.deepEqual(withVar.totals, body.totals);
});

test('prompts: every count is of web search checks only; a removed question checked only without search is not listed; still 3 D1 calls', async () => {
  const { env, ids } = await searchWorld();
  const { calls, body } = await counted(env, `/api/dashboard/prompts?from=${FROM}&to=${TO}`, await signIn(env, ids.a));
  assert.equal(calls, 3);
  const row = (p, e) => body.rows.find(r => r.promptId === p && r.engine === e);
  // The plain answer on the 17th is later, but the latest is the latest web search answer.
  // Phase 12C: one answer per check, so the answer counts equal the check counts.
  const day = positive => ({ day: '2026-11-16', positive, answers: 1, positiveAnswers: positive ? 1 : 0, positionAvg: null });
  const ans = (answers, positiveAnswers, citedAnswers = 0) => ({ answers, positiveAnswers, citedAnswers, positionAvg: null });
  assert.deepEqual(row(ids.p1, 'anthropic'), {
    promptId: ids.p1, engine: 'anthropic', checked: 3, positive: 2, cited: 1, failed: 0, skipped: 1, skippedNoSearchUsed: 0, skippedNoSearch: 0, skippedNotShown: 0, skippedQuota: 0, latest: day(true), ...ans(3, 2, 1),
  });
  assert.deepEqual(row(ids.p1, 'openai'), { promptId: ids.p1, engine: 'openai', checked: 2, positive: 0, cited: 0, failed: 0, skipped: 0, skippedNoSearchUsed: 0, skippedNoSearch: 0, skippedNotShown: 0, skippedQuota: 0, latest: day(false), ...ans(2, 0) });
  assert.deepEqual(row(ids.p2, 'anthropic'), { promptId: ids.p2, engine: 'anthropic', checked: 2, positive: 2, cited: 0, failed: 0, skipped: 0, skippedNoSearchUsed: 0, skippedNoSearch: 0, skippedNotShown: 0, skippedQuota: 0, latest: day(true), ...ans(2, 2) });
  assert.deepEqual(row(ids.p2, 'gemini'), { promptId: ids.p2, engine: 'gemini', checked: 0, positive: 0, cited: 0, failed: 0, skipped: 0, skippedNoSearchUsed: 0, skippedNoSearch: 0, skippedNotShown: 0, skippedQuota: 0, latest: null, ...ans(0, 0) });
  const gemini = row(ids.p1, 'gemini');
  assert.deepEqual([gemini.checked, gemini.failed, gemini.skipped], [1, 2, 1]);
  assert.ok(body.rows.every(r => !('search' in r) && !('plain' in r)));
  assert.ok(!body.prompts.some(p => p.id === ids.offPlain));
});

test('prompts drill-down: web search answers and their sources, at most 20, as plain strings; a plain-only day reads as no check; still 2 D1 calls', async () => {
  const { env, ids } = await searchWorld();
  const cookie = await signIn(env, ids.a);
  const { calls, body } = await counted(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-16`, cookie);
  assert.equal(calls, 2);
  assert.deepEqual(body.answers.map(a => [a.engine, a.mode, a.status]), [['anthropic', 'search', 'ok'], ['openai', 'search', 'ok'], ['gemini', 'search', 'failed']]);
  assert.deepEqual(body.answers[0].citations, [
    { url: 'https://www.sampleledgerco.example/services', domain: 'www.sampleledgerco.example', title: 'Services' },
    { url: 'https://directory.example/x', domain: 'directory.example', title: 'A directory' },
  ]);
  assert.deepEqual(body.answers[2].citations, []);
  // The plain-only Tuesday: no answer and no other names, as on a day with no check.
  const plain = await counted(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-17`, cookie);
  assert.equal(plain.calls, 2);
  assert.deepEqual(plain.body.answers.map(a => [a.engine, a.status, a.mode, a.answer, a.otherNames]), [
    ['anthropic', null, null, null, []], ['openai', null, null, null, []], ['gemini', null, null, null, []],
  ]);
  const nullMode = (await counted(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-18`, cookie)).body;
  assert.deepEqual(nullMode.answers.map(a => a.status), [null, null, null]);
  // A search answer with no sources lists none.
  const brandDay = (await counted(env, `/api/dashboard/prompts?prompt=${ids.p2}&day=2026-11-16`, cookie)).body;
  assert.deepEqual([brandDay.answers[0].mode, brandDay.answers[0].citations], ['search', []]);
  // More than 20 stored, malformed entries and non-string values: cut to 20, every value a string.
  const many = Array.from({ length: 25 }, (_, i) => ({ url: `https://s${i}.example/`, domain: `s${i}.example`, title: i === 0 ? 7 : `Source ${i}` }));
  await run(env.DB, 'UPDATE checks SET citations_json = ? WHERE id = ?', JSON.stringify([null, 'x', ...many]), ids.s1);
  const cut = (await counted(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-16`, cookie)).body.answers[0].citations;
  assert.equal(cut.length, 20);
  assert.deepEqual(cut[0], { url: 'https://s0.example/', domain: 's0.example', title: '' });
  assert.ok(cut.every(c => typeof c.url === 'string' && typeof c.domain === 'string' && typeof c.title === 'string'));
  await run(env.DB, "UPDATE checks SET citations_json = 'not json' WHERE id = ?", ids.s1);
  assert.deepEqual((await counted(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-16`, cookie)).body.answers[0].citations, []);
});

test('Phase 12F: the day view gives each answer\'s cited sources (cited_json) beside the returned ones, null when none were recorded; still 2 D1 calls', async () => {
  const { env, ids } = await searchWorld();
  const cookie = await signIn(env, ids.a);
  const url = `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-16`;
  // Stored before cited sources were recorded: null, on the entry and on its answer 1.
  let { calls, body } = await counted(env, url, cookie);
  assert.equal(calls, 2);
  assert.deepEqual([body.answers[0].citedSources, body.answers[0].runs[0].citedSources], [null, null]);
  // One of the two returned sources cited: only that one in citedSources; citations unchanged.
  const cited = [{ url: 'https://directory.example/x', domain: 'directory.example', title: 'A directory' }];
  await run(env.DB, 'UPDATE checks SET cited_json = ? WHERE id = ?', JSON.stringify(cited), ids.s1);
  ({ calls, body } = await counted(env, url, cookie));
  assert.equal(calls, 2);
  assert.deepEqual(body.answers[0].citedSources, cited);
  assert.deepEqual(body.answers[0].runs[0].citedSources, cited);
  assert.equal(body.answers[0].citations.length, 2);
  // An answer that cited nothing: [], not null.
  await run(env.DB, "UPDATE checks SET cited_json = '[]' WHERE id = ?", ids.s1);
  assert.deepEqual((await counted(env, url, cookie)).body.answers[0].citedSources, []);
});

test('Phase 12C: answers beside checks: several answers per check, old rows as one answer, plain rows never; multiRunFrom; every answer in the day view and the names; same D1 calls', async () => {
  const { env, ids } = await searchWorld();
  // 16 Nov: Claude's check of p1 has two more answers: answer 2 names the brand third, answer 3 does not name it.
  await addRuns(env.DB, ids.s1, { position1: 1, answers: [
    { positive: 1, position: 3, answer: 'Second answer.', names: [['Run Two Firm', false], ['Harbour Lane', false]] },
    { positive: 0, answer: 'Third answer.', names: [['Run Three Firm', false]] },
  ] });
  // A plain row from before the switch with run columns set anyway: still never counted.
  await run(env.DB, "UPDATE checks SET runs = 3, runs_ok = 3, runs_named = 3, position_sum = 3, position_n = 3 WHERE mode = 'plain'");
  const cookie = await signIn(env, ids.a);

  const over = await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, cookie);
  assert.equal(over.calls, 3);
  const claude = over.body.totals.find(t => t.engine === 'anthropic');
  // Checks are unchanged (answer 1); answers add answers 2 and 3 of the 16th.
  assert.deepEqual(claude, {
    engine: 'anthropic', categoryChecks: 3, named: 2, brandChecks: 2, recognised: 2, cited: 1, failed: 0, skipped: 1,
    categoryAnswers: 5, namedAnswers: 3, brandAnswers: 2, recognisedAnswers: 2, citedAnswers: 1, positionSum: 4, positionN: 2, answers: 7, positiveAnswers: 5,
    notShown: 0, quota: 0,
  });
  const monday = over.body.daily.find(d => d.day === '2026-11-16' && d.engine === 'anthropic');
  assert.deepEqual([monday.categoryChecks, monday.categoryAnswers, monday.namedAnswers, monday.positionSum, monday.positionN], [1, 3, 2, 4, 2]);
  // Earlier days are one answer per check, so the first day with more answers than checks is the 16th.
  assert.equal(over.body.multiRunFrom, '2026-11-16');
  assert.equal((await counted(env, `/api/dashboard/overview?from=2026-11-17&to=${TO}`, cookie)).body.multiRunFrom, null, 'a window after it holds no such day');
  // The marker is the true first day, so it never moves with the window: none when no earlier day of the window has answers.
  assert.equal((await counted(env, `/api/dashboard/overview?from=2026-11-16&to=${TO}`, cookie)).body.multiRunFrom, null, 'a window that starts on it shows no change');
  await run(env.DB, "UPDATE daily_rollups SET category_runs = category_runs + 2 WHERE day = '2026-11-17' AND engine = 'anthropic'");
  assert.equal((await counted(env, `/api/dashboard/overview?from=2026-11-17&to=${TO}`, cookie)).body.multiRunFrom, null, 'a later several-answer day is not the first');
  assert.equal((await counted(env, '/api/dashboard/overview?from=2026-11-01&to=2026-11-15', cookie)).body.multiRunFrom, null, 'nor one before it');
  // Every answer's names: Harbour Lane gains answer 2; the names only answers 2 and 3 gave are counted too.
  const names = Object.fromEntries(over.body.otherNames.map(n => [n.name, n.count]));
  assert.deepEqual([names['Harbour Lane'], names['Run Two Firm'], names['Run Three Firm'], names['Plain Only Firm']], [5, 1, 1, undefined]);

  const grid = await counted(env, `/api/dashboard/prompts?from=${FROM}&to=${TO}`, cookie);
  assert.equal(grid.calls, 3);
  const row = grid.body.rows.find(r => r.promptId === ids.p1 && r.engine === 'anthropic');
  assert.deepEqual(row, {
    promptId: ids.p1, engine: 'anthropic', checked: 3, positive: 2, cited: 1, failed: 0, skipped: 1, skippedNoSearchUsed: 0, skippedNoSearch: 0, skippedNotShown: 0, skippedQuota: 0,
    latest: { day: '2026-11-16', positive: true, answers: 3, positiveAnswers: 2, positionAvg: 2 },
    answers: 5, positiveAnswers: 3, citedAnswers: 1, positionAvg: 2,
  });
  // Failed rows have no answers; the plain row's run columns are not read.
  const gemini = grid.body.rows.find(r => r.promptId === ids.p1 && r.engine === 'gemini');
  assert.deepEqual([gemini.answers, gemini.positiveAnswers, gemini.positionAvg], [1, 1, null]);

  const day = await counted(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-16`, cookie);
  assert.equal(day.calls, 2);
  const a = day.body.answers[0];
  // The entry's own fields stay answer 1's, with answer 1's names only.
  assert.deepEqual([a.status, a.named, a.otherNames.map(n => n.name)], ['ok', true, ['Search Only Firm', 'Harbour Lane']]);
  assert.deepEqual(a.runs.map(r => [r.run, r.status, r.answer, r.named, r.recognised, r.position, r.otherNames.map(n => n.name)]), [
    [1, 'ok', 'An answer.', true, null, 1, ['Search Only Firm', 'Harbour Lane']],
    [2, 'ok', 'Second answer.', true, null, 3, ['Run Two Firm', 'Harbour Lane']],
    [3, 'ok', 'Third answer.', false, null, null, ['Run Three Firm']],
  ]);
  assert.equal(a.runs[0].citations.length, 2);
  assert.deepEqual(a.runs[1].citations, []);
  // ChatGPT has one answer; Gemini's failed check is one failed answer.
  assert.deepEqual(day.body.answers.map(x => x.runs.map(r => r.status)), [['ok', 'ok', 'ok'], ['ok'], ['failed']]);
  // Another account's answers stay out: account B cannot read A's day, and A's answers 2 and 3 never show to B.
  assert.equal((await get(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-16`, await signIn(env, ids.b))).status, 404);
});

test('12R: the site cited in answer 2 or 3 counts in the grid: cited is the days with such an answer, citedAnswers the answers', async () => {
  const { env, ids } = await searchWorld();
  const cookie = await signIn(env, ids.a);
  const row = async () => (await counted(env, `/api/dashboard/prompts?from=${FROM}&to=${TO}`, cookie)).body.rows.find(r => r.promptId === ids.p1 && r.engine === 'anthropic');
  await run(env.DB, 'UPDATE checks SET cited = 0 WHERE id = ?', ids.s1);
  assert.deepEqual([(await row()).cited, (await row()).citedAnswers], [0, 0]);
  await addRuns(env.DB, ids.s1, { answers: [{ cited: 1, answer: 'Second.' }, { cited: 1, answer: 'Third.' }] });
  assert.deepEqual([(await row()).cited, (await row()).citedAnswers], [1, 2]);
});

test('12R: the overview reads no checks rows for the Google quota unless the account has the Google engine', async () => {
  const { env, ids } = await searchWorld();
  const cookie = await signIn(env, ids.a);
  const seen = [];
  const DB = { ...env.DB, prepare: sql => { seen.push(sql); return env.DB.prepare(sql); } };
  const quotaReads = () => seen.filter(q => q.includes("error = 'quota'")).length;
  const ask = () => worker.fetch(new Request(`${SITE}/api/dashboard/overview?from=${FROM}&to=${TO}`, { headers: { Cookie: cookie } }), { ...env, DB }, {});
  assert.equal((await ask()).status, 200);
  assert.equal(quotaReads(), 0);
  await run(env.DB, `UPDATE accounts SET limits_json = '{"extraEngines":["aioverview"]}' WHERE id = ?`, ids.a);
  assert.equal((await ask()).status, 200);
  assert.equal(quotaReads(), 1);
});

test('cross-account: the search counts, cited counts and sources of another account never show', async () => {
  const { env, ids } = await searchWorld();
  const cookieA = await signIn(env, ids.a);
  const cookieB = await signIn(env, ids.b);
  const over = (await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, cookieA)).body;
  const grid = (await counted(env, `/api/dashboard/prompts?from=${FROM}&to=${TO}`, cookieA)).body;
  const day = (await counted(env, `/api/dashboard/prompts?prompt=${ids.p1}&day=2026-11-16`, cookieA)).body;
  for (const body of [over, grid, day]) {
    const s = JSON.stringify(body);
    assert.ok(!s.includes('otherfirm.example') && !s.includes('B secret source') && !s.includes('Account B') && !s.includes('B Search Name'), s.slice(0, 80));
  }
  assert.ok(!over.totals.some(t => t.engine === 'perplexity'));
  // A cannot read B's search answer by its prompt id; B reads its own, with its source.
  const res = await get(env, `/api/dashboard/prompts?prompt=${ids.pB}&day=2026-11-16`, cookieA);
  assert.equal(res.status, 404);
  const b = (await counted(env, `/api/dashboard/prompts?prompt=${ids.pB}&day=2026-11-16`, cookieB)).body;
  const perplexity = b.answers.find(a => a.engine === 'perplexity');
  assert.deepEqual([perplexity.mode, perplexity.citations.map(c => c.title)], ['search', ['B secret source']]);
  const bOver = (await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, cookieB)).body;
  assert.deepEqual(bOver.totals.map(t => [t.engine, t.categoryChecks, t.cited]), [['anthropic', 0, 0], ['openai', 0, 0], ['perplexity', 2, 1], ['gemini', 0, 0]]);
  assert.deepEqual(bOver.otherNames, [{ name: 'B Only Name', count: 1, tracked: false }, { name: 'B Search Name', count: 1, tracked: false }]);
  assert.ok(!JSON.stringify(over.otherNames).includes('B '), 'A gets none of B’s names');
  const bGrid = (await counted(env, `/api/dashboard/prompts?from=${FROM}&to=${TO}`, cookieB)).body;
  assert.ok(!JSON.stringify(bGrid).includes('Sample Ledger'));
  assert.deepEqual(bGrid.rows.find(r => r.engine === 'perplexity').cited, 1);
});

// --- GET /api/dashboard/reports ---

const addReport = (env, account, brand, month, status, sentAt, text) => run(env.DB,
  'INSERT INTO reports (account_id, brand_id, month, status, subject, html, text, created_at, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)',
  account, brand, month, status, `Subject ${month}`, '<p>html</p>', text, sentAt);

test('reports: the list holds sent reports of the signed-in account only, newest first, without text; 2 D1 calls', async () => {
  const { env, ids } = await world();
  await addReport(env, ids.a, ids.brandA, '2026-10', 'sent', Date.UTC(2026, 10, 3, 9), 'October text\nline two');
  await addReport(env, ids.a, ids.brandA2, '2026-11', 'sent', Date.UTC(2026, 11, 4, 9), 'November text, second brand');
  await addReport(env, ids.a, ids.brandA, '2026-11', 'draft', null, 'A draft the customer must not see');
  await addReport(env, ids.a, ids.oldBrand, '2026-09', 'failed', null, null);
  await addReport(env, ids.a, ids.oldBrand, '2026-08', 'sending', null, 'Being sent: not shown until it is sent');
  await addReport(env, ids.b, ids.brandB, '2026-11', 'sent', Date.UTC(2026, 11, 2, 9), 'Account B secret report');
  const cookie = await signIn(env, ids.a);

  assert.equal((await get(env, '/api/dashboard/reports')).status, 401);
  assert.equal((await get(env, '/api/dashboard/reports', cookie, 'POST')).status, 405);
  const { res, calls, body } = await counted(env, '/api/dashboard/reports', cookie);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(calls, 2, 'the session and one query');
  assert.deepEqual(body, { reports: [
    { id: 2, month: '2026-11', brand: { id: ids.brandA2, name: 'Second Ledger' }, sentAt: '2026-12-04T09:00:00.000Z' },
    { id: 1, month: '2026-10', brand: { id: ids.brandA, name: 'Sample Ledger Co' }, sentAt: '2026-11-03T09:00:00.000Z' },
  ] });
  // Account B sees its own report and nothing of A's; no query parameter can widen that.
  const other = (await counted(env, `/api/dashboard/reports?account=${ids.a}&brand=${ids.brandA}`, await signIn(env, ids.b))).body;
  assert.deepEqual(other.reports.map(r => [r.month, r.brand.name]), [['2026-11', 'Other Firm']]);
  // An account with no sent report gets an empty list.
  const empty = await addAccount(env.DB, { email: 'c@brand.test' });
  assert.deepEqual((await counted(env, '/api/dashboard/reports', await signIn(env, empty))).body, { reports: [] });
  // The list is not cut at 24: 30 sent reports all show.
  for (let i = 0; i < 30; i++) {
    const month = `${2000 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
    await addReport(env, ids.b, ids.brandB, month, 'sent', i, `r${i}`);
  }
  assert.equal((await counted(env, '/api/dashboard/reports', await signIn(env, ids.b))).body.reports.length, 31);
});

test('reports: ?id= returns one sent report’s text, for its own account only; anything else answers 404 or 400', async () => {
  const { env, ids } = await world();
  await addReport(env, ids.a, ids.brandA, '2026-10', 'sent', Date.UTC(2026, 10, 3, 9), 'October text\nline two');
  await addReport(env, ids.a, ids.brandA, '2026-11', 'draft', null, 'A draft');
  await addReport(env, ids.b, ids.brandB, '2026-11', 'sent', Date.UTC(2026, 11, 2, 9), 'Account B secret report');
  const cookieA = await signIn(env, ids.a);
  const { res, calls, body } = await counted(env, '/api/dashboard/reports?id=1', cookieA);
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  assert.deepEqual(body, { id: 1, month: '2026-10', brand: { id: ids.brandA, name: 'Sample Ledger Co' }, sentAt: '2026-11-03T09:00:00.000Z', text: 'October text\nline two' });
  // Another account's report, a draft and a missing id all answer the same 404, and reveal nothing.
  for (const id of [3, 2, 99]) {
    const out = await counted(env, `/api/dashboard/reports?id=${id}`, cookieA);
    assert.deepEqual([out.res.status, out.body], [404, { error: 'not_found' }], String(id));
  }
  assert.equal((await counted(env, '/api/dashboard/reports?id=3', await signIn(env, ids.b))).body.text, 'Account B secret report');
  for (const bad of ['0', 'abc', '1e3', '']) {
    const out = await counted(env, `/api/dashboard/reports?id=${bad}`, cookieA);
    assert.deepEqual([out.res.status, out.body], [400, { error: 'invalid_id' }], bad);
  }
});

test('overview: notes show only for the latest month whose report for that brand was sent', async () => {
  const { env, ids } = await world();
  const note = (month, text) => run(env.DB, "INSERT INTO team_notes (brand_id, month, kind, position, engine, status, text, created_at) VALUES (?, ?, 'readability', 1, NULL, NULL, ?, 1)", ids.brandA, month, text);
  await note('2026-09', 'September finding');
  await note('2026-10', 'October finding');
  await note('2026-11', 'November finding, report still a draft');
  const cookie = await signIn(env, ids.a);
  const notes = async () => (await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, cookie)).body.notes;
  assert.equal(await notes(), null, 'no report sent yet: no notes');
  await addReport(env, ids.a, ids.brandA, '2026-11', 'draft', null, 'draft');
  await addReport(env, ids.a, ids.brandA, '2026-10', 'sent', 1, 'sent');
  assert.deepEqual(await notes(), { month: '2026-10', readability: ['October finding'], recommendations: [], descriptions: [] });
  // Another brand's sent report does not release this brand's notes.
  await addReport(env, ids.a, ids.brandA2, '2026-11', 'sent', 1, 'other brand');
  assert.equal((await notes()).month, '2026-10');
  await run(env.DB, "UPDATE reports SET status = 'sent' WHERE brand_id = ? AND month = '2026-11'", ids.brandA);
  assert.equal((await notes()).month, '2026-11');
});

// --- Google AI Overviews (Phase 12D) ---

test('Google AI Overviews: an extraEngines account sees the engine last; not shown and the monthly limit are counted apart from results, never as Not named; same D1 calls', async () => {
  const db = createD1();
  const env = { ...ENV, DB: db };
  const a = await addAccount(db, { email: 'pilot@brand.test' });
  await run(db, `UPDATE accounts SET limits_json = '{"extraEngines":["aioverview"]}' WHERE id = ?`, a);
  const b = await addBrand(db, a, 'Pilot Co');
  const p = await addPrompt(db, a, b, 'category', 'Which firms?');
  const g = { account: a, brand: b, prompt: p, kind: 'category', engine: 'aioverview' };
  await addCheck(db, { ...g, day: '2026-11-16', positive: 1 });
  await addCheck(db, { ...g, day: '2026-11-18', status: 'skipped', error: 'not_shown' });
  await run(db, "UPDATE daily_rollups SET not_shown = 1 WHERE engine = 'aioverview' AND day = '2026-11-18'");
  await addCheck(db, { ...g, day: '2026-11-20', status: 'skipped', error: 'quota' });
  await addCheck(db, { ...g, engine: 'anthropic', day: '2026-11-20', status: 'skipped', error: 'cost_cap' });
  const cookie = await signIn(env, a);

  const over = await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, cookie);
  assert.equal(over.calls, 3);
  assert.deepEqual(over.body.engines.map(e => [e.id, e.label, e.shortLabel]).at(-1), ['aioverview', 'Google AI Overviews', 'Google AIO']);
  const google = over.body.totals.find(t => t.engine === 'aioverview');
  assert.deepEqual([google.categoryChecks, google.named, google.skipped, google.notShown, google.quota, google.answers], [1, 1, 2, 1, 1, 1]);
  assert.deepEqual(over.body.daily.filter(d => d.engine === 'aioverview').map(d => [d.day, d.categoryChecks, d.skipped, d.notShown, d.quota]),
    [['2026-11-16', 1, 0, 0, 0], ['2026-11-18', 0, 1, 1, 0], ['2026-11-20', 0, 1, 0, 1]]);
  const claude = over.body.totals.find(t => t.engine === 'anthropic');
  assert.deepEqual([claude.skipped, claude.notShown, claude.quota], [1, 0, 0], 'a cost-cap skip is neither');

  const grid = await counted(env, `/api/dashboard/prompts?from=${FROM}&to=${TO}`, cookie);
  assert.equal(grid.calls, 3);
  const row = grid.body.rows.find(r => r.engine === 'aioverview');
  assert.deepEqual([row.checked, row.positive, row.skipped, row.skippedNotShown, row.skippedQuota], [1, 1, 2, 1, 1]);

  // The day view carries the reason, so the page can say which it was.
  const view = await counted(env, `/api/dashboard/prompts?prompt=${p}&day=2026-11-18`, cookie);
  const entry = view.body.answers.find(x => x.engine === 'aioverview');
  assert.deepEqual([entry.status, entry.error, entry.answer, entry.named], ['skipped', 'not_shown', null, null]);

  // Another account without extraEngines never sees the engine.
  const other = await addAccount(db, { email: 'other@brand.test' });
  await addBrand(db, other, 'Other Co');
  const plain = await counted(env, `/api/dashboard/overview?from=${FROM}&to=${TO}`, await signIn(env, other));
  assert.ok(!plain.body.engines.some(e => e.id === 'aioverview'));
});
