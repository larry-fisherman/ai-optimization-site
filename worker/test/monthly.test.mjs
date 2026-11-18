// Team notes (POST /api/admin/notes) and the monthly summary (worker/lib/monthly.js). In-memory SQLite with the
// real migrations; fake secrets only; nothing touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './_d1.mjs';
import { fakeQueue, countD1 } from './_queue.mjs';
import { handleAdminAccounts, handleAdminNotes, handleAdminReports, handleAdminTrigger } from '../lib/admin.js';
import {
  buildReport, assembleReport, renderMonthly, cellResult, MONTHLY_DISCLAIMER, isMonth, previousMonth, monthOf,
  enqueueMonthly, handleReportMessage, handleReportNotice, NOTICE_DELAY_SECONDS,
} from '../lib/monthly.js';
import { handleQueue, CRON_CLEANUP } from '../lib/pipeline.js';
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
async function addCheck(env, { account = 1, brand = 1, prompt, kind, engine, day, status = 'ok', positive = 0, names = [] }) {
  const category = kind === 'category';
  const ok = status === 'ok';
  const res = await run(env, `INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, model, status, error, answer, named, recognised, latency_ms, cost_micros, created_at)
    VALUES (?, ?, ?, ?, ?, 'model-x', ?, ?, ?, ?, ?, 10, 5, ?)`, account, brand, prompt, engine, day, status, ok ? null : `${engine}_500`, ok ? 'An answer.' : null,
  ok && category ? positive : null, ok && !category ? positive : null, Date.parse(`${day}T06:00:00Z`));
  for (const [name, tracked] of names) await run(env, 'INSERT INTO mentions (check_id, brand_id, run_date, name, tracked) VALUES (?, ?, ?, ?, ?)', res.meta.last_row_id, brand, day, name, tracked ? 1 : 0);
  await run(env, `INSERT INTO daily_rollups (brand_id, engine, day, category_checks, named, brand_checks, recognised, failed, skipped) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(brand_id, engine, day) DO UPDATE SET category_checks = category_checks + excluded.category_checks, named = named + excluded.named,
    brand_checks = brand_checks + excluded.brand_checks, recognised = recognised + excluded.recognised, failed = failed + excluded.failed, skipped = skipped + excluded.skipped`,
  brand, engine, day, ok && category ? 1 : 0, ok && category ? positive : 0, ok && !category ? 1 : 0, ok && !category ? positive : 0, status === 'failed' ? 1 : 0, status === 'skipped' ? 1 : 0);
}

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
  const zero = { failed: 0, skipped: 0 };
  assert.deepEqual(data, {
    month: '2026-11',
    monthLabel: 'November 2026',
    brand: { id: 1, name: 'Sample Ledger Co.', domain: 'sampleledger.example' },
    account: { id: 1, email: 'owner@brand.test' },
    period: { first: '2026-11-20', last: '2026-11-30', days: 11 },
    engines: [{ id: 'anthropic', label: 'Claude' }, { id: 'openai', label: 'ChatGPT (via API)' }, { id: 'gemini', label: 'Gemini' }],
    totals: [
      { engine: 'anthropic', label: 'Claude', categoryChecks: 11, named: 11, brandChecks: 11, recognised: 11, ...zero },
      { engine: 'openai', label: 'ChatGPT (via API)', categoryChecks: 11, named: 0, brandChecks: 11, recognised: 0, ...zero },
      { engine: 'gemini', label: 'Gemini', categoryChecks: 10, named: 5, brandChecks: 11, recognised: 11, failed: 1, skipped: 0 },
    ],
    rows: [
      { prompt: { id: 1, kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?' }, cells: [
        { engine: 'anthropic', checked: 11, positive: 11, result: 'Named (11 of 11 days)', review: null },
        { engine: 'openai', checked: 11, positive: 0, result: 'Not named (0 of 11 days)', review: null },
        { engine: 'gemini', checked: 10, positive: 5, result: 'Named on some days (5 of 10 days)', review: null },
      ] },
      { prompt: { id: 2, kind: 'brand', text: 'What do you know about Sample Ledger Co.?' }, cells: [
        { engine: 'anthropic', checked: 11, positive: 11, result: 'Recognised (11 of 11 days)', review: 'described correctly' },
        { engine: 'openai', checked: 11, positive: 0, result: 'Not recognised (0 of 11 days)', review: null },
        { engine: 'gemini', checked: 11, positive: 11, result: 'Recognised (11 of 11 days)', review: 'described with outdated details' },
      ] },
    ],
    otherNames: [{ name: 'Harbour Lane', count: 22, tracked: false }, { name: 'Example Books & Tax', count: 11, tracked: true }],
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
  const data = assembleReport(input);
  assert.deepEqual(data.engines.map(e => e.label), ['Claude', 'ChatGPT (via API)', 'Perplexity', 'Gemini']);
  assert.deepEqual(data.rows.map(r => r.prompt.id), [4, 5], 'only prompts with a check this month');
  assert.deepEqual(data.rows[0].cells.map(c => c.result), ['No answer this month', 'No answer this month', 'Named (2 of 2 days)', 'No answer this month']);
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

test('renderMonthly: sections in the sample report’s order, full engine labels, every value escaped, counts only', async () => {
  const env = makeEnv();
  await partialMonth(env);
  await handleAdminNotes(adminReq('/api/admin/notes', { ...NOTES, readability: ['<script>alert(1)</script> & more'] }), env, {}, { now: NOW });
  await run(env, "UPDATE brands SET name = 'Sample <b>Ledger</b> & Co.' WHERE id = 1");
  const { data } = await buildReport(env, 1, '2026-11');
  const mail = renderMonthly(data);
  assert.equal(mail.subject, 'Your Legible monthly summary: November 2026, Sample <b>Ledger</b> & Co.');
  assert.ok(!mail.html.includes('<script>') && !mail.html.includes('<b>Ledger'), 'nothing from the data is HTML');
  assert.ok(mail.html.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; more'));
  assert.ok(mail.html.includes('Sample &lt;b&gt;Ledger&lt;/b&gt; &amp; Co.'));
  const order = ['VISIBILITY SUMMARY', 'PER-ASSISTANT ANSWERS', 'OTHER NAMES THE ASSISTANTS GAVE', 'SITE READABILITY FINDINGS', 'PRIORITISED RECOMMENDATIONS'];
  const at = order.map(h => mail.text.indexOf(h));
  assert.ok(at.every((x, i) => x > 0 && (i === 0 || x > at[i - 1])), JSON.stringify(at));
  assert.ok(mail.text.startsWith(MONTHLY_DISCLAIMER));
  assert.ok(mail.html.includes('<th style="border:1px solid #ccc;padding:6px;text-align:left;vertical-align:top">ChatGPT (via API)</th>'));
  assert.ok(mail.text.includes('ChatGPT results come from OpenAI’s API, which can answer differently from the ChatGPT app.'));
  assert.ok(mail.text.includes('This summary covers Sample <b>Ledger</b> & Co. for November 2026: checks ran on 11 days, from 20 Nov 2026 to 30 Nov 2026 (UTC).'));
  assert.ok(mail.text.includes('Gemini named Sample <b>Ledger</b> & Co. in 5 of 10 checks of questions about your field, and recognised it in 11 of 11 checks of questions about the brand itself. Not counted: 1 failed check.'));
  assert.ok(mail.text.includes('  Gemini: Recognised (11 of 11 days); Legible team review: described with outdated details'));
  assert.ok(mail.text.includes('- Harbour Lane: in 22 answers'));
  assert.ok(mail.text.includes('- Example Books & Tax (a competitor you listed): in 11 answers'));
  assert.ok(mail.text.includes('1. State the service, the customer and the area in the first sentence.'));
  // The site's claims rules: counts, not rates; no dollar amount; no "verified"; no founder name.
  for (const part of [mail.subject, mail.html, mail.text]) {
    assert.doesNotMatch(part, /\d\s*%|percent|\$|verified|lucas|founder|guaranteed/i);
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
  assert.ok(!mail.text.includes('ChatGPT'));
  assert.ok(!mail.text.includes('Legible team review'));
});

// --- Wiring: the 2nd-of-month enqueue, the consumer, the owner's notice and release ---

// A stand-in for Resend: records each email; `fail` makes the next sends answer 500.
function mailbox() {
  const box = { mail: [], fail: false };
  box.fetch = async (url, init) => {
    assert.equal(url, RESEND_URL, 'only Resend is called: no model, no engine');
    if (box.fail) return new Response('{}', { status: 500 });
    box.mail.push(JSON.parse(init.body));
    return new Response('{"id":"e1"}', { status: 200 });
  };
  return box;
}
const REPORT = { kind: 'report', brandId: 1, month: '2026-11' };

test('enqueueMonthly: one query, report messages for runnable active brands with an answered check and no report yet, then the delayed notice', async () => {
  const env = makeEnv();
  await partialMonth(env); // account 1, brand 1: checks in November
  await setup(env, { email: 'second@brand.test', tier: 'pro', brands: [
    { name: 'No Checks', domain: 'nochecks.example', prompts: [{ kind: 'category', text: 'Anything?' }], competitors: [] },
    { name: 'Has Checks', domain: 'haschecks.example', prompts: [{ kind: 'category', text: 'Something?' }], competitors: [] },
    { name: 'Has Draft', domain: 'hasdraft.example', prompts: [{ kind: 'category', text: 'Other?' }], competitors: [] },
    { name: 'Only Failed', domain: 'onlyfailed.example', prompts: [{ kind: 'category', text: 'Failed?' }], competitors: [] },
  ] });
  await setup(env, { email: 'gone@brand.test', tier: 'starter', status: 'canceled', brands: [{ name: 'Gone', domain: 'gone.example', prompts: [{ kind: 'category', text: 'Gone?' }], competitors: [] }] });
  await addCheck(env, { account: 2, brand: 3, prompt: 4, kind: 'category', engine: 'perplexity', day: '2026-11-03' });
  await addCheck(env, { account: 2, brand: 4, prompt: 5, kind: 'category', engine: 'perplexity', day: '2026-11-03' });
  await run(env, "INSERT INTO reports (account_id, brand_id, month, status, created_at) VALUES (2, 4, '2026-11', 'draft', 1)");
  await addCheck(env, { account: 2, brand: 5, prompt: 6, kind: 'category', engine: 'perplexity', day: '2026-11-03', status: 'failed' });
  await addCheck(env, { account: 3, brand: 6, prompt: 7, kind: 'category', engine: 'anthropic', day: '2026-11-03' });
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

test('owner_first: the consumer stores one draft and emails no one; a replay does nothing; the notice lists it; 3 D1 calls', async () => {
  const env = makeEnv();
  await partialMonth(env);
  const box = mailbox();
  let db = countD1(env.DB);
  assert.equal(await handleReportMessage({ ...env, DB: db }, REPORT, { fetch: box.fetch, now: NOW }), 'draft');
  assert.equal(db.counter.calls, 3, 'context, aggregates, draft');
  assert.equal(box.mail.length, 0);
  const [row] = await rows(env, 'SELECT id, account_id, brand_id, month, status, subject, sent_at, created_at FROM reports');
  assert.deepEqual(row, { id: 1, account_id: 1, brand_id: 1, month: '2026-11', status: 'draft', subject: 'Your Legible monthly summary: November 2026, Sample Ledger Co.', sent_at: null, created_at: NOW });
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
    'For each draft:',
    '1. Add the team’s findings, recommendations and description review for that brand and month: node tools/admin.mjs notes <file.json> (see tools/notes.example.json; brandId is the brand number above)',
    '2. Read the report as the customer will get it: node tools/admin.mjs report-preview <id>',
    '3. Send it to the customer: node tools/admin.mjs report-send <id>',
    'Sending rebuilds the report with the notes as they are at that moment, and sends each report once.',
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

test('auto: the customer copy goes out at once, once; a replay sends nothing; a failed send leaves a draft; 4 and 5 D1 calls', async () => {
  const env = makeEnv({ REPORT_SEND_MODE: 'auto' });
  await partialMonth(env);
  const box = mailbox();
  let db = countD1(env.DB);
  assert.equal(await handleReportMessage({ ...env, DB: db }, REPORT, { fetch: box.fetch, now: NOW }), 'sent');
  assert.equal(db.counter.calls, 4, 'context, aggregates, draft, claim');
  assert.equal(box.mail.length, 1);
  assert.deepEqual(box.mail[0].to, ['owner@brand.test']);
  assert.equal(box.mail[0].subject, 'Your Legible monthly summary: November 2026, Sample Ledger Co.');
  assert.deepEqual(await rows(env, 'SELECT status, sent_at FROM reports'), [{ status: 'sent', sent_at: NOW }]);
  assert.equal(await handleReportMessage(env, REPORT, { fetch: box.fetch, now: NOW + 1 }), 'duplicate');
  assert.equal(box.mail.length, 1);

  // A failed send: the report stays a draft for the owner to send, and the notice (in auto mode) says so.
  await run(env, 'DELETE FROM reports');
  box.fail = true;
  db = countD1(env.DB);
  assert.equal(await handleReportMessage({ ...env, DB: db }, REPORT, { fetch: box.fetch, now: NOW }), 'send_failed');
  assert.equal(db.counter.calls, 5);
  assert.deepEqual(await rows(env, 'SELECT status, sent_at FROM reports'), [{ status: 'draft', sent_at: null }]);
  box.fail = false;
  assert.equal(await handleReportNotice(env, { kind: 'report-notice', month: '2026-11' }, { fetch: box.fetch }), 'sent');
  assert.ok(box.mail[1].text.startsWith('These monthly reports for November 2026 could not be emailed to the customer and are waiting as drafts.'));
});

test('a report message that dead-letters writes one failed row; building again turns it into a draft', async () => {
  const env = makeEnv();
  await partialMonth(env);
  for (const attempt of [1, 2]) {
    const m = fakeMessage(REPORT);
    await handleQueue({ queue: 'legible-runs-dlq-staging', messages: [m] }, env, {}, { now: NOW + attempt });
    assert.equal(m.acked, true);
  }
  assert.deepEqual(await rows(env, 'SELECT account_id, brand_id, month, status, subject, created_at FROM reports'), [
    { account_id: 1, brand_id: 1, month: '2026-11', status: 'failed', subject: null, created_at: NOW + 1 },
  ]);
  // The run queue's consumer, by kind: the report is built over the failed row.
  const m = fakeMessage(REPORT);
  await handleQueue({ queue: 'legible-runs-staging', messages: [m] }, env, {}, { now: NOW + 5, fetch: mailbox().fetch });
  assert.equal(m.acked, true);
  assert.deepEqual(await rows(env, 'SELECT id, status, created_at FROM reports'), [{ id: 1, status: 'draft', created_at: NOW + 5 }]);
  // A dead letter after that changes nothing.
  await handleQueue({ queue: 'legible-runs-dlq-staging', messages: [fakeMessage(REPORT)] }, env, {}, { now: NOW + 6 });
  assert.deepEqual((await rows(env, 'SELECT status FROM reports')).map(r => r.status), ['draft']);
  // Something thrown in the consumer (D1 down) is retried with a delay, as for checks.
  const broken = { ...env, DB: { ...env.DB, prepare: () => { throw new Error('D1_ERROR: storage unavailable'); } } };
  const again = fakeMessage({ ...REPORT, brandId: 2 });
  await handleQueue({ queue: 'legible-runs-staging', messages: [again] }, broken, {});
  assert.deepEqual(again.retried, { delaySeconds: 60 });
});

const reportsReq = body => adminReq('/api/admin/reports', body);
const reports = async (env, body, deps) => {
  const res = await handleAdminReports(reportsReq(body), env, {}, deps);
  return { status: res.status, body: await res.json() };
};

test('admin reports: list, preview without sending, and send rebuilds with the current notes and emails once', async () => {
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
    id: 1, month: '2026-11', status: 'draft', brand: { id: 1, name: 'Sample Ledger Co.' }, account: { id: 1, email: 'owner@brand.test' },
    createdAt: new Date(NOW).toISOString(), sentAt: null,
  }] } });
  assert.deepEqual((await reports(env, { action: 'list', month: '2026-10' })).body.reports, []);
  assert.equal((await reports(env, { action: 'list' })).body.reports.length, 1);

  // The team adds notes; the preview shows them and changes nothing.
  await handleAdminNotes(adminReq('/api/admin/notes', NOTES), env, {}, { now: NOW });
  out = await reports(env, { action: 'preview', id: 1 }, { fetch: box.fetch });
  assert.equal(out.status, 200);
  assert.deepEqual(Object.keys(out.body), ['ok', 'id', 'month', 'status', 'brand', 'to', 'subject', 'text', 'html']);
  assert.equal(out.body.status, 'draft');
  assert.ok(out.body.text.includes('SITE READABILITY FINDINGS'));
  assert.ok(out.body.html.includes('Prioritised recommendations'));
  assert.equal(box.mail.length, 0);
  assert.equal((await rows(env, 'SELECT text FROM reports'))[0].text, stored);

  // Send: the rebuilt report, with the notes, to the customer; stored as sent.
  out = await reports(env, { action: 'send', id: 1 }, { fetch: box.fetch, now: NOW + 60000 });
  assert.deepEqual(out, { status: 200, body: {
    ok: true, id: 1, month: '2026-11', brand: { id: 1, name: 'Sample Ledger Co.' }, to: 'owner@brand.test',
    subject: 'Your Legible monthly summary: November 2026, Sample Ledger Co.', sentAt: new Date(NOW + 60000).toISOString(),
  } });
  assert.equal(box.mail.length, 1);
  assert.deepEqual(box.mail[0].to, ['owner@brand.test']);
  assert.ok(box.mail[0].text.includes('- The services list is an image.'));
  const [sentRow] = await rows(env, 'SELECT status, sent_at, text FROM reports');
  assert.deepEqual([sentRow.status, sentRow.sent_at, sentRow.text], ['sent', NOW + 60000, box.mail[0].text]);
  // Sending again sends nothing.
  out = await reports(env, { action: 'send', id: 1 }, { fetch: box.fetch, now: NOW + 120000 });
  assert.deepEqual(out, { status: 409, body: { ok: false, error: 'already_sent', id: 1, sentAt: new Date(NOW + 60000).toISOString() } });
  assert.equal(box.mail.length, 1);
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
  box.fail = true;
  assert.deepEqual(await reports(env, { action: 'send', id: 1 }, { fetch: box.fetch, now: NOW }), { status: 502, body: { ok: false, error: 'send_failed', id: 1 } });
  assert.deepEqual(await rows(env, 'SELECT status, sent_at FROM reports'), [{ status: 'draft', sent_at: null }]);
  box.fail = false;
  await run(env, "UPDATE accounts SET status = 'canceled' WHERE id = 1");
  assert.deepEqual(await reports(env, { action: 'send', id: 1 }, { fetch: box.fetch }), { status: 409, body: { ok: false, error: 'inactive', id: 1, reportStatus: 'draft' } });
  assert.equal(box.mail.length, 0);
});

test('trigger monthly: a past month only, the month before by default', async () => {
  const env = makeEnv();
  await partialMonth(env);
  const trigger = async body => {
    const res = await handleAdminTrigger(adminReq('/api/admin/trigger', body), env, {}, { now: NOW });
    return { status: res.status, body: await res.json() };
  };
  assert.deepEqual(await trigger({ job: 'monthly' }), { status: 200, body: { ok: true, job: 'monthly', month: '2026-11', brands: 1, notice: true } });
  assert.deepEqual(await trigger({ job: 'monthly', month: '2026-09' }), { status: 200, body: { ok: true, job: 'monthly', month: '2026-09', brands: 0, notice: false } });
  for (const [body, error] of [[{ job: 'monthly', month: '2026-12' }, 'invalid_month'], [{ job: 'monthly', month: '2027-01' }, 'invalid_month'],
    [{ job: 'monthly', month: 'last' }, 'invalid_month'], [{ job: 'daily', month: '2026-11' }, 'invalid_month'], [{ job: 'monthly', day: '2026-11-30' }, 'invalid_day']]) {
    const out = await trigger(body);
    assert.deepEqual([out.status, out.body.error], [400, error], JSON.stringify(body));
  }
  assert.equal(env.RUN_QUEUE.sent.length, 2, 'one report and one notice, from the first trigger only');
});
