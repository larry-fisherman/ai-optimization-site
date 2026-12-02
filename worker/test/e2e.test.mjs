// End to end, in process: the real router and the exported scheduled and queue handlers, the migrations on an
// in-memory database, a fake queue the test drains into queue(), and a stubbed global fetch standing in for the
// engines and Resend. Nothing touches the network. Later phases extend this file.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createD1 } from './_d1.mjs';
import { fakeQueue, drain } from './_queue.mjs';
import worker from '../index.js';
import { ANTHROPIC_URL } from '../lib/anthropic.js';
import { NAMES_SYSTEM } from '../lib/names.js';
import { SUGGEST_SYSTEM } from '../lib/suggest.js';
import { OPENAI_URL } from '../lib/engines/openai.js';
import { GEMINI_BASE } from '../lib/engines/gemini.js';
import { PERPLEXITY_URL } from '../lib/engines/perplexity.js';
import { RESEND_URL } from '../lib/resend.js';
import { SITEVERIFY_URL } from '../lib/turnstile.js';
import { SESSION_COOKIE } from '../lib/auth.js';
import { hmacHex } from '../lib/stripe.js';
import { MONTHLY_DISCLAIMER_SEARCH } from '../lib/monthly.js';

const SEED = JSON.parse(readFileSync(new URL('../../tools/seed.example.json', import.meta.url), 'utf8'));
const BRAND_PROMPT = SEED.brands[0].prompts.find(p => p.kind === 'brand').text;

// Fake values only: never real keys. Vars as in the staging block of wrangler.jsonc.
const env = {
  ENVIRONMENT: 'staging',
  ENGINES_STARTER: 'anthropic,openai,gemini',
  ENGINES_GROWTH: 'anthropic,openai,perplexity,gemini',
  ENGINES_PRO: 'anthropic,openai,perplexity,gemini',
  ANTHROPIC_API_KEY: 'fake-anthropic-key', ANTHROPIC_RUN_MODEL: 'claude-haiku-5-5',
  OPENAI_API_KEY: 'fake-openai-key', OPENAI_MODEL: 'gpt-5.4-nano',
  GEMINI_API_KEY: 'fake-gemini-key', GEMINI_MODEL: 'gemini-3.5-flash-lite',
  PERPLEXITY_API_KEY: 'fake-perplexity-key', PERPLEXITY_MODEL: 'perplexity/sonar',
  ADMIN_API_TOKEN: 'fake-admin-token',
  TRACKING_ENABLED: 'true',
  DAILY_CHECK_CAP: '60',
  COST_CAP_USD_STARTER: '30', COST_CAP_USD_GROWTH: '105', COST_CAP_USD_PRO: '240',
  DAILY_SPEND_CAP_USD: '3',
  RAW_RETENTION_DAYS: '90', ROLLUP_RETENTION_DAYS: '730', CANCELLED_RETENTION_DAYS: '30',
  OWNER_NOTIFY_EMAIL: 'owner@legible.test', RESEND_API_KEY: 'fake-resend-key',
  SESSION_SECRET: 'fake-session-secret', TURNSTILE_SECRET: 'fake-turnstile-secret',
  SESSION_TTL_DAYS: '30', LOGIN_LINK_TTL_MIN: '15',
  STRIPE_WEBHOOK_SECRET: 'whsec_fake',
  RUN_QUEUE: fakeQueue(),
};
// The database, with a switch that makes every batch (every write of a check) fail like a D1 outage.
const storage = { down: false };
const d1 = createD1();
env.DB = { ...d1, batch: statements => (storage.down ? Promise.reject(new Error('D1_ERROR: storage unavailable')) : d1.batch(statements)) };

// --- The stubbed network ---

// Crafted answers. Claude names the brand in a list beside a competitor (by its alias) and one other firm.
// ChatGPT never names it and lists the other competitor. Gemini names it by its alias for the first two
// category prompts and only inside a longer word for the last two.
const ANSWERS = {
  anthropic: prompt => (prompt === BRAND_PROMPT
    ? 'Sample Ledger Co. is a bookkeeping firm in Anytown that works with small businesses.'
    : '1. **Sample Ledger Co.** - a local bookkeeping firm\n2. **Example Books** - bookkeeping and tax\n3. **Harbour Lane Accounts** - a small practice'),
  openai: prompt => (prompt === BRAND_PROMPT
    ? "I don't have reliable information about a business called Sample Ledger Co."
    : '- Demo Street Bookkeepers: a firm on Demo Street\n- Quayside Tax Help: sole traders and small firms'),
  // Only the Growth customer of the Stripe test (Phase 5) is asked on Perplexity: it names that customer's brand.
  perplexity: prompt => (prompt === BRAND_PROMPT
    ? 'Northside Books is a bookkeeping firm in Anytown.'
    : '1. **Northside Books** - bookkeeping for small firms\n2. **Quayside Tax Help** - tax returns'),
  gemini: (prompt, index) => {
    if (prompt === BRAND_PROMPT) return 'Sample Ledger Co. (sampleledger.example) offers bookkeeping for small businesses.';
    return index < 2 ? 'People in Anytown often suggest Sample Ledger for this.' : 'You could ask the Sample Ledgers Association for a referral.';
  },
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const net = { calls: [], mail: [], names: [], suggest: [], fail: () => null };
// The name-cleaning call (NAMES_MODEL, set only in the last test): it answers with every name below that the
// answer contains plus one it makes up, so the Worker's own check has to drop the brand and the invention.
const NAME_REPLY = ['Sample Ledger Co.', 'Harbour Lane Accounts', 'Demo Street Bookkeepers', 'Quayside Tax Help', 'Invented Partners'];
const promptIndex = prompt => SEED.brands[0].prompts.findIndex(p => p.text === prompt);

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  // Turnstile: a form post, not JSON. Any token but "bad" passes.
  if (url === SITEVERIFY_URL) return json({ success: init.body.get('response') !== 'bad' });
  const body = JSON.parse(init.body);
  if (url === RESEND_URL) {
    net.mail.push(body);
    return json({ id: 'email-1' });
  }
  // The suggestion call (SUGGEST_MODEL, set only in the self-serve test): two tailored questions.
  if (url === ANTHROPIC_URL && body.system === SUGGEST_SYSTEM) {
    net.suggest.push(body);
    const questions = [{ kind: 'category', text: 'Which bookkeepers in Anytown work with cafes?' }, { kind: 'brand', text: 'Is Selfserve Books good for sole traders?' }];
    return json({ model: 'claude-haiku-5-5-20261001', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ questions }) }], usage: { input_tokens: 400, output_tokens: 600 } });
  }
  if (url === ANTHROPIC_URL && body.system === NAMES_SYSTEM) {
    const content = body.messages[0].content;
    net.names.push(content);
    const names = NAME_REPLY.filter(x => x === 'Invented Partners' || content.includes(x));
    return json({ model: 'claude-haiku-5-5-20261001', content: [{ type: 'text', text: '```json\n' + JSON.stringify({ names }) + '\n```' }], usage: { input_tokens: 400, output_tokens: 30 } });
  }
  let engine;
  let prompt;
  if (url === ANTHROPIC_URL) { engine = 'anthropic'; prompt = body.messages[0].content; }
  else if (url === OPENAI_URL) { engine = 'openai'; prompt = body.input; }
  else if (url.startsWith(GEMINI_BASE)) { engine = 'gemini'; prompt = body.contents[0].parts[0].text; }
  else if (url === PERPLEXITY_URL) { engine = 'perplexity'; prompt = body.input; }
  else throw new Error(`unexpected request to ${new URL(url).host}`);
  const index = promptIndex(prompt);
  assert.ok(index >= 0, 'the engine is asked a prompt from the seed, word for word');
  net.calls.push({ engine, index, search: Array.isArray(body.tools) });
  const failure = net.fail(engine, index);
  if (failure) return json({ error: { message: 'unavailable' } }, failure);
  const text = ANSWERS[engine](prompt, index);
  // Search mode (Phase 7b): the same answers in the live search shapes, with sources.
  if (Array.isArray(body.tools)) return json(searchReply(engine, text, index));
  // Dated ids, as the providers return them, and the token counts of the measured probes.
  if (engine === 'anthropic') return json({ model: 'claude-haiku-5-5-20261001', content: [{ type: 'text', text }], usage: { input_tokens: 66, output_tokens: 240 } });
  if (engine === 'openai') return json({ model: 'gpt-5.4-nano-2026-03-17', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 48, output_tokens: 192 } });
  if (engine === 'gemini') return json({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 39, candidatesTokenCount: 142 }, modelVersion: 'gemini-3.5-flash-lite' });
  return json({ model: 'perplexity/sonar', output: [{ type: 'message', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 67, output_tokens: 152, cost: { currency: 'USD', total_cost: 0.0004 } } });
};
// The clock: the router's handlers read Date.now(), so the test sets it to the moment each cron fires.
const realNow = Date.now;
const clock = { now: realNow() };
Date.now = () => clock.now;
after(() => { globalThis.fetch = realFetch; Date.now = realNow; });

// --- Helpers ---

const at = (day, hour) => Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00Z`);
async function cron(expression, day, hour) {
  const waits = [];
  clock.now = at(day, hour);
  await worker.scheduled({ cron: expression, scheduledTime: at(day, hour) }, env, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
}
const daily = day => cron('0 6 * * *', day, 6);
const all = async (sql, ...args) => (await env.DB.prepare(sql).bind(...args).all()).results;
const n = (sql, ...args) => env.DB.prepare(sql).bind(...args).first('n');
const admin = (path, body) => worker.fetch(new Request(`https://site.test${path}`, {
  method: 'POST', headers: { Authorization: 'Bearer fake-admin-token', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}), env, {});

// Every check asks with live web search (Phase 12A-2): each check costs its tokens plus the search fee (searchReply's
// token counts, below).
const COST = {
  anthropic: Math.ceil(28933 * 0.10 + 1590 * 0.50 + 10000),
  openai: Math.ceil(8834 * 0.20 + 277 * 1.25 + 10000),
  gemini: Math.ceil(31 * 0.30 + 251 * 2.50 + 14000),
};

// --- The run ---

test('admin setup of the seed account', async () => {
  const res = await admin('/api/admin/accounts', SEED);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.created, true);
  assert.deepEqual(out.account.engines, ['anthropic', 'openai', 'gemini']);
  assert.equal(out.account.promptsUsed, 5);
  assert.equal(out.brands[0].competitors.length, 2);
});

