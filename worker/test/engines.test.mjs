import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BLIND_SYSTEM, ANTHROPIC_URL } from '../lib/anthropic.js';
import { PRICES, DEFAULT_PRICE, priceFor, estimateCostMicros, SEARCH_FEES, DEFAULT_SEARCH_FEE } from '../lib/engines/pricing.js';
import { ask as askAnthropic } from '../lib/engines/anthropic.js';
import { ask as askOpenai, OPENAI_URL, stripMarkdownLinks } from '../lib/engines/openai.js';
import { ask as askGemini, geminiUrl } from '../lib/engines/gemini.js';
import { ask as askPerplexity, PERPLEXITY_URL, PERPLEXITY_LINK_INSTRUCTION } from '../lib/engines/perplexity.js';
import { settleRuns } from '../lib/engines/ask.js';
import { PERPLEXITY_PACE } from '../lib/engines/index.js';
import { GEMINI_SEARCH_INSTRUCTION } from '../lib/engines/gemini.js';
import { ask as askGoogle, googleCallLimit } from '../lib/engines/google.js';
import { ENGINES, ENGINE_IDS, engineById, configured } from '../lib/engines/index.js';
import {
  ENGINE_TIMEOUT_MS, MAX_ANSWER, pricedModel, SEARCH_TIMEOUT_MS, timeoutFor, cleanCitations, MAX_CITATIONS, MAX_CITATION_URL, MAX_CITATION_TITLE,
} from '../lib/engines/http.js';
import { handleAdminProbe } from '../lib/admin.js';
import { isRecognisedSearch } from '../lib/findings.js';
import worker from '../index.js';

// Fake values only: never real keys.
const ENV = {
  ANTHROPIC_API_KEY: 'fake-anthropic-key', ANTHROPIC_RUN_MODEL: 'claude-test-model',
  OPENAI_API_KEY: 'fake-openai-key', OPENAI_MODEL: 'gpt-test-model',
  GEMINI_API_KEY: 'fake-gemini-key', GEMINI_MODEL: 'gemini-test-model',
  PERPLEXITY_API_KEY: 'fake-perplexity-key', PERPLEXITY_MODEL: 'perplexity/test-model',
  GOOGLE_AI_PROVIDER: 'serpapi', SERPAPI_API_KEY: 'fake-serpapi-key', GOOGLE_MONTHLY_CALL_LIMIT: '240', SERPAPI_COST_USD_PER_CALL: '0',
  ADMIN_API_TOKEN: 'fake-admin-token',
};
// The four engines with a key and a model var (Google AI Overviews has its own configured rule, Phase 12D).
const KEYED = ENGINES.filter(e => e.keyVar);
const PROMPT = 'Which bookkeepers would you recommend in Anytown?';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// One entry per engine: how to call it, a good response body, and what the request must look like.
const CASES = {
  anthropic: {
    ask: askAnthropic, keyVar: 'ANTHROPIC_API_KEY', modelVar: 'ANTHROPIC_RUN_MODEL', url: ANTHROPIC_URL,
    ok: text => ({ model: 'claude-test-model-20261101', content: [{ type: 'text', text }], usage: { input_tokens: 40, output_tokens: 120 } }),
    model: 'claude-test-model-20261101',
    check(init, body) {
      assert.equal(init.headers['x-api-key'], 'fake-anthropic-key');
      assert.equal(init.headers['anthropic-version'], '2023-06-01');
      assert.deepEqual(body, { model: 'claude-test-model', max_tokens: 500, system: BLIND_SYSTEM, messages: [{ role: 'user', content: PROMPT }] });
    },
  },
  openai: {
    ask: askOpenai, keyVar: 'OPENAI_API_KEY', modelVar: 'OPENAI_MODEL', url: OPENAI_URL,
    ok: text => ({
      model: 'gpt-test-model-2026-11-01', status: 'completed',
      output: [{ type: 'reasoning', summary: [] }, { type: 'message', content: [{ type: 'output_text', text, annotations: [] }] }],
      usage: { input_tokens: 40, output_tokens: 120 },
    }),
    model: 'gpt-test-model-2026-11-01',
    check(init, body) {
      assert.equal(init.headers.Authorization, 'Bearer fake-openai-key');
      assert.deepEqual(body, { model: 'gpt-test-model', instructions: BLIND_SYSTEM, input: PROMPT, max_output_tokens: 800, reasoning: { effort: 'low' } });
    },
  },
  gemini: {
    ask: askGemini, keyVar: 'GEMINI_API_KEY', modelVar: 'GEMINI_MODEL', url: geminiUrl('gemini-test-model'),
    ok: text => ({
      candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 120, totalTokenCount: 160 }, modelVersion: 'gemini-test-model-001',
    }),
    model: 'gemini-test-model-001',
    check(init, body, url) {
      assert.equal(init.headers['x-goog-api-key'], 'fake-gemini-key');
      assert.ok(!url.includes('fake-gemini-key') && !url.includes('key='));
      assert.deepEqual(body, {
        systemInstruction: { parts: [{ text: BLIND_SYSTEM }] },
        contents: [{ role: 'user', parts: [{ text: PROMPT }] }],
        generationConfig: { maxOutputTokens: 500 },
      });
    },
  },
  perplexity: {
    ask: askPerplexity, keyVar: 'PERPLEXITY_API_KEY', modelVar: 'PERPLEXITY_MODEL', url: PERPLEXITY_URL,
    ok: text => ({
      model: 'perplexity/test-model',
      output: [{ type: 'search_results', results: [{ url: 'https://elsewhere.test/' }] }, { type: 'message', content: [{ type: 'output_text', text, annotations: [{ url: 'https://elsewhere.test/' }] }] }],
      usage: { input_tokens: 40, output_tokens: 120, cost: { currency: 'USD', input_cost: 0.00001, output_cost: 0.00003, total_cost: 0.00004 } },
    }),
    model: 'perplexity/test-model',
    check(init, body) {
      assert.equal(init.headers.Authorization, 'Bearer fake-perplexity-key');
      assert.deepEqual(body, { model: 'perplexity/test-model', instructions: BLIND_SYSTEM, input: PROMPT, max_output_tokens: 500 });
    },
  },
};

// --- Pricing ---

test('pricing: tokens times the table price, plus any request fee, rounded up to micro-dollars', () => {
  for (const [engine, models] of Object.entries(PRICES)) {
    assert.ok(ENGINE_IDS.includes(engine), engine);
    for (const p of Object.values(models)) for (const k of ['input', 'output', 'request']) assert.ok(Number.isFinite(p[k]) && p[k] >= 0, `${engine} ${k}`);
  }
  const haiku = PRICES.anthropic['claude-haiku-5-5'];
  assert.equal(estimateCostMicros('anthropic', 'claude-haiku-5-5', { inputTokens: 1000000, outputTokens: 0 }), haiku.input * 1e6);
  assert.equal(estimateCostMicros('anthropic', 'claude-haiku-5-5', { inputTokens: 40, outputTokens: 120 }), Math.ceil(40 * haiku.input + 120 * haiku.output));
  const sonar = PRICES.perplexity['perplexity/sonar'];
  assert.equal(estimateCostMicros('perplexity', 'perplexity/sonar', { inputTokens: 0, outputTokens: 0 }), Math.ceil(sonar.request * 1e6));
  // A cost the provider reported wins over the table.
  assert.equal(estimateCostMicros('perplexity', 'perplexity/sonar', { inputTokens: 40, outputTokens: 120, costMicros: 40 }), 40);
  assert.equal(estimateCostMicros('perplexity', 'perplexity/sonar', { inputTokens: 40, outputTokens: 120, costMicros: 0.2 }), 1);
  // Unknown models and engines use the conservative default, which is dearer than every listed model.
  assert.equal(priceFor('openai', 'gpt-unknown'), DEFAULT_PRICE);
  assert.equal(priceFor('nope', 'x'), DEFAULT_PRICE);
  assert.equal(priceFor('__proto__', 'constructor'), DEFAULT_PRICE);
  for (const models of Object.values(PRICES)) for (const p of Object.values(models)) {
    assert.ok(DEFAULT_PRICE.input >= p.input && DEFAULT_PRICE.output >= p.output && DEFAULT_PRICE.request >= p.request);
  }
  assert.equal(estimateCostMicros('openai', 'gpt-unknown', { inputTokens: 10, outputTokens: 10 }), Math.ceil(10 * DEFAULT_PRICE.input + 10 * DEFAULT_PRICE.output + DEFAULT_PRICE.request * 1e6));
  // Missing or odd usage never gives NaN or a negative cost.
  for (const usage of [undefined, null, {}, { inputTokens: -5, outputTokens: NaN }, { costMicros: -1 }]) {
    const cost = estimateCostMicros('gemini', 'gemini-3.5-flash-lite', usage);
    assert.ok(Number.isInteger(cost) && cost >= 0, JSON.stringify(usage));
  }
});

// --- The four clients ---

