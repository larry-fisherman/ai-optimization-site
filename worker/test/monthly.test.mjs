// Team notes (POST /api/admin/notes) and the monthly summary (worker/lib/monthly.js). In-memory SQLite with the
// real migrations; fake secrets only; nothing touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './_d1.mjs';
import { fakeQueue, countD1 } from './_queue.mjs';
import { handleAdminAccounts, handleAdminNotes, handleAdminReports, handleAdminTrigger } from '../lib/admin.js';
import {
  buildReport, assembleReport, withNotes, rawExpired, loginUrl, renderMonthly, cellResult, MONTHLY_DISCLAIMER, MONTHLY_DISCLAIMER_PLAIN, MONTHLY_DISCLAIMER_SEARCH,
  isMonth, previousMonth, monthOf, hasModes, citedRows, LEGEND, LEGEND_MODES, LEGEND_RUNS, GOOGLE_NOTE, CITED_RULE_NOTE, runCellResult, hasRuns,
  enqueueMonthly, handleReportMessage, handleReportNotice, NOTICE_DELAY_SECONDS,
} from '../lib/monthly.js';
import { handleQueue, CRON_CLEANUP } from '../lib/pipeline.js';
import { cleanupTracking } from '../lib/retention.js';
import { DISCLAIMER } from '../lib/report.js';
import { RESEND_URL } from '../lib/resend.js';
import { fakeMessage } from './_queue.mjs';
import worker, { runScheduled } from '../index.js';

// Fake values only: never real keys.
const BASE_ENV = {
  ENGINES_STARTER: 'anthropic,openai,gemini',
  ENGINES_GROWTH: 'anthropic,openai,perplexity,gemini',
  ENGINES_PRO: 'anthropic,openai,perplexity,gemini',
  ADMIN_API_TOKEN: 'fake-admin-token',
  TRACKING_ENABLED: 'true',
  RAW_RETENTION_DAYS: '90', ROLLUP_RETENTION_DAYS: '730', CANCELLED_RETENTION_DAYS: '30',
  OWNER_NOTIFY_EMAIL: 'owner@legible.test', RESEND_API_KEY: 'fake-resend-key',
  REPORT_SEND_MODE: 'owner_first',
};
const NOW = Date.UTC(2026, 11, 2, 3, 0, 0);
const makeEnv = (patch = {}) => ({ ...BASE_ENV, DB: createD1(), RUN_QUEUE: fakeQueue(), ...patch });
const rows = async (env, sql, ...args) => (await env.DB.prepare(sql).bind(...args).all()).results;
const adminReq = (path, body, token = 'fake-admin-token') => new Request(`https://site.test${path}`, {
  method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
});

async function setup(env, body, now = NOW) {
  const res = await handleAdminAccounts(adminReq('/api/admin/accounts', body), env, {}, { now });
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  return out;
}

const SEED = {
  email: 'owner@brand.test', tier: 'starter',
  brands: [{
    name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['Sample Ledger'],
    prompts: [
      { kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?' },
      { kind: 'brand', text: 'What do you know about Sample Ledger Co.?' },
    ],
    competitors: [{ name: 'Example Books & Tax', aliases: ['Example Books'] }],
  }],
};

// --- Team notes ---

const NOTES = {
  brandId: 1,
  month: '2026-11',
  readability: ['The services list is an image.', '  No   structured data on the homepage. '],
  recommendations: ['State the service, the customer and the area in the first sentence.'],
  descriptions: [{ engine: 'gemini', status: 'outdated', text: 'Lists payroll, which stopped this year.' }, { engine: 'anthropic', status: 'correct', text: 'A bookkeeping firm in Anytown.' }],
};

test('notes: owner only, routed without an Origin', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  assert.equal((await worker.fetch(adminReq('/api/admin/notes', NOTES, null), env, {})).status, 401);
  assert.equal((await worker.fetch(adminReq('/api/admin/notes', NOTES, 'wrong'), env, {})).status, 401);
  assert.equal((await worker.fetch(adminReq('/api/admin/notes', NOTES), { ...env, ADMIN_API_TOKEN: '' }, {})).status, 503);
  assert.equal((await worker.fetch(new Request('https://site.test/api/admin/notes'), env, {})).status, 405);
  assert.equal((await rows(env, 'SELECT * FROM team_notes')).length, 0);
  const res = await worker.fetch(adminReq('/api/admin/notes', NOTES), env, {});
  assert.equal(res.status, 200);
});

test('notes: stored in order, cleaned, and replaced as a whole for that brand and month; 2 D1 calls', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const db = countD1(env.DB);
  const res = await handleAdminNotes(adminReq('/api/admin/notes', NOTES), { ...env, DB: db }, {}, { now: NOW });
  assert.equal(res.status, 200);
  assert.equal(db.counter.calls, 2);
  assert.deepEqual(await res.json(), {
    ok: true, brand: { id: 1, name: 'Sample Ledger Co.' }, month: '2026-11',
    readability: ['The services list is an image.', 'No structured data on the homepage.'],
    recommendations: ['State the service, the customer and the area in the first sentence.'],
    descriptions: [{ engine: 'gemini', status: 'outdated', text: 'Lists payroll, which stopped this year.' }, { engine: 'anthropic', status: 'correct', text: 'A bookkeeping firm in Anytown.' }],
  });
  assert.deepEqual(await rows(env, 'SELECT brand_id, month, kind, position, engine, status, text, created_at FROM team_notes ORDER BY id'), [
    { brand_id: 1, month: '2026-11', kind: 'readability', position: 1, engine: null, status: null, text: 'The services list is an image.', created_at: NOW },
    { brand_id: 1, month: '2026-11', kind: 'readability', position: 2, engine: null, status: null, text: 'No structured data on the homepage.', created_at: NOW },
    { brand_id: 1, month: '2026-11', kind: 'recommendation', position: 1, engine: null, status: null, text: 'State the service, the customer and the area in the first sentence.', created_at: NOW },
    { brand_id: 1, month: '2026-11', kind: 'description', position: 1, engine: 'gemini', status: 'outdated', text: 'Lists payroll, which stopped this year.', created_at: NOW },
    { brand_id: 1, month: '2026-11', kind: 'description', position: 2, engine: 'anthropic', status: 'correct', text: 'A bookkeeping firm in Anytown.', created_at: NOW },
  ]);
  // Another month is its own set; the same month again replaces it, and a missing list clears that kind.
  await handleAdminNotes(adminReq('/api/admin/notes', { ...NOTES, month: '2026-10' }), env, {}, { now: NOW });
  const again = await handleAdminNotes(adminReq('/api/admin/notes', { brandId: 1, month: '2026-11', readability: ['Only this one.'] }), env, {}, { now: NOW + 1 });
  assert.equal(again.status, 200);
  assert.deepEqual(await rows(env, "SELECT kind, text FROM team_notes WHERE month = '2026-11' ORDER BY id"), [{ kind: 'readability', text: 'Only this one.' }]);
  assert.equal((await rows(env, "SELECT id FROM team_notes WHERE month = '2026-10'")).length, 5);
});

test('notes: bad input is refused and nothing is written; an unknown brand answers 404', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const long = 'x'.repeat(501);
  const eleven = Array.from({ length: 11 }, (_, i) => `Finding ${i + 1}.`);
  for (const [patch, error, extra] of [
    [{ brandId: 0 }, 'invalid_brand_id'],
    [{ brandId: '1' }, 'invalid_brand_id'],
    [{ month: '2026-13' }, 'invalid_month'],
    [{ month: '2026-11-01' }, 'invalid_month'],
    [{ month: undefined }, 'invalid_month'],
    [{ month: '2027-01' }, 'invalid_month'], // after the current UTC month (December 2026)
    [{ readability: 'one finding' }, 'invalid_readability'],
    [{ readability: eleven }, 'invalid_readability'],
    [{ readability: ['ok', long] }, 'invalid_readability', { index: 1 }],
    [{ recommendations: ['   '] }, 'invalid_recommendations', { index: 0 }],
    [{ recommendations: [42] }, 'invalid_recommendations', { index: 0 }],
    [{ descriptions: [{ engine: 'bing', status: 'correct', text: 'x' }] }, 'invalid_engine', { index: 0 }],
    [{ descriptions: [{ engine: 'gemini', status: 'verified', text: 'x' }] }, 'invalid_status', { index: 0 }],
    [{ descriptions: [{ engine: 'gemini', status: 'correct', text: long }] }, 'invalid_description_text', { index: 0 }],
    [{ descriptions: [{ engine: 'gemini', status: 'correct', text: 'a' }, { engine: 'gemini', status: 'outdated', text: 'b' }] }, 'duplicate_engine', { index: 1 }],
    [{ descriptions: ['gemini'] }, 'invalid_descriptions', { index: 0 }],
  ]) {
    const res = await handleAdminNotes(adminReq('/api/admin/notes', { ...NOTES, ...patch }), env, {}, { now: NOW });
    assert.equal(res.status, 400, error);
    const out = await res.json();
    assert.equal(out.error, error, JSON.stringify(patch));
    if (extra) assert.equal(out.index, extra.index, error);
  }
  const missing = await handleAdminNotes(adminReq('/api/admin/notes', { ...NOTES, brandId: 99 }), env, {}, { now: NOW });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'brand_not_found');
  assert.equal((await rows(env, 'SELECT id FROM team_notes')).length, 0);
  // Exactly 10 of 500 characters each is fine.
  const ten = Array.from({ length: 10 }, () => 'y'.repeat(500));
  const ok = await handleAdminNotes(adminReq('/api/admin/notes', { ...NOTES, readability: ten, recommendations: ten }), env, {}, { now: NOW });
  assert.equal(ok.status, 200);
});

// --- The report's data (buildReport) ---

const run = (env, sql, ...args) => env.DB.prepare(sql).bind(...args).run();
// One check row with its mentions and rollup, as the pipeline stores them.
// `mode` is 'search' (every check since Phase 12A-2, the default), 'plain' or null (rows from before the switch, and
// from before migrations/0008); a 'search' check may carry `cited` (0 or 1), counted in the rollup's search columns
// (search_failed and search_skipped included) as the pipeline does, and its answer counters (migrations/0012) one
// answer per search check, as the 0012 backfill and RUNS_PER_CHECK=1 store them.
async function addCheck(env, { account = 1, brand = 1, prompt, kind, engine, day, status = 'ok', positive = 0, names = [], mode = 'search', cited = null }) {
  const category = kind === 'category';
  const ok = status === 'ok';
  const res = await run(env, `INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, model, status, error, answer, named, recognised, latency_ms, cost_micros, created_at, mode, citations_json, cited)
    VALUES (?, ?, ?, ?, ?, 'model-x', ?, ?, ?, ?, ?, 10, 5, ?, ?, ?, ?)`, account, brand, prompt, engine, day, status, ok ? null : `${engine}_500`, ok ? 'An answer.' : null,
  ok && category ? positive : null, ok && !category ? positive : null, Date.parse(`${day}T06:00:00Z`), mode, mode === 'search' && ok ? '[]' : null, cited);
  for (const [name, tracked] of names) await run(env, 'INSERT INTO mentions (check_id, brand_id, run_date, name, tracked) VALUES (?, ?, ?, ?, ?)', res.meta.last_row_id, brand, day, name, tracked ? 1 : 0);
  const s = ok && mode === 'search';
  await run(env, `INSERT INTO daily_rollups (brand_id, engine, day, category_checks, named, brand_checks, recognised, failed, skipped,
      search_category_checks, search_named, search_brand_checks, search_recognised, cited, search_failed, search_skipped,
      category_runs, named_runs, brand_runs, recognised_runs, cited_runs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(brand_id, engine, day) DO UPDATE SET category_checks = category_checks + excluded.category_checks, named = named + excluded.named,
    brand_checks = brand_checks + excluded.brand_checks, recognised = recognised + excluded.recognised, failed = failed + excluded.failed, skipped = skipped + excluded.skipped,
    search_category_checks = search_category_checks + excluded.search_category_checks, search_named = search_named + excluded.search_named,
    search_brand_checks = search_brand_checks + excluded.search_brand_checks, search_recognised = search_recognised + excluded.search_recognised, cited = cited + excluded.cited,
    search_failed = search_failed + excluded.search_failed, search_skipped = search_skipped + excluded.search_skipped,
    category_runs = category_runs + excluded.category_runs, named_runs = named_runs + excluded.named_runs, brand_runs = brand_runs + excluded.brand_runs,
    recognised_runs = recognised_runs + excluded.recognised_runs, cited_runs = cited_runs + excluded.cited_runs`,
  brand, engine, day, ok && category ? 1 : 0, ok && category ? positive : 0, ok && !category ? 1 : 0, ok && !category ? positive : 0, status === 'failed' ? 1 : 0, status === 'skipped' ? 1 : 0,
  s && category ? 1 : 0, s && category ? positive : 0, s && !category ? 1 : 0, s && !category ? positive : 0, s && cited === 1 ? 1 : 0,
  mode === 'search' && status === 'failed' ? 1 : 0, mode === 'search' && status === 'skipped' ? 1 : 0,
  s && category ? 1 : 0, s && category ? positive : 0, s && !category ? 1 : 0, s && !category ? positive : 0, s && cited === 1 ? 1 : 0);
  return res.meta.last_row_id;
}