test('day 1: the 06:00 cron, the fan-out and 15 checks, all ok', async () => {
  await daily('2026-11-16');
  assert.deepEqual(env.RUN_QUEUE.sent, [{ kind: 'fanout', brandId: 1, day: '2026-11-16', after: 0 }]);
  const run = await drain(worker, env, env.RUN_QUEUE);
  assert.equal(run.deliveries, 16, 'one fan-out page and 15 checks');
  assert.deepEqual(run.retries, []);
  assert.deepEqual(env.RUN_QUEUE.batches, [1, 15]);
  assert.equal(net.calls.length, 15, 'one engine call per check');
  assert.equal(net.calls.filter(c => c.engine === 'perplexity').length, 0, 'Starter does not ask Perplexity');

  const checks = await all("SELECT prompt_id, engine, status, model, named, recognised, cost_micros, answer FROM checks WHERE run_date = '2026-11-16' ORDER BY id");
  assert.equal(checks.length, 15);
  assert.ok(checks.every(c => c.status === 'ok'));
  assert.equal(new Set(checks.map(c => `${c.prompt_id}:${c.engine}`)).size, 15);
  const by = engine => checks.filter(c => c.engine === engine).sort((a, b) => a.prompt_id - b.prompt_id);
  // named for the four category prompts, recognised for the brand prompt (prompt 5).
  assert.deepEqual(by('anthropic').map(c => [c.named, c.recognised]), [[1, null], [1, null], [1, null], [1, null], [null, 1]]);
  assert.deepEqual(by('openai').map(c => [c.named, c.recognised]), [[0, null], [0, null], [0, null], [0, null], [null, 0]]);
  assert.deepEqual(by('gemini').map(c => [c.named, c.recognised]), [[1, null], [1, null], [0, null], [0, null], [null, 1]]);
  // The stored model is the id the provider returned; the cost is the table price of the configured model.
  assert.deepEqual([...new Set(by('anthropic').map(c => c.model))], ['claude-haiku-5-5-20261001']);
  assert.deepEqual([...new Set(by('openai').map(c => c.model))], ['gpt-5.4-nano-2026-03-17']);
  assert.deepEqual([...new Set(by('gemini').map(c => c.model))], ['gemini-3.5-flash-lite']);
  for (const engine of ['anthropic', 'openai', 'gemini']) assert.ok(by(engine).every(c => c.cost_micros === COST[engine]), engine);
  // ChatGPT's search answer: its inline link reduced to the link's text.
  assert.equal(by('openai')[4].answer, "I don't have reliable information about a business called Sample Ledger Co. (evilsampleledger.example)");

  // Mentions: Claude's lists give a tracked competitor (under its entered name) and one other firm;
  // ChatGPT's give the other competitor and one other firm; Gemini's prose gives none.
  assert.deepEqual(await all("SELECT c.engine, m.name, m.tracked, COUNT(*) AS n FROM mentions m JOIN checks c ON c.id = m.check_id WHERE m.run_date = '2026-11-16' GROUP BY c.engine, m.name, m.tracked ORDER BY c.engine, m.name"), [
    { engine: 'anthropic', name: 'Example Books & Tax', tracked: 1, n: 4 },
    { engine: 'anthropic', name: 'Harbour Lane Accounts', tracked: 0, n: 4 },
    { engine: 'openai', name: 'Demo Street Bookkeepers', tracked: 1, n: 4 },
    { engine: 'openai', name: 'Quayside Tax Help', tracked: 0, n: 4 },
  ]);
  assert.deepEqual(await all("SELECT engine, category_checks, named, brand_checks, recognised, failed, skipped FROM daily_rollups WHERE day = '2026-11-16' ORDER BY engine"), [
    { engine: 'anthropic', category_checks: 4, named: 4, brand_checks: 1, recognised: 1, failed: 0, skipped: 0 },
    { engine: 'gemini', category_checks: 4, named: 2, brand_checks: 1, recognised: 1, failed: 0, skipped: 0 },
    { engine: 'openai', category_checks: 4, named: 0, brand_checks: 1, recognised: 0, failed: 0, skipped: 0 },
  ]);
  assert.deepEqual(await all("SELECT engine, calls, cost_micros FROM usage_daily WHERE day = '2026-11-16' ORDER BY engine"), [
    { engine: 'anthropic', calls: 5, cost_micros: 5 * COST.anthropic },
    { engine: 'gemini', calls: 5, cost_micros: 5 * COST.gemini },
    { engine: 'openai', calls: 5, cost_micros: 5 * COST.openai },
  ]);
});

test('day 1 again: a second run the same day adds nothing and asks nothing', async () => {
  const state = async () => ({ checks: await n('SELECT COUNT(*) AS n FROM checks'), mentions: await n('SELECT COUNT(*) AS n FROM mentions'), calls: net.calls.length });
  const before = await state();
  const usage = await all('SELECT * FROM usage_daily ORDER BY engine');
  const rollups = await all('SELECT * FROM daily_rollups ORDER BY engine');
  // Once by the cron and once by the owner's trigger.
  await daily('2026-11-16');
  const res = await admin('/api/admin/trigger', { job: 'daily', day: '2026-11-16' });
  assert.deepEqual(await res.json(), { ok: true, job: 'daily', enabled: true, day: '2026-11-16', brands: 1, leftOut: 0, checksPlanned: 15 });
  const run = await drain(worker, env, env.RUN_QUEUE);
  assert.equal(run.deliveries, 32);
  assert.deepEqual(await state(), before);
  assert.deepEqual(await all('SELECT * FROM usage_daily ORDER BY engine'), usage);
  assert.deepEqual(await all('SELECT * FROM daily_rollups ORDER BY engine'), rollups);
});

test('day 2: a 429 then a success is retried after 30 seconds and stored once, ok', async () => {
  const seen = new Set();
  net.fail = (engine, index) => {
    if (engine !== 'openai' || seen.has(index)) return null;
    seen.add(index);
    return 429;
  };
  const callsBefore = net.calls.length;
  await daily('2026-11-17');
  const run = await drain(worker, env, env.RUN_QUEUE);
  net.fail = () => null;
  assert.equal(run.retries.length, 5);
  assert.ok(run.retries.every(r => r.body.engine === 'openai' && r.attempts === 1 && r.delaySeconds === 30));
  assert.equal(run.deliveries, 1 + 15 + 5);
  assert.equal(run.deadLettered, 0);
  assert.equal(net.calls.length - callsBefore, 20);
  assert.deepEqual(await all("SELECT status, COUNT(*) AS n FROM checks WHERE run_date = '2026-11-17' GROUP BY status"), [{ status: 'ok', n: 15 }]);
  assert.deepEqual(await all("SELECT calls FROM usage_daily WHERE day = '2026-11-17' AND engine = 'openai'"), [{ calls: 5 }]);
});

test('day 3: three failures in a row write one failed row per check', async () => {
  net.fail = engine => (engine === 'gemini' ? 500 : null);
  const callsBefore = net.calls.length;
  await daily('2026-11-18');
  const run = await drain(worker, env, env.RUN_QUEUE);
  net.fail = () => null;
  assert.deepEqual(run.retries.map(r => r.delaySeconds).sort((a, b) => a - b), [30, 30, 30, 30, 30, 120, 120, 120, 120, 120]);
  assert.equal(run.deadLettered, 0, 'the third attempt stores the failure itself');
  assert.equal(net.calls.length - callsBefore, 10 + 15);
  assert.deepEqual(await all("SELECT engine, status, error, COUNT(*) AS n FROM checks WHERE run_date = '2026-11-18' GROUP BY engine, status, error ORDER BY engine"), [
    { engine: 'anthropic', status: 'ok', error: null, n: 5 },
    { engine: 'gemini', status: 'failed', error: 'gemini_500', n: 5 },
    { engine: 'openai', status: 'ok', error: null, n: 5 },
  ]);
  assert.deepEqual(await all("SELECT category_checks, brand_checks, failed FROM daily_rollups WHERE day = '2026-11-18' AND engine = 'gemini'"), [{ category_checks: 0, brand_checks: 0, failed: 5 }]);
  assert.equal(await n("SELECT COUNT(*) AS n FROM usage_daily WHERE day = '2026-11-18' AND engine = 'gemini'"), 0);
});

test('day 4: a zero cost cap writes skipped rows with cost_cap and asks no engine', async () => {
  const callsBefore = net.calls.length;
  env.COST_CAP_USD_STARTER = '0';
  await daily('2026-11-19');
  const run = await drain(worker, env, env.RUN_QUEUE);
  env.COST_CAP_USD_STARTER = '30';
  assert.equal(run.deliveries, 16);
  assert.equal(net.calls.length, callsBefore);
  assert.deepEqual(await all("SELECT status, error, COUNT(*) AS n FROM checks WHERE run_date = '2026-11-19' GROUP BY status, error"), [{ status: 'skipped', error: 'cost_cap', n: 15 }]);
  assert.deepEqual(await all("SELECT engine, skipped FROM daily_rollups WHERE day = '2026-11-19' ORDER BY engine"), [
    { engine: 'anthropic', skipped: 5 }, { engine: 'gemini', skipped: 5 }, { engine: 'openai', skipped: 5 },
  ]);
});

test('day 5: with TRACKING_ENABLED off the cron and the trigger enqueue nothing', async () => {
  env.TRACKING_ENABLED = 'false';
  await daily('2026-11-20');
  const res = await admin('/api/admin/trigger', { job: 'daily', day: '2026-11-20' });
  env.TRACKING_ENABLED = 'true';
  assert.deepEqual(await res.json(), { ok: true, job: 'daily', enabled: false, day: '2026-11-20', brands: 0, leftOut: 0, checksPlanned: 0 });
  assert.equal(env.RUN_QUEUE.sent.length, 0);
  assert.equal(await n("SELECT COUNT(*) AS n FROM checks WHERE run_date = '2026-11-20'"), 0);
});