for (const [id, c] of Object.entries(CASES)) {
  test(`${id}: one plain request, answer, usage and model`, async () => {
    const calls = [];
    const fetchFn = async (url, init) => { calls.push([url, init]); return json(c.ok('  Sample Ledger Co. is one option.  ')); };
    const out = await c.ask(ENV, PROMPT, fetchFn);
    assert.equal(calls.length, 1);
    const [url, init] = calls[0];
    assert.equal(url, c.url);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['content-type'], 'application/json');
    assert.ok(init.signal instanceof AbortSignal);
    const body = JSON.parse(init.body);
    c.check(init, body, url);
    for (const banned of ['tools', 'tool_choice', 'web_search_options', 'stream']) assert.equal(body[banned], undefined, banned);
    assert.equal(out.answer, 'Sample Ledger Co. is one option.');
    assert.equal(out.model, c.model);
    assert.equal(out.usage.inputTokens, 40);
    assert.equal(out.usage.outputTokens, 120);
    assert.equal(out.usage.costMicros, id === 'perplexity' ? 40 : undefined);
  });

  test(`${id}: unconfigured returns null without a request`, async () => {
    let called = 0;
    const fetchFn = async () => { called += 1; return json(c.ok('x')); };
    for (const patch of [{ [c.keyVar]: '' }, { [c.modelVar]: '' }, { [c.keyVar]: undefined }, { [c.modelVar]: '  ' }]) {
      assert.equal(await c.ask({ ...ENV, ...patch }, PROMPT, fetchFn), null);
    }
    assert.equal(called, 0);
  });

  test(`${id}: errors name the engine and status only; 429, 5xx and timeouts are retryable`, async () => {
    const failWith = async (status, body = { error: { message: `bad key fake-${id}-key for ${PROMPT}` } }) => {
      try { await c.ask(ENV, PROMPT, async () => json(body, status)); } catch (e) { return e; }
      return null;
    };
    for (const [status, retryable] of [[429, true], [500, true], [503, true], [529, true], [400, false], [401, false], [403, false], [404, false]]) {
      const e = await failWith(status);
      assert.equal(e.message, `${id}_${status}`);
      assert.equal(e.retryable, retryable, String(status));
      assert.ok(!JSON.stringify([e.message, e.stack, e.cause ?? null]).includes('fake-'), 'no key in the error');
      assert.ok(!e.stack.includes('Anytown'), 'no prompt in the error');
    }
    // A request that never answers is aborted and reported as a retryable timeout.
    assert.equal(ENGINE_TIMEOUT_MS, 20000);
    const hang = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error(`aborted ${init.headers.Authorization || 'request'}`))));
    await assert.rejects(c.ask(ENV, PROMPT, hang, { timeoutMs: 5 }), e => e.message === `${id}_timeout` && e.retryable === true && !e.stack.includes('fake-'));
    // So is a body that stalls after the headers.
    const stall = async (_url, init) => ({ ok: true, status: 200, json: () => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
    await assert.rejects(c.ask(ENV, PROMPT, stall, { timeoutMs: 5 }), e => e.message === `${id}_timeout` && e.retryable === true);
    // A network failure is retryable and its message is dropped; a non-JSON 200 and an empty answer are not retryable.
    await assert.rejects(c.ask(ENV, PROMPT, async () => { throw new TypeError('fetch failed: fake-secret-detail'); }), e => e.message === `${id}_network` && e.retryable === true);
    await assert.rejects(c.ask(ENV, PROMPT, async () => new Response('<html>oops</html>')), e => e.message === `${id}_bad_response` && e.retryable === false);
    await assert.rejects(c.ask(ENV, PROMPT, async () => json(c.ok('   '))), e => e.message === `${id}_empty` && e.retryable === false);
    await assert.rejects(c.ask(ENV, PROMPT, async () => json({})), e => e.message === (id === 'gemini' ? 'gemini_blocked' : `${id}_empty`) && e.retryable === false);
  });

  test(`${id}: the answer is cut to 4,000 characters`, async () => {
    const out = await c.ask(ENV, PROMPT, async () => json(c.ok('x'.repeat(6000))));
    assert.equal(MAX_ANSWER, 4000);
    assert.equal(out.answer.length, 4000);
  });
}

test('anthropic: text blocks are joined and other blocks skipped; the var model is the fallback', async () => {
  const out = await askAnthropic(ENV, PROMPT, async () => json({ content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'One.' }, { type: 'text', text: 'Two.' }] }));
  assert.equal(out.answer, 'One.\nTwo.');
  assert.equal(out.model, 'claude-test-model');
  assert.deepEqual(out.usage, { inputTokens: 0, outputTokens: 0 });
});

test('openai: reasoning items are skipped, an incomplete response is used, and no text is openai_empty', async () => {
  const incomplete = {
    status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    output: [{ type: 'reasoning', summary: [] }, { type: 'message', content: [{ type: 'output_text', text: 'Part one' }, { type: 'refusal', refusal: 'no' }] }, { type: 'message', content: [{ type: 'output_text', text: 'and part two' }] }],
    usage: { input_tokens: 10, output_tokens: 800, output_tokens_details: { reasoning_tokens: 700 } },
  };
  const out = await askOpenai(ENV, PROMPT, async () => json(incomplete));
  assert.equal(out.answer, 'Part one\nand part two');
  assert.deepEqual(out.usage, { inputTokens: 10, outputTokens: 800 });
  assert.equal(out.model, 'gpt-test-model');
  // All the output tokens went on reasoning: nothing to store. A top-level output_text is not relied on.
  const onlyReasoning = { status: 'incomplete', output: [{ type: 'reasoning', summary: [] }], usage: { input_tokens: 10, output_tokens: 800 } };
  await assert.rejects(askOpenai(ENV, PROMPT, async () => json(onlyReasoning)), e => e.message === 'openai_empty' && e.retryable === false);
});

test('gemini: parts are joined, thinking tokens count as output, and a block is gemini_blocked', async () => {
  const out = await askGemini(ENV, PROMPT, async () => json({
    candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: 'One.' }, { text: 'Two.' }] }, finishReason: 'MAX_TOKENS' }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 30, thoughtsTokenCount: 20 },
  }));
  assert.equal(out.answer, 'One.\nTwo.');
  assert.deepEqual(out.usage, { inputTokens: 12, outputTokens: 50 });
  assert.equal(out.model, 'gemini-test-model');
  assert.equal(geminiUrl('gemini-3.5-flash-lite'), 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
  const blocked = [
    { promptFeedback: { blockReason: 'SAFETY' } },
    { candidates: [] },
    { candidates: [{ content: { parts: [{ text: 'x' }] } }], promptFeedback: { blockReason: 'OTHER' } },
    { candidates: [{ finishReason: 'SAFETY' }] },
    { candidates: [{ content: { parts: [] }, finishReason: 'RECITATION' }] },
  ];
  for (const body of blocked) {
    await assert.rejects(askGemini(ENV, PROMPT, async () => json(body)), e => e.message === 'gemini_blocked' && e.retryable === false, JSON.stringify(body));
  }
  await assert.rejects(askGemini(ENV, PROMPT, async () => json({ candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }] })), e => e.message === 'gemini_empty');
});

test('perplexity: the reported cost is used when it is in US dollars, the price table otherwise', async () => {
  const body = CASES.perplexity.ok('An answer.');
  let out = await askPerplexity(ENV, PROMPT, async () => json(body));
  assert.deepEqual(out.usage, { inputTokens: 40, outputTokens: 120, costMicros: 40 });
  assert.equal(estimateCostMicros('perplexity', out.model, out.usage), 40);
  assert.ok(!JSON.stringify(out).includes('elsewhere.test'), 'citations and search results are ignored');
  for (const cost of [undefined, {}, { currency: 'EUR', total_cost: 0.5 }, { currency: 'USD', total_cost: 'free' }, { currency: 'USD', total_cost: -1 }]) {
    out = await askPerplexity(ENV, PROMPT, async () => json({ ...body, usage: { input_tokens: 40, output_tokens: 120, cost } }));
    assert.deepEqual(out.usage, { inputTokens: 40, outputTokens: 120 }, JSON.stringify(cost));
    assert.ok(estimateCostMicros('perplexity', 'perplexity/sonar', out.usage) >= PRICES.perplexity['perplexity/sonar'].request * 1e6);
  }
  // The request names the full model id from the var; a 400 (for example a refused field) surfaces as it is, with no second attempt.
  let calls = 0;
  await assert.rejects(askPerplexity(ENV, PROMPT, async () => { calls += 1; return json({ error: 'bad request' }, 400); }), e => e.message === 'perplexity_400' && e.retryable === false);
  assert.equal(calls, 1);
});

// --- Registry ---

test('registry: order, labels and configured()', () => {
  assert.deepEqual(ENGINE_IDS, ['anthropic', 'openai', 'perplexity', 'gemini', 'aioverview']);
  assert.deepEqual(ENGINES.map(e => [e.id, e.label, e.shortLabel]), [
    ['anthropic', 'Claude', 'Claude'],
    ['openai', 'ChatGPT (via API)', 'ChatGPT'],
    ['perplexity', 'Perplexity', 'Perplexity'],
    ['gemini', 'Gemini', 'Gemini'],
    ['aioverview', 'Google AI Overviews', 'Google AIO'],
  ]);
  assert.deepEqual(ENGINES.map(e => e.ask), [askAnthropic, askOpenai, askPerplexity, askGemini, askGoogle]);
  assert.equal(engineById('openai').label, 'ChatGPT (via API)');
  for (const id of ['nope', '', null, undefined, 'constructor']) assert.equal(engineById(id), null);
  // Phase 12D: Google always searches, asks once per check, and is configured by provider and its secrets.
  const google = engineById('aioverview');
  assert.equal(google.search, true);
  assert.equal(google.maxRuns, 1);
  assert.equal(configured(ENV, 'aioverview'), true);
  for (const patch of [{ GOOGLE_AI_PROVIDER: '' }, { GOOGLE_AI_PROVIDER: 'bing' }, { SERPAPI_API_KEY: ' ' }, { GOOGLE_AI_PROVIDER: 'dataforseo' }]) {
    assert.equal(configured({ ...ENV, ...patch }, 'aioverview'), false, JSON.stringify(patch));
  }
  assert.equal(configured({ ...ENV, GOOGLE_AI_PROVIDER: 'dataforseo', DATAFORSEO_LOGIN: 'fake-login', DATAFORSEO_PASSWORD: 'fake-password' }, 'aioverview'), true);
  assert.equal(configured({ ...ENV, GOOGLE_AI_PROVIDER: 'dataforseo', DATAFORSEO_LOGIN: 'fake-login' }, 'aioverview'), false);
  for (const e of KEYED) {
    assert.equal(configured(ENV, e.id), true, e.id);
    assert.equal(configured({ ...ENV, [e.keyVar]: '' }, e.id), false, e.id);
    assert.equal(configured({ ...ENV, [e.modelVar]: ' ' }, e.id), false, e.id);
  }
  assert.equal(configured(ENV, 'nope'), false);
  assert.equal(configured(undefined, 'openai'), false);
  // The preview's pinned ANTHROPIC_MODEL does not configure the daily-check engine.
  assert.equal(configured({ ANTHROPIC_API_KEY: 'fake-anthropic-key', ANTHROPIC_MODEL: 'claude-test-model' }, 'anthropic'), false);
});

