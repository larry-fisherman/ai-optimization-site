import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BLIND_SYSTEM, ANTHROPIC_URL } from '../lib/anthropic.js';
import { PRICES, DEFAULT_PRICE, priceFor, estimateCostMicros } from '../lib/engines/pricing.js';
import { ask as askAnthropic } from '../lib/engines/anthropic.js';
import { ask as askOpenai, OPENAI_URL } from '../lib/engines/openai.js';
import { ask as askGemini, geminiUrl } from '../lib/engines/gemini.js';
import { ask as askPerplexity, PERPLEXITY_URL } from '../lib/engines/perplexity.js';
import { ENGINES, ENGINE_IDS, engineById, configured } from '../lib/engines/index.js';
import { ENGINE_TIMEOUT_MS, MAX_ANSWER, pricedModel } from '../lib/engines/http.js';
import { handleAdminProbe } from '../lib/admin.js';
import worker from '../index.js';

// Fake values only: never real keys.
const ENV = {
  ANTHROPIC_API_KEY: 'fake-anthropic-key', ANTHROPIC_RUN_MODEL: 'claude-test-model',
  OPENAI_API_KEY: 'fake-openai-key', OPENAI_MODEL: 'gpt-test-model',
  GEMINI_API_KEY: 'fake-gemini-key', GEMINI_MODEL: 'gemini-test-model',
  PERPLEXITY_API_KEY: 'fake-perplexity-key', PERPLEXITY_MODEL: 'perplexity/test-model',
  ADMIN_API_TOKEN: 'fake-admin-token',
};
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
  assert.deepEqual(ENGINE_IDS, ['anthropic', 'openai', 'perplexity', 'gemini']);
  assert.deepEqual(ENGINES.map(e => [e.id, e.label, e.shortLabel]), [
    ['anthropic', 'Claude', 'Claude'],
    ['openai', 'ChatGPT (via API)', 'ChatGPT'],
    ['perplexity', 'Perplexity', 'Perplexity'],
    ['gemini', 'Gemini', 'Gemini'],
  ]);
  assert.deepEqual(ENGINES.map(e => e.ask), [askAnthropic, askOpenai, askPerplexity, askGemini]);
  assert.equal(engineById('openai').label, 'ChatGPT (via API)');
  for (const id of ['nope', '', null, undefined, 'constructor']) assert.equal(engineById(id), null);
  for (const e of ENGINES) {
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
  }
  for (const e of ENGINES) {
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
  for (const e of ENGINES) {
    for (const patch of [{ [e.keyVar]: '' }, { [e.modelVar]: '' }]) {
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
  assert.deepEqual((await (await probe(ENV, { engine: 'bing', prompt: PROMPT }, never)).json()).allowed, ['anthropic', 'openai', 'perplexity', 'gemini']);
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