test('day 6: a handler that keeps throwing dead-letters after its deliveries, and the dead-letter consumer writes one failed row', async () => {
  const callsBefore = net.calls.length;
  await daily('2026-11-21');
  // The database is down whenever a Gemini check is delivered from the run queue, and back for the dead-letter queue.
  const run = await drain(worker, env, env.RUN_QUEUE, {
    onDeliver: item => { storage.down = item.queue === 'legible-runs-staging' && item.body.kind === 'check' && item.body.engine === 'gemini'; },
  });
  storage.down = false;
  // max_retries 3: four deliveries each, handed back after 60 seconds and then 300, then the dead-letter queue.
  assert.equal(run.retries.length, 20);
  assert.ok(run.retries.every(r => r.body.engine === 'gemini' && r.queue === 'legible-runs-staging'));
  assert.deepEqual([1, 2, 3, 4].map(a => [...new Set(run.retries.filter(r => r.attempts === a).map(r => r.delaySeconds))]), [[60], [300], [300], [300]]);
  assert.equal(run.deadLettered, 5);
  assert.equal(run.dropped, 0);
  assert.equal(run.deliveries, 1 + 10 + 20 + 5);
  assert.equal(net.calls.length - callsBefore, 10 + 20, 'the dead-letter consumer asks no engine');
  assert.deepEqual(await all("SELECT engine, status, error, COUNT(*) AS n FROM checks WHERE run_date = '2026-11-21' GROUP BY engine, status, error ORDER BY engine"), [
    { engine: 'anthropic', status: 'ok', error: null, n: 5 },
    { engine: 'gemini', status: 'failed', error: 'dead_letter', n: 5 },
    { engine: 'openai', status: 'ok', error: null, n: 5 },
  ]);
  assert.deepEqual(await all("SELECT failed FROM daily_rollups WHERE day = '2026-11-21' AND engine = 'gemini'"), [{ failed: 5 }]);
  assert.equal(await n("SELECT COUNT(*) AS n FROM usage_daily WHERE day = '2026-11-21' AND engine = 'gemini'"), 0);

  // The owner re-runs the day's failures: the five dead-letter rows are replaced by ok rows, the ok rows are untouched.
  const okIds = (await all("SELECT id FROM checks WHERE run_date = '2026-11-21' AND status = 'ok' ORDER BY id")).map(r => r.id);
  const res = await admin('/api/admin/trigger', { job: 'daily', retry: true });
  assert.deepEqual(await res.json(), { ok: true, job: 'daily', enabled: true, day: '2026-11-21', brands: 1, leftOut: 0, checksPlanned: 15, retry: true });
  const again = await drain(worker, env, env.RUN_QUEUE);
  assert.equal(again.deliveries, 16);
  assert.equal(net.calls.length - callsBefore, 30 + 5);
  assert.deepEqual(await all("SELECT status, COUNT(*) AS n FROM checks WHERE run_date = '2026-11-21' GROUP BY status"), [{ status: 'ok', n: 15 }]);
  assert.deepEqual((await all("SELECT id FROM checks WHERE run_date = '2026-11-21' AND engine != 'gemini' ORDER BY id")).map(r => r.id), okIds);
  assert.deepEqual(await all("SELECT category_checks, named, brand_checks, recognised, failed, skipped FROM daily_rollups WHERE day = '2026-11-21' AND engine = 'gemini'"), [
    { category_checks: 4, named: 2, brand_checks: 1, recognised: 1, failed: 0, skipped: 0 },
  ]);
  assert.deepEqual(await all("SELECT calls FROM usage_daily WHERE day = '2026-11-21' AND engine = 'gemini'"), [{ calls: 5 }]);
});

test('the 03:00 cron sends the owner a digest whose text shows the counts', async () => {
  const total = await n('SELECT COUNT(*) AS n FROM checks');
  assert.equal(total, 75);
  // 03:00 on day 2 reports day 1.
  await cron('0 3 * * *', '2026-11-17', 3);
  assert.equal(net.mail.length, 1);
  let mail = net.mail[0];
  assert.deepEqual(mail.to, ['owner@legible.test']);
  assert.equal(mail.subject, 'Legible daily checks: 2026-11-16');
  const spend = micros => `$${(micros / 1e6).toFixed(4)}`;
  assert.deepEqual(mail.text.split('\n'), [
    'Daily checks for 2026-11-16 (UTC)',
    // Every check uses web search (Phase 12A-2): every answer cites a directory, and the brand question's answers on
    // Claude and Gemini also cite the brand's own site.
    "Checks: 15 (ok 15, failed 0, skipped 0), all with live web search; citations: 17; checks citing the brand's own site: 2",
    'Stored versus planned at the current setup: 15 of 15',
    'Answers: 15 (ok 15) across 15 checks',
    `Claude: 5 ok, 0 failed, 0 skipped, spend ${spend(5 * COST.anthropic)}`,
    `ChatGPT (via API): 5 ok, 0 failed, 0 skipped, spend ${spend(5 * COST.openai)}`,
    `Gemini: 5 ok, 0 failed, 0 skipped, spend ${spend(5 * COST.gemini)}`,
    'Dead letter (ran out of deliveries): 0',
    'Skipped by a cost cap: 0',
    'Skipped, engine not configured: 0',
    'Skipped, engine cannot search (no_search): 0',
    'Skipped, answered without searching (no_search_used): 0',
    `Spend: ${spend(5 * (COST.anthropic + COST.openai + COST.gemini))} (checks ${spend(5 * (COST.anthropic + COST.openai + COST.gemini))}; Free previews: $0.0000; estimated from token counts; DAILY_SPEND_CAP_USD is 3)`,
    `Spend by engine: Claude ${spend(5 * COST.anthropic)}, ChatGPT (via API) ${spend(5 * COST.openai)}, Gemini ${spend(5 * COST.gemini)}`,
    // NAMES_MODEL is not set until the name-cleaning test at the end: the 12 category checks used the rule.
    'Other names found by AI: 0 answers; by the rule: 12 answers. Name-cleaning spend: $0.0000 (part of the spend above)',
    'Brands left out by DAILY_CHECK_CAP (60 checks a day), at the current setup: 0',
    'Free previews left unfinished (stale), requested 2026-11-15 or 2026-11-16: 0',
    'Rows in checks: 75',
    'Database size: not reported here; see the row count above',
    'Estimated queue operations: 48 (3 x 16 messages: 15 checks, 1 fan-out pages, 0 retries). This is an estimate; the exact figure is in the Cloudflare dashboard under Queues.',
  ]);
  assert.ok(!mail.text.includes('Anytown') && !mail.html.includes('Anytown'), 'no prompt or answer text in the digest');

  // 03:00 on day 4 reports day 3, with the Gemini failures; 03:00 on day 5 reports the cost-cap skips.
  await cron('0 3 * * *', '2026-11-19', 3);
  mail = net.mail[1];
  assert.ok(mail.text.includes('Checks: 15 (ok 10, failed 5, skipped 0)'));
  assert.ok(mail.text.includes('Gemini: 0 ok, 5 failed, 0 skipped, spend $0.0000'));
  assert.ok(mail.text.includes('(3 x 26 messages: 15 checks, 1 fan-out pages, 10 retries)'));
  await cron('0 3 * * *', '2026-11-20', 3);
  mail = net.mail[2];
  assert.ok(mail.text.includes('Checks: 15 (ok 0, failed 0, skipped 15)'));
  assert.ok(mail.text.includes('Skipped by a cost cap: 15'));
  // Retention ran with each 03:00 cron and deleted nothing this recent.
  assert.equal(await n('SELECT COUNT(*) AS n FROM checks'), total);

  // With tracking switched off, a day with no checks sends nothing; a day that has checks is still reported.
  env.TRACKING_ENABLED = 'false';
  await cron('0 3 * * *', '2026-11-21', 3); // reports 2026-11-20: nothing ran
  assert.equal(net.mail.length, 3);
  await cron('0 3 * * *', '2026-11-22', 3); // reports 2026-11-21
  assert.equal(net.mail.length, 4);
  assert.equal(net.mail[3].subject, 'Legible daily checks: 2026-11-21');
  // The owner's trigger sends it either way.
  const res = await admin('/api/admin/trigger', { job: 'digest', day: '2026-11-20' });
  env.TRACKING_ENABLED = 'true';
  const out = await res.json();
  assert.equal(out.sent, true);
  assert.equal(out.lines[1], "Checks: 0 (ok 0, failed 0, skipped 0), all with live web search; citations: 0; checks citing the brand's own site: 0");
  assert.equal(net.mail.length, 5);
});

// --- Customer sign-in (Phase 4), through the same router with the same stubbed Resend ---