test('registry: every engine in every ENGINES_* var of wrangler.jsonc is known, and each has a model var there', () => {
  const src = readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8');
  const lists = [...src.matchAll(/"(ENGINES_[A-Z]+)":\s*"([^"]*)"/g)];
  assert.equal(lists.length, 6); // three tiers, production and staging
  for (const [, name, value] of lists) {
    const ids = value.split(',').map(s => s.trim()).filter(Boolean);
    assert.ok(ids.length > 0, name);
    assert.equal(ids[0], 'anthropic', name);
    for (const id of ids) assert.ok(ENGINE_IDS.includes(id), `${name}: ${id}`);
    // Google AI Overviews is in pilot (Phase 12D): in no plan's list until a paid provider is on.
    assert.ok(!ids.includes('aioverview'), name);
  }
  for (const e of KEYED) {
    const set = [...src.matchAll(new RegExp(`"${e.modelVar}":\\s*"([^"]+)"`, 'g'))];
    assert.equal(set.length, 2, e.modelVar);
    assert.ok(!src.includes(`"${e.keyVar}"`), `${e.keyVar} must be a secret, not a var`);
  }
});

// --- POST /api/admin/probe ---

const probeReq = (body, token = 'fake-admin-token') => new Request('https://site.test/api/admin/probe', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});
const probe = (env, body, fetchFn) => handleAdminProbe(probeReq(body), env, {}, { fetch: fetchFn });

test('probe: token required, through the router without an Origin', async () => {
  const noDb = { ...ENV }; // the probe stores nothing, so it needs no database
  assert.equal((await worker.fetch(probeReq({ engine: 'openai', prompt: PROMPT }, null), noDb, {})).status, 401);
  assert.equal((await worker.fetch(probeReq({ engine: 'openai', prompt: PROMPT }, 'wrong'), noDb, {})).status, 401);
  assert.equal((await worker.fetch(probeReq({ engine: 'openai', prompt: PROMPT }), { ...noDb, ADMIN_API_TOKEN: '' }, {})).status, 503);
  assert.equal((await worker.fetch(new Request('https://site.test/api/admin/probe'), noDb, {})).status, 405);
  // Routed and authenticated: an unconfigured engine answers before any network call.
  const res = await worker.fetch(probeReq({ engine: 'openai', prompt: PROMPT }), { ADMIN_API_TOKEN: 'fake-admin-token' }, {});
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: false, error: 'unconfigured' });
});

test('probe: one call per engine, with the answer, usage, cost and latency, and nothing stored', async () => {
  for (const [id, c] of Object.entries(CASES)) {
    const calls = [];
    const fetchFn = async (url, init) => { calls.push([url, JSON.parse(init.body)]); return json(c.ok('Sample Ledger Co. is one option.')); };
    const res = await probe(ENV, { engine: id, prompt: `  ${PROMPT}‮ ` }, fetchFn);
    assert.equal(res.status, 200, id);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const out = await res.json();
    assert.deepEqual(Object.keys(out), ['ok', 'engine', 'label', 'model', 'answer', 'usage', 'costMicros', 'latencyMs']);
    assert.equal(out.ok, true);
    assert.equal(out.engine, id);
    assert.equal(out.label, engineById(id).label);
    assert.equal(out.model, c.model);
    assert.equal(out.answer, 'Sample Ledger Co. is one option.');
    assert.equal(out.usage.inputTokens, 40);
    assert.equal(out.usage.outputTokens, 120);
    // The response's model is not in the price table, so the default applies, except where the provider reported a cost.
    assert.equal(out.costMicros, id === 'perplexity' ? 40 : estimateCostMicros(id, c.model, { inputTokens: 40, outputTokens: 120 }));
    assert.ok(Number.isInteger(out.latencyMs) && out.latencyMs >= 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], c.url);
    assert.ok(JSON.stringify(calls[0][1]).includes(PROMPT));
    assert.ok(!JSON.stringify(calls[0][1]).includes('‮'), 'the prompt is cleaned like a stored prompt');
  }
});

test('probe: unconfigured is 200 ok:false, an engine error is 502 with the code only, bad input is 400', async () => {
  let called = 0;
  const never = async () => { called += 1; return json({}); };
  const patches = e => (e.keyVar ? [{ [e.keyVar]: '' }, { [e.modelVar]: '' }] : [{ GOOGLE_AI_PROVIDER: '' }, { SERPAPI_API_KEY: '' }]);
  for (const e of ENGINES) {
    for (const patch of patches(e)) {
      const res = await probe({ ...ENV, ...patch }, { engine: e.id, prompt: PROMPT }, never);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: false, error: 'unconfigured' });
    }
  }
  for (const [body, error] of [
    [{ engine: 'bing', prompt: PROMPT }, 'invalid_engine'],
    [{ prompt: PROMPT }, 'invalid_engine'],
    [{ engine: 'openai' }, 'invalid_prompt'],
    [{ engine: 'openai', prompt: '  ' }, 'invalid_prompt'],
    [{ engine: 'openai', prompt: 'x'.repeat(201) }, 'invalid_prompt'],
    [{ engine: 'openai', prompt: 5 }, 'invalid_prompt'],
  ]) {
    const res = await probe(ENV, body, never);
    assert.equal(res.status, 400, error);
    assert.equal((await res.json()).error, error);
  }
  assert.deepEqual((await (await probe(ENV, { engine: 'bing', prompt: PROMPT }, never)).json()).allowed, ['anthropic', 'openai', 'perplexity', 'gemini', 'aioverview']);
  assert.equal(called, 0);

  for (const [id, status] of [['anthropic', 529], ['openai', 429], ['gemini', 403], ['perplexity', 400]]) {
    const res = await probe(ENV, { engine: id, prompt: PROMPT }, async () => json({ error: { message: `detail fake-${id}-key ${PROMPT}` } }, status));
    assert.equal(res.status, 502);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await res.json(), { ok: false, error: `${id}_${status}` });
  }
  let res = await probe(ENV, { engine: 'gemini', prompt: PROMPT }, async () => json({ promptFeedback: { blockReason: 'SAFETY' } }));
  assert.deepEqual(await res.json(), { ok: false, error: 'gemini_blocked' });
  res = await probe(ENV, { engine: 'openai', prompt: PROMPT }, async () => { throw new Error('socket hang up at fake-openai-key'); });
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { ok: false, error: 'openai_network' });
});

// --- Dated model ids ---

test('pricing: a dated id is priced as its table model (exact id first, then the longest key it is a dated form of)', () => {
  assert.equal(priceFor('openai', 'gpt-5.4-nano-2026-03-17'), PRICES.openai['gpt-5.4-nano']);
  assert.equal(priceFor('anthropic', 'claude-haiku-5-5-20261001'), PRICES.anthropic['claude-haiku-5-5']);
  // Only a date suffix counts. A sibling model that merely starts with a table key gets the high default.
  assert.equal(priceFor('perplexity', 'perplexity/sonar-pro'), DEFAULT_PRICE);
  assert.equal(priceFor('gemini', 'gemini-3.5-flash-lite-001'), DEFAULT_PRICE);
  assert.equal(priceFor('openai', 'gpt-5.4-nano-mini'), DEFAULT_PRICE);
  assert.equal(priceFor('openai', 'gpt-5.4-nano-2026-03-17-preview'), DEFAULT_PRICE);
  assert.equal(priceFor('openai', 'gpt-5.4-nano-2026'), DEFAULT_PRICE);
  assert.equal(estimateCostMicros('perplexity', 'perplexity/sonar-pro', { inputTokens: 0, outputTokens: 0 }), Math.ceil(DEFAULT_PRICE.request * 1e6));
  // A key from another engine, or an id that only shares a shorter stem, does not match.
  assert.equal(priceFor('gemini', 'gpt-5.4-nano-2026-03-17'), DEFAULT_PRICE);
  assert.equal(priceFor('openai', 'gpt-5.4'), DEFAULT_PRICE);
  assert.equal(priceFor('openai', undefined), DEFAULT_PRICE);
  // The longest matching key wins over a shorter one, and an exact id over both.
  PRICES.openai['gpt-5.4'] = { input: 9, output: 9, request: 0 };
  try {
    assert.equal(priceFor('openai', 'gpt-5.4-nano-2026-03-17'), PRICES.openai['gpt-5.4-nano']);
    assert.equal(priceFor('openai', 'gpt-5.4-2026-03-17'), PRICES.openai['gpt-5.4']);
    assert.equal(priceFor('openai', 'gpt-5.4'), PRICES.openai['gpt-5.4']);
  } finally {
    delete PRICES.openai['gpt-5.4'];
  }
  assert.equal(
    estimateCostMicros('openai', 'gpt-5.4-nano-2026-03-17', { inputTokens: 48, outputTokens: 192 }),
    Math.ceil(48 * PRICES.openai['gpt-5.4-nano'].input + 192 * PRICES.openai['gpt-5.4-nano'].output),
  );
  // The figures as dated in pricing.js.
  assert.deepEqual(PRICES.openai['gpt-5.4-nano'], { input: 0.20, output: 1.25, request: 0 });
  assert.deepEqual(PRICES.gemini['gemini-3.5-flash-lite'], { input: 0.30, output: 2.50, request: 0 });
  assert.deepEqual(PRICES.anthropic['claude-haiku-5-5'], { input: 0.10, output: 0.50, request: 0 });
});