// A snapshot cell of one answer per check (Phase 12C): its answer counts equal its check counts; no position (rows
// from before 12B have none).
const oneAnswerCell = c => ({ ...c, answers: c.checked, positiveAnswers: c.positive, citedAnswers: c.cited, positionAvg: null });

// A Starter brand set up on 20 November: 11 days of checks (a partial month) on its three engines, plus a day of
// October and one of December that the November report must not count. Prompt 1 is a category question, prompt 2
// a question about the brand.
async function partialMonth(env) {
  await setup(env, SEED);
  for (let d = 20; d <= 30; d++) {
    const day = `2026-11-${d}`;
    // Claude names the brand every day; ChatGPT never; Gemini on the first five days only.
    await addCheck(env, { prompt: 1, kind: 'category', engine: 'anthropic', day, positive: 1, names: [['Example Books & Tax', true], ['Harbour Lane', false]] });
    await addCheck(env, { prompt: 1, kind: 'category', engine: 'openai', day, positive: 0, names: [['Harbour Lane', false]] });
    await addCheck(env, d === 30 ? { prompt: 1, kind: 'category', engine: 'gemini', day, status: 'failed' } : { prompt: 1, kind: 'category', engine: 'gemini', day, positive: d < 25 ? 1 : 0 });
    await addCheck(env, { prompt: 2, kind: 'brand', engine: 'anthropic', day, positive: 1 });
    await addCheck(env, { prompt: 2, kind: 'brand', engine: 'openai', day, positive: 0 });
    await addCheck(env, { prompt: 2, kind: 'brand', engine: 'gemini', day, positive: 1 });
  }
  for (const day of ['2026-10-31', '2026-12-01']) {
    await addCheck(env, { prompt: 1, kind: 'category', engine: 'openai', day, positive: 1, names: [['Outside Month', false]] });
  }
}

test('buildReport: a partial month of a Starter brand, engines in plan order, counted in SQL; 2 D1 calls', async () => {
  const env = makeEnv();
  await partialMonth(env);
  await handleAdminNotes(adminReq('/api/admin/notes', NOTES), env, {}, { now: NOW });
  const db = countD1(env.DB);
  const { data } = await buildReport({ ...env, DB: db }, 1, '2026-11');
  assert.equal(db.counter.calls, 2, 'the brand with its account, one batch of aggregates');
  const zero = { cited: 0, failed: 0, skipped: 0 };
  // partialMonth's checks are web search checks (Phase 12A-2): one kind of result, none of them citing the site.
  const search = { cited: 0 };
  assert.deepEqual(data, {
    month: '2026-11',
    monthLabel: 'November 2026',
    brand: { id: 1, name: 'Sample Ledger Co.', domain: 'sampleledger.example' },
    period: { first: '2026-11-20', last: '2026-11-30', days: 11 },
    engines: [{ id: 'anthropic', label: 'Claude' }, { id: 'openai', label: 'ChatGPT (via API)' }, { id: 'gemini', label: 'Gemini' }],
    // Phase 12C: the answer counts beside the check counts (one answer per check here) and results in answers.
    totals: [
      { engine: 'anthropic', label: 'Claude', categoryChecks: 11, named: 11, brandChecks: 11, recognised: 11, ...zero },
      { engine: 'openai', label: 'ChatGPT (via API)', categoryChecks: 11, named: 0, brandChecks: 11, recognised: 0, ...zero },
      { engine: 'gemini', label: 'Gemini', categoryChecks: 10, named: 5, brandChecks: 11, recognised: 11, cited: 0, failed: 1, skipped: 0 },
    ].map(t => ({ ...t, categoryAnswers: t.categoryChecks, namedAnswers: t.named, brandAnswers: t.brandChecks, recognisedAnswers: t.recognised, citedAnswers: t.cited, positionSum: 0, positionN: 0 })),
    rows: [
      { prompt: { id: 1, kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?' }, cells: [
        { engine: 'anthropic', checked: 11, positive: 11, result: 'Named in 11 of 11 answers', ...search, review: null },
        { engine: 'openai', checked: 11, positive: 0, result: 'Not named (0 of 11 answers)', ...search, review: null },
        { engine: 'gemini', checked: 10, positive: 5, result: 'Named in 5 of 10 answers', ...search, review: null },
      ].map(oneAnswerCell) },
      { prompt: { id: 2, kind: 'brand', text: 'What do you know about Sample Ledger Co.?' }, cells: [
        { engine: 'anthropic', checked: 11, positive: 11, result: 'Recognised in 11 of 11 answers', ...search, review: 'described correctly' },
        { engine: 'openai', checked: 11, positive: 0, result: 'Not recognised (0 of 11 answers)', ...search, review: null },
        { engine: 'gemini', checked: 11, positive: 11, result: 'Recognised in 11 of 11 answers', ...search, review: 'described with outdated details' },
      ].map(oneAnswerCell) },
    ],
    otherNames: [{ name: 'Harbour Lane', count: 22, tracked: false }, { name: 'Example Books & Tax', count: 11, tracked: true }],
    searchOnly: true,
    hasRuns: true,
    notes: {
      readability: ['The services list is an image.', 'No structured data on the homepage.'],
      recommendations: ['State the service, the customer and the area in the first sentence.'],
      descriptions: [
        { engine: 'anthropic', label: 'Claude', status: 'correct', review: 'described correctly', text: 'A bookkeeping firm in Anytown.' },
        { engine: 'gemini', label: 'Gemini', status: 'outdated', review: 'described with outdated details', text: 'Lists payroll, which stopped this year.' },
      ],
    },
  });
});

test('buildReport: no report for a month without an answered check, an inactive account, a switched-off brand or a missing brand', async () => {
  const env = makeEnv();
  await partialMonth(env);
  assert.equal((await buildReport(env, 1, '2026-09')).skip, 'no_checks');
  // A month whose only checks failed or were skipped has no answer to report.
  await addCheck(env, { prompt: 1, kind: 'category', engine: 'anthropic', day: '2026-08-03', status: 'skipped' });
  assert.equal((await buildReport(env, 1, '2026-08')).skip, 'no_checks');
  assert.equal((await buildReport(env, 99, '2026-11')).skip, 'gone');
  await run(env, "UPDATE accounts SET status = 'canceled' WHERE id = 1");
  assert.equal((await buildReport(env, 1, '2026-11')).skip, 'inactive');
  await run(env, "UPDATE accounts SET status = 'past_due' WHERE id = 1");
  assert.ok((await buildReport(env, 1, '2026-11')).data, 'past_due still runs, so it still gets its report');
  await run(env, 'UPDATE brands SET active = 0 WHERE id = 1');
  assert.equal((await buildReport(env, 1, '2026-11')).skip, 'inactive_brand');
});

test('assembleReport: pure; four engines in plan order; descriptions only for the plan’s engines; a prompt with no answer', () => {
  const input = {
    context: { brand_id: 7, name: 'Northside Books', domain: 'northsidebooks.example', account_id: 3, email: 'n@brand.test' },
    engines: ['anthropic', 'openai', 'perplexity', 'gemini'],
    month: '2026-02',
    rollups: [{ engine: 'perplexity', category_checks: 2, named: 2, brand_checks: 0, recognised: 0, failed: 0, skipped: 1 }],
    days: { first: '2026-02-27', last: '2026-02-28', days: 2 },
    cells: [{ prompt_id: 4, engine: 'perplexity', checked: 2, positive: 2 }, { prompt_id: 5, engine: 'anthropic', checked: 0, positive: 0 }],
    prompts: [{ id: 3, kind: 'category', text: 'Never checked' }, { id: 4, kind: 'category', text: 'Asked' }, { id: 5, kind: 'brand', text: 'About the brand' }],
    names: [],
    notes: [{ kind: 'description', position: 1, engine: 'bing', status: 'correct', text: 'x' }],
  };
  const snapshot = assembleReport(input);
  assert.deepEqual(Object.keys(snapshot), ['month', 'monthLabel', 'brand', 'period', 'engines', 'totals', 'rows', 'otherNames', 'searchOnly', 'hasRuns'], 'the snapshot holds no notes and no account');
  assert.ok(snapshot.rows.every(r => r.cells.every(c => !('review' in c))));
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot, 'it survives data_json');
  const data = withNotes(snapshot, input.notes);
  assert.deepEqual(data.engines.map(e => e.label), ['Claude', 'ChatGPT (via API)', 'Perplexity', 'Gemini']);
  assert.deepEqual(data.rows.map(r => r.prompt.id), [4, 5], 'only prompts with a check this month');
  assert.deepEqual(data.rows[0].cells.map(c => c.result), ['No answer this month', 'No answer this month', 'Named in 2 of 2 answers', 'No answer this month']);
  assert.deepEqual(data.rows[1].cells[0].result, 'No answer this month');
  assert.deepEqual(data.notes, { readability: [], recommendations: [], descriptions: [] });
  assert.equal(data.totals[2].skipped, 1);
  assert.equal(assembleReport({ ...input, days: { first: null, last: null, days: 0 } }), null);
  assert.equal(assembleReport({ ...input, days: null }), null);
  assert.equal(cellResult('brand', 3, 1), 'Recognised on some days (1 of 3 days)');
  assert.equal(cellResult('category', 1, 0), 'Not named (0 of 1 day)');
});

test('month helpers', () => {
  assert.equal(isMonth('2026-11'), true);
  for (const v of ['2026-00', '2026-13', '2026-1', '26-11', 202611, null]) assert.equal(isMonth(v), false, String(v));
  assert.equal(previousMonth('2026-01'), '2025-12');
  assert.equal(previousMonth('2026-12'), '2026-11');
  assert.equal(monthOf(NOW), '2026-12');
});

// --- The email (renderMonthly) ---

// What a reader sees in the HTML part: the markup and the <style> blocks removed (CSS widths such as 100% are layout,
// not figures shown to the customer).
const visible = html => html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ');