const SITE = 'https://site.test';
const browser = (path, { method = 'GET', body, cookie, origin = SITE } = {}) => {
  const headers = { 'CF-Connecting-IP': '203.0.113.9' };
  if (method === 'POST') { headers['Content-Type'] = 'application/json'; if (origin) headers.Origin = origin; }
  if (cookie) headers.Cookie = cookie;
  return new Request(SITE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
};
// One request through the router, with the waitUntil work finished before it returns.
async function visit(path, init) {
  const waits = [];
  const res = await worker.fetch(browser(path, init), env, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  return res;
}
const linkToken = mail => mail.text.match(/^https:\/\/site\.test\/login#t=([A-Za-z0-9_-]{43})$/m)[1];

test('sign-in: request a link, sign in from it (again within its 15 minutes), read the account, sign out', async () => {
  clock.now = at('2026-11-23', 9);
  const mailsBefore = net.mail.length;

  // Request a link for the seed account. The email is the only place the token appears.
  let res = await visit('/api/auth/request', { method: 'POST', body: { email: SEED.email, turnstileToken: 'ok' } });
  assert.equal(res.status, 200);
  const known = { body: await res.text(), headers: [...res.headers.entries()].sort() };
  assert.equal(known.body, '{"ok":true}');
  assert.equal(net.mail.length, mailsBefore + 1);
  const mail = net.mail[net.mail.length - 1];
  assert.deepEqual(mail.to, [SEED.email]);
  assert.equal(mail.subject, 'Your Legible sign-in link');
  assert.ok(mail.text.includes('The link expires in 15 minutes.'));
  assert.ok(mail.text.includes('If you didn’t ask for this, you can ignore it.'));
  assert.ok(mail.text.includes('You’ll stay signed in there for 30 days'));
  const token = linkToken(mail);
  assert.deepEqual(await all('SELECT token_hash, used_at FROM login_tokens'), [{ token_hash: await hmacHex('fake-session-secret', token), used_at: null }]);

  // An unknown address: the same status, body and headers, and no email.
  res = await visit('/api/auth/request', { method: 'POST', body: { email: 'nobody@example.com', turnstileToken: 'ok' } });
  assert.equal(res.status, 200);
  assert.deepEqual({ body: await res.text(), headers: [...res.headers.entries()].sort() }, known);
  assert.equal(net.mail.length, mailsBefore + 1);
  assert.equal(await n('SELECT COUNT(*) AS n FROM login_tokens'), 1);

  // A tampered token fails and does not spend the real one.
  const tampered = token.slice(0, 20) + (token[20] === 'x' ? 'y' : 'x') + token.slice(21);
  res = await visit('/api/auth/verify', { method: 'POST', body: { token: tampered } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_link');
  assert.equal(res.headers.get('Set-Cookie'), null);

  // Verify: the cookie is set, and the session reads the account.
  clock.now += 60 * 1000;
  res = await visit('/api/auth/verify', { method: 'POST', body: { token } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  const setCookie = res.headers.get('Set-Cookie');
  assert.match(setCookie, /^__Host-legible_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/);
  const cookie = setCookie.split(';')[0];
  assert.ok(cookie.startsWith(`${SESSION_COOKIE}=`));
  assert.deepEqual(await all('SELECT id_hash FROM sessions'), [{ id_hash: await hmacHex('fake-session-secret', cookie.split('=')[1]) }]);

  res = await visit('/api/auth/me', { cookie });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { email: SEED.email, tier: 'starter', status: 'active', setup: true });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);

  // The same link again within its 15 minutes (a mail scanner opened it first, say): a second, separate session.
  // The login page posts the token on load, so each opening is one verify.
  clock.now += 60 * 1000;
  res = await visit('/api/auth/verify', { method: 'POST', body: { token } });
  assert.equal(res.status, 200);
  const cookie2 = res.headers.get('Set-Cookie').split(';')[0];
  assert.notEqual(cookie2, cookie);
  assert.equal(await n('SELECT COUNT(*) AS n FROM sessions'), 2);
  assert.equal((await visit('/api/auth/me', { cookie: cookie2 })).status, 200);
  assert.deepEqual(await all('SELECT used_at FROM login_tokens'), [{ used_at: at('2026-11-23', 9) + 60 * 1000 }], 'the first use');
  // Signing out of the second session leaves the first one signed in.
  assert.equal((await visit('/api/auth/logout', { method: 'POST', cookie: cookie2 })).status, 200);
  assert.equal((await visit('/api/auth/me', { cookie: cookie2 })).status, 401);
  assert.equal((await visit('/api/auth/me', { cookie })).status, 200);
  assert.equal(await n('SELECT COUNT(*) AS n FROM sessions'), 1);

  // A second link, left for 15 minutes, has expired.
  await visit('/api/auth/request', { method: 'POST', body: { email: SEED.email, turnstileToken: 'ok' } });
  assert.equal(net.mail.length, mailsBefore + 2);
  const late = linkToken(net.mail[net.mail.length - 1]);
  assert.notEqual(late, token);
  clock.now += 15 * 60 * 1000;
  res = await visit('/api/auth/verify', { method: 'POST', body: { token: late } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_link');
  assert.equal(await n('SELECT COUNT(*) AS n FROM sessions'), 1);

  // Without the site's Origin the POSTs are refused, and without the cookie there is no account.
  assert.equal((await visit('/api/auth/logout', { method: 'POST', cookie, origin: 'https://evil.test' })).status, 403);
  assert.equal((await visit('/api/auth/me')).status, 401);

  // Sign out: the row is deleted, the cookie cleared, and the old cookie reads nothing.
  res = await visit('/api/auth/logout', { method: 'POST', cookie });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Set-Cookie'), '__Host-legible_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
  assert.equal(await n('SELECT COUNT(*) AS n FROM sessions'), 0);
  res = await visit('/api/auth/me', { cookie });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'unauthorized' });
});

test('sign-in: a session stops reading when its account becomes incomplete, and the 03:00 cron removes expired rows', async () => {
  clock.now = at('2026-11-24', 9);
  await visit('/api/auth/request', { method: 'POST', body: { email: SEED.email, turnstileToken: 'ok' } });
  let res = await visit('/api/auth/verify', { method: 'POST', body: { token: linkToken(net.mail[net.mail.length - 1]) } });
  const cookie = res.headers.get('Set-Cookie').split(';')[0];
  assert.equal((await visit('/api/auth/me', { cookie })).status, 200);

  await env.DB.prepare("UPDATE accounts SET status = 'incomplete' WHERE id = 1").run();
  res = await visit('/api/auth/me', { cookie });
  assert.equal(res.status, 401);
  // An address whose only account cannot read gets the generic answer and no email.
  const mails = net.mail.length;
  res = await visit('/api/auth/request', { method: 'POST', body: { email: SEED.email, turnstileToken: 'ok' } });
  assert.deepEqual([res.status, await res.text()], [200, '{"ok":true}']);
  assert.equal(net.mail.length, mails);
  await env.DB.prepare("UPDATE accounts SET status = 'active' WHERE id = 1").run();
  assert.equal((await visit('/api/auth/me', { cookie })).status, 200);

  // Three links were made in these tests; all are past their 15 minutes by the next 03:00, the session is not.
  assert.equal(await n('SELECT COUNT(*) AS n FROM login_tokens'), 3);
  env.TRACKING_ENABLED = 'false';
  await cron('0 3 * * *', '2026-11-25', 3);
  assert.equal(await n('SELECT COUNT(*) AS n FROM login_tokens'), 0);
  assert.equal(await n('SELECT COUNT(*) AS n FROM sessions'), 1);
  // 31 days on, the session has expired and the cron removes it too.
  await cron('0 3 * * *', '2026-12-26', 3);
  env.TRACKING_ENABLED = 'true';
  assert.equal(await n('SELECT COUNT(*) AS n FROM sessions'), 0);
  clock.now = at('2026-12-26', 4);
  assert.equal((await visit('/api/auth/me', { cookie })).status, 401);
});

// --- Account creation from Stripe and the dashboard read API (Phase 5) ---

const NEW_EMAIL = 'newco@example.com';
// A Stripe event signed with the webhook secret, posted through the router at the clock's time.
async function stripeEvent(id, type, object) {
  const t = Math.floor(clock.now / 1000);
  const payload = JSON.stringify({ id, type, created: t, data: { object } });
  const waits = [];
  const res = await worker.fetch(new Request(`${SITE}/api/stripe/webhook`, {
    method: 'POST', headers: { 'Stripe-Signature': `t=${t},v1=${await hmacHex('whsec_fake', `${t}.${payload}`)}`, 'Content-Type': 'application/json' }, body: payload,
  }), env, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  return res;
}
const read = async (path, cookie) => {
  const res = await visit(path, { cookie });
  return { status: res.status, body: await res.json() };
};
const GROWTH_ENGINES = [
  { id: 'anthropic', label: 'Claude', shortLabel: 'Claude' },
  { id: 'openai', label: 'ChatGPT (via API)', shortLabel: 'ChatGPT' },
  { id: 'perplexity', label: 'Perplexity', shortLabel: 'Perplexity' },
  { id: 'gemini', label: 'Gemini', shortLabel: 'Gemini' },
];

test('Stripe to dashboard: checkout creates the account, the welcome link signs in, setup, a daily run, isolated reads, cancellation', async () => {
  clock.now = at('2026-12-27', 5);
  const mailsBefore = net.mail.length;

  // 1. A signed checkout.session.completed creates the account and sends the welcome and the owner's notice.
  let res = await stripeEvent('evt_e2e_checkout', 'checkout.session.completed', { customer: 'cus_e2e', metadata: { tier: 'growth' }, customer_details: { email: NEW_EMAIL } });
  assert.equal(res.status, 200);
  const account = await env.DB.prepare('SELECT id, tier, status, setup_at, inactive_since FROM accounts WHERE customer_id = ?').bind('cus_e2e').first();
  assert.deepEqual({ ...account, id: undefined }, { id: undefined, tier: 'growth', status: 'active', setup_at: null, inactive_since: null });
  const mails = net.mail.slice(mailsBefore);
  assert.equal(mails.length, 2);
  const welcome = mails.find(m => m.to[0] === NEW_EMAIL);
  assert.equal(welcome.subject, 'Welcome to Legible: sign in and set up your checks');
  const notice = mails.find(m => m.to[0] === 'owner@legible.test');
  assert.equal(notice.subject, `New customer: account ${account.id}`);
  assert.ok(notice.text.includes(`Account id: ${account.id}`));
  assert.ok(notice.text.includes('The customer sets up their own business, competitors and questions from the dashboard.'));
  assert.ok(notice.text.includes(`For Enterprise or a manual setup: node tools/admin.mjs setup <file.json>, with "accountId": ${account.id} in the file.`));

  // 2. The welcome link (on the webhook request's own origin) signs in once; the dashboard says setup is pending.
  clock.now += 60 * 1000;
  res = await visit('/api/auth/verify', { method: 'POST', body: { token: linkToken(welcome) } });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('Set-Cookie').split(';')[0];
  let over = await read('/api/dashboard/overview', cookie);
  assert.equal(over.status, 200);
  assert.deepEqual([over.body.setup, over.body.brand, over.body.brands, over.body.readOnly], [false, null, [], false]);
  assert.deepEqual(over.body.engines, GROWTH_ENGINES);
  assert.deepEqual(over.body.limits, { promptsUsed: 0, promptsAllowed: 20, brandsUsed: 0, brandsAllowed: 3 });

  // 3. The owner sets the account up by its id.
  const setup = await admin('/api/admin/accounts', {
    accountId: account.id,
    brands: [{ name: 'Northside Books', domain: 'northsidebooks.example', prompts: SEED.brands[0].prompts, competitors: [{ name: 'Quayside Tax Help' }] }],
  });
  assert.equal(setup.status, 200);
  const configured = await setup.json();
  assert.equal(configured.created, false);
  assert.deepEqual(configured.account.engines, ['anthropic', 'openai', 'perplexity', 'gemini']);
  const brandId = configured.brands[0].id;

  // 4. The 06:00 run checks both accounts: 15 for the seed, 20 for the new Growth account.
  const callsBefore = net.calls.length;
  await daily('2026-12-27');
  const run = await drain(worker, env, env.RUN_QUEUE);
  assert.equal(run.deliveries, 2 + 35);
  assert.equal(net.calls.length - callsBefore, 35);
  assert.equal(await n("SELECT COUNT(*) AS n FROM checks WHERE run_date = '2026-12-27' AND account_id = ? AND status = 'ok'", account.id), 20);

  // 5. Overview and prompts hold this account's data, engines in plan order.
  clock.now = at('2026-12-27', 7);
  over = await read('/api/dashboard/overview?from=2026-12-27&to=2026-12-27', cookie);
  assert.equal(over.status, 200);
  assert.equal(over.body.setup, true);
  assert.equal(over.body.brand, brandId);
  assert.deepEqual(over.body.daily.map(d => d.engine), ['anthropic', 'openai', 'perplexity', 'gemini']);
  assert.deepEqual(over.body.totals.map(t => [t.engine, t.categoryChecks, t.brandChecks]), [['anthropic', 4, 1], ['openai', 4, 1], ['perplexity', 4, 1], ['gemini', 4, 1]]);
  assert.deepEqual(over.body.totals.find(t => t.engine === 'perplexity').named, 4);
  // Every check uses web search (Phase 12A-2): one list of other names.
  assert.ok(over.body.otherNames.some(o => o.name === 'Quayside Tax Help' && o.tracked));
  assert.ok(over.body.lastCheckAt.startsWith('2026-12-27T06:'));
  assert.equal(over.body.limits.promptsUsed, 5);
  const prompts = await read('/api/dashboard/prompts?from=2026-12-27&to=2026-12-27', cookie);
  assert.equal(prompts.status, 200);
  assert.equal(prompts.body.rows.length, 20);
  assert.deepEqual(prompts.body.rows.slice(0, 4).map(r => r.engine), ['anthropic', 'openai', 'perplexity', 'gemini']);
  assert.ok(prompts.body.rows.every(r => r.checked === 1 && r.latest.day === '2026-12-27'));
  const firstPrompt = prompts.body.prompts[0].id;
  const day = await read(`/api/dashboard/prompts?prompt=${firstPrompt}&day=2026-12-27`, cookie);
  assert.deepEqual(day.body.answers.map(a => [a.engine, a.status]), [['anthropic', 'ok'], ['openai', 'ok'], ['perplexity', 'ok'], ['gemini', 'ok']]);
  assert.ok(day.body.answers[2].answer.includes('Northside Books'));
  assert.equal(day.body.answers[2].named, true);

  // 6. Another account's session (the seed's) cannot read any of it, and this one cannot read the seed's.
  await visit('/api/auth/request', { method: 'POST', body: { email: SEED.email, turnstileToken: 'ok' } });
  res = await visit('/api/auth/verify', { method: 'POST', body: { token: linkToken(net.mail[net.mail.length - 1]) } });
  const seedCookie = res.headers.get('Set-Cookie').split(';')[0];
  for (const path of [`/api/dashboard/overview?brand=${brandId}`, `/api/dashboard/prompts?brand=${brandId}`, `/api/dashboard/prompts?prompt=${firstPrompt}&day=2026-12-27`]) {
    assert.equal((await read(path, seedCookie)).status, 404, path);
  }
  const seedOver = await read('/api/dashboard/overview?from=2026-12-27&to=2026-12-27', seedCookie);
  assert.equal(seedOver.body.account.email, SEED.email);
  assert.notEqual(seedOver.body.brand, brandId);
  assert.ok(!JSON.stringify(seedOver.body).includes('Northside'));
  const seedBrand = seedOver.body.brand;
  assert.equal((await read(`/api/dashboard/overview?brand=${seedBrand}`, cookie)).status, 404);

  // 7. customer.subscription.deleted: read-only with inactive_since set, and the dashboard still reads.
  clock.now = at('2026-12-28', 10);
  res = await stripeEvent('evt_e2e_deleted', 'customer.subscription.deleted', { customer: 'cus_e2e', status: 'canceled', metadata: { tier: 'growth' } });
  assert.equal(res.status, 200);
  const cancelled = await env.DB.prepare('SELECT status, inactive_since FROM accounts WHERE id = ?').bind(account.id).first();
  assert.deepEqual(cancelled, { status: 'canceled', inactive_since: at('2026-12-28', 10) });
  over = await read('/api/dashboard/overview?from=2026-12-27&to=2026-12-27', cookie);
  assert.equal(over.status, 200);
  assert.equal(over.body.readOnly, true);
  assert.equal(over.body.totals.length, 4);
  // No checks are planned for it any more.
  await daily('2026-12-28');
  await drain(worker, env, env.RUN_QUEUE);
  assert.equal(await n("SELECT COUNT(*) AS n FROM checks WHERE run_date = '2026-12-28' AND account_id = ?", account.id), 0);
});

// --- Team notes and the monthly summary (Phase 7) ---

const NOTES = JSON.parse(readFileSync(new URL('../../tools/notes.example.json', import.meta.url), 'utf8'));
const signInAs = async email => {
  await visit('/api/auth/request', { method: 'POST', body: { email, turnstileToken: 'ok' } });
  const res = await visit('/api/auth/verify', { method: 'POST', body: { token: linkToken(net.mail[net.mail.length - 1]) } });
  assert.equal(res.status, 200);
  return res.headers.get('Set-Cookie').split(';')[0];
};

test('monthly: a month of checks, the 03:00 cron on the 2nd, a draft, the team’s notes, one release, and the dashboard', async () => {
  // A month of daily runs for the seed account (the Growth customer above was cancelled and runs no more).
  for (let d = 1; d <= 31; d++) {
    const day = `2027-01-${String(d).padStart(2, '0')}`;
    await daily(day);
    await drain(worker, env, env.RUN_QUEUE);
  }
  assert.equal(await n("SELECT COUNT(*) AS n FROM checks WHERE run_date LIKE '2027-01-%' AND status = 'ok'"), 31 * 15);

  // 03:00 on 2 February: cleanup, retention (which purges the Growth account cancelled more than 30 days ago,
  // child-first), the digest, and the monthly step, which only enqueues.
  const mailsBefore = net.mail.length;
  await cron('0 3 * * *', '2027-02-02', 3);
  assert.deepEqual(env.RUN_QUEUE.sent, [{ kind: 'report', brandId: 1, month: '2027-01' }, { kind: 'report-notice', month: '2027-01' }]);
  assert.equal(await n("SELECT COUNT(*) AS n FROM accounts WHERE customer_id = 'cus_e2e'"), 0);
  assert.equal(net.mail.slice(mailsBefore).filter(m => m.to[0] === SEED.email).length, 0);

  // The queue builds the draft and then emails the owner one list; the customer gets nothing yet.
  const callsBefore = net.calls.length;
  await drain(worker, env, env.RUN_QUEUE);
  assert.equal(net.calls.length, callsBefore, 'no engine or model call anywhere in the report');
  const [draft] = await all("SELECT id, account_id, brand_id, month, status, sent_at FROM reports WHERE month = '2027-01'");
  assert.deepEqual({ ...draft, id: undefined }, { id: undefined, account_id: 1, brand_id: 1, month: '2027-01', status: 'draft', sent_at: null });
  const owner = net.mail.slice(mailsBefore).filter(m => m.subject === 'Legible monthly reports ready to review: January 2027');
  assert.equal(owner.length, 1);
  assert.deepEqual(owner[0].to, ['owner@legible.test']);
  assert.ok(owner[0].text.includes(`- Report ${draft.id}: Sample Ledger Co. (brand 1), ${SEED.email}, January 2027`));
  assert.ok(owner[0].text.includes('send it in the owner area (Reports): '));
  assert.ok(owner[0].text.includes('node tools/admin.mjs notes, report-preview and report-send'));
  assert.equal(net.mail.slice(mailsBefore).filter(m => m.to[0] === SEED.email).length, 0);

  // The team enters its notes for January from the example file. The customer does not see them until the
  // report is released.
  clock.now = at('2027-02-02', 10);
  let res = await admin('/api/admin/notes', { ...NOTES, month: '2027-01' });
  assert.equal(res.status, 200);
  const cookie = await signInAs(SEED.email);
  assert.equal((await read('/api/dashboard/overview', cookie)).body.notes, null);

  // The owner previews, then releases it: rebuilt with the notes and emailed to the customer once.
  res = await admin('/api/admin/reports', { action: 'preview', id: draft.id });
  assert.ok((await res.json()).text.includes('SITE READABILITY FINDINGS'));
  const beforeSend = net.mail.length;
  res = await admin('/api/admin/reports', { action: 'send', id: draft.id });
  assert.equal(res.status, 200);
  const sent = net.mail.slice(beforeSend);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, [SEED.email]);
  assert.equal(sent[0].subject, 'Your Legible monthly summary: January 2027, Sample Ledger Co.');
  assert.ok(sent[0].text.includes('\nhttps://legibletechnologies.com/dashboard\n'), 'no SITE_URL in this env: the default');
  for (const line of [
    'This summary covers Sample Ledger Co. for January 2027: checks ran on 31 days, from 1 Jan 2027 to 31 Jan 2027 (UTC).',
    'Claude named Sample Ledger Co. in 124 of 124 answers to questions about your field (average position 1 when named), and recognised it in 31 of 31 answers to questions about the brand itself.',
    'ChatGPT (via API) named Sample Ledger Co. in 0 of 124 answers to questions about your field, and recognised it in 0 of 31 answers to questions about the brand itself.',
    'Gemini named Sample Ledger Co. in 62 of 124 answers to questions about your field (average position 1 when named), and recognised it in 31 of 31 answers to questions about the brand itself.',
    // Every check uses web search: the brand question's answers on Claude and Gemini cite the brand's own site.
    // Phase 12C: counted in answers (one per check here: RUNS_PER_CHECK is unset), with the average position.
    '  Claude: ✓ Recognised in 31 of 31 answers, your site cited in 31 answers; Legible team review: described correctly',
    '  Gemini: ✓ Recognised in 31 of 31 answers, your site cited in 31 answers; Legible team review: described with outdated details',
    'Claude named Sample Ledger Co. in 124 of 124 answers to questions about your field (average position 1 when named), and recognised it in 31 of 31 answers to questions about the brand itself. Your site cited as a source in 31 of 155 search answers.',
    `HOW THESE RESULTS ARE MADE\n${MONTHLY_DISCLAIMER_SEARCH}\n`,
    '- Example Books & Tax (a competitor you listed): in 124 answers',
    `1. ${NOTES.recommendations[0]}`,
  ]) assert.ok(sent[0].text.includes(line), line);
  // Counts only: no "%" in what the reader sees (the HTML's markup and <style> hold CSS widths such as 100%).
  const shown = sent[0].html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ');
  assert.doesNotMatch(sent[0].text + shown + sent[0].subject, /%|percent/i);
  assert.doesNotMatch(sent[0].text + sent[0].html + sent[0].subject, /\$|verified|lucas|founder/i);
  // A second release and a replayed queue message both send nothing.
  res = await admin('/api/admin/reports', { action: 'send', id: draft.id });
  assert.equal(res.status, 409);
  env.RUN_QUEUE.sent.push({ kind: 'report', brandId: 1, month: '2027-01' });
  await drain(worker, env, env.RUN_QUEUE);
  assert.equal(net.mail.length, beforeSend + 1);
  assert.equal(await n("SELECT COUNT(*) AS n FROM reports WHERE month = '2027-01'"), 1);

  // Released: the overview now shows January's notes.
  const over = await read('/api/dashboard/overview', cookie);
  assert.equal(over.body.notes.month, '2027-01');
  assert.deepEqual(over.body.notes.readability, NOTES.readability);
  assert.deepEqual(over.body.notes.recommendations, NOTES.recommendations);
  assert.deepEqual(over.body.notes.descriptions.map(d => [d.engine, d.status]), [['anthropic', 'correct'], ['gemini', 'outdated']]);

  // The dashboard lists it for this account, and its text is the email as sent; another account sees none of it.
  const mine = await read('/api/dashboard/reports', cookie);
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.body.reports.map(r => [r.id, r.month, r.brand.name]), [[draft.id, '2027-01', 'Sample Ledger Co.']]);
  assert.equal((await read(`/api/dashboard/reports?id=${draft.id}`, cookie)).body.text, sent[0].text);
  assert.equal((await admin('/api/admin/accounts', { email: 'other@example.com', tier: 'starter', brands: [] })).status, 200);
  const otherCookie = await signInAs('other@example.com');
  assert.deepEqual(await read('/api/dashboard/reports', otherCookie), { status: 200, body: { reports: [] } });
  assert.deepEqual(await read(`/api/dashboard/reports?id=${draft.id}`, otherCookie), { status: 404, body: { error: 'not_found' } });

  // auto mode: the December report (the seed's checks of 27 and 28 December) goes to the customer at once,
  // and the owner gets no list because nothing is waiting.
  env.REPORT_SEND_MODE = 'auto';
  const beforeAuto = net.mail.length;
  res = await admin('/api/admin/trigger', { job: 'monthly', month: '2026-12' });
  assert.deepEqual(await res.json(), { ok: true, job: 'monthly', month: '2026-12', brands: 1, notice: true });
  await drain(worker, env, env.RUN_QUEUE);
  env.REPORT_SEND_MODE = 'owner_first';
  const auto = net.mail.slice(beforeAuto);
  assert.deepEqual(auto.map(m => [m.to[0], m.subject]), [[SEED.email, 'Your Legible monthly summary: December 2026, Sample Ledger Co.']]);
  assert.ok(auto[0].text.includes('checks ran on 2 days, from 27 Dec 2026 to 28 Dec 2026 (UTC).'));
  assert.deepEqual(await all("SELECT status FROM reports WHERE month = '2026-12'"), [{ status: 'sent' }]);
  assert.deepEqual((await read('/api/dashboard/reports', cookie)).body.reports.map(r => r.month), ['2027-01', '2026-12']);
});

// --- Other names cleaned by NAMES_MODEL ---

test('names: with NAMES_MODEL set, each category answer’s other names come from one stubbed name call; brand prompts make none', async () => {
  env.NAMES_MODEL = 'claude-haiku-5-5';
  const day = '2027-02-03';
  const before = { engine: net.calls.length, names: net.names.length };
  await daily(day);
  await drain(worker, env, env.RUN_QUEUE);
  env.NAMES_MODEL = '';
  assert.equal(net.calls.length - before.engine, 15);
  assert.equal(net.names.length - before.names, 12, 'one per category check, none for the three brand checks');
  assert.deepEqual(await all('SELECT names_source, COUNT(*) AS n FROM checks WHERE run_date = ? GROUP BY names_source ORDER BY names_source', day),
    [{ names_source: null, n: 3 }, { names_source: 'ai', n: 12 }]);
  // The invented name and the brand are dropped; competitors are still found by the text match and tracked.
  assert.deepEqual(await all('SELECT c.engine, m.name, m.tracked, COUNT(*) AS n FROM mentions m JOIN checks c ON c.id = m.check_id WHERE m.run_date = ? GROUP BY c.engine, m.name, m.tracked ORDER BY c.engine, m.name', day), [
    { engine: 'anthropic', name: 'Example Books & Tax', tracked: 1, n: 4 },
    { engine: 'anthropic', name: 'Harbour Lane Accounts', tracked: 0, n: 4 },
    { engine: 'openai', name: 'Demo Street Bookkeepers', tracked: 1, n: 4 },
    { engine: 'openai', name: 'Quayside Tax Help', tracked: 0, n: 4 },
  ]);
  // The name call's cost is in each category check and in the engine's usage for the day.
  const NAMES_COST = Math.ceil(400 * 0.10 + 30 * 0.50);
  assert.deepEqual(await all("SELECT DISTINCT cost_micros FROM checks WHERE run_date = ? AND engine = 'openai' AND names_source = 'ai'", day), [{ cost_micros: COST.openai + NAMES_COST }]);
  assert.deepEqual(await all("SELECT calls, cost_micros FROM usage_daily WHERE day = ? AND engine = 'gemini'", day), [{ calls: 5, cost_micros: 5 * COST.gemini + 4 * NAMES_COST }]);
});

// --- Web search days (Phase 7b) ---

// The search-mode replies, in the shapes the live calls of 2026-11-19 returned and with their measured usage.
// Every answer cites a directory; the brand prompt's answers also cite the brand's own site (Claude under a
// subdomain), and ChatGPT's cite a look-alike of it, which must not count.
const SEARCH_COST = COST;
function searchReply(engine, text, index) {
  const brandPrompt = index === 4;
  if (engine === 'anthropic') {
    const cut = Math.floor(text.length / 2);
    const own = brandPrompt ? [{ type: 'web_search_result_location', url: 'https://www.blog.sampleledger.example/about', title: 'About us', cited_text: 'x' }] : [];
    return {
      model: 'claude-haiku-5-5-20261001',
      content: [
        { type: 'thinking', thinking: 'Search first.', signature: 'sig' },
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'bookkeepers Anytown' } },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
        { type: 'text', text: text.slice(0, cut) },
        { type: 'text', text: text.slice(cut), citations: [{ type: 'web_search_result_location', url: 'https://directory.test/anytown', title: 'Anytown directory', cited_text: 'x' }, ...own] },
      ],
      usage: { input_tokens: 28933, output_tokens: 1590, server_tool_use: { web_search_requests: 1 } },
    };
  }
  if (engine === 'openai') {
    const source = brandPrompt ? 'https://evilsampleledger.example/?utm_source=openai' : 'https://directory.test/anytown?utm_source=openai';
    return {
      model: 'gpt-5.4-nano-2026-03-17', status: 'completed',
      output: [
        { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'bookkeepers Anytown' } },
        { type: 'message', content: [{ type: 'output_text', text: `${text} ([${new URL(source).hostname}](${source}))`, annotations: [{ type: 'url_citation', url: source, title: 'A source' }] }] },
      ],
      usage: { input_tokens: 8834, output_tokens: 277 },
    };
  }
  // Perplexity (Growth and Pro only): its search results and the answer, with the cost it reports.
  if (engine === 'perplexity') {
    return {
      model: 'perplexity/sonar',
      output: [
        { type: 'search_results', queries: ['bookkeepers Anytown'], results: [{ id: 1, snippet: 'A list.', url: 'https://directory.test/anytown', title: 'Anytown directory' }] },
        { type: 'message', content: [{ type: 'output_text', text, annotations: [] }] },
      ],
      usage: { input_tokens: 140, output_tokens: 1200, cost: { currency: 'USD', tool_calls_cost: 0.0025, total_cost: 0.00489 } },
    };
  }
  return {
    candidates: [{
      content: { parts: [{ text }] }, finishReason: 'STOP',
      groundingMetadata: {
        webSearchQueries: ['bookkeepers Anytown'],
        groundingChunks: [
          { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/1', title: 'directory.test' } },
          ...(brandPrompt ? [{ web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/2', title: 'sampleledger.example' } }] : []),
        ],
        // The text rests on every chunk (the sources it actually cites).
        groundingSupports: [{ segment: { startIndex: 0, endIndex: text.length }, groundingChunkIndices: brandPrompt ? [0, 1] : [0] }],
      },
    }],
    usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 251 }, modelVersion: 'gemini-3.5-flash-lite',
  };
}

test('web search only: a Monday and a Tuesday both ask Claude, ChatGPT and Gemini with web search and keep citations; an old SEARCH_DAYS var changes nothing', async () => {
  env.SEARCH_DAYS = '1,5';
  const monday = '2027-02-08';
  const tuesday = '2027-02-09';
  try {
    // Monday: the same fan-out and 15 check messages (no mode in them); every request searches.
    let before = net.calls.length;
    await daily(monday);
    assert.deepEqual(env.RUN_QUEUE.sent, [{ kind: 'fanout', brandId: 1, day: monday, after: 0 }]);
    let run = await drain(worker, env, env.RUN_QUEUE);
    assert.equal(run.deliveries, 16);
    let calls = net.calls.slice(before);
    assert.equal(calls.length, 15);
    assert.ok(calls.every(c => c.search), 'every Monday request carries the search tool');

    const checks = await all('SELECT prompt_id, engine, status, mode, named, recognised, answer, citations_json, cited, cost_micros FROM checks WHERE run_date = ? ORDER BY id', monday);
    assert.equal(checks.length, 15);
    assert.ok(checks.every(c => c.status === 'ok' && c.mode === 'search'));
    const by = engine => checks.filter(c => c.engine === engine).sort((a, b) => a.prompt_id - b.prompt_id);
    // Named and recognised are the same text checks on the search answers.
    assert.deepEqual(by('anthropic').map(c => [c.named, c.recognised]), [[1, null], [1, null], [1, null], [1, null], [null, 1]]);
    assert.deepEqual(by('openai').map(c => [c.named, c.recognised]), [[0, null], [0, null], [0, null], [0, null], [null, 0]]);
    assert.deepEqual(by('gemini').map(c => [c.named, c.recognised]), [[1, null], [1, null], [0, null], [0, null], [null, 1]]);
    // Claude's split text blocks are joined as they were; ChatGPT's inline link is reduced to its text.
    assert.equal(by('anthropic')[0].answer, ANSWERS.anthropic('x'));
    assert.equal(by('openai')[0].answer, `${ANSWERS.openai('x')} (directory.test)`);
    // Citations: http(s) URLs, utm_source=openai removed, Gemini's titles as domains; cited only for the brand's own site.
    const cites = c => JSON.parse(c.citations_json);
    assert.deepEqual(cites(by('openai')[0]), [{ url: 'https://directory.test/anytown', domain: 'directory.test', title: 'A source' }]);
    assert.deepEqual(cites(by('anthropic')[4]).map(c => c.domain), ['directory.test', 'blog.sampleledger.example']);
    assert.deepEqual(cites(by('gemini')[4]).map(c => c.domain), ['directory.test', 'sampleledger.example']);
    assert.deepEqual(checks.filter(c => c.cited === 1).map(c => `${c.engine}:${c.prompt_id}`).sort(), ['anthropic:5', 'gemini:5']);
    assert.equal(by('openai')[4].cited, 0, 'a look-alike domain is not the brand site');
    // Costs: tokens plus the search fee, in each check and in the day's usage, which both caps read.
    for (const engine of ['anthropic', 'openai', 'gemini']) assert.ok(by(engine).every(c => c.cost_micros === SEARCH_COST[engine]), engine);
    assert.deepEqual(await all('SELECT engine, calls, cost_micros FROM usage_daily WHERE day = ? ORDER BY engine', monday), [
      { engine: 'anthropic', calls: 5, cost_micros: 5 * SEARCH_COST.anthropic },
      { engine: 'gemini', calls: 5, cost_micros: 5 * SEARCH_COST.gemini },
      { engine: 'openai', calls: 5, cost_micros: 5 * SEARCH_COST.openai },
    ]);
    // Name cleaning runs on the search answers (here the list-line rule: NAMES_MODEL is off again).
    assert.deepEqual(await all('SELECT c.engine, m.name, m.tracked, COUNT(*) AS n FROM mentions m JOIN checks c ON c.id = m.check_id WHERE m.run_date = ? GROUP BY c.engine, m.name, m.tracked ORDER BY c.engine, m.name', monday), [
      { engine: 'anthropic', name: 'Example Books & Tax', tracked: 1, n: 4 },
      { engine: 'anthropic', name: 'Harbour Lane Accounts', tracked: 0, n: 4 },
      { engine: 'openai', name: 'Demo Street Bookkeepers', tracked: 1, n: 4 },
      { engine: 'openai', name: 'Quayside Tax Help', tracked: 0, n: 4 },
    ]);
    assert.deepEqual(await all('SELECT engine, category_checks, named, brand_checks, recognised, search_category_checks, search_named, search_brand_checks, search_recognised, cited FROM daily_rollups WHERE day = ? ORDER BY engine', monday), [
      { engine: 'anthropic', category_checks: 4, named: 4, brand_checks: 1, recognised: 1, search_category_checks: 4, search_named: 4, search_brand_checks: 1, search_recognised: 1, cited: 1 },
      { engine: 'gemini', category_checks: 4, named: 2, brand_checks: 1, recognised: 1, search_category_checks: 4, search_named: 2, search_brand_checks: 1, search_recognised: 1, cited: 1 },
      { engine: 'openai', category_checks: 4, named: 0, brand_checks: 1, recognised: 0, search_category_checks: 4, search_named: 0, search_brand_checks: 1, search_recognised: 0, cited: 0 },
    ]);

    // Tuesday: web search too (Phase 12A-2), the same as Monday.
    before = net.calls.length;
    await daily(tuesday);
    run = await drain(worker, env, env.RUN_QUEUE);
    calls = net.calls.slice(before);
    assert.equal(calls.length, 15);
    assert.ok(calls.every(c => c.search), 'every Tuesday request carries the search tool');
    assert.deepEqual(await all('SELECT mode, COUNT(*) AS n, COUNT(citations_json) AS cites, SUM(cited = 1) AS cited, SUM(cost_micros) AS micros FROM checks WHERE run_date = ? GROUP BY mode', tuesday), [
      { mode: 'search', n: 15, cites: 15, cited: 2, micros: 5 * (COST.anthropic + COST.openai + COST.gemini) },
    ]);
    assert.deepEqual(await all('SELECT SUM(search_category_checks + search_brand_checks) AS n, SUM(cited) AS cited FROM daily_rollups WHERE day = ?', tuesday), [{ n: 15, cited: 2 }]);

    // The 03:00 digest on Tuesday reports Monday's checks: the checks line is the web search line.
    const mailsBefore = net.mail.length;
    await cron('0 3 * * *', tuesday, 3);
    const digest = net.mail.slice(mailsBefore).find(m => m.subject === `Legible daily checks: ${monday}`);
    assert.ok(digest.text.includes("Checks: 15 (ok 15, failed 0, skipped 0), all with live web search; citations: 17; checks citing the brand's own site: 2"), digest.text);
    assert.ok(!/Web search spend|built-in|plain/i.test(digest.text), digest.text);
  } finally {
    env.SEARCH_DAYS = undefined;
  }
});

// --- The owner area (Phase 10D), through the same router ---

test('owner area: sign in from the emailed link, the accounts list, an account, a setup change, view as the customer, the dashboard read, a report preview', async () => {
  clock.now = at('2027-02-10', 9);
  env.OWNER_EMAILS = 'Boss@Legible.test';
  try {
    // A link for the owner's address (any case); a customer's address gets the same answer and no owner link.
    const before = net.mail.length;
    let res = await visit('/api/owner/auth/request', { method: 'POST', body: { email: 'boss@LEGIBLE.test', turnstileToken: 'ok' } });
    const known = { status: res.status, body: await res.text(), headers: [...res.headers.entries()].sort() };
    res = await visit('/api/owner/auth/request', { method: 'POST', body: { email: SEED.email, turnstileToken: 'ok' } });
    assert.deepEqual({ status: res.status, body: await res.text(), headers: [...res.headers.entries()].sort() }, known);
    assert.equal(net.mail.length, before + 1);
    const mail = net.mail[net.mail.length - 1];
    assert.deepEqual([mail.to, mail.subject], [['boss@legible.test'], 'Your Legible owner sign-in link']);
    const token = mail.text.match(/^https:\/\/site\.test\/owner#t=([A-Za-z0-9_-]{43})$/m)[1];

    // The owner page posts it on load: an owner cookie, which reads nothing as a customer.
    clock.now += 60 * 1000;
    res = await visit('/api/owner/auth/verify', { method: 'POST', body: { token } });
    assert.equal(res.status, 200);
    const owner = res.headers.get('Set-Cookie').split(';')[0];
    assert.ok(owner.startsWith('__Host-legible_owner='));
    assert.equal((await visit('/api/auth/me', { cookie: owner })).status, 401);
    assert.deepEqual(await (await visit('/api/owner/me', { cookie: owner })).json(), { email: 'boss@legible.test' });

    // Accounts: the seed account with its Starter limits, January's report sent, December's too.
    res = await visit('/api/owner/accounts', { cookie: owner });
    const list = await res.json();
    const seed = list.accounts.find(a => a.email === SEED.email);
    assert.deepEqual([seed.id, seed.tier, seed.status, seed.setup, seed.promptsUsed, seed.promptsAllowed], [1, 'starter', 'active', true, 5, 15]);
    assert.deepEqual(seed.latestReport, { month: '2027-01', status: 'sent' });
    assert.equal(seed.lastCheckAt, new Date(await n("SELECT MAX(created_at) AS n FROM checks WHERE account_id = 1 AND run_date = '2027-02-09'")).toISOString(), 'the last check, on 9 February');
    assert.equal(typeof seed.spendUsd, 'number');
    assert.ok(seed.spendUsd > 0, 'February’s checks cost something');

    // The account: its setup, the week's checks, its reports.
    res = await visit('/api/owner/account?id=1', { cookie: owner });
    const account = await res.json();
    assert.equal(account.brands[0].name, 'Sample Ledger Co.');
    assert.deepEqual([account.checks.from, account.checks.to], ['2027-02-04', '2027-02-10']);
    const counted = mode => account.checks.rows.filter(r => r.mode === mode).reduce((t, r) => t + r.n, 0);
    assert.deepEqual([counted('search'), counted('plain'), account.checks.earlierPlain], [30, 0, 0], 'Monday and Tuesday both searched');
    assert.deepEqual(account.reports.map(r => [r.month, r.status]), [['2027-01', 'sent'], ['2026-12', 'sent']]);

    // A setup change through the owner area: one competitor more; the token API sees the same.
    const brand = account.brands[0];
    const body = {
      accountId: 1,
      brands: [{
        name: brand.name, domain: brand.domain, aliases: brand.aliases,
        prompts: brand.prompts.map(p => ({ kind: p.kind, text: p.text })),
        competitors: [...brand.competitors.map(c => ({ name: c.name, aliases: c.aliases })), { name: 'Harbour Lane Accounts', aliases: [] }],
      }],
    };
    assert.equal((await visit('/api/owner/account/setup', { method: 'POST', body, cookie: owner, origin: 'https://evil.test' })).status, 403);
    res = await visit('/api/owner/account/setup', { method: 'POST', body, cookie: owner });
    assert.equal(res.status, 200);
    const shown = await (await admin('/api/admin/account', { accountId: 1 })).json();
    assert.deepEqual(shown.brands[0].competitors.map(c => c.name), [...brand.competitors.map(c => c.name), 'Harbour Lane Accounts']);
    assert.deepEqual(shown.brands[0].prompts.map(p => p.id), brand.prompts.map(p => p.id), 'the prompts keep their ids and history');

    // View as the customer: a customer cookie for an hour, the banner flag, and the customer's own dashboard.
    res = await visit('/api/owner/view-as', { method: 'POST', body: { accountId: 1 }, cookie: owner });
    assert.equal(res.status, 200);
    // The browser carries both cookies; the view counts only beside a live owner session.
    const view = `${res.headers.get('Set-Cookie').split(';')[0]}; ${owner}`;
    assert.match(res.headers.get('Set-Cookie'), /Max-Age=3600;/);
    assert.deepEqual(await (await visit('/api/auth/me', { cookie: view })).json(), { email: SEED.email, tier: 'starter', status: 'active', setup: true, ownerView: true });
    res = await visit('/api/dashboard/overview?range=7d', { cookie: view });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).brands.map(b => b.name), ['Sample Ledger Co.']);
    assert.deepEqual((await (await visit('/api/dashboard/reports', { cookie: view })).json()).reports.map(r => r.month), ['2027-01', '2026-12']);
    clock.now += 60 * 60 * 1000;
    assert.equal((await visit('/api/auth/me', { cookie: view })).status, 401, 'an hour later the view has ended');
    assert.equal((await visit('/api/owner/me', { cookie: owner })).status, 200, 'the owner is still signed in');

    // Reports: the list across accounts and a preview of a sent one, exactly as sent.
    res = await visit('/api/owner/reports', { cookie: owner });
    const reports = (await res.json()).reports;
    const january = reports.find(r => r.month === '2027-01');
    assert.equal(january.status, 'sent');
    res = await visit(`/api/owner/report?id=${january.id}`, { cookie: owner });
    const preview = await res.json();
    const sent = net.mail.find(m => m.subject === preview.subject && m.to[0] === SEED.email);
    assert.equal(preview.text, sent.text);

    // Signing out of the owner area, with a fresh view open: the view ends with it.
    res = await visit('/api/owner/view-as', { method: 'POST', body: { accountId: 1 }, cookie: owner });
    const view2 = `${res.headers.get('Set-Cookie').split(';')[0]}; ${owner}`;
    assert.equal((await visit('/api/auth/me', { cookie: view2 })).status, 200);
    assert.equal((await visit('/api/owner/auth/logout', { method: 'POST', cookie: view2 })).status, 200);
    assert.equal((await visit('/api/owner/accounts', { cookie: owner })).status, 401);
    assert.equal((await visit('/api/auth/me', { cookie: view2 })).status, 401);
    assert.equal(await n('SELECT COUNT(*) AS n FROM sessions WHERE viewed_by_owner = 1 AND expires_at > ?', clock.now), 0);
  } finally {
    env.OWNER_EMAILS = undefined;
  }
});

// --- Self-serve setup (Phase 11A-1), through the same router ---

test('self-serve: a new customer sets up alone with suggestions, the run checks the new questions, an edit keeps a removed question’s history, help reaches the owner', async () => {
  clock.now = at('2027-02-10', 12);
  env.OWNER_EMAILS = 'boss@legible.test';
  env.SUGGEST_MODEL = 'claude-haiku-5-5';
  const EMAIL = 'selfserve@example.com';
  const [q0, q1, q2, q3, brandQ] = SEED.brands[0].prompts; // the engine stub answers seed prompts only
  try {
    // 1. A Checkout webhook makes an account that is not set up.
    let mailsBefore = net.mail.length;
    let res = await stripeEvent('evt_e2e_self', 'checkout.session.completed', { customer: 'cus_self', metadata: { tier: 'starter' }, customer_details: { email: EMAIL } });
    assert.equal(res.status, 200);
    const accountId = await n('SELECT id AS n FROM accounts WHERE customer_id = ?', 'cus_self');
    const notice = net.mail.slice(mailsBefore).find(m => m.to[0] === 'owner@legible.test');
    assert.equal(notice.subject, `New customer: account ${accountId}`);
    assert.ok(notice.text.includes('Review or edit their setup in the owner area: https://site.test/owner'));
    res = await visit('/api/auth/verify', { method: 'POST', body: { token: linkToken(net.mail.slice(mailsBefore).find(m => m.to[0] === EMAIL)) } });
    const cookie = res.headers.get('Set-Cookie').split(';')[0];

    // 2. The setup reads as not set up.
    let setup = await read('/api/dashboard/setup', cookie);
    assert.deepEqual([setup.status, setup.body.setup, setup.body.version, setup.body.brands, setup.body.limits.prompts], [200, false, null, [], 15]);

    // 3. Suggestions: the templates and the stubbed model's two; its cost is in usage_daily under anthropic.
    const details = { name: 'Selfserve Books', domain: 'selfservebooks.example', category: 'bookkeeper', location: 'Anytown' };
    const suggested = await visit('/api/dashboard/suggest', { method: 'POST', body: details, cookie }).then(r => r.json());
    assert.deepEqual([suggested.source, suggested.limited], ['ai', false]);
    assert.deepEqual(suggested.ai.map(q => q.text), ['Which bookkeepers in Anytown work with cafes?', 'Is Selfserve Books good for sole traders?']);
    assert.equal(suggested.templates[0].text, 'Which bookkeeper would you recommend in Anytown?');
    assert.equal(net.suggest.length, 1);
    assert.ok(net.suggest[0].messages[0].content.includes('Name: Selfserve Books'));
    assert.deepEqual(await all('SELECT engine, calls, cost_micros FROM usage_daily WHERE account_id = ?', accountId), [{ engine: 'anthropic', calls: 1, cost_micros: 340 }]);

    // 4. The first setup, as the customer: the owner is told once.
    mailsBefore = net.mail.length;
    const brand = { ...details, aliases: [], prompts: [q0, q1, brandQ], competitors: [{ name: 'Example Books & Tax' }] };
    res = await visit('/api/dashboard/setup', { method: 'POST', body: { version: null, brands: [brand] }, cookie });
    assert.equal(res.status, 200);
    const saved = await res.json();
    const [removedId] = saved.brands[0].prompts.map(p => p.id);
    assert.deepEqual(net.mail.slice(mailsBefore).map(m => [m.to[0], m.subject]), [['owner@legible.test', `Customer set up: account ${accountId}`]]);
    assert.deepEqual(await all('SELECT setup_by FROM accounts WHERE id = ?', accountId), [{ setup_by: 'customer' }]);

    // 5. The next 06:00 run checks the new questions on the Starter engines.
    await daily('2027-02-11');
    await drain(worker, env, env.RUN_QUEUE);
    assert.equal(await n("SELECT COUNT(*) AS n FROM checks WHERE account_id = ? AND run_date = '2027-02-11' AND status = 'ok'", accountId), 9);

    // 6. An edit removes one question and adds another, based on the version it read.
    clock.now = at('2027-02-11', 9);
    setup = await read('/api/dashboard/setup', cookie);
    assert.equal(setup.body.version, saved.account.setupAt);
    res = await visit('/api/dashboard/setup', { method: 'POST', body: { version: setup.body.version, brands: [{ ...brand, prompts: [q1, brandQ, q2] }] }, cookie });
    assert.equal(res.status, 200);
    // A second window still holding the old version is refused.
    res = await visit('/api/dashboard/setup', { method: 'POST', body: { version: setup.body.version, brands: [{ ...brand, prompts: [q3] }] }, cookie });
    assert.equal(res.status, 409);
    assert.deepEqual((await read('/api/dashboard/setup', cookie)).body.removed.map(r => [r.id, r.text]), [[removedId, q0.text]]);

    // 7. The next run checks only the active questions; the removed one keeps its history in Results.
    await daily('2027-02-12');
    await drain(worker, env, env.RUN_QUEUE);
    assert.deepEqual(await all("SELECT p.text, COUNT(*) AS n FROM checks c JOIN prompts p ON p.id = c.prompt_id WHERE c.account_id = ? AND c.run_date = '2027-02-12' GROUP BY p.text ORDER BY p.text", accountId),
      [q1, q2, brandQ].map(q => ({ text: q.text, n: 3 })).sort((a, b) => (a.text < b.text ? -1 : 1)));
    clock.now = at('2027-02-12', 9);
    const prompts = await read('/api/dashboard/prompts?from=2027-02-11&to=2027-02-12', cookie);
    const removed = prompts.body.prompts.find(p => p.id === removedId);
    assert.deepEqual(removed, { id: removedId, kind: q0.kind, text: q0.text, active: false, checked: false });
    assert.equal(prompts.body.prompts.at(-1).id, removedId, 'after the active ones');
    assert.ok(prompts.body.rows.filter(r => r.promptId === removedId).every(r => r.checked === 1 && r.latest.day === '2027-02-11'));
    assert.equal((await read(`/api/dashboard/prompts?prompt=${removedId}&day=2027-02-11`, cookie)).body.answers.length, 3);

    // 8. A help request: stored and emailed to the owner.
    mailsBefore = net.mail.length;
    res = await visit('/api/dashboard/help', { method: 'POST', body: { topic: 'website', message: 'Please move us to selfservebooks.test' }, cookie });
    assert.equal(res.status, 200);
    const help = net.mail.slice(mailsBefore);
    assert.deepEqual(help.map(m => [m.to[0], m.subject]), [['owner@legible.test', `Help requested: account ${accountId}`]]);

    // 9. The owner area flags and lists it, and resolving clears it.
    res = await visit('/api/owner/auth/request', { method: 'POST', body: { email: 'boss@legible.test', turnstileToken: 'ok' } });
    const ownerToken = net.mail.at(-1).text.match(/^https:\/\/site\.test\/owner#t=([A-Za-z0-9_-]{43})$/m)[1];
    res = await visit('/api/owner/auth/verify', { method: 'POST', body: { token: ownerToken } });
    const owner = res.headers.get('Set-Cookie').split(';')[0];
    const flagged = (await read('/api/owner/accounts', owner)).body.accounts.find(a => a.id === accountId);
    assert.deepEqual([flagged.helpOpen, flagged.setupBy], [1, 'customer']);
    const open = (await read('/api/owner/help', owner)).body.requests;
    assert.deepEqual(open.map(r => [r.accountId, r.topic, r.message]), [[accountId, 'website', 'Please move us to selfservebooks.test']]);
    assert.equal((await visit('/api/owner/help/resolve', { method: 'POST', body: { id: open[0].id }, cookie: owner })).status, 200);
    assert.deepEqual((await read('/api/owner/help', owner)).body.requests, []);
    assert.equal((await read('/api/owner/accounts', owner)).body.accounts.find(a => a.id === accountId).helpOpen, 0);

    // 10. An owner-view session reads the setup but every customer POST is refused.
    res = await visit('/api/owner/view-as', { method: 'POST', body: { accountId }, cookie: owner });
    const view = `${res.headers.get('Set-Cookie').split(';')[0]}; ${owner}`;
    const current = await read('/api/dashboard/setup', view);
    assert.equal(current.status, 200);
    for (const [path, body] of [['/api/dashboard/setup', { version: current.body.version, brands: [brand] }], ['/api/dashboard/suggest', details], ['/api/dashboard/help', { topic: 'other' }]]) {
      assert.equal((await visit(path, { method: 'POST', body, cookie: view })).status, 403, path);
    }
    await visit('/api/owner/auth/logout', { method: 'POST', cookie: view });

    // 11. A second customer (the seed account) sees none of it.
    res = await visit('/api/auth/request', { method: 'POST', body: { email: SEED.email, turnstileToken: 'ok' } });
    res = await visit('/api/auth/verify', { method: 'POST', body: { token: linkToken(net.mail.at(-1)) } });
    const other = res.headers.get('Set-Cookie').split(';')[0];
    const theirs = await read('/api/dashboard/setup', other);
    assert.deepEqual(theirs.body.brands.map(b => b.name), ['Sample Ledger Co.']);
    assert.ok(!JSON.stringify(theirs.body).includes('Selfserve'));
    assert.equal((await read(`/api/dashboard/prompts?prompt=${removedId}&day=2027-02-11`, other)).status, 404);
    assert.equal((await read(`/api/dashboard/prompts?brand=${saved.brands[0].id}`, other)).status, 404);
  } finally {
    env.OWNER_EMAILS = undefined;
    env.SUGGEST_MODEL = undefined;
  }
});