test('clients: model is the id the provider returned; pricedAs is the configured id when only a date was added', async () => {
  assert.equal(pricedModel('gpt-5.4-nano', 'gpt-5.4-nano-2026-03-17'), 'gpt-5.4-nano');
  assert.equal(pricedModel('claude-haiku-5-5', 'claude-haiku-5-5-20261001'), 'claude-haiku-5-5');
  assert.equal(pricedModel('gpt-5.4-nano', 'gpt-5.4-nano'), 'gpt-5.4-nano');
  assert.equal(pricedModel('gpt-5.4-nano', undefined), 'gpt-5.4-nano');
  assert.equal(pricedModel('gpt-5.4-nano', 'gpt-5.4-nano-pro'), 'gpt-5.4-nano-pro');
  assert.equal(pricedModel('gpt-5.4-nano', 'gpt-6'), 'gpt-6');
  assert.equal(pricedModel('gemini-3.5-flash-lite', 'gemini-3.5-flash-lite-001'), 'gemini-3.5-flash-lite-001');

  const env = { ...ENV, OPENAI_MODEL: 'gpt-5.4-nano', ANTHROPIC_RUN_MODEL: 'claude-haiku-5-5' };
  const openai = await askOpenai(env, PROMPT, async () => json({ ...CASES.openai.ok('An answer.'), model: 'gpt-5.4-nano-2026-03-17', usage: { input_tokens: 48, output_tokens: 192 } }));
  assert.equal(openai.model, 'gpt-5.4-nano-2026-03-17');
  assert.equal(openai.pricedAs, 'gpt-5.4-nano');
  const claude = await askAnthropic(env, PROMPT, async () => json({ ...CASES.anthropic.ok('An answer.'), model: 'claude-haiku-5-5-20261001' }));
  assert.equal(claude.model, 'claude-haiku-5-5-20261001');
  assert.equal(claude.pricedAs, 'claude-haiku-5-5');
  const gemini = await askGemini(ENV, PROMPT, async () => json(CASES.gemini.ok('An answer.')));
  assert.equal(gemini.pricedAs, 'gemini-test-model-001');
  const sonar = await askPerplexity(ENV, PROMPT, async () => json(CASES.perplexity.ok('An answer.')));
  assert.equal(sonar.pricedAs, 'perplexity/test-model');

  // The probe reports the returned id and costs it at the table price, not the default.
  const res = await handleAdminProbe(
    new Request('https://site.test/api/admin/probe', { method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: JSON.stringify({ engine: 'openai', prompt: PROMPT }) }),
    env, {}, { fetch: async () => json({ ...CASES.openai.ok('An answer.'), model: 'gpt-5.4-nano-2026-03-17', usage: { input_tokens: 48, output_tokens: 192 } }) },
  );
  const out = await res.json();
  assert.equal(out.model, 'gpt-5.4-nano-2026-03-17');
  assert.equal(out.costMicros, Math.ceil(48 * 0.20 + 192 * 1.25));
});

// --- Web search mode (Phase 7b) ---
// Response bodies in the shapes the live calls of 2026-11-19 returned, with fake sources and the measured usage.

const SEARCH = {
  anthropic: () => ({
    model: 'claude-test-model-20261101',
    content: [
      { type: 'thinking', thinking: 'The user wants local bookkeepers.', signature: 'sig' },
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'bookkeepers Anytown' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [
        { type: 'web_search_result', url: 'https://directory.test/bookkeepers', title: 'Bookkeepers in Anytown', encrypted_content: 'opaque', page_age: '2026-10-01' },
        { type: 'web_search_result', url: 'https://other.test/firms', title: 'Other firms', encrypted_content: 'opaque' },
        { type: 'web_search_result', url: 'javascript:void(0)', title: 'Bad', encrypted_content: 'opaque' },
      ] },
      { type: 'thinking', thinking: 'Now answer.', signature: 'sig2' },
      { type: 'text', text: 'Here are some options. ' },
      { type: 'text', text: 'Sample Ledger Co. offers bookkeeping', citations: [{ type: 'web_search_result_location', url: 'https://www.SampleLedger.example/services', title: 'Services | Sample Ledger Co.', cited_text: 'We keep the books.' }] },
      { type: 'text', text: ' and Harbour Lane Accounts is nearby.', citations: [
        { type: 'web_search_result_location', url: 'https://directory.test/bookkeepers', title: 'Bookkeepers in Anytown', cited_text: 'Harbour Lane' },
        { type: 'web_search_result_location', url: 'https://directory.test/bookkeepers', title: 'Bookkeepers in Anytown', cited_text: 'again' },
      ] },
    ],
    usage: { input_tokens: 28933, output_tokens: 1590, server_tool_use: { web_search_requests: 1 } },
  }),
  openai: () => ({
    model: 'gpt-test-model-2026-11-01', status: 'completed',
    output: [
      { type: 'reasoning', summary: [] },
      { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'bookkeepers Anytown' } },
      { type: 'message', role: 'assistant', content: [{
        type: 'output_text',
        text: 'Sample Ledger Co. offers bookkeeping ([sampleledger.example](https://sampleledger.example/?utm_source=openai)). Harbour Lane Accounts is another option ([directory.test](https://directory.test/list?city=anytown&utm_source=openai)).',
        annotations: [
          { type: 'url_citation', start_index: 37, end_index: 99, url: 'https://sampleledger.example/?utm_source=openai', title: 'Sample Ledger Co.' },
          { type: 'url_citation', start_index: 140, end_index: 210, url: 'https://directory.test/list?city=anytown&utm_source=openai', title: 'Bookkeepers in Anytown' },
        ],
      }] },
    ],
    usage: { input_tokens: 8834, output_tokens: 277 },
  }),
  perplexity: () => ({
    model: 'perplexity/test-model',
    output: [
      { type: 'search_results', queries: ['bookkeepers Anytown', 'bookkeeping firms Anytown'], results: [
        { id: 1, date: '2026-11-01', last_updated: '2026-11-10', snippet: 'Bookkeeping for small firms.', url: 'https://openbookkeeping.test/', title: 'Open Bookkeeping' },
        { id: 2, date: '2026-10-01', snippet: 'A directory.', link: 'https://directory.test/anytown', title: 'Anytown directory' },
        { id: 3, snippet: 'No address for this one.' },
        { id: 4, snippet: 'Not a web page.', url: 'ftp://files.test/list' },
      ] },
      { type: 'message', content: [{ type: 'output_text', text: 'Try [openbookkeeping.test](https://openbookkeeping.test/) for small-business books.', annotations: [] }] },
    ],
    usage: { input_tokens: 140, output_tokens: 1200, cost: { currency: 'USD', input_cost: 0.00014, output_cost: 0.0012, tool_calls_cost: 0.0025, cache_creation_cost: 0.00105, total_cost: 0.00489 } },
  }),
  gemini: () => ({
    candidates: [{
      content: { role: 'model', parts: [{ text: 'Sample Ledger Co. is a bookkeeping firm in Anytown.' }] },
      finishReason: 'STOP',
      groundingMetadata: {
        webSearchQueries: ['bookkeepers Anytown'],
        groundingChunks: [
          { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AbC1', title: 'sampleledger.example' } },
          { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/XyZ2', title: 'directory.test' } },
        ],
        groundingSupports: [{ segment: { startIndex: 0, endIndex: 50 }, groundingChunkIndices: [0] }],
      },
    }],
    usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 251 }, modelVersion: 'gemini-test-model-001',
  }),
};

test('search: each client sends its search tool, a longer ceiling where needed, and the 45 s timeout', async () => {
  const bodies = {};
  for (const [id, ask] of [['anthropic', askAnthropic], ['openai', askOpenai], ['gemini', askGemini], ['perplexity', askPerplexity]]) {
    const fetchFn = async (_url, init) => { bodies[id] = JSON.parse(init.body); return json(SEARCH[id]()); };
    await ask(ENV, PROMPT, fetchFn, { search: true });
  }
  assert.deepEqual(bodies.anthropic, {
    model: 'claude-test-model', max_tokens: 1500, system: BLIND_SYSTEM, messages: [{ role: 'user', content: PROMPT }],
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }], tool_choice: { type: 'tool', name: 'web_search' },
  });
  assert.equal(bodies.anthropic.thinking, undefined, 'thinking is left at its default');
  assert.deepEqual(bodies.openai, {
    model: 'gpt-test-model', instructions: BLIND_SYSTEM, input: PROMPT, max_output_tokens: 2000, reasoning: { effort: 'low' }, tools: [{ type: 'web_search' }], tool_choice: 'required',
  });
  assert.deepEqual(bodies.gemini, {
    systemInstruction: { parts: [{ text: `${BLIND_SYSTEM} ${GEMINI_SEARCH_INSTRUCTION}` }] }, contents: [{ role: 'user', parts: [{ text: PROMPT }] }],
    generationConfig: { maxOutputTokens: 2000 }, tools: [{ google_search: {} }],
  });
  // Perplexity searches only when its tool is sent: plain mode (the shared plain test above) sends none.
  assert.deepEqual(bodies.perplexity, { model: 'perplexity/test-model', instructions: `${BLIND_SYSTEM} ${PERPLEXITY_LINK_INSTRUCTION}`, input: PROMPT, max_output_tokens: 500, tools: [{ type: 'web_search' }] });
  assert.equal(SEARCH_TIMEOUT_MS, 45000);
  assert.equal(timeoutFor(undefined, true), 45000);
  assert.equal(timeoutFor(undefined, false), ENGINE_TIMEOUT_MS);
  assert.equal(timeoutFor(5, true), 5);
  // The search timeout applies: a hang is still a retryable timeout in search mode, never a plain answer.
  const hang = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  await assert.rejects(askOpenai(ENV, PROMPT, hang, { search: true, timeoutMs: 5 }), e => e.message === 'openai_timeout' && e.retryable === true);
});

test('search: Claude joins its text blocks as they are, takes citations from them and then from the search results, and counts its searches', async () => {
  const out = await askAnthropic(ENV, PROMPT, async () => json(SEARCH.anthropic()), { search: true });
  assert.deepEqual(Object.keys(out), ['answer', 'usage', 'model', 'pricedAs', 'citations', 'citedSources', 'searches', 'searched']);
  assert.equal(out.answer, 'Here are some options. Sample Ledger Co. offers bookkeeping and Harbour Lane Accounts is nearby.');
  assert.deepEqual(out.citations, [
    { url: 'https://www.sampleledger.example/services', domain: 'sampleledger.example', title: 'Services | Sample Ledger Co.' },
    { url: 'https://directory.test/bookkeepers', domain: 'directory.test', title: 'Bookkeepers in Anytown' },
    { url: 'https://other.test/firms', domain: 'other.test', title: 'Other firms' },
  ]);
  assert.equal(out.searches, 1);
  assert.deepEqual(out.usage, { inputTokens: 28933, outputTokens: 1590 });
  // A search answer with no inline citation still records the sources its search returned.
  const quiet = SEARCH.anthropic();
  quiet.content = quiet.content.map(b => (b.type === 'text' ? { type: 'text', text: b.text } : b));
  assert.deepEqual((await askAnthropic(ENV, PROMPT, async () => json(quiet), { search: true })).citations.map(c => c.domain), ['directory.test', 'other.test']);
  // Plain mode is unchanged: blocks joined by new lines, no citations or searches.
  const plain = await askAnthropic(ENV, PROMPT, async () => json(SEARCH.anthropic()));
  assert.deepEqual(Object.keys(plain), ['answer', 'usage', 'model', 'pricedAs']);
});