test('renderMonthly: both parts, sections in order with the disclaimer near the end, engines in plan order, every value escaped, counts only', async () => {
  const env = makeEnv();
  await partialMonth(env);
  await handleAdminNotes(adminReq('/api/admin/notes', { ...NOTES, readability: ['<script>alert(1)</script> & more'] }), env, {}, { now: NOW });
  await run(env, "UPDATE brands SET name = 'Sample <b>Ledger</b> & Co.' WHERE id = 1");
  const { data } = await buildReport(env, 1, '2026-11');
  const mail = renderMonthly(data);
  assert.equal(mail.subject, 'Your Legible monthly summary: November 2026, Sample <b>Ledger</b> & Co.');
  // Both parts: a whole HTML document in the shared layout, and a text part that starts with the title.
  assert.ok(mail.html.startsWith('<!doctype html>') && mail.html.includes('<meta name="color-scheme" content="light dark">'));
  assert.ok(mail.text.startsWith('Your monthly AI visibility summary\nSample <b>Ledger</b> & Co. (sampleledger.example), November 2026\n'));
  assert.ok(!/<script|<link\b|<img\b/i.test(mail.html.replace('&lt;script&gt;', '')), 'no script, external CSS or image');
  // Escaping, including the preheader and the title.
  assert.ok(!mail.html.includes('<script>') && !mail.html.includes('<b>Ledger'), 'nothing from the data is HTML');
  assert.ok(mail.html.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; more'));
  assert.ok(mail.html.includes('Sample &lt;b&gt;Ledger&lt;/b&gt; &amp; Co.'));
  // Sections in order in both parts; "How these results are made" after the results, not first.
  const order = ['AT A GLANCE', 'QUESTION BY QUESTION', 'OTHER NAMES THE ASSISTANTS GAVE', 'SITE READABILITY FINDINGS', 'PRIORITISED RECOMMENDATIONS', 'OPEN YOUR DASHBOARD', 'HOW THESE RESULTS ARE MADE'];
  const at = order.map(h => mail.text.indexOf(h));
  assert.ok(at.every((x, i) => x > 0 && (i === 0 || x > at[i - 1])), JSON.stringify(at));
  const htmlOrder = ['At a glance', 'Question by question', 'Other names the assistants gave', 'Site readability findings', 'Prioritised recommendations', 'Open your dashboard', 'How these results are made'];
  const hat = htmlOrder.map(h => mail.html.indexOf(`${h}</`));
  assert.ok(hat.every((x, i) => x > 0 && (i === 0 || x > hat[i - 1])), JSON.stringify(hat));
  // The disclaimer, word for word in the text part and in the HTML part: web search only (Phase 12A-2), one kind of
  // result, so no "With live web search" label, no built-in knowledge and no weekday.
  assert.ok(mail.text.includes(MONTHLY_DISCLAIMER_SEARCH));
  assert.ok(mail.text.indexOf(MONTHLY_DISCLAIMER_SEARCH) > mail.text.indexOf('QUESTION BY QUESTION'));
  assert.ok(mail.html.includes(MONTHLY_DISCLAIMER_SEARCH.slice(MONTHLY_DISCLAIMER_SEARCH.indexOf(': ') + 3)));
  assert.ok(!mail.text.includes('WHERE YOUR SITE WAS CITED') && !mail.text.includes('With live web search'));
  for (const gone of ['built-in', 'Built-in', 'Mondays', 'other days', 'line beneath']) assert.ok(!mail.text.includes(gone) && !mail.html.includes(gone), gone);
  assert.ok(mail.text.includes('ChatGPT results come from OpenAI’s API, which can answer differently from the ChatGPT app.'));
  assert.ok(mail.html.includes('ChatGPT results come from OpenAI’s API, which can answer differently from the ChatGPT app.'));
  // Engines in plan order, with full labels: the cards and the table's columns.
  const cols = ['>Claude</th>', '>ChatGPT (via API)</th>', '>Gemini</th>'].map(h => mail.html.indexOf(h));
  assert.ok(cols.every((x, i) => x > 0 && (i === 0 || x > cols[i - 1])), JSON.stringify(cols));
  const cards = ['>Claude</p>', '>ChatGPT (via API)</p>', '>Gemini</p>'].map(h => mail.html.indexOf(h));
  assert.ok(cards.every((x, i) => x > 0 && (i === 0 || x > cards[i - 1])) && cards[2] < cols[0], JSON.stringify(cards));
  // The counts: cards, sentences, cells with marks and words (Phase 12C: in answers; one answer per check here).
  assert.ok(mail.html.includes('Named in 5 of 10 answers') && mail.html.includes('Recognised in 11 of 11 answers'));
  assert.ok(mail.html.includes('Not counted: 1 failed check.'));
  assert.ok(mail.text.includes('This summary covers Sample <b>Ledger</b> & Co. for November 2026: checks ran on 11 days, from 20 Nov 2026 to 30 Nov 2026 (UTC).'));
  assert.ok(mail.text.includes('Gemini named Sample <b>Ledger</b> & Co. in 5 of 10 answers to questions about your field, and recognised it in 11 of 11 answers to questions about the brand itself. Your site cited as a source in 0 of 21 search answers. Not counted: 1 failed check.'));
  assert.ok(mail.html.includes('Your site cited as a source in 0 of 22 search answers'), 'Claude’s card');
  assert.ok(mail.text.includes('  Claude: ✓ Named in 11 of 11 answers'));
  assert.ok(mail.text.includes('  ChatGPT (via API): ✗ Not named (0 of 11 answers)'));
  assert.ok(mail.text.includes('  Gemini: ◐ Named in 5 of 10 answers'));
  assert.ok(mail.text.includes('  Gemini: ✓ Recognised in 11 of 11 answers; Legible team review: described with outdated details'));
  assert.ok(mail.html.includes('Team review: described with outdated details'));
  assert.ok(mail.text.includes('Key: ✓ in every answer'));
  assert.ok(mail.text.includes('- Harbour Lane: in 22 answers'));
  assert.ok(mail.text.includes('- Example Books & Tax (a competitor you listed): in 11 answers'));
  assert.ok(mail.text.includes('The assistants chose these names; Legible does not.'));
  assert.ok(mail.text.includes('1. <script>alert(1)</script> & more'), 'findings numbered');
  assert.ok(mail.text.includes('1. State the service, the customer and the area in the first sentence.'));
  // The dashboard: a button and its plain address, SITE_URL + /dashboard.
  assert.ok(mail.html.includes('Open your dashboard</a>'));
  assert.equal(mail.html.split('href="https://legibletechnologies.com/dashboard"').length - 1, 3, 'the button, the address under it, the footer');
  assert.ok(mail.text.includes('OPEN YOUR DASHBOARD\nYour dashboard shows these results day by day.\nhttps://legibletechnologies.com/dashboard'));
  // The site's claims rules: counts, not rates; no dollar amount; no "verified"; no founder name.
  for (const part of [mail.subject, mail.text, visible(mail.html)]) assert.doesNotMatch(part, /%|percent/i);
  for (const part of [mail.subject, mail.html, mail.text]) {
    assert.doesNotMatch(part, /\$|verified|lucas|founder|guaranteed/i);
  }
  // The preview's disclaimer is untouched.
  assert.ok(DISCLAIMER.startsWith('This is an automated preview, not a measurement.'));
  assert.ok(!mail.text.includes(DISCLAIMER));
});

test('renderMonthly: without notes there are no findings or recommendations sections, and without ChatGPT no footnote', async () => {
  const env = makeEnv({ ENGINES_STARTER: 'anthropic,gemini' });
  await partialMonth(env);
  const { data } = await buildReport(env, 1, '2026-11');
  const mail = renderMonthly(data);
  assert.ok(!mail.text.includes('SITE READABILITY FINDINGS') && !mail.text.includes('PRIORITISED RECOMMENDATIONS'));
  assert.ok(!mail.html.includes('Site readability findings') && !mail.html.includes('Prioritised recommendations'));
  assert.ok(!mail.text.includes('ChatGPT') && !mail.html.includes('ChatGPT'));
  assert.ok(!mail.text.includes('Legible team review') && !mail.html.includes('Team review'));
  assert.ok(mail.text.includes(MONTHLY_DISCLAIMER_SEARCH));
});

test('renderMonthly: four engines in plan order (Growth and Pro)', () => {
  const snapshot = assembleReport({
    context: { brand_id: 7, name: 'Northside Books', domain: 'northsidebooks.example', account_id: 3, email: 'n@brand.test' },
    engines: ['anthropic', 'openai', 'perplexity', 'gemini'], month: '2026-02',
    rollups: [], days: { first: '2026-02-27', last: '2026-02-28', days: 2 },
    cells: [{ prompt_id: 1, engine: 'perplexity', checked: 2, positive: 1 }],
    prompts: [{ id: 1, kind: 'category', text: 'Asked' }], names: [],
  });
  const mail = renderMonthly(withNotes(snapshot, []), 'https://staging.site.test/dashboard');
  const cols = ['>Claude</th>', '>ChatGPT (via API)</th>', '>Perplexity</th>', '>Gemini</th>'].map(h => mail.html.indexOf(h));
  assert.ok(cols.every((x, i) => x > 0 && (i === 0 || x > cols[i - 1])), JSON.stringify(cols));
  assert.ok(mail.text.includes('  Perplexity: ◐ Named in 1 of 2 answers'));
  assert.ok(mail.text.includes('  Claude: – No answer this month'));
  assert.ok(mail.text.includes('No other names were given this month.'));
  assert.ok(mail.html.includes('href="https://staging.site.test/dashboard"'));
});

// --- Web search only (Phase 12A-2) ---

// The rollups' search columns counted again from the stored checks, as the pipeline would have counted them.
async function recountSearch(env) {
  const count = where => `(SELECT COUNT(*) FROM checks c JOIN prompts p ON p.id = c.prompt_id WHERE c.brand_id = daily_rollups.brand_id AND c.engine = daily_rollups.engine
    AND c.run_date = daily_rollups.day AND c.status = 'ok' AND c.mode = 'search' AND ${where})`;
  await run(env, `UPDATE daily_rollups SET search_category_checks = ${count("p.kind = 'category'")}, search_named = ${count("p.kind = 'category' AND c.named = 1")},
    search_brand_checks = ${count("p.kind = 'brand'")}, search_recognised = ${count("p.kind = 'brand' AND c.recognised = 1")}, cited = ${count('c.cited = 1')}`);
  const stat = status => `(SELECT COUNT(*) FROM checks c WHERE c.brand_id = daily_rollups.brand_id AND c.engine = daily_rollups.engine
    AND c.run_date = daily_rollups.day AND c.status = '${status}' AND c.mode = 'search')`;
  await run(env, `UPDATE daily_rollups SET search_failed = ${stat('failed')}, search_skipped = ${stat('skipped')}`);
  // The answer counters (Phase 12C), one answer per search check, as the 0012 backfill counts them.
  await run(env, `UPDATE daily_rollups SET category_runs = search_category_checks, named_runs = search_named, brand_runs = search_brand_checks,
    recognised_runs = search_recognised, cited_runs = cited`);
}

// partialMonth with the switch on 24 November: 20 to 22 November plain checks (mode 'plain'), 23 November rows from
// before 0008 (mode NULL), 24 to 30 November web search checks. Claude's answers to prompt 1 cite the brand's site
// on the 27th and 30th, and on the plain 20th (which must not count); prompt 2's on the 24th.
async function mixedMonth(env) {
  await partialMonth(env);
  await run(env, "UPDATE checks SET mode = 'plain', citations_json = NULL WHERE run_date >= '2026-11-20' AND run_date <= '2026-11-22'");
  await run(env, "UPDATE checks SET mode = NULL, citations_json = NULL WHERE run_date = '2026-11-23'");
  await run(env, "UPDATE checks SET cited = 1 WHERE prompt_id = 1 AND engine = 'anthropic' AND run_date IN ('2026-11-20', '2026-11-27', '2026-11-30')");
  await run(env, "UPDATE checks SET cited = 1 WHERE prompt_id = 2 AND engine = 'anthropic' AND run_date = '2026-11-24'");
  await recountSearch(env);
}

test('buildReport: a month mixing old plain, NULL-mode and new search rows counts only the search ones; one list of names; still 2 D1 calls', async () => {
  const env = makeEnv();
  await mixedMonth(env);
  const db = countD1(env.DB);
  const { data, snapshot } = await buildReport({ ...env, DB: db }, 1, '2026-11');
  assert.equal(db.counter.calls, 2);
  assert.equal(snapshot.searchOnly, true);
  assert.equal(hasModes(snapshot), false, 'not a Phase 7b snapshot');
  // The period: the search days only.
  assert.deepEqual(snapshot.period, { first: '2026-11-24', last: '2026-11-30', days: 7 });
  assert.deepEqual(snapshot.totals, [
    { engine: 'anthropic', label: 'Claude', categoryChecks: 7, named: 7, brandChecks: 7, recognised: 7, cited: 3, failed: 0, skipped: 0 },
    { engine: 'openai', label: 'ChatGPT (via API)', categoryChecks: 7, named: 0, brandChecks: 7, recognised: 0, cited: 0, failed: 0, skipped: 0 },
    { engine: 'gemini', label: 'Gemini', categoryChecks: 6, named: 1, brandChecks: 7, recognised: 7, cited: 0, failed: 1, skipped: 0 },
  ].map(t => ({ ...t, categoryAnswers: t.categoryChecks, namedAnswers: t.named, brandAnswers: t.brandChecks, recognisedAnswers: t.recognised, citedAnswers: t.cited, positionSum: 0, positionN: 0 })));
  assert.deepEqual(snapshot.rows[0].cells.map(c => [c.engine, c.checked, c.positive, c.cited, c.result, c.answers, c.citedAnswers]), [
    ['anthropic', 7, 7, 2, 'Named in 7 of 7 answers', 7, 2], ['openai', 7, 0, 0, 'Not named (0 of 7 answers)', 7, 0], ['gemini', 6, 1, 0, 'Named in 1 of 6 answers', 6, 0],
  ]);
  assert.deepEqual(snapshot.rows[1].cells.map(c => [c.engine, c.checked, c.cited]), [['anthropic', 7, 1], ['openai', 7, 0], ['gemini', 7, 0]]);
  assert.deepEqual(snapshot.otherNames, [{ name: 'Harbour Lane', count: 14, tracked: false }, { name: 'Example Books & Tax', count: 7, tracked: true }]);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot, 'it survives data_json');
  assert.deepEqual(citedRows(data).map(r => [r.prompt.id, r.cells]), [
    [1, [{ engine: 'anthropic', label: 'Claude', cited: 2, checked: 7 }]],
    [2, [{ engine: 'anthropic', label: 'Claude', cited: 1, checked: 7 }]],
  ]);
  // A month with only plain checks (and NULL-mode ones) has no web search answer: no report. October gets the
  // plain 20th to 23rd, and its own check on the 31st becomes a plain one.
  await run(env, "UPDATE checks SET run_date = '2026-10-' || substr(run_date, 9) WHERE run_date <= '2026-11-23' AND run_date >= '2026-11-20'");
  await run(env, "UPDATE daily_rollups SET day = '2026-10-' || substr(day, 9) WHERE day <= '2026-11-23' AND day >= '2026-11-20'");
  await run(env, "UPDATE checks SET mode = 'plain' WHERE run_date = '2026-10-31'");
  await recountSearch(env);
  assert.ok(await rows(env, "SELECT 1 FROM daily_rollups WHERE day LIKE '2026-10-%' AND category_checks > 0").then(r => r.length > 0), 'October has plain checks');
  assert.equal((await buildReport(env, 1, '2026-10')).skip, 'no_checks');
});