test('search: ChatGPT strips its inline markdown links and utm_source=openai, keeps the URLs as citations and counts its search calls', async () => {
  const out = await askOpenai(ENV, PROMPT, async () => json(SEARCH.openai()), { search: true });
  assert.equal(out.answer, 'Sample Ledger Co. offers bookkeeping (sampleledger.example). Harbour Lane Accounts is another option (directory.test).');
  assert.deepEqual(out.citations, [
    { url: 'https://sampleledger.example/', domain: 'sampleledger.example', title: 'Sample Ledger Co.' },
    { url: 'https://directory.test/list?city=anytown', domain: 'directory.test', title: 'Bookkeepers in Anytown' },
  ]);
  assert.equal(out.searches, 1);
  assert.deepEqual(out.usage, { inputTokens: 8834, outputTokens: 277 });
  // A utm_source other than openai, and the other parameters, are left alone.
  const other = SEARCH.openai();
  other.output[2].content[0].annotations = [{ type: 'url_citation', url: 'https://directory.test/?utm_source=newsletter&a=1' }];
  assert.deepEqual((await askOpenai(ENV, PROMPT, async () => json(other), { search: true })).citations,
    [{ url: 'https://directory.test/?utm_source=newsletter&a=1', domain: 'directory.test', title: '' }]);
  assert.equal(stripMarkdownLinks('See [a](https://x.test/1) and [b](http://y.test/(2)) or [c](ftp://z.test/).'), 'See a and b) or [c](ftp://z.test/).');
});

test('search: Gemini stores each grounding chunk title as the domain and bills its search queries', async () => {
  const out = await askGemini(ENV, PROMPT, async () => json(SEARCH.gemini()), { search: true });
  assert.equal(out.answer, 'Sample Ledger Co. is a bookkeeping firm in Anytown.');
  assert.deepEqual(out.citations, [
    { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AbC1', domain: 'sampleledger.example', title: 'sampleledger.example' },
    { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/XyZ2', domain: 'directory.test', title: 'directory.test' },
  ]);
  assert.equal(out.searches, 1);
  // No grounding (the model chose not to search): no citations and nothing billed for search.
  const none = SEARCH.gemini();
  delete none.candidates[0].groundingMetadata;
  const bare = await askGemini(ENV, PROMPT, async () => json(none), { search: true });
  assert.deepEqual([bare.citations, bare.searches], [[], 0]);
});

test('search: Perplexity takes its sources from the search_results item (url or link), strips its markdown links and counts its queries', async () => {
  const out = await askPerplexity(ENV, PROMPT, async () => json(SEARCH.perplexity()), { search: true });
  assert.equal(out.answer, 'Try openbookkeeping.test for small-business books.');
  assert.deepEqual(out.citations, [
    { url: 'https://openbookkeeping.test/', domain: 'openbookkeeping.test', title: 'Open Bookkeeping' },
    { url: 'https://directory.test/anytown', domain: 'directory.test', title: 'Anytown directory' },
  ]);
  assert.equal(out.searches, 2);
  assert.equal(out.usage.costMicros, 4890, 'its reported cost, search included, still wins');
  assert.equal(estimateCostMicros('perplexity', 'perplexity/sonar', out.usage, out.searches), 4890);
  // Annotations, when present, come first; a search_results item without queries counts as one search.
  const annotated = await askPerplexity(ENV, PROMPT, async () => json(CASES.perplexity.ok('An answer.')), { search: true });
  assert.deepEqual(annotated.citations, [{ url: 'https://elsewhere.test/', domain: 'elsewhere.test', title: '' }]);
  assert.equal(annotated.searches, 1);
  const topLevel = await askPerplexity(ENV, PROMPT, async () => json({
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'An answer.' }] }],
    citations: ['https://cited.test/a'], search_results: [{ url: 'https://found.test/b', title: 'Found' }, { url: 'https://cited.test/a' }],
    usage: { input_tokens: 1, output_tokens: 1 },
  }), { search: true });
  assert.deepEqual(topLevel.citations, [
    { url: 'https://cited.test/a', domain: 'cited.test', title: '' },
    { url: 'https://found.test/b', domain: 'found.test', title: 'Found' },
  ]);
  assert.equal(topLevel.searches, 1);
  // Plain mode sends no tool and keeps the answer's text as it came.
  const plainBody = [];
  const plain = await askPerplexity(ENV, PROMPT, async (_u, init) => { plainBody.push(JSON.parse(init.body)); return json(SEARCH.perplexity()); });
  assert.equal(plainBody[0].tools, undefined);
  assert.equal(plain.answer, 'Try [openbookkeeping.test](https://openbookkeeping.test/) for small-business books.');
  // In plain mode (the probe without search) the shape is unchanged.
  assert.deepEqual(Object.keys(await askPerplexity(ENV, PROMPT, async () => json(CASES.perplexity.ok('An answer.')))), ['answer', 'usage', 'model', 'pricedAs']);
});

test('citations: only http(s) URLs of at most 2,000 characters, no credentials, no repeats, at most 20', () => {
  const long = `https://long.test/${'a'.repeat(MAX_CITATION_URL - 'https://long.test/'.length)}`;
  assert.equal(long.length, 2000);
  const out = cleanCitations([
    { url: 'javascript:alert(1)' }, { url: 'data:text/html,hi' }, { url: 'ftp://files.test/x' }, { url: '/relative/path' },
    { url: 'https://user:pass@creds.test/' }, { url: `${long}b` }, { url: 42 }, null, { url: '' },
    { url: long }, { url: 'HTTP://WWW.Upper.Test/Path', title: `  A\n title  ${'t'.repeat(400)}` }, { url: 'http://www.upper.test/Path' },
  ]);
  assert.deepEqual(out.map(c => c.url), [long, 'http://www.upper.test/Path']);
  assert.equal(out[1].domain, 'upper.test');
  assert.equal(out[1].title.length, MAX_CITATION_TITLE);
  assert.ok(out[1].title.startsWith('A title t'));
  const many = Array.from({ length: 25 }, (_, i) => ({ url: `https://s${i}.test/` }));
  assert.equal(MAX_CITATIONS, 20);
  assert.deepEqual(cleanCitations(many).map(c => c.domain), many.slice(0, 20).map((_, i) => `s${i}.test`));
  // Gemini: the domain comes from the title, lowercased and without "www.".
  assert.deepEqual(cleanCitations([{ url: 'https://redirect.test/1', title: 'WWW.Example.Test' }], { domainFromTitle: true }),
    [{ url: 'https://redirect.test/1', domain: 'example.test', title: 'WWW.Example.Test' }]);
});

test('search pricing: tokens plus the engine fee per search; worked figures from the live usage', () => {
  assert.deepEqual(SEARCH_FEES, { anthropic: 0.010, openai: 0.010, gemini: 0.014, perplexity: 0, aioverview: 0 });
  // Claude: 28,933 in and 1,590 out at $0.10 / $0.50 per million, plus one search at $10 per 1,000.
  assert.equal(estimateCostMicros('anthropic', 'claude-haiku-5-5', { inputTokens: 28933, outputTokens: 1590 }, 1), Math.ceil(28933 * 0.10 + 1590 * 0.50 + 10000));
  assert.equal(estimateCostMicros('anthropic', 'claude-haiku-5-5', { inputTokens: 28933, outputTokens: 1590 }, 1), 13689);
  // ChatGPT: 8,834 in and 277 out at $0.20 / $1.25, plus one search call at $10 per 1,000.
  assert.equal(estimateCostMicros('openai', 'gpt-5.4-nano', { inputTokens: 8834, outputTokens: 277 }, 1), 12114);
  // Gemini: 31 in and 251 out at $0.30 / $2.50, plus one query at $14 per 1,000.
  assert.equal(estimateCostMicros('gemini', 'gemini-3.5-flash-lite', { inputTokens: 31, outputTokens: 251 }, 1), 14637);
  // No searches costs what plain mode costs; a reported cost (Perplexity) wins; an unknown engine gets the dearest fee.
  assert.equal(estimateCostMicros('openai', 'gpt-5.4-nano', { inputTokens: 8834, outputTokens: 277 }, 0), estimateCostMicros('openai', 'gpt-5.4-nano', { inputTokens: 8834, outputTokens: 277 }));
  assert.equal(estimateCostMicros('perplexity', 'perplexity/sonar', { inputTokens: 1, outputTokens: 1, costMicros: 360 }, 1), 360);
  assert.equal(estimateCostMicros('nope', 'x', { inputTokens: 0, outputTokens: 0 }, 2), Math.ceil(DEFAULT_PRICE.request * 1e6 + 2 * DEFAULT_SEARCH_FEE * 1e6));
  for (const fee of Object.values(SEARCH_FEES)) assert.ok(DEFAULT_SEARCH_FEE >= fee);
  for (const bad of [-1, NaN, undefined, null, 'x']) assert.equal(estimateCostMicros('gemini', 'gemini-3.5-flash-lite', { inputTokens: 31, outputTokens: 251 }, bad), 637);
});

test('probe: search: true asks in search mode and adds mode, citations and searches; the cost includes the search fee', async () => {
  const env = { ...ENV, OPENAI_MODEL: 'gpt-5.4-nano' };
  const bodies = [];
  const res = await probe(env, { engine: 'openai', prompt: PROMPT, search: true }, async (_url, init) => { bodies.push(JSON.parse(init.body)); return json({ ...SEARCH.openai(), model: 'gpt-5.4-nano-2026-03-17' }); });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(Object.keys(out), ['ok', 'engine', 'label', 'model', 'answer', 'usage', 'costMicros', 'latencyMs', 'mode', 'citations', 'searches']);
  assert.deepEqual(bodies[0].tools, [{ type: 'web_search' }]);
  assert.equal(out.mode, 'search');
  assert.deepEqual(out.citations.map(c => c.url), ['https://sampleledger.example/', 'https://directory.test/list?city=anytown']);
  assert.equal(out.searches, 1);
  assert.equal(out.costMicros, 12114);
  // Without it (or with false) the probe is plain, as before; anything else for search is refused.
  for (const body of [{ engine: 'openai', prompt: PROMPT }, { engine: 'openai', prompt: PROMPT, search: false }]) {
    bodies.length = 0;
    const plain = await (await probe(env, body, async (_url, init) => { bodies.push(JSON.parse(init.body)); return json(CASES.openai.ok('An answer.')); })).json();
    assert.equal(bodies[0].tools, undefined);
    assert.equal(plain.mode, undefined);
    assert.equal(plain.citations, undefined);
  }
  let called = 0;
  for (const search of ['true', 1, null, {}]) {
    const bad = await probe(env, { engine: 'openai', prompt: PROMPT, search }, async () => { called += 1; return json({}); });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'invalid_search');
  }
  assert.equal(called, 0);
});