test('renderMonthly: web search only: one kind of result, the cited line and section, one list of names, the one-sentence disclaimer; counts only', async () => {
  const env = makeEnv();
  await mixedMonth(env);
  await handleAdminNotes(adminReq('/api/admin/notes', NOTES), env, {}, { now: NOW });
  const { data } = await buildReport(env, 1, '2026-11');
  const mail = renderMonthly(data);
  assert.ok(mail.html.includes('Named in 7 of 7 answers') && mail.html.includes('Recognised in 7 of 7 answers'));
  assert.ok(mail.html.includes('Your site cited as a source in 3 of 14 search answers'));
  assert.ok(mail.text.includes('Claude named Sample Ledger Co. in 7 of 7 answers to questions about your field, and recognised it in 7 of 7 answers to questions about the brand itself. Your site cited as a source in 3 of 14 search answers.'));
  assert.ok(mail.text.includes('This summary covers Sample Ledger Co. for November 2026: checks ran on 7 days, from 24 Nov 2026 to 30 Nov 2026 (UTC).\n'));
  assert.ok(mail.text.includes('  Claude: ✓ Named in 7 of 7 answers, your site cited in 2 answers'));
  assert.ok(mail.html.includes('Your site cited in 2 answers'));
  assert.ok(mail.html.includes('Each filled dot is an answer that named'));
  // The key without the "line beneath it", and the one-sentence disclaimer.
  assert.ok(mail.text.includes(`Key: ${LEGEND_RUNS}`));
  assert.ok(mail.text.includes(`HOW THESE RESULTS ARE MADE\n${MONTHLY_DISCLAIMER_SEARCH}\nChatGPT results come from OpenAI’s API`));
  assert.ok(MONTHLY_DISCLAIMER_SEARCH.includes('asked through its API with live web search'));
  // Where your site was cited, then one list of names under the neutral heading.
  assert.ok(mail.text.includes('- Which bookkeepers would you recommend in Anytown?\n  Claude: in 2 of 7 search answers\n- What do you know about Sample Ledger Co.?\n  Claude: in 1 of 7 search answers'));
  assert.ok(mail.text.includes('OTHER NAMES THE ASSISTANTS GAVE\nThe names the assistants gave in their answers to questions about your field, with how many answers gave each. The assistants chose these names; Legible does not.\n- Harbour Lane: in 14 answers\n- Example Books & Tax (a competitor you listed): in 7 answers\n'));
  for (const gone of ['With live web search', 'built-in', 'Built-in', 'Mondays', 'Fridays', 'other days', 'line beneath', 'each kind of answer']) {
    assert.ok(!mail.text.includes(gone) && !mail.html.includes(gone), gone);
  }
  for (const part of [mail.subject, mail.text, visible(mail.html)]) assert.doesNotMatch(part, /%|percent/i);
  for (const part of [mail.subject, mail.html, mail.text]) assert.doesNotMatch(part, /\$|verified|lucas|founder|guaranteed/i);
});

test('a Pro brand searching every day: the draft and the preview read the one sentence and name no weekday', async () => {
  // An old SEARCH_DAYS var left in an environment changes nothing.
  const env = makeEnv({ SEARCH_DAYS: '1,5', SEARCH_DAYS_PRO: '1,3,5' });
  await setup(env, { ...SEED, tier: 'pro' });
  for (let d = 1; d <= 30; d++) {
    const day = `2026-11-${String(d).padStart(2, '0')}`;
    await addCheck(env, { prompt: 1, kind: 'category', engine: 'anthropic', day, positive: 1, cited: 1 });
    await addCheck(env, { prompt: 2, kind: 'brand', engine: 'anthropic', day, positive: 1 });
  }
  const box = mailbox();
  assert.equal(await handleReportMessage(env, REPORT, { fetch: box.fetch, now: NOW }), 'draft');
  const [draft] = await rows(env, 'SELECT text, html FROM reports');
  const preview = (await reports(env, { action: 'preview', id: 1 })).body;
  for (const mail of [draft, preview]) {
    assert.ok(mail.text.includes('checks ran on 30 days, from 1 Nov 2026 to 30 Nov 2026 (UTC).'));
    assert.ok(mail.text.includes(`HOW THESE RESULTS ARE MADE\n${MONTHLY_DISCLAIMER_SEARCH}\n`));
    assert.ok(!/Sundays|Mondays|Wednesdays|Fridays|the other days|built-in/.test(mail.text), 'no schedule and no built-in results');
  }
});

test('a Starter brand checked on Mondays, Wednesdays and Fridays: the snapshot stores its check days and the draft reads the one sentence; Pro stores none (Phase 12A-3)', async () => {
  const env = makeEnv({ CHECK_DAYS_STARTER: '1,3,5' });
  await setup(env, SEED);
  for (const day of ['2026-11-02', '2026-11-04', '2026-11-06']) {
    await addCheck(env, { prompt: 1, kind: 'category', engine: 'anthropic', day, positive: 1 });
  }
  const { snapshot } = await buildReport(env, 1, '2026-11');
  assert.deepEqual(snapshot.checkDays, [1, 3, 5]);
  assert.equal(snapshot.searchOnly, true);
  const box = mailbox();
  assert.equal(await handleReportMessage(env, REPORT, { fetch: box.fetch, now: NOW }), 'draft');
  const [draft] = await rows(env, 'SELECT text, html, data_json FROM reports');
  assert.deepEqual(JSON.parse(draft.data_json).checkDays, [1, 3, 5]);
  assert.ok(draft.text.includes('checks ran on 3 days, from 2 Nov 2026 to 6 Nov 2026 (UTC). Checked on Mondays, Wednesdays and Fridays.'));
  assert.ok(draft.html.includes('Checked on Mondays, Wednesdays and Fridays.'));
  assert.equal((draft.text.match(/Checked on Mondays/g) || []).length, (draft.text.match(/checks ran on 3 days/gi) || []).length, 'once with each period line');

  // A Starter month that also ran on other days (checked daily until the 24th, before the schedule or a change to
  // Starter): no check days stored and no sentence, so the period line is not contradicted.
  const mixed = makeEnv({ CHECK_DAYS_STARTER: '1,3,5' });
  await setup(mixed, SEED);
  for (let d = 1; d <= 24; d++) await addCheck(mixed, { prompt: 1, kind: 'category', engine: 'anthropic', day: `2026-11-${String(d).padStart(2, '0')}`, positive: 1 });
  for (const day of ['2026-11-25', '2026-11-27', '2026-11-30']) await addCheck(mixed, { prompt: 1, kind: 'category', engine: 'anthropic', day, positive: 1 });
  const db = countD1(mixed.DB);
  const mixedBuilt = await buildReport({ ...mixed, DB: db }, 1, '2026-11');
  assert.equal(db.counter.calls, 2, 'still the brand with its account and one batch');
  assert.equal(Object.hasOwn(mixedBuilt.snapshot, 'checkDays'), false);
  const mixedText = renderMonthly(mixedBuilt.data).text;
  assert.ok(mixedText.includes('checks ran on 27 days, from 1 Nov 2026 to 30 Nov 2026 (UTC).'));
  assert.ok(!/Mondays|Wednesdays|Fridays/.test(mixedText));
  // One failed check on a Tuesday is enough to drop the sentence too.
  const failedTue = makeEnv({ CHECK_DAYS_STARTER: '1,3,5' });
  await setup(failedTue, SEED);
  await addCheck(failedTue, { prompt: 1, kind: 'category', engine: 'anthropic', day: '2026-11-02', positive: 1 });
  await addCheck(failedTue, { prompt: 1, kind: 'category', engine: 'anthropic', day: '2026-11-03', status: 'failed' });
  assert.equal(Object.hasOwn((await buildReport(failedTue, 1, '2026-11')).snapshot, 'checkDays'), false);

  // Pro is checked every day: the same var stores nothing and the report names no weekday.
  const pro = makeEnv({ CHECK_DAYS_STARTER: '1,3,5' });
  await setup(pro, { ...SEED, tier: 'pro' });
  await addCheck(pro, { prompt: 1, kind: 'category', engine: 'anthropic', day: '2026-11-03', positive: 1 });
  const built = await buildReport(pro, 1, '2026-11');
  assert.equal(Object.hasOwn(built.snapshot, 'checkDays'), false);
  assert.ok(!/Mondays|Wednesdays|Fridays/.test(renderMonthly(built.data).text));
});

// --- Snapshots stored before Phase 12A-2 render as they did ---

// A draft stored with Phase 7b's two kinds of result (hasModes), as buildReport built it for partialMonth with its
// Monday and Friday checks (20, 23, 27 and 30 November) on Claude, and ChatGPT's for prompt 1, made web search ones.
const phase7bSnapshot = () => ({
  month: '2026-11',
  monthLabel: 'November 2026',
  brand: { id: 1, name: 'Sample Ledger Co.', domain: 'sampleledger.example' },
  period: { first: '2026-11-20', last: '2026-11-30', days: 11, searchDays: 4, plainDays: 11 },
  engines: [{ id: 'anthropic', label: 'Claude' }, { id: 'openai', label: 'ChatGPT (via API)' }, { id: 'gemini', label: 'Gemini' }],
  totals: [
    { engine: 'anthropic', label: 'Claude', categoryChecks: 11, named: 11, brandChecks: 11, recognised: 11, failed: 0, skipped: 0,
      searchCategoryChecks: 4, searchNamed: 4, searchBrandChecks: 4, searchRecognised: 4, cited: 4, searchFailed: 0, searchSkipped: 0 },
    { engine: 'openai', label: 'ChatGPT (via API)', categoryChecks: 11, named: 0, brandChecks: 11, recognised: 0, failed: 0, skipped: 0,
      searchCategoryChecks: 4, searchNamed: 0, searchBrandChecks: 0, searchRecognised: 0, cited: 0, searchFailed: 0, searchSkipped: 0 },
    { engine: 'gemini', label: 'Gemini', categoryChecks: 10, named: 5, brandChecks: 11, recognised: 11, failed: 1, skipped: 0,
      searchCategoryChecks: 0, searchNamed: 0, searchBrandChecks: 0, searchRecognised: 0, cited: 0, searchFailed: 1, searchSkipped: 0 },
  ],
  rows: [
    { prompt: { id: 1, kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?' }, cells: [
      { engine: 'anthropic', checked: 11, positive: 11, result: 'Named (11 of 11 days)', search: { checked: 4, positive: 4, cited: 3 } },
      { engine: 'openai', checked: 11, positive: 0, result: 'Not named (0 of 11 days)', search: { checked: 4, positive: 0, cited: 0 } },
      { engine: 'gemini', checked: 10, positive: 5, result: 'Named on some days (5 of 10 days)', search: { checked: 0, positive: 0, cited: 0 } },
    ] },
    { prompt: { id: 2, kind: 'brand', text: 'What do you know about Sample Ledger Co.?' }, cells: [
      { engine: 'anthropic', checked: 11, positive: 11, result: 'Recognised (11 of 11 days)', search: { checked: 4, positive: 4, cited: 1 } },
      { engine: 'openai', checked: 11, positive: 0, result: 'Not recognised (0 of 11 days)', search: { checked: 0, positive: 0, cited: 0 } },
      { engine: 'gemini', checked: 11, positive: 11, result: 'Recognised (11 of 11 days)', search: { checked: 0, positive: 0, cited: 0 } },
    ] },
  ],
  otherNames: {
    search: [{ name: 'Harbour Lane', count: 8, tracked: false }, { name: 'Example Books & Tax', count: 4, tracked: true }],
    plain: [{ name: 'Harbour Lane', count: 14, tracked: false }, { name: 'Example Books & Tax', count: 7, tracked: true }],
  },
});
// The team's notes for that draft, as team_notes rows.
async function storedNotes(env) {
  await setup(env, SEED);
  await handleAdminNotes(adminReq('/api/admin/notes', NOTES), env, {}, { now: NOW });
  return rows(env, "SELECT kind, position, engine, status, text FROM team_notes WHERE brand_id = 1 AND month = '2026-11' ORDER BY kind, position");
}

test('renderMonthly: a Phase 7b draft (two kinds of result) renders as before: live web search first, built-in knowledge beneath, its disclaimer', async () => {
  const env = makeEnv();
  const snapshot = phase7bSnapshot();
  assert.equal(hasModes(snapshot), true);
  const data = withNotes(snapshot, await storedNotes(env));
  assert.deepEqual(citedRows(data).map(r => [r.prompt.id, r.cells]), [
    [1, [{ engine: 'anthropic', label: 'Claude', cited: 3, checked: 4 }]],
    [2, [{ engine: 'anthropic', label: 'Claude', cited: 1, checked: 4 }]],
  ]);
  const mail = renderMonthly(data);
  // At a glance: the two lines per kind of question, and the cited line, in each card.
  assert.ok(mail.html.includes('With live web search</p>'));
  assert.ok(mail.html.includes('Named in 4 of 4 checks') && mail.html.includes('From built-in knowledge: named in 7 of 7 checks'));
  assert.ok(mail.html.includes('Recognised in 4 of 4 checks') && mail.html.includes('From built-in knowledge: recognised in 7 of 7 checks'));
  assert.ok(mail.html.includes('Your site cited as a source in 4 of 8 search answers'));
  assert.ok(mail.html.includes('Your site cited as a source in 0 of 4 search answers'), 'ChatGPT');
  assert.ok(mail.html.includes('Your site cited as a source: no search answers this month'), 'Gemini');
  assert.ok(mail.html.includes('Each filled dot is a live web search check'));
  assert.ok(mail.text.includes('Claude, with live web search: named Sample Ledger Co. in 4 of 4 checks of questions about your field; recognised it in 4 of 4 checks of questions about the brand itself. From built-in knowledge: named Sample Ledger Co. in 7 of 7 checks of questions about your field; recognised it in 7 of 7 checks of questions about the brand itself. Your site cited as a source in 4 of 8 search answers.'));
  // The table: the search result as the main mark, its citations, the built-in result beneath.
  assert.ok(mail.text.includes('  Claude: with live web search ✓ Named (4 of 4 days), your site cited on 3 days; from built-in knowledge ✓ Named (7 of 7 days)'));
  assert.ok(mail.text.includes('  ChatGPT (via API): with live web search ✗ Not named (0 of 4 days); from built-in knowledge ✗ Not named (0 of 7 days)'));
  assert.ok(mail.text.includes('  Gemini: with live web search – No web search answer; from built-in knowledge ◐ Named on some days (5 of 10 days)'));
  assert.ok(mail.html.includes('>4 of 4 days<') && mail.html.includes('Your site cited on 3 days') && mail.html.includes('Built-in: ✓ 7 of 7 days'));
  assert.ok(mail.html.includes('No web search answer'));
  assert.ok(mail.text.includes(`Key: ${LEGEND_MODES}`));
  // Unsent drafts of this kind name no days (12A2-21): their schedule differed by plan and phase.
  assert.ok(mail.text.includes('The large mark is the result with live web search; the line beneath it is the result from built-in knowledge.'));
  for (const day of ['Mondays', 'Wednesdays', 'Fridays', 'Sundays', 'other days']) assert.ok(!mail.text.includes(day) && !mail.html.includes(day), day);
  // The days of each kind, the checks not counted for each kind, never added together.
  assert.ok(mail.html.includes('Checks ran on 11 days, from 20 Nov 2026 to 30 Nov 2026 (UTC): 4 days with live web search and 11 days from built-in knowledge.'));
  assert.ok(mail.text.includes('This summary covers Sample Ledger Co. for November 2026: checks ran on 11 days, from 20 Nov 2026 to 30 Nov 2026 (UTC): 4 days with live web search and 11 days from built-in knowledge.'));
  assert.ok(mail.html.includes('Not counted, with live web search: 1 failed check.') && mail.text.includes('Not counted, with live web search: 1 failed check.'));
  assert.ok(!mail.text.includes('Not counted: ') && !mail.html.includes('Not counted: '), 'no combined not-counted figure');
  assert.ok(!mail.text.includes('check..') && !mail.html.includes('check..'));
  assert.ok(mail.text.includes('Your site cited as a source: no search answers this month. Not counted, with live web search: 1 failed check.\n'), 'Gemini’s summary sentence');
  // Other names: two short labelled lists, live web search first, in both parts.
  assert.ok(mail.text.includes('OTHER NAMES THE ASSISTANTS GAVE\nThe names the assistants gave in their answers to questions about your field, with how many answers gave each, for each kind of answer apart. The assistants chose these names; Legible does not.\n\nWith live web search:\n- Harbour Lane: in 8 answers\n- Example Books & Tax (a competitor you listed): in 4 answers\n\nFrom built-in knowledge:\n- Harbour Lane: in 14 answers\n- Example Books & Tax (a competitor you listed): in 7 answers\n'));
  const names = mail.html.slice(mail.html.indexOf('Other names the assistants gave</h2>'));
  assert.ok(names.indexOf('>With live web search</p>') > 0 && names.indexOf('>From built-in knowledge</p>') > names.indexOf('>With live web search</p>'));
  assert.ok(!mail.text.includes('in 22 answers') && !mail.html.includes('in 22 answers'), 'never one list adding the two kinds');
  // An empty kind says so on its own.
  const noSearchNames = renderMonthly({ ...data, otherNames: { search: [], plain: data.otherNames.plain } });
  assert.ok(noSearchNames.text.includes('With live web search:\nNo other names were given in answers with live web search this month.\n'));
  assert.ok(noSearchNames.html.includes('No other names were given in answers with live web search this month.'));
  // Where your site was cited: after the table, before the other names, with counts.
  const at = ['QUESTION BY QUESTION', 'WHERE YOUR SITE WAS CITED', 'OTHER NAMES THE ASSISTANTS GAVE'].map(h => mail.text.indexOf(h));
  assert.ok(at.every((x, i) => x > 0 && (i === 0 || x > at[i - 1])), JSON.stringify(at));
  assert.ok(mail.text.includes('- Which bookkeepers would you recommend in Anytown?\n  Claude: in 3 of 4 search answers\n- What do you know about Sample Ledger Co.?\n  Claude: in 1 of 4 search answers'));
  assert.ok(mail.html.includes('Where your site was cited</h2>') && mail.html.includes('listed a page of sampleledger.example among their sources'));
  // The disclaimer for both modes; the ChatGPT footnote stays.
  assert.ok(mail.text.includes(`HOW THESE RESULTS ARE MADE\n${MONTHLY_DISCLAIMER}\nChatGPT results come from OpenAI’s API`));
  assert.ok(MONTHLY_DISCLAIMER.includes('Some checks asked it with live web search') && MONTHLY_DISCLAIMER.includes('built-in knowledge') && !MONTHLY_DISCLAIMER.includes('without live web search'));
  assert.ok(!mail.text.includes(MONTHLY_DISCLAIMER_PLAIN) && !mail.text.includes(MONTHLY_DISCLAIMER_SEARCH));
  for (const part of [mail.subject, mail.text, visible(mail.html)]) assert.doesNotMatch(part, /%|percent/i);
  for (const part of [mail.subject, mail.html, mail.text]) assert.doesNotMatch(part, /\$|verified|lucas|founder|guaranteed/i);
});

test('renderMonthly: a draft stored before web search days (no search fields) renders as before', async () => {
  const env = makeEnv();
  const snapshot = phase7bSnapshot();
  // The snapshot as it was stored before web search days: no search fields on the totals or the cells.
  const legacy = JSON.parse(JSON.stringify(snapshot));
  for (const t of legacy.totals) for (const k of ['searchCategoryChecks', 'searchNamed', 'searchBrandChecks', 'searchRecognised', 'cited', 'searchFailed', 'searchSkipped']) delete t[k];
  for (const r of legacy.rows) for (const c of r.cells) delete c.search;
  delete legacy.period.searchDays;
  delete legacy.period.plainDays;
  // The flat list of names that drafts held then: both kinds counted together.
  legacy.otherNames = [{ name: 'Harbour Lane', count: 22, tracked: false }, { name: 'Example Books & Tax', count: 11, tracked: true }];
  assert.equal(hasModes(legacy), false);
  const notes = await storedNotes(env);
  const mail = renderMonthly(withNotes(legacy, notes));
  assert.ok(mail.html.includes('Named in 11 of 11 checks') && mail.html.includes('Recognised in 11 of 11 checks'));
  assert.ok(mail.text.includes('Gemini named Sample Ledger Co. in 5 of 10 checks of questions about your field, and recognised it in 11 of 11 checks of questions about the brand itself. Not counted: 1 failed check.'));
  assert.ok(mail.text.includes('  Claude: ✓ Named (11 of 11 days)'));
  assert.ok(mail.text.includes('  Gemini: ✓ Recognised (11 of 11 days); Legible team review: described with outdated details'));
  assert.ok(mail.text.includes('Key: ✓ on every day it was checked · ◐ on some days · ✗ on none of them · – no answer this month. Day counts are in brackets.'));
  assert.ok(mail.html.includes('Each filled dot is a check whose answer'));
  assert.ok(mail.text.includes(`HOW THESE RESULTS ARE MADE\n${MONTHLY_DISCLAIMER_PLAIN}\n`));
  for (const gone of ['With live web search', 'with live web search', 'built-in knowledge', 'cited', 'WHERE YOUR SITE WAS CITED', 'Mondays and Fridays']) {
    assert.ok(!mail.text.includes(gone) && !mail.html.includes(gone), gone);
  }
  assert.deepEqual(citedRows(withNotes(legacy, notes)), []);
  // The old flat list renders as one list under the neutral heading, as before.
  assert.ok(mail.text.includes('OTHER NAMES THE ASSISTANTS GAVE\nThe names the assistants gave in their answers to questions about your field, with how many answers gave each. The assistants chose these names; Legible does not.\n- Harbour Lane: in 22 answers\n- Example Books & Tax (a competitor you listed): in 11 answers\n'));
  assert.ok(mail.html.includes('Other names the assistants gave</h2>') && mail.html.includes('in 22 answers'));
  assert.ok(mail.text.includes('This summary covers Sample Ledger Co. for November 2026: checks ran on 11 days, from 20 Nov 2026 to 30 Nov 2026 (UTC).\n'));
  assert.ok(mail.text.includes('Not counted: 1 failed check.'));
  // A snapshot with the fields but no answered search check in the month renders the same way.
  const noSearch = JSON.parse(JSON.stringify(snapshot));
  for (const t of noSearch.totals) Object.assign(t, { searchCategoryChecks: 0, searchNamed: 0, searchBrandChecks: 0, searchRecognised: 0, cited: 0, searchFailed: 0, searchSkipped: 0 });
  for (const r of noSearch.rows) for (const c of r.cells) c.search = { checked: 0, positive: 0, cited: 0 };
  Object.assign(noSearch.period, { searchDays: 0, plainDays: 11 });
  noSearch.otherNames = { search: [], plain: legacy.otherNames };
  assert.equal(renderMonthly(withNotes(noSearch, notes)).text, mail.text);
});

// --- Wiring: the 2nd-of-month enqueue, the consumer, the owner's notice and release ---

// A stand-in for Resend: records each email with its request headers; `fail` makes the next sends answer 500.
function mailbox() {
  const box = { mail: [], fail: false };
  box.fetch = async (url, init) => {
    assert.equal(url, RESEND_URL, 'only Resend is called: no model, no engine');
    if (box.fail) return new Response('{}', { status: 500 });
    box.mail.push({ ...JSON.parse(init.body), headers: init.headers });
    return new Response('{"id":"e1"}', { status: 200 });
  };
  return box;
}
const REPORT = { kind: 'report', brandId: 1, month: '2026-11' };
// A D1 that records the tables each statement reads, to show that a preview or a send reads no raw rows.
function tableSpy(db) {
  const seen = [];
  const note = sql => { if (/\b(?:FROM|JOIN)\s+(?:checks|mentions)\b/i.test(sql)) seen.push(sql.trim().slice(0, 60)); };
  return { seen, db: { ...db, prepare: sql => { note(sql); return db.prepare(sql); }, batch: list => db.batch(list) } };
}

test('enqueueMonthly: one query, report messages for runnable active brands with an answered check and no report yet, then the delayed notice', async () => {
  const env = makeEnv();
  await partialMonth(env); // account 1, brand 1: checks in November
  await setup(env, { email: 'second@brand.test', tier: 'pro', brands: [
    { name: 'No Checks', domain: 'nochecks.example', prompts: [{ kind: 'category', text: 'Anything?' }], competitors: [] },
    { name: 'Has Checks', domain: 'haschecks.example', prompts: [{ kind: 'category', text: 'Something?' }], competitors: [] },
    { name: 'Has Draft', domain: 'hasdraft.example', prompts: [{ kind: 'category', text: 'Other?' }], competitors: [] },
    { name: 'Only Failed', domain: 'onlyfailed.example', prompts: [{ kind: 'category', text: 'Failed?' }], competitors: [] },
    { name: 'Sending', domain: 'sending.example', prompts: [{ kind: 'category', text: 'Sending?' }], competitors: [] },
  ] });
  await setup(env, { email: 'gone@brand.test', tier: 'starter', status: 'canceled', brands: [{ name: 'Gone', domain: 'gone.example', prompts: [{ kind: 'category', text: 'Gone?' }], competitors: [] }] });
  await addCheck(env, { account: 2, brand: 3, prompt: 4, kind: 'category', engine: 'perplexity', day: '2026-11-03' });
  await addCheck(env, { account: 2, brand: 4, prompt: 5, kind: 'category', engine: 'perplexity', day: '2026-11-03' });
  await run(env, "INSERT INTO reports (account_id, brand_id, month, status, created_at) VALUES (2, 4, '2026-11', 'draft', 1)");
  await addCheck(env, { account: 2, brand: 5, prompt: 6, kind: 'category', engine: 'perplexity', day: '2026-11-03', status: 'failed' });
  await addCheck(env, { account: 2, brand: 6, prompt: 7, kind: 'category', engine: 'perplexity', day: '2026-11-03' });
  await run(env, "INSERT INTO reports (account_id, brand_id, month, status, created_at, claimed_at) VALUES (2, 6, '2026-11', 'sending', 1, 1)");
  await addCheck(env, { account: 3, brand: 7, prompt: 8, kind: 'category', engine: 'anthropic', day: '2026-11-03' });
  const sent = [];
  env.RUN_QUEUE = { sendBatch: async m => sent.push(['batch', m.map(x => x.body)]), send: async (body, options) => sent.push(['send', body, options]) };
  const db = countD1(env.DB);
  const out = await enqueueMonthly({ ...env, DB: db }, NOW);
  assert.deepEqual(out, { month: '2026-11', brands: 2, notice: true });
  assert.equal(db.counter.calls, 1);
  assert.deepEqual(sent, [
    ['batch', [{ kind: 'report', brandId: 1, month: '2026-11' }, { kind: 'report', brandId: 3, month: '2026-11' }]],
    ['send', { kind: 'report-notice', month: '2026-11' }, { delaySeconds: NOTICE_DELAY_SECONDS }],
  ]);
  // A month with nothing to report sends nothing at all, notice included.
  sent.length = 0;
  assert.deepEqual(await enqueueMonthly(env, NOW, '2026-09'), { month: '2026-09', brands: 0, notice: false });
  assert.deepEqual(sent, []);
});