// --- Review fixes (12A-2): the sources an answer actually cites, and whether it searched at all ---

test('citedSources: only the sources each answer actually cites, not every search result; searched where the engine reports it', async () => {
  // Claude: its text blocks' inline citations only (not the search results); searched from usage.server_tool_use.
  const claude = await askAnthropic(ENV, PROMPT, async () => json(SEARCH.anthropic()), { search: true });
  assert.deepEqual(claude.citedSources.map(c => c.domain), ['sampleledger.example', 'directory.test']);
  assert.ok(claude.citations.some(c => c.domain === 'other.test') && !claude.citedSources.some(c => c.domain === 'other.test'));
  assert.equal(claude.searched, true);
  const quiet = SEARCH.anthropic();
  quiet.content = quiet.content.map(b => (b.type === 'text' ? { type: 'text', text: b.text } : b));
  assert.deepEqual((await askAnthropic(ENV, PROMPT, async () => json(quiet), { search: true })).citedSources, [], 'search results alone are not cited');
  const none = SEARCH.anthropic();
  none.usage.server_tool_use = { web_search_requests: 0 };
  assert.equal((await askAnthropic(ENV, PROMPT, async () => json(none), { search: true })).searched, false);
  // usage without server_tool_use: the content decides, both ways.
  const unreported = SEARCH.anthropic();
  delete unreported.usage.server_tool_use;
  assert.equal((await askAnthropic(ENV, PROMPT, async () => json(unreported), { search: true })).searched, true, 'search blocks: it searched');
  const onlyResult = SEARCH.anthropic();
  delete onlyResult.usage.server_tool_use;
  onlyResult.content = onlyResult.content.filter(b => b.type !== 'server_tool_use');
  assert.equal((await askAnthropic(ENV, PROMPT, async () => json(onlyResult), { search: true })).searched, true, 'a web_search_tool_result block alone');
  const noBlocks = SEARCH.anthropic();
  delete noBlocks.usage.server_tool_use;
  noBlocks.content = noBlocks.content.filter(b => b.type !== 'server_tool_use' && b.type !== 'web_search_tool_result');
  assert.equal((await askAnthropic(ENV, PROMPT, async () => json(noBlocks), { search: true })).searched, false, 'no search blocks: it did not search');
  // ChatGPT: its url_citation annotations and inline links; no web_search_call means it did not search.
  const gpt = await askOpenai(ENV, PROMPT, async () => json(SEARCH.openai()), { search: true });
  assert.deepEqual(gpt.citedSources.map(c => c.domain), ['sampleledger.example', 'directory.test']);
  assert.equal(gpt.searched, true);
  const gptNone = SEARCH.openai();
  gptNone.output = gptNone.output.filter(i => i.type !== 'web_search_call');
  assert.equal((await askOpenai(ENV, PROMPT, async () => json(gptNone), { search: true })).searched, false);
  // Gemini: only the chunks a grounding support points at; no search query means it did not search.
  const gem = await askGemini(ENV, PROMPT, async () => json(SEARCH.gemini()), { search: true });
  assert.deepEqual(gem.citations.map(c => c.domain), ['sampleledger.example', 'directory.test']);
  assert.deepEqual(gem.citedSources.map(c => c.domain), ['sampleledger.example']);
  assert.equal(gem.searched, true);
  const gemNone = SEARCH.gemini();
  delete gemNone.candidates[0].groundingMetadata;
  const ungrounded = await askGemini(ENV, PROMPT, async () => json(gemNone), { search: true });
  assert.deepEqual([ungrounded.searched, ungrounded.citedSources], [false, []]);
  // Perplexity: annotations, top-level citations and inline links, never the search_results; it does not report
  // whether it searched in a way to rely on, so searched is null.
  const ppx = await askPerplexity(ENV, PROMPT, async () => json(SEARCH.perplexity()), { search: true });
  assert.deepEqual(ppx.citations.map(c => c.domain), ['openbookkeeping.test', 'directory.test']);
  assert.deepEqual(ppx.citedSources.map(c => c.domain), ['openbookkeeping.test']);
  assert.equal(ppx.searched, null);
  // Top-level citations count only where a [n] marker (1-based) in the answer points at them.
  const marked = { model: 'perplexity/sonar', citations: ['https://first.test/', 'https://second.test/', 'https://third.test/'],
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'A firm in Anytown [2]. Another one [3][9].', annotations: [] }] }],
    usage: { input_tokens: 10, output_tokens: 20 } };
  const m = await askPerplexity(ENV, PROMPT, async () => json(marked), { search: true });
  assert.deepEqual(m.citedSources.map(c => c.domain), ['second.test', 'third.test']);
  assert.deepEqual(m.citations.map(c => c.domain), ['first.test', 'second.test', 'third.test'], 'stored citations unchanged');
  const unmarked = { ...marked, output: [{ type: 'message', content: [{ type: 'output_text', text: 'A firm in Anytown.', annotations: [] }] }] };
  assert.deepEqual((await askPerplexity(ENV, PROMPT, async () => json(unmarked), { search: true })).citedSources, [], 'no marker: none of the list');
});

test('Perplexity: a markdown link counts as cited only when the response returned its host (brand question naming the domain)', async () => {
  const brand = { name: 'Sample Ledger Co.', domain: 'sampleledger.example' };
  const question = 'What do you know about Sample Ledger Co. (sampleledger.example)?';
  const text = 'Sample Ledger Co. ([sampleledger.example](https://sampleledger.example/)) is a bookkeeping firm in Anytown.';
  const response = results => ({
    model: 'perplexity/sonar',
    output: [
      { type: 'search_results', queries: ['Sample Ledger Co.'], results },
      { type: 'message', content: [{ type: 'output_text', text, annotations: [] }] },
    ],
    usage: { input_tokens: 10, output_tokens: 20 },
  });
  // The search never returned the domain: the link echoes the question, so it is stored as returned, not cited.
  const echo = await askPerplexity(ENV, question, async () => json(response([{ url: 'https://directory.test/anytown', title: 'Directory' }])), { search: true });
  assert.deepEqual(echo.citedSources, []);
  assert.deepEqual(echo.citations.map(c => c.url), ['https://directory.test/anytown', 'https://sampleledger.example/'], 'every link the answer wrote is kept');
  assert.equal(isRecognisedSearch(echo.answer, brand, echo.citedSources), false, 'not Recognised');
  // The search returned a page of the domain (www. and the path ignored): the link is cited, and the answer Recognised.
  const found = await askPerplexity(ENV, question, async () => json(response([{ url: 'http://www.sampleledger.example/about', title: 'About us' }])), { search: true });
  assert.deepEqual(found.citedSources.map(c => c.url), ['https://sampleledger.example/']);
  assert.equal(isRecognisedSearch(found.answer, brand, found.citedSources), true);
  // A top-level citation counts as a returned source too; another host on the same registrable domain does not.
  const top = { ...response([]), citations: ['https://sampleledger.example/contact'] };
  assert.equal((await askPerplexity(ENV, question, async () => json(top), { search: true })).citedSources.length, 1);
  const sub = response([{ url: 'https://blog.sampleledger.example/', title: 'Blog' }]);
  assert.deepEqual((await askPerplexity(ENV, question, async () => json(sub), { search: true })).citedSources, []);
});

// --- Phase 12B: the probe's runs ---

test('probe (12B): runs asks that many times at once and lists each answer with its cost; a failed answer is listed by its code; bad runs is 400; without runs nothing changes', async () => {
  const env = { ...ENV, OPENAI_MODEL: 'gpt-5.4-nano' };
  let n = 0;
  const fetchFn = async () => (++n === 2 ? json({ error: { message: 'busy fake-openai-key' } }, 503) : json({ ...SEARCH.openai(), model: 'gpt-5.4-nano-2026-03-17' }));
  const res = await probe(env, { engine: 'openai', prompt: PROMPT, search: true, runs: 3 }, fetchFn);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(Object.keys(out), ['ok', 'engine', 'label', 'runs', 'answers', 'costMicros', 'latencyMs']);
  assert.equal(n, 3);
  assert.equal(out.runs, 3);
  assert.deepEqual(out.answers.map(a => a.ok), [true, false, true]);
  assert.deepEqual(out.answers[1], { ok: false, error: 'openai_503' });
  assert.deepEqual(Object.keys(out.answers[0]), ['ok', 'model', 'answer', 'usage', 'costMicros', 'latencyMs', 'mode', 'citations', 'searches']);
  assert.equal(out.answers[0].costMicros, 12114);
  assert.equal(out.costMicros, 2 * 12114);
  assert.ok(!JSON.stringify(out).includes('fake-openai-key'));
  // runs: 1 is one call in the same list shape.
  n = 0;
  const single = await (await probe(env, { engine: 'openai', prompt: PROMPT, search: true, runs: 1 }, fetchFn)).json();
  assert.equal(n, 1);
  assert.equal(single.answers.length, 1);
  // Every answer failed: 502 with answer 1's code. Unconfigured: 200 as before.
  const down = await probe(env, { engine: 'openai', prompt: PROMPT, runs: 2 }, async () => json({}, 401));
  assert.equal(down.status, 502);
  assert.deepEqual(await down.json(), { ok: false, error: 'openai_401' });
  const off = await probe({ ...env, OPENAI_API_KEY: '' }, { engine: 'openai', prompt: PROMPT, runs: 2 }, async () => { throw new Error('must not be called'); });
  assert.deepEqual(await off.json(), { ok: false, error: 'unconfigured' });
  // Anything but a whole number 1 to 5 is refused before any call.
  let called = 0;
  for (const runs of [0, 6, 2.5, '3', null, true, -1]) {
    const bad = await probe(env, { engine: 'openai', prompt: PROMPT, runs }, async () => { called += 1; return json({}); });
    assert.equal(bad.status, 400, String(runs));
    assert.deepEqual(await bad.json(), { ok: false, error: 'invalid_runs', max: 5 });
  }
  assert.equal(called, 0);
});