test('the 03:00 cron enqueues the monthly reports on the 2nd only, with one more D1 call than any other night', async () => {
  const env = makeEnv({ TRACKING_ENABLED: 'false' });
  await partialMonth(env);
  const box = mailbox();
  const calls = async now => {
    const db = countD1(env.DB);
    const ran = await runScheduled(CRON_CLEANUP, { ...env, DB: db }, now, { fetch: box.fetch });
    return { ran, calls: db.counter.calls };
  };
  const second = await calls(NOW);
  assert.deepEqual(second.ran, ['cleanup', 'cleanupTracking', 'digest', 'monthly']);
  assert.deepEqual(env.RUN_QUEUE.sent, [REPORT, { kind: 'report-notice', month: '2026-11' }]);
  env.RUN_QUEUE.sent.length = 0;
  const third = await calls(NOW + 86400000);
  assert.deepEqual(third.ran, ['cleanup', 'cleanupTracking', 'digest']);
  assert.equal(env.RUN_QUEUE.sent.length, 0);
  assert.equal(second.calls - third.calls, 1);
  assert.ok(second.calls <= 50);
});

test('owner_first: the consumer stores one draft with its snapshot and emails no one; a replay does nothing; the notice lists it; 3 D1 calls', async () => {
  const env = makeEnv();
  await partialMonth(env);
  const box = mailbox();
  let db = countD1(env.DB);
  assert.equal(await handleReportMessage({ ...env, DB: db }, REPORT, { fetch: box.fetch, now: NOW }), 'draft');
  assert.equal(db.counter.calls, 3, 'context, aggregates, draft');
  assert.equal(box.mail.length, 0);
  const [row] = await rows(env, 'SELECT id, account_id, brand_id, month, status, error, subject, claimed_at, sent_at, created_at, data_json FROM reports');
  const { data_json: stored, ...rest } = row;
  assert.deepEqual(rest, { id: 1, account_id: 1, brand_id: 1, month: '2026-11', status: 'draft', error: null, subject: 'Your Legible monthly summary: November 2026, Sample Ledger Co.', claimed_at: null, sent_at: null, created_at: NOW });
  assert.deepEqual(JSON.parse(stored), (await buildReport(env, 1, '2026-11')).snapshot, 'data_json is the snapshot');
  db = countD1(env.DB);
  assert.equal(await handleReportMessage({ ...env, DB: db }, REPORT, { fetch: box.fetch, now: NOW + 1 }), 'duplicate');
  assert.equal(db.counter.calls, 1);
  assert.equal((await rows(env, 'SELECT id FROM reports')).length, 1);
  for (const bad of [{ kind: 'report', brandId: '1', month: '2026-11' }, { kind: 'report', brandId: 1, month: '2026-13' }]) {
    assert.equal(await handleReportMessage(env, bad, { fetch: box.fetch }), 'invalid');
  }

  // The notice: one email to the owner listing the draft and the commands. 1 D1 call.
  db = countD1(env.DB);
  assert.equal(await handleReportNotice({ ...env, DB: db }, { kind: 'report-notice', month: '2026-11' }, { fetch: box.fetch }), 'sent');
  assert.equal(db.counter.calls, 1);
  assert.equal(box.mail.length, 1);
  const notice = box.mail[0];
  assert.deepEqual(notice.to, ['owner@legible.test']);
  assert.equal(notice.subject, 'Legible monthly reports ready to review: November 2026');
  assert.deepEqual(notice.text.split('\n'), [
    'The monthly report drafts for November 2026 are ready. Nothing has been sent to customers yet.',
    '',
    'Drafts:',
    '- Report 1: Sample Ledger Co. (brand 1), owner@brand.test, November 2026',
    '',
    'For each draft: add the team’s notes, preview it and send it in the owner area (Reports): https://legibletechnologies.com/owner. The command-line steps still work: node tools/admin.mjs notes, report-preview and report-send.',
    'Sending uses the notes as they are at that moment, and sends each report once.',
    'All of the month’s reports: node tools/admin.mjs report-list 2026-11',
  ]);
  // Without drafts, or without an owner address, no email.
  assert.equal(await handleReportNotice(env, { kind: 'report-notice', month: '2026-10' }, { fetch: box.fetch }), 'none');
  assert.equal(await handleReportNotice({ ...env, OWNER_NOTIFY_EMAIL: '' }, { kind: 'report-notice', month: '2026-11' }, { fetch: box.fetch }), 'off');
  assert.equal(box.mail.length, 1);
  // A failed send throws, so the queue retries the notice.
  box.fail = true;
  await assert.rejects(handleReportNotice(env, { kind: 'report-notice', month: '2026-11' }, { fetch: box.fetch }), /resend_500/);
});

test('auto: the customer copy goes out at once, once, with its idempotency key; a replay sends nothing; a failed send leaves a draft; 5 D1 calls', async () => {
  const env = makeEnv({ REPORT_SEND_MODE: 'auto', SITE_URL: 'https://staging.site.test' });
  await partialMonth(env);
  const box = mailbox();
  let db = countD1(env.DB);
  assert.equal(await handleReportMessage({ ...env, DB: db }, REPORT, { fetch: box.fetch, now: NOW }), 'sent');
  assert.equal(db.counter.calls, 5, 'context, aggregates, draft, claim, mark sent');
  assert.equal(box.mail.length, 1);
  assert.deepEqual(box.mail[0].to, ['owner@brand.test']);
  assert.equal(box.mail[0].subject, 'Your Legible monthly summary: November 2026, Sample Ledger Co.');
  assert.equal(box.mail[0].headers['Idempotency-Key'], 'monthly-report/1');
  assert.ok(box.mail[0].text.includes('\nhttps://staging.site.test/dashboard\n'), 'the environment’s own site');
  assert.ok(box.mail[0].html.includes('href="https://staging.site.test/dashboard"'));
  assert.ok(!(box.mail[0].text + box.mail[0].html).includes('legibletechnologies.com/dashboard'));
  assert.deepEqual(await rows(env, 'SELECT status, claimed_at, sent_at FROM reports'), [{ status: 'sent', claimed_at: NOW, sent_at: NOW }]);
  assert.equal(await handleReportMessage(env, REPORT, { fetch: box.fetch, now: NOW + 1 }), 'duplicate');
  assert.equal(box.mail.length, 1);

  // A failed send: the report goes back to a draft for the owner to send, and the notice (in auto mode) says so.
  await run(env, 'DELETE FROM reports');
  box.fail = true;
  db = countD1(env.DB);
  assert.equal(await handleReportMessage({ ...env, DB: db }, REPORT, { fetch: box.fetch, now: NOW }), 'send_failed');
  assert.equal(db.counter.calls, 5, 'context, aggregates, draft, claim, reset');
  assert.deepEqual(await rows(env, 'SELECT status, claimed_at, sent_at FROM reports'), [{ status: 'draft', claimed_at: null, sent_at: null }]);
  box.fail = false;
  assert.equal(await handleReportNotice(env, { kind: 'report-notice', month: '2026-11' }, { fetch: box.fetch }), 'sent');
  assert.ok(box.mail[1].text.startsWith('These monthly reports for November 2026 could not be emailed to the customer and are waiting as drafts.'));
  // Without SITE_URL the link is the production site.
  assert.equal(loginUrl({}), 'https://legibletechnologies.com/login');
  assert.equal(loginUrl({ SITE_URL: 'https://a.test/' }), 'https://a.test/login');
});

test('a report message that dead-letters writes one failed row; building again turns it into a draft', async () => {
  const env = makeEnv();
  await partialMonth(env);
  for (const attempt of [1, 2]) {
    const m = fakeMessage(REPORT);
    await handleQueue({ queue: 'legible-runs-dlq-staging', messages: [m] }, env, {}, { now: NOW + attempt });
    assert.equal(m.acked, true);
  }
  assert.deepEqual(await rows(env, 'SELECT account_id, brand_id, month, status, error, data_json, created_at FROM reports'), [
    { account_id: 1, brand_id: 1, month: '2026-11', status: 'failed', error: 'dead_letter', data_json: null, created_at: NOW + 1 },
  ]);
  // The run queue's consumer, by kind: the report is built over the failed row.
  const m = fakeMessage(REPORT);
  await handleQueue({ queue: 'legible-runs-staging', messages: [m] }, env, {}, { now: NOW + 5, fetch: mailbox().fetch });
  assert.equal(m.acked, true);
  assert.deepEqual(await rows(env, 'SELECT id, status, error, created_at FROM reports'), [{ id: 1, status: 'draft', error: null, created_at: NOW + 5 }]);
  // A dead letter after that changes nothing.
  await handleQueue({ queue: 'legible-runs-dlq-staging', messages: [fakeMessage(REPORT)] }, env, {}, { now: NOW + 6 });
  assert.deepEqual((await rows(env, 'SELECT status FROM reports')).map(r => r.status), ['draft']);
  // Something thrown in the consumer (D1 down) is retried with a delay, as for checks.
  const broken = { ...env, DB: { ...env.DB, prepare: () => { throw new Error('D1_ERROR: storage unavailable'); } } };
  const again = fakeMessage({ ...REPORT, brandId: 2 });
  await handleQueue({ queue: 'legible-runs-staging', messages: [again] }, broken, {});
  assert.deepEqual(again.retried, { delaySeconds: 60 });
});

test('raw_expired: a month whose first day is before the RAW_RETENTION_DAYS cutoff is never built; a failed row keeps that reason', async () => {
  const env = makeEnv();
  await partialMonth(env);
  // RAW_RETENTION_DAYS 90: on 2 December 2026 the cutoff is 3 September, so September has aged out, October has not.
  assert.equal(rawExpired(env, '2026-09', NOW), true);
  assert.equal(rawExpired(env, '2026-10', NOW), false);
  assert.equal(rawExpired({ RAW_RETENTION_DAYS: '' }, '2020-01', NOW), false, 'raw checks never deleted: never expired');
  assert.equal(rawExpired({ RAW_RETENTION_DAYS: '90days' }, '2020-01', NOW), false, 'parsed as strictly as retention does');
  // The consumer, 120 days on: November has aged out. No row, no email.
  const later = NOW + 120 * 86400000;
  const box = mailbox();
  assert.equal(await handleReportMessage(env, REPORT, { fetch: box.fetch, now: later }), 'raw_expired');
  assert.equal((await rows(env, 'SELECT id FROM reports')).length, 0);
  // A failed row for an aged-out month stays failed, now with that reason, and the owner's tools say so.
  await handleQueue({ queue: 'legible-runs-dlq-staging', messages: [fakeMessage(REPORT)] }, env, {}, { now: later });
  assert.equal(await handleReportMessage(env, REPORT, { fetch: box.fetch, now: later }), 'raw_expired');
  assert.deepEqual(await rows(env, 'SELECT status, error FROM reports'), [{ status: 'failed', error: 'raw_expired' }]);
  for (const action of ['preview', 'send']) {
    assert.deepEqual(await reports(env, { action, id: 1 }, { fetch: box.fetch, now: later }), { status: 409, body: { ok: false, error: 'report_failed', id: 1, reason: 'raw_expired' } });
  }
  await handleReportNotice(env, { kind: 'report-notice', month: '2026-11' }, { fetch: box.fetch });
  assert.ok(box.mail[0].text.includes('- Report 1: Sample Ledger Co. (brand 1), owner@brand.test, November 2026 (raw_expired)'));
  assert.ok(box.mail[0].text.includes('A raw_expired report cannot be built: retention has started deleting that month’s checks.'));
  assert.ok(!box.mail[0].text.includes('trigger monthly'));
  // trigger monthly refuses such a month and enqueues nothing.
  const res = await handleAdminTrigger(adminReq('/api/admin/trigger', { job: 'monthly', month: '2026-11' }), env, {}, { now: later });
  assert.deepEqual([res.status, await res.json()], [409, { ok: false, error: 'raw_expired', job: 'monthly', month: '2026-11' }]);
  assert.equal(env.RUN_QUEUE.sent.length, 0);
});

const reportsReq = body => adminReq('/api/admin/reports', body);
async function reports(env, body, deps) {
  const res = await handleAdminReports(reportsReq(body), env, {}, deps);
  return { status: res.status, body: await res.json() };
}

test('admin reports: list; preview and send render the stored snapshot with the current notes and read no checks or mentions; a sent report previews as sent', async () => {
  const env = makeEnv();
  await partialMonth(env);
  const box = mailbox();
  await handleReportMessage(env, REPORT, { fetch: box.fetch, now: NOW });
  const stored = (await rows(env, 'SELECT text FROM reports'))[0].text;
  assert.ok(!stored.includes('SITE READABILITY FINDINGS'), 'the draft was built before any notes');

  assert.equal((await worker.fetch(adminReq('/api/admin/reports', { action: 'list' }, null), env, {})).status, 401);
  assert.equal((await worker.fetch(adminReq('/api/admin/reports', { action: 'list' }), env, {})).status, 200, 'routed without an Origin');
  let out = await reports(env, { action: 'list', month: '2026-11' });
  assert.deepEqual(out, { status: 200, body: { ok: true, month: '2026-11', reports: [{
    id: 1, month: '2026-11', status: 'draft', error: null, brand: { id: 1, name: 'Sample Ledger Co.' }, account: { id: 1, email: 'owner@brand.test' },
    createdAt: new Date(NOW).toISOString(), sentAt: null,
  }] } });
  assert.deepEqual((await reports(env, { action: 'list', month: '2026-10' })).body.reports, []);
  assert.equal((await reports(env, { action: 'list' })).body.reports.length, 1);

  // The team adds notes, and the raw rows are gone (as if retention ran): preview and send need neither.
  await handleAdminNotes(adminReq('/api/admin/notes', NOTES), env, {}, { now: NOW });
  await run(env, 'DELETE FROM mentions');
  await run(env, 'DELETE FROM checks');
  let spy = tableSpy(env.DB);
  let db = countD1(spy.db);
  out = await reports({ ...env, DB: db }, { action: 'preview', id: 1 }, { fetch: box.fetch });
  assert.equal(out.status, 200);
  assert.equal(db.counter.calls, 1, 'the report with its notes, one batch');
  assert.deepEqual(spy.seen, []);
  assert.deepEqual(Object.keys(out.body), ['ok', 'id', 'month', 'status', 'brand', 'to', 'sentAt', 'subject', 'text', 'html']);
  assert.equal(out.body.status, 'draft');
  assert.ok(out.body.text.includes('SITE READABILITY FINDINGS'));
  assert.ok(out.body.text.includes('  Claude: ✓ Named in 11 of 11 answers'), 'the table from the snapshot');
  assert.ok(out.body.text.includes('- Harbour Lane: in 22 answers'), 'the names from the snapshot');
  assert.ok(out.body.html.includes('Prioritised recommendations'));
  assert.equal(box.mail.length, 0);
  assert.equal((await rows(env, 'SELECT text FROM reports'))[0].text, stored);

  // Send: the snapshot with the notes, to the customer, with its idempotency key; stored as sent. 3 D1 calls.
  spy = tableSpy(env.DB);
  db = countD1(spy.db);
  out = await reports({ ...env, DB: db }, { action: 'send', id: 1 }, { fetch: box.fetch, now: NOW + 60000 });
  assert.deepEqual(out, { status: 200, body: {
    ok: true, id: 1, month: '2026-11', brand: { id: 1, name: 'Sample Ledger Co.' }, to: 'owner@brand.test',
    subject: 'Your Legible monthly summary: November 2026, Sample Ledger Co.', sentAt: new Date(NOW + 60000).toISOString(),
  } });
  assert.equal(db.counter.calls, 3, 'the report with its notes, the claim, the mark');
  assert.deepEqual(spy.seen, []);
  assert.equal(box.mail.length, 1);
  assert.deepEqual(box.mail[0].to, ['owner@brand.test']);
  assert.equal(box.mail[0].headers['Idempotency-Key'], 'monthly-report/1');
  assert.ok(box.mail[0].text.includes('\n1. The services list is an image.\n'));
  const [sentRow] = await rows(env, 'SELECT status, sent_at, subject, text, html FROM reports');
  assert.deepEqual([sentRow.status, sentRow.sent_at, sentRow.text, sentRow.html], ['sent', NOW + 60000, box.mail[0].text, box.mail[0].html]);

  // The notes change after the send: a sent report's preview is still exactly what was sent.
  await handleAdminNotes(adminReq('/api/admin/notes', { brandId: 1, month: '2026-11', readability: ['Written after the send.'] }), env, {}, { now: NOW });
  out = await reports(env, { action: 'preview', id: 1 });
  assert.deepEqual(out.body, {
    ok: true, id: 1, month: '2026-11', status: 'sent', brand: { id: 1, name: 'Sample Ledger Co.' }, to: 'owner@brand.test',
    sentAt: new Date(NOW + 60000).toISOString(), subject: sentRow.subject, text: sentRow.text, html: sentRow.html,
  });
  // Sending again sends nothing.
  out = await reports(env, { action: 'send', id: 1 }, { fetch: box.fetch, now: NOW + 120000 });
  assert.deepEqual(out, { status: 409, body: { ok: false, error: 'already_sent', id: 1, sentAt: new Date(NOW + 60000).toISOString() } });
  assert.equal(box.mail.length, 1);
});

test('admin send order: claimed as sending, then sent; a failed email goes back to draft; a recent claim is left alone, a stale one is taken over with the same key', async () => {
  const env = makeEnv();
  await partialMonth(env);
  const box = mailbox();
  await handleReportMessage(env, REPORT, { fetch: box.fetch, now: NOW });
  const state = async () => (await rows(env, 'SELECT status, claimed_at, sent_at FROM reports'))[0];

  // The row is 'sending' while the email is in flight.
  let during = null;
  const watching = async (url, init) => { during = await state(); return box.fetch(url, init); };
  box.fail = true;
  assert.deepEqual(await reports(env, { action: 'send', id: 1 }, { fetch: watching, now: NOW }), { status: 502, body: { ok: false, error: 'send_failed', id: 1 } });
  assert.deepEqual(during, { status: 'sending', claimed_at: NOW, sent_at: null });
  assert.deepEqual(await state(), { status: 'draft', claimed_at: null, sent_at: null });
  box.fail = false;

  // The mark after a good email fails (D1 down at that moment): the row stays 'sending'. It is not sent as far
  // as anyone can see: not already_sent, not on the dashboard; under 10 minutes later a send is refused.
  const markFails = { ...env, DB: { ...env.DB, prepare: sql => (/SET status = 'sent'/.test(sql) ? { bind: () => ({ run: async () => { throw new Error('D1_ERROR: gone'); } }) } : env.DB.prepare(sql)) } };
  assert.deepEqual(await reports(markFails, { action: 'send', id: 1 }, { fetch: box.fetch, now: NOW + 1000 }), { status: 500, body: { ok: false, error: 'reports_failed', action: 'send' } });
  assert.equal(box.mail.length, 1);
  assert.deepEqual(await state(), { status: 'sending', claimed_at: NOW + 1000, sent_at: null });
  assert.equal((await rows(env, "SELECT id FROM reports WHERE status = 'sent'")).length, 0);
  assert.deepEqual(await reports(env, { action: 'send', id: 1 }, { fetch: box.fetch, now: NOW + 1000 + 9 * 60000 }), { status: 409, body: { ok: false, error: 'send_in_progress', id: 1 } });
  assert.equal(box.mail.length, 1);
  // Over 10 minutes later the claim is taken over; the email goes again with the same key, which Resend sends once.
  const out = await reports(env, { action: 'send', id: 1 }, { fetch: box.fetch, now: NOW + 1000 + 11 * 60000 });
  assert.equal(out.status, 200);
  assert.deepEqual(box.mail.map(m => m.headers['Idempotency-Key']), ['monthly-report/1', 'monthly-report/1']);
  assert.deepEqual(await state(), { status: 'sent', claimed_at: NOW + 1000 + 11 * 60000, sent_at: NOW + 1000 + 11 * 60000 });

  // An auto-mode delivery of the same report while it is being sent claims nothing and sends nothing.
  await run(env, "UPDATE reports SET status = 'sending', claimed_at = ?, sent_at = NULL", NOW);
  assert.equal(await handleReportMessage({ ...env, REPORT_SEND_MODE: 'auto' }, REPORT, { fetch: box.fetch, now: NOW + 60000 }), 'duplicate');
  assert.equal(box.mail.length, 2);
});

test('admin reports: bad input, a missing report, a failed send and an account that stopped are refused without sending', async () => {
  const env = makeEnv();
  await partialMonth(env);
  const box = mailbox();
  await handleReportMessage(env, REPORT, { fetch: box.fetch, now: NOW });
  for (const [body, error] of [[{}, 'invalid_action'], [{ action: 'delete', id: 1 }, 'invalid_action'], [{ action: 'send' }, 'invalid_id'],
    [{ action: 'preview', id: '1' }, 'invalid_id'], [{ action: 'list', month: '2026-1' }, 'invalid_month']]) {
    const out = await reports(env, body, { fetch: box.fetch });
    assert.deepEqual([out.status, out.body.error], [400, error], JSON.stringify(body));
  }
  assert.deepEqual(await reports(env, { action: 'send', id: 9 }, { fetch: box.fetch }), { status: 404, body: { ok: false, error: 'report_not_found' } });
  assert.deepEqual(await reports(env, { action: 'preview', id: 9 }), { status: 404, body: { ok: false, error: 'report_not_found' } });
  await run(env, "UPDATE accounts SET status = 'canceled' WHERE id = 1");
  assert.deepEqual(await reports(env, { action: 'send', id: 1 }, { fetch: box.fetch }), { status: 409, body: { ok: false, error: 'inactive', id: 1 } });
  await run(env, "UPDATE accounts SET status = 'active' WHERE id = 1");
  await run(env, 'UPDATE brands SET active = 0 WHERE id = 1');
  assert.deepEqual(await reports(env, { action: 'send', id: 1 }, { fetch: box.fetch }), { status: 409, body: { ok: false, error: 'inactive_brand', id: 1 } });
  assert.equal(box.mail.length, 0);
  assert.deepEqual((await rows(env, 'SELECT status FROM reports')).map(r => r.status), ['draft']);
});

test('trigger monthly: a past month only, the month before by default, never one that has aged out', async () => {
  const env = makeEnv();
  await partialMonth(env);
  const trigger = async body => {
    const res = await handleAdminTrigger(adminReq('/api/admin/trigger', body), env, {}, { now: NOW });
    return { status: res.status, body: await res.json() };
  };
  assert.deepEqual(await trigger({ job: 'monthly' }), { status: 200, body: { ok: true, job: 'monthly', month: '2026-11', brands: 1, notice: true } });
  assert.deepEqual(await trigger({ job: 'monthly', month: '2026-10' }), { status: 200, body: { ok: true, job: 'monthly', month: '2026-10', brands: 1, notice: true } });
  assert.deepEqual(await trigger({ job: 'monthly', month: '2026-09' }), { status: 409, body: { ok: false, error: 'raw_expired', job: 'monthly', month: '2026-09' } });
  for (const [body, error] of [[{ job: 'monthly', month: '2026-12' }, 'invalid_month'], [{ job: 'monthly', month: '2027-01' }, 'invalid_month'],
    [{ job: 'monthly', month: 'last' }, 'invalid_month'], [{ job: 'daily', month: '2026-11' }, 'invalid_month'], [{ job: 'monthly', day: '2026-11-30' }, 'invalid_day']]) {
    const out = await trigger(body);
    assert.deepEqual([out.status, out.body.error], [400, error], JSON.stringify(body));
  }
  assert.equal(env.RUN_QUEUE.sent.length, 4, 'a report and a notice for each of the two months that could be built');
});

// --- Retention of team notes, reports and the Stripe record ---

const DAY_MS = 86400000;
const tables = async env => Object.fromEntries(await Promise.all(['accounts', 'brands', 'checks', 'team_notes', 'reports', 'subscriptions']
  .map(async t => [t, (await rows(env, `SELECT COUNT(*) AS n FROM ${t}`))[0].n])));
const addSubscription = (env, customer, status, updatedAt) => run(env, 'INSERT INTO subscriptions (customer_id, tier, status, email, updated_at) VALUES (?, ?, ?, ?, ?)', customer, 'starter', status, 'x@brand.test', updatedAt);

test('retention: reports older than ROLLUP_RETENTION_DAYS are deleted in the daily counts batch, newer ones kept', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  for (const [month, createdAt] of [['2024-10', NOW - 731 * DAY_MS], ['2024-11', NOW - 729 * DAY_MS], ['2026-11', NOW]]) {
    await run(env, "INSERT INTO reports (account_id, brand_id, month, status, created_at) VALUES (1, 1, ?, 'sent', ?)", month, createdAt);
  }
  const db = countD1(env.DB);
  const out = await cleanupTracking({ ...env, DB: db }, NOW);
  assert.equal(out.reports, 1);
  assert.equal(db.counter.calls, 3, 'no D1 call of its own');
  assert.deepEqual((await rows(env, 'SELECT month FROM reports ORDER BY month')).map(r => r.month), ['2024-11', '2026-11']);
});

test('retention: the account purge deletes real team_notes and reports rows child-first (foreign keys on), then the Stripe record last', async () => {
  const env = makeEnv({ SUBSCRIPTION_RETENTION_DAYS: '90', CANCELLED_RETENTION_DAYS: '90' });
  await setup(env, { ...SEED, email: 'gone@brand.test', status: 'canceled' }, NOW - 91 * DAY_MS); // purged, Stripe record too
  await setup(env, { ...SEED, email: 'live@brand.test' }); // kept
  await run(env, "UPDATE accounts SET customer_id = 'cus_gone' WHERE id = 1");
  await run(env, "UPDATE accounts SET customer_id = 'cus_live' WHERE id = 2");
  await addSubscription(env, 'cus_gone', 'canceled', NOW - 91 * DAY_MS);
  await addSubscription(env, 'cus_live', 'active', NOW - 400 * DAY_MS);
  for (const [account, brand] of [[1, 1], [2, 2]]) {
    await addCheck(env, { account, brand, prompt: account === 1 ? 1 : 3, kind: 'category', engine: 'anthropic', day: '2026-11-20', positive: 1, names: [['Harbour Lane', false]] });
    await handleAdminNotes(adminReq('/api/admin/notes', { ...NOTES, brandId: brand }), env, {}, { now: NOW });
    await run(env, "INSERT INTO reports (account_id, brand_id, month, status, data_json, created_at, sent_at) VALUES (?, ?, '2026-10', 'sent', '{}', ?, ?)", account, brand, NOW, NOW);
    await run(env, "INSERT INTO reports (account_id, brand_id, month, status, error, created_at) VALUES (?, ?, '2026-11', 'failed', 'dead_letter', ?)", account, brand, NOW);
  }
  assert.deepEqual(await tables(env), { accounts: 2, brands: 2, checks: 2, team_notes: 10, reports: 4, subscriptions: 2 });
  // Deleting the brand before its notes or reports is refused while they exist: the order matters.
  assert.throws(() => env.DB.sqlite.exec('DELETE FROM brands WHERE id = 1'), /FOREIGN KEY/);
  const db = countD1(env.DB);
  const out = await cleanupTracking({ ...env, DB: db }, NOW);
  assert.equal(db.counter.calls, 4, 'raw round, counts, account list, one purge batch');
  assert.deepEqual([out.accounts, out.subscriptions], [1, 1]);
  assert.deepEqual(await tables(env), { accounts: 1, brands: 1, checks: 1, team_notes: 5, reports: 2, subscriptions: 1 });
  assert.deepEqual((await rows(env, 'SELECT customer_id FROM subscriptions')).map(r => r.customer_id), ['cus_live']);
});