test('tools/admin.mjs probe (12B): --runs <1-5> is sent as runs, with or without --plain; a bad --runs is refused before any request', async () => {
  const { spawn } = await import('node:child_process');
  const { createServer } = await import('node:http');
  const { fileURLToPath } = await import('node:url');
  const tool = fileURLToPath(new URL('../../tools/admin.mjs', import.meta.url));
  const bodies = [];
  // A loopback stand-in for the Worker: records the body, answers { ok: true }.
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', c => { data += c; });
    req.on('end', () => { bodies.push(JSON.parse(data)); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://localhost:${server.address().port}`;
  const runTool = (args, env = { ADMIN_API_TOKEN: 'fake-admin-token', LEGIBLE_BASE_URL: base }) => new Promise(resolve => {
    const child = spawn(process.execPath, [tool, ...args], { env: { PATH: process.env.PATH, ...env } });
    let err = '';
    child.stderr.on('data', c => { err += c; });
    child.on('close', code => resolve({ code, err }));
  });
  try {
    assert.equal((await runTool(['probe', 'anthropic', 'Which firms?', '--runs', '3'])).code, 0);
    assert.equal((await runTool(['probe', 'anthropic', 'Which firms?', '--plain', '--runs', '2'])).code, 0);
    assert.equal((await runTool(['probe', 'anthropic', 'Which firms?'])).code, 0);
    assert.deepEqual(bodies, [
      { engine: 'anthropic', prompt: 'Which firms?', search: true, runs: 3 },
      { engine: 'anthropic', prompt: 'Which firms?', search: false, runs: 2 },
      { engine: 'anthropic', prompt: 'Which firms?', search: true },
    ]);
    for (const bad of [['--runs'], ['--runs', '0'], ['--runs', '6'], ['--runs', 'three'], ['--runs', '2', '--runs', '3'], ['--plain', '--plain'], ['--loud']]) {
      const out = await runTool(['probe', 'anthropic', 'Which firms?', ...bad]);
      assert.equal(out.code, 1, bad.join(' '));
      assert.match(out.err, /^Usage:/, bad.join(' '));
    }
    assert.equal(bodies.length, 3, 'nothing sent for a bad flag');
  } finally {
    server.close();
  }
});

// --- Paced answers (engines/ask.js, Perplexity) ---

test('settleRuns: a paced engine is asked one answer after another, starts spaced, a 429 asked again after Retry-After, bounded; others at once', async () => {
  const engine = { id: 'perplexity', pace: PERPLEXITY_PACE };
  const world = () => {
    const w = { now: 0, slept: [], starts: [], open: 0, most: 0 };
    w.deps = { sleep: async ms => { w.slept.push(ms); w.now += ms; }, clock: () => w.now, random: () => 0.5 };
    w.asking = f => async () => {
      w.starts.push(w.now);
      w.most = Math.max(w.most, ++w.open);
      await null;
      w.open -= 1;
      return f(w.starts.length);
    };
    return w;
  };
  const limited = (retryAfterMs, message = 'perplexity_429') => Object.assign(new Error('ask_failed'), { cause: Object.assign(new Error(message), { retryable: true, retryAfterMs }) });
  const ok = world();
  assert.deepEqual((await settleRuns(engine, 3, ok.asking(n => n), ok.deps)).map(s => s.value), [1, 2, 3]);
  assert.deepEqual([ok.starts, ok.most], [[0, 1100, 2200], 1]);
  // Retry-After 2 s plus half the jitter, then the answer; the next answer still comes a gap later.
  const once = world();
  assert.deepEqual((await settleRuns(engine, 2, once.asking(n => { if (n === 1) throw limited(2000); return n; }), once.deps)).map(s => s.value), [2, 3]);
  assert.deepEqual(once.starts, [0, 2450, 3550]);
  // Capped waits and a bounded number of requests (a Retry-After within the cap: 3 s).
  const never = world();
  const out = await settleRuns(engine, 3, never.asking(() => { throw limited(3000); }), never.deps);
  assert.ok(out.every(s => s.status === 'rejected' && s.reason.cause.message === 'perplexity_429'));
  assert.equal(never.starts.length, 3 * (1 + PERPLEXITY_PACE.retries));
  assert.ok(never.slept.every(ms => ms <= PERPLEXITY_PACE.maxWaitMs));
  // A Retry-After longer than the cap (60 s) is respected: that answer is not asked again in this check and fails as
  // a retryable 429; the next answer is still asked, a gap later.
  const long = world();
  const waited = await settleRuns(engine, 3, long.asking(n => { if (n === 1) throw limited(60000); return n; }), long.deps);
  assert.deepEqual(waited.map(s => s.status), ['rejected', 'fulfilled', 'fulfilled']);
  assert.deepEqual([waited[0].reason.cause.message, waited[0].reason.cause.retryable], ['perplexity_429', true]);
  assert.deepEqual(long.starts, [0, 1100, 2200]);
  assert.ok(long.slept.every(ms => ms <= PERPLEXITY_PACE.gapMs));
  const blocked = world();
  await settleRuns(engine, 3, blocked.asking(() => { throw limited(PERPLEXITY_PACE.maxWaitMs + 1000); }), blocked.deps);
  assert.equal(blocked.starts.length, 3, 'one request an answer');
  // Any other failure is not asked again.
  const down = world();
  await settleRuns(engine, 3, down.asking(() => { throw limited(undefined, 'perplexity_503'); }), down.deps);
  assert.equal(down.starts.length, 3);
  const plain = world();
  await settleRuns({ id: 'openai' }, 3, plain.asking(n => n), plain.deps);
  assert.deepEqual([plain.starts, plain.most, plain.slept], [[0, 0, 0], 3, []]);
  assert.deepEqual(ENGINES.filter(e => e.pace).map(e => e.id), ['perplexity']);
  // The client passes the 429's Retry-After on.
  await assert.rejects(askPerplexity(ENV, PROMPT, async () => new Response('{}', { status: 429, headers: { 'retry-after': '1' } }), { search: true }), e => e.message === 'perplexity_429' && e.retryAfterMs === 1000);
});

// --- Google AI Overviews (Phase 12D): the two provider adapters and engines/google.js ---
// Fictional responses in the shapes a live SerpApi probe returned on 2026-12-01 (DataForSEO's from its documentation).

const SERP_OVERVIEW = {
  text_blocks: [
    { type: 'paragraph', snippet: '[Highlight start] There is no single best bookkeeper in Anytown [Highlight end] —it depends on what you need.', reference_indexes: [0] },
    { type: 'heading', snippet: 'Firms people mention' },
    { type: 'list', list: [
      { snippet: 'Sample Ledger Co.: monthly bookkeeping for small firms.', reference_indexes: [0] },
      { title: 'Harbour Lane Accounts', snippet: 'payroll and year-end.', list: [{ snippet: 'Open on Saturdays.' }] },
    ] },
    { type: 'expandable', title: 'Prices', text_blocks: [{ type: 'paragraph', snippet: 'Most charge by the month.' }] },
    { type: 'table', table: [['Firm', 'From'], ['Sample Ledger Co.', '$200']] },
  ],
  references: [
    { index: 0, title: 'Best bookkeepers in Anytown', link: 'https://www.listings.example/anytown-bookkeepers', source: 'Listings', snippet: 'x' },
    { index: 1, title: 'Sample Ledger Co.', link: 'https://sampleledger.example/', source: 'Sample Ledger' },
    { index: 2, title: 'Not a link', link: 'javascript:alert(1)' },
  ],
};
const SERP_TEXT = [
  'There is no single best bookkeeper in Anytown —it depends on what you need.',
  'Firms people mention',
  '- Sample Ledger Co.: monthly bookkeeping for small firms.',
  '- Harbour Lane Accounts: payroll and year-end.',
  '  - Open on Saturdays.',
  'Prices',
  'Most charge by the month.',
  'Firm | From',
  'Sample Ledger Co. | $200',
].join('\n');
const GOOGLE_ENV = { GOOGLE_AI_PROVIDER: 'serpapi', SERPAPI_API_KEY: 'fake-serpapi-key', GOOGLE_MONTHLY_CALL_LIMIT: '240', SERPAPI_COST_USD_PER_CALL: '0' };

test('google (serpapi): an inline overview is one GET; the text in order, references as citations, free-plan cost 0', async () => {
  const calls = [];
  const fetchFn = async (url, init) => { calls.push([url, init]); return json({ search_metadata: { status: 'Success' }, ai_overview: SERP_OVERVIEW, organic_results: [] }); };
  const out = await askGoogle(GOOGLE_ENV, PROMPT, fetchFn);
  assert.equal(calls.length, 1);
  const u = new URL(calls[0][0]);
  assert.equal(u.origin + u.pathname, 'https://serpapi.com/search.json');
  assert.deepEqual(Object.fromEntries(u.searchParams), { engine: 'google', q: PROMPT, gl: 'us', hl: 'en', google_domain: 'google.com', api_key: 'fake-serpapi-key' });
  assert.equal(calls[0][1].method, 'GET');
  assert.equal(out.answer, SERP_TEXT);
  assert.deepEqual(out.citations, [
    { url: 'https://www.listings.example/anytown-bookkeepers', domain: 'listings.example', title: 'Best bookkeepers in Anytown' },
    { url: 'https://sampleledger.example/', domain: 'sampleledger.example', title: 'Sample Ledger Co.' },
  ]);
  assert.deepEqual(out.citedSources, out.citations);
  assert.deepEqual(out.usage, { inputTokens: 0, outputTokens: 0, costMicros: 0 });
  assert.equal(out.model, 'serpapi');
  assert.equal(out.pricedAs, 'serpapi');
  assert.equal(out.calls, 1);
  assert.equal(out.searched, true);
  assert.equal(out.searches, 0);
  assert.equal(out.notShown, undefined);
  assert.equal(estimateCostMicros('aioverview', out.pricedAs, out.usage, out.searches), 0);
});

test('google (serpapi): a page_token is followed with a second GET (2 calls); each is priced by SERPAPI_COST_USD_PER_CALL, never by the limit; unset or invalid is the fallback', async () => {
  const urls = [];
  const fetchFn = async url => {
    urls.push(new URL(url));
    return json(urls.length === 1 ? { ai_overview: { page_token: 'fake-token-1', serpapi_link: 'https://serpapi.com/search.json?engine=google_ai_overview' } } : { ai_overview: SERP_OVERVIEW });
  };
  const out = await askGoogle({ ...GOOGLE_ENV, SERPAPI_COST_USD_PER_CALL: '0.015' }, PROMPT, fetchFn);
  assert.equal(urls.length, 2);
  assert.deepEqual(Object.fromEntries(urls[1].searchParams), { engine: 'google_ai_overview', page_token: 'fake-token-1', api_key: 'fake-serpapi-key' });
  assert.equal(out.answer, SERP_TEXT);
  assert.equal(out.calls, 2);
  assert.equal(out.usage.costMicros, 30000, 'a paid plan with a limit kept still costs');
  for (const value of [undefined, '', 'free', '-1', '1e3', '$0']) {
    urls.length = 0;
    const priced = await askGoogle({ ...GOOGLE_ENV, SERPAPI_COST_USD_PER_CALL: value }, PROMPT, fetchFn);
    assert.equal(priced.usage.costMicros, 2 * PRICES.aioverview.serpapi.request * 1e6, String(value));
  }
});

test('google (serpapi): every error carries the calls made and their cost, a timeout, a 5xx and a failed follow-up included', async () => {
  const env = { ...GOOGLE_ENV, SERPAPI_COST_USD_PER_CALL: '0.01' };
  const token = () => json({ ai_overview: { page_token: 't' } });
  const cases = [
    ['aioverview_503', 1, () => json({}, 503)],
    ['aioverview_network', 1, () => { throw new Error('gone'); }],
    ['aioverview_provider_error', 1, () => json({ error: 'Invalid API key.' })],
    ['aioverview_overview_unreadable', 1, () => json({ ai_overview: { error: 'nothing' } })],
    ['aioverview_overview_unreadable', 1, () => json({ ai_overview: { text_blocks: [] } })],
    ['aioverview_503', 2, n => (n === 1 ? token() : json({}, 503))],
    ['aioverview_followup_empty', 2, n => (n === 1 ? token() : json({ ai_overview: {} }))],
    ['aioverview_empty', 1, () => json({ ai_overview: { text_blocks: [{ snippet: '[](https://x.example/)' }] } })],
  ];
  for (const [message, calls, respond] of cases) {
    let n = 0;
    await assert.rejects(askGoogle(env, PROMPT, async () => respond(++n)), e => {
      assert.deepEqual([e.message, e.calls, e.costMicros, n], [message, calls, calls * 10000, calls]);
      return true;
    });
  }
  await assert.rejects(askGoogle(env, PROMPT, (url, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('aborted')))), { timeoutMs: 5 }),
    e => e.message === 'aioverview_timeout' && e.calls === 1 && e.retryable === true);
});

test('google: GOOGLE_MONTHLY_CALL_LIMIT is a number, "0" for no calls; only "unlimited" has no limit; empty or invalid allows nothing, whatever the provider', () => {
  const limit = (v, p = 'serpapi') => googleCallLimit({ GOOGLE_AI_PROVIDER: p, GOOGLE_MONTHLY_CALL_LIMIT: v });
  assert.equal(limit('180'), 180);
  assert.equal(limit('0'), 0);
  assert.equal(limit('unlimited'), Infinity);
  assert.equal(limit(' Unlimited ', 'dataforseo'), Infinity);
  const logged = [];
  const original = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  try {
    for (const bad of [undefined, '', '  ', '240/month', '-5', '1e3']) {
      assert.equal(limit(bad), 0, String(bad));
      assert.equal(limit(bad, 'dataforseo'), 0, String(bad));
    }
  } finally { console.error = original; }
  assert.ok(logged.length && logged.every(l => l === 'google_limit_invalid GOOGLE_MONTHLY_CALL_LIMIT'), 'by name, never the value');
});

test('google (serpapi): no overview is notShown with its calls; errors are aioverview_<code> without the key', async () => {
  const one = body => async () => json(body);
  for (const body of [{ organic_results: [{ title: 'x' }] }, { error: "Google hasn't returned any results for this query." }]) {
    const out = await askGoogle(GOOGLE_ENV, PROMPT, one(body));
    assert.deepEqual(out, { notShown: true, usage: { inputTokens: 0, outputTokens: 0, costMicros: 0 }, model: 'serpapi', pricedAs: 'serpapi', calls: 1, searched: true }, JSON.stringify(body));
  }
  // A token whose follow-up comes back empty: Google offered an overview, so this is a failure, not "not shown".
  let n = 0;
  await assert.rejects(askGoogle(GOOGLE_ENV, PROMPT, async () => json(++n === 1 ? { ai_overview: { page_token: 't' } } : { ai_overview: { error: 'expired' } })),
    e => e.message === 'aioverview_followup_empty' && e.retryable === false);
  await assert.rejects(askGoogle(GOOGLE_ENV, PROMPT, one({ error: 'Invalid API key.' })), e => e.message === 'aioverview_provider_error' && e.retryable === false);
  for (const [status, retryable] of [[401, false], [429, true], [503, true]]) {
    await assert.rejects(askGoogle(GOOGLE_ENV, PROMPT, async () => json({ error: 'fake-serpapi-key is wrong' }, status)),
      e => e.message === `aioverview_${status}` && e.retryable === retryable && !e.message.includes('fake-serpapi-key'));
  }
  await assert.rejects(askGoogle(GOOGLE_ENV, PROMPT, async () => { throw new Error('https://serpapi.com/search.json?api_key=fake-serpapi-key'); }),
    e => e.message === 'aioverview_network' && e.retryable === true);
  // Unconfigured: no call at all.
  let called = 0;
  const never = async () => { called += 1; return json({}); };
  for (const patch of [{ GOOGLE_AI_PROVIDER: '' }, { GOOGLE_AI_PROVIDER: 'other' }, { SERPAPI_API_KEY: '' }]) assert.equal(await askGoogle({ ...GOOGLE_ENV, ...patch }, PROMPT, never), null);
  assert.equal(called, 0);
});

const DFS_ENV = { GOOGLE_AI_PROVIDER: 'dataforseo', DATAFORSEO_LOGIN: 'fake-login', DATAFORSEO_PASSWORD: 'fake-password' };
const dfs = (items, extra = {}) => ({
  status_code: 20000, cost: 0.0042,
  tasks: [{ status_code: 20000, status_message: 'Ok.', cost: 0.0042, result: [{ keyword: PROMPT, items }], ...extra }],
});
const DFS_ITEM = {
  type: 'ai_overview',
  items: [
    { type: 'ai_overview_element', title: 'Bookkeepers in Anytown', text: 'Sample Ledger Co. and Harbour Lane Accounts are often named.',
      references: [{ type: 'ai_overview_reference', source: 'Listings', domain: 'www.listings.example', url: 'https://www.listings.example/a', title: 'Anytown list' }] },
    { type: 'ai_overview_table_element', table: { table_content: [['Firm', 'From'], ['Sample Ledger Co.', '$200']] } },
  ],
  references: [{ type: 'ai_overview_reference', domain: 'sampleledger.example', url: 'https://sampleledger.example/', title: 'Sample Ledger Co.' }],
};

test('google (dataforseo): one POST with Basic auth, US English; the overview item, its references and the reported cost', async () => {
  const calls = [];
  const fetchFn = async (url, init) => { calls.push([url, init]); return json(dfs([{ type: 'organic', title: 'x' }, DFS_ITEM])); };
  const out = await askGoogle(DFS_ENV, PROMPT, fetchFn);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced');
  assert.equal(calls[0][1].method, 'POST');
  assert.equal(calls[0][1].headers.Authorization, `Basic ${btoa('fake-login:fake-password')}`);
  assert.deepEqual(JSON.parse(calls[0][1].body), [{ keyword: PROMPT, location_code: 2840, language_code: 'en', device: 'desktop', load_async_ai_overview: true }]);
  assert.equal(out.answer, 'Bookkeepers in Anytown\nSample Ledger Co. and Harbour Lane Accounts are often named.\nFirm | From\nSample Ledger Co. | $200');
  assert.deepEqual(out.citations.map(c => c.url), ['https://sampleledger.example/', 'https://www.listings.example/a']);
  assert.equal(out.usage.costMicros, 4200);
  assert.equal(out.model, 'dataforseo');
  assert.equal(out.calls, 1);
  // No overview item: not shown, with the cost of the call.
  const none = await askGoogle(DFS_ENV, PROMPT, async () => json(dfs([{ type: 'organic' }])));
  assert.equal(none.notShown, true);
  assert.equal(none.usage.costMicros, 4200);
  // An overview item with no readable text is a failure with its cost, as with SerpApi.
  await assert.rejects(askGoogle(DFS_ENV, PROMPT, async () => json(dfs([{ type: 'ai_overview' }]))), e => e.message === 'aioverview_overview_unreadable' && e.calls === 1 && e.costMicros === 4200);
  // DataForSEO's own status codes: no balance and bad tasks are not retried, throttling and its server errors are.
  for (const [code, retryable] of [[40200, false], [40501, false], [40202, true], [50000, true]]) {
    await assert.rejects(askGoogle(DFS_ENV, PROMPT, async () => json(dfs([], { status_code: code }))), e => e.message === `aioverview_status_${code}` && e.retryable === retryable);
  }
  await assert.rejects(askGoogle(DFS_ENV, PROMPT, async () => json({ status_code: 40100, tasks: [] })), e => e.message === 'aioverview_status_40100' && e.retryable === false);
  assert.equal(await askGoogle({ ...DFS_ENV, DATAFORSEO_PASSWORD: '' }, PROMPT, async () => json({})), null);
});

test('probe aioverview: one provider call, the overview with its citations, cost 0 on the free plan', async () => {
  const fetchFn = async () => json({ ai_overview: SERP_OVERVIEW });
  const res = await probe(ENV, { engine: 'aioverview', prompt: PROMPT, search: true }, fetchFn);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.engine, 'aioverview');
  assert.equal(out.label, 'Google AI Overviews');
  assert.equal(out.answer, SERP_TEXT);
  assert.equal(out.costMicros, 0);
  assert.equal(out.citations.length, 2);
  const shown = await (await probe(ENV, { engine: 'aioverview', prompt: PROMPT, search: true }, async () => json({}))).json();
  assert.equal(shown.ok, true);
  assert.equal(shown.notShown, true);
});