test('retention: a Stripe record with no account and a status that cannot run goes SUBSCRIPTION_RETENTION_DAYS after its last update', async () => {
  const env = makeEnv({ SUBSCRIPTION_RETENTION_DAYS: '90' });
  // An account purged after 30 days keeps its Stripe record until the record is 90 days old.
  await setup(env, { ...SEED, email: 'gone@brand.test', status: 'canceled' }, NOW - 31 * DAY_MS);
  await run(env, "UPDATE accounts SET customer_id = 'cus_gone' WHERE id = 1");
  await addSubscription(env, 'cus_gone', 'canceled', NOW - 31 * DAY_MS);
  await addSubscription(env, 'cus_old', 'canceled', NOW - 91 * DAY_MS); // no account, 91 days: deleted
  await addSubscription(env, 'cus_unpaid', 'payment_failed', NOW - 91 * DAY_MS); // not a runnable status: deleted
  await addSubscription(env, 'cus_recent', 'canceled', NOW - 89 * DAY_MS); // 89 days: kept
  await addSubscription(env, 'cus_running', 'active', NOW - 400 * DAY_MS); // runnable: kept
  await setup(env, { ...SEED, email: 'kept@brand.test', status: 'canceled' }, NOW - 5 * DAY_MS);
  await run(env, "UPDATE accounts SET customer_id = 'cus_kept' WHERE id = 2");
  await addSubscription(env, 'cus_kept', 'canceled', NOW - 200 * DAY_MS); // its account still exists: kept
  let out = await cleanupTracking(env, NOW);
  assert.deepEqual([out.accounts, out.subscriptions], [1, 2]);
  const left = async () => (await rows(env, 'SELECT customer_id FROM subscriptions ORDER BY customer_id')).map(r => r.customer_id);
  assert.deepEqual(await left(), ['cus_gone', 'cus_kept', 'cus_recent', 'cus_running']);
  // 60 days on, the purged account's record is 91 days old and goes; the others' rules are unchanged.
  out = await cleanupTracking(env, NOW + 60 * DAY_MS);
  assert.equal(out.subscriptions, 2, 'cus_gone, now 91 days old, and cus_recent, now 149');
  assert.deepEqual(await left(), ['cus_kept', 'cus_running']);
  // An empty or invalid period switches it off.
  await addSubscription(env, 'cus_ancient', 'canceled', 1);
  for (const v of ['', '90days', '0']) {
    assert.equal((await cleanupTracking({ ...env, SUBSCRIPTION_RETENTION_DAYS: v }, NOW + 60 * DAY_MS)).subscriptions, 0, v);
  }
  assert.ok((await left()).includes('cus_ancient'));
});

// --- Phase 12C: answers and positions ---

test('Phase 12C: a month with several answers per check counts every answer, with the average position; every answer\'s names; a 12A-2 snapshot renders as before', async () => {
  const env = makeEnv();
  await partialMonth(env);
  // From 28 November Claude's category check asks three times: two of three answers name the brand, at positions 1
  // and 3; the third names another business only. Answers 2 and 3 are stored as the pipeline stores them.
  for (const day of ['2026-11-28', '2026-11-29', '2026-11-30']) {
    const id = (await rows(env, "SELECT id FROM checks WHERE prompt_id = 1 AND engine = 'anthropic' AND run_date = ?", day))[0].id;
    await run(env, 'UPDATE checks SET runs = 3, runs_ok = 3, runs_named = 2, runs_cited = 1, position = 1, position_sum = 4, position_n = 2 WHERE id = ?', id);
    await run(env, "INSERT INTO check_runs (check_id, run_no, status, answer, named, position, cited, created_at) VALUES (?, 2, 'ok', 'Two.', 1, 3, 1, 1), (?, 3, 'ok', 'Three.', 0, NULL, 0, 1)", id, id);
    await run(env, "INSERT INTO mentions (check_id, brand_id, run_date, name, tracked, run_no) VALUES (?, 1, ?, 'Run Three Firm', 0, 3), (?, 1, ?, 'Harbour Lane', 0, 2)", id, day, id, day);
    await run(env, "UPDATE daily_rollups SET category_runs = category_runs + 2, named_runs = named_runs + 1, cited_runs = cited_runs + 1, position_sum = position_sum + 4, position_n = position_n + 2 WHERE brand_id = 1 AND engine = 'anthropic' AND day = ?", day);
  }
  const db = countD1(env.DB);
  const { data, snapshot } = await buildReport({ ...env, DB: db }, 1, '2026-11');
  assert.equal(db.counter.calls, 2, 'still the brand with its account and one batch');
  assert.equal(hasRuns(snapshot), true);
  const claude = snapshot.totals[0];
  // 11 checks, 17 answers (6 more on three days); named in 11 - 3 + 6 = 14; positions 4 per day over 2 answers.
  assert.deepEqual([claude.categoryChecks, claude.named, claude.categoryAnswers, claude.namedAnswers, claude.citedAnswers, claude.positionSum, claude.positionN], [11, 11, 17, 14, 3, 12, 6]);
  const cell = snapshot.rows[0].cells[0];
  assert.deepEqual([cell.checked, cell.positive, cell.answers, cell.positiveAnswers, cell.citedAnswers, cell.positionAvg, cell.result],
    [11, 11, 17, 14, 3, 2, 'Named in 14 of 17 answers (average position 2)']);
  // A brand question never has a position.
  assert.equal(snapshot.rows[1].cells[0].positionAvg, null);
  // Every answer's names: Harbour Lane gains three answers; the name only answer 3 gave is counted.
  assert.deepEqual(snapshot.otherNames.slice(0, 2), [{ name: 'Harbour Lane', count: 25, tracked: false }, { name: 'Example Books & Tax', count: 11, tracked: true }]);
  assert.ok(snapshot.otherNames.some(n => n.name === 'Run Three Firm' && n.count === 3));
  const mail = renderMonthly(data);
  assert.ok(mail.text.includes('Claude named Sample Ledger Co. in 14 of 17 answers to questions about your field (average position 2 when named), and recognised it in 11 of 11 answers to questions about the brand itself. Your site cited as a source in 3 of 28 search answers.'));
  assert.ok(mail.text.includes('  Claude: ◐ Named in 14 of 17 answers (average position 2), your site cited in 3 answers'));
  assert.ok(mail.html.includes('Named in 14 of 17 answers') && mail.html.includes('Average position 2 when named'));
  assert.ok(mail.html.includes('14 of 17 answers · average position 2'));
  assert.ok(mail.text.includes(`Key: ${LEGEND_RUNS}`));
  // No percentage in the email (allowed, not used), as before.
  for (const part of [mail.subject, mail.text, visible(mail.html)]) assert.doesNotMatch(part, /%|percent/i);
  // The same month's snapshot as 12A-2 stored it (searchOnly, no hasRuns, no answer fields) renders as before.
  const old = JSON.parse(JSON.stringify(snapshot));
  delete old.hasRuns;
  for (const t of old.totals) for (const k of ['categoryAnswers', 'namedAnswers', 'brandAnswers', 'recognisedAnswers', 'citedAnswers', 'positionSum', 'positionN']) delete t[k];
  for (const r of old.rows) for (const c of r.cells) { delete c.answers; delete c.positiveAnswers; delete c.citedAnswers; delete c.positionAvg; c.result = cellResult(r.prompt.kind, c.checked, c.positive); }
  const before = renderMonthly(withNotes(old, []));
  assert.ok(before.text.includes('Claude named Sample Ledger Co. in 11 of 11 checks of questions about your field'));
  assert.ok(before.text.includes('  Claude: ✓ Named (11 of 11 days)'));
  assert.ok(before.text.includes(`Key: ${LEGEND}`));
  assert.ok(!before.text.includes('of 17 answers') && !before.text.includes('average position'));
  // runCellResult's words.
  assert.equal(runCellResult('category', 0, 0), 'No answer this month');
  assert.equal(runCellResult('category', 3, 0, null), 'Not named (0 of 3 answers)');
  assert.equal(runCellResult('brand', 1, 1), 'Recognised in 1 of 1 answer');
  assert.equal(runCellResult('category', 90, 41, 2.3), 'Named in 41 of 90 answers (average position 2.3)');
});

// --- Google AI Overviews (Phase 12D) ---

test('assembleReport and the email (12D): Google\'s total and cells count no-overview and monthly-limit checks apart, never as Not named; other engines unchanged', () => {
  const input = {
    context: { brand_id: 7, name: 'Northside Books', domain: 'northsidebooks.example', account_id: 3, email: 'n@brand.test' },
    engines: ['anthropic', 'openai', 'gemini', 'aioverview'],
    month: '2026-12',
    rollups: [
      { engine: 'anthropic', category_checks: 2, named: 1, brand_checks: 0, recognised: 0, failed: 0, skipped: 0, category_runs: 6, named_runs: 3 },
      { engine: 'aioverview', category_checks: 2, named: 1, brand_checks: 0, recognised: 0, failed: 0, skipped: 4, category_runs: 2, named_runs: 1, not_shown: 3 },
    ],
    days: { first: '2026-12-01', last: '2026-12-05', days: 5 },
    cells: [
      { prompt_id: 4, engine: 'anthropic', checked: 2, positive: 1, answers: 6, positive_answers: 3, not_shown: 0, quota: 0 },
      { prompt_id: 4, engine: 'aioverview', checked: 2, positive: 1, answers: 2, positive_answers: 1, not_shown: 1, quota: 0 },
      { prompt_id: 5, engine: 'aioverview', checked: 0, positive: 0, answers: 0, positive_answers: 0, not_shown: 2, quota: 0 },
      { prompt_id: 6, engine: 'aioverview', checked: 0, positive: 0, answers: 0, positive_answers: 0, not_shown: 0, quota: 1 },
    ],
    prompts: [{ id: 4, kind: 'category', text: 'Asked' }, { id: 5, kind: 'category', text: 'No overview' }, { id: 6, kind: 'category', text: 'Over the limit' }],
    names: [],
    notes: [],
  };
  const snapshot = assembleReport(input);
  const google = snapshot.totals.find(t => t.engine === 'aioverview');
  assert.deepEqual([google.label, google.skipped, google.notShown, google.quota], ['Google AI Overviews', 4, 3, 1]);
  assert.ok(!('notShown' in snapshot.totals[0]) && !('quota' in snapshot.totals[0]), 'other engines keep their shape');
  const cell = (prompt, engine) => snapshot.rows.find(r => r.prompt.id === prompt).cells.find(c => c.engine === engine);
  assert.equal(cell(4, 'aioverview').result, 'Named in 1 of 2 answers');
  assert.equal(cell(5, 'aioverview').result, 'No AI Overview shown');
  assert.equal(cell(6, 'aioverview').result, 'Not checked (monthly Google limit)');
  assert.ok(!('notShown' in cell(4, 'anthropic')));
  const mail = renderMonthly(withNotes(snapshot, []));
  for (const line of ['Google showed an AI Overview for 2 of 5 checks', 'No AI Overview shown: 3', 'Not checked (monthly Google limit): 1']) {
    assert.ok(mail.text.includes(line), line);
    assert.ok(mail.html.includes(line), line);
  }
  assert.ok(mail.text.includes('  Google AI Overviews: – No AI Overview shown'));
  assert.ok(mail.text.includes('  Google AI Overviews: – Not checked (monthly Google limit)'));
  // How Google is asked, and the cited rule's change for a month that started before it.
  for (const note of [GOOGLE_NOTE, CITED_RULE_NOTE]) assert.ok(mail.text.includes(note) && mail.html.includes(note), note);
  const later = renderMonthly(withNotes(assembleReport({ ...input, month: '2027-01' }), []));
  assert.ok(later.text.includes(GOOGLE_NOTE) && !later.text.includes(CITED_RULE_NOTE));
  // Google's skips are not in its "Not counted" line (it has none left), nor counted as Not named anywhere.
  const googleSummary = mail.text.split('\n').find(l => l.startsWith('Google AI Overviews named'));
  assert.ok(googleSummary && !googleSummary.includes('Not counted'), googleSummary);
  assert.ok(!/Google AI Overviews: ✗/.test(mail.text));
});
