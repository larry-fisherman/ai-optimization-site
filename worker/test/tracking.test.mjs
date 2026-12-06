import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1, migrationFiles } from './_d1.mjs';
import {
  PLAN_LIMITS, limitsFor, enginesFor, canRun, canRead, countPrompts, overLimit, parseLimits, costCapUsd,
  checkDaysFor, isCheckDay,
} from '../lib/plans.js';
import { requireAdmin, handleAdminAccounts, handleAdminAccount, setupAccount } from '../lib/admin.js';
import { countD1 } from './_queue.mjs';
import { cleanupTracking, HELP_RETENTION_DAYS, CRAWLER_KEEP } from '../lib/retention.js';
import worker from '../index.js';
import { parseBrand, parsePrompt, parseCompetitor, parseDomain, cleanText } from '../lib/validate.js';

// The ENGINES_* vars as wrangler.jsonc sets them.
const ENGINE_VARS = {
  ENGINES_STARTER: 'anthropic,openai,gemini',
  ENGINES_GROWTH: 'anthropic,openai,perplexity,gemini',
  ENGINES_PRO: 'anthropic,openai,perplexity,gemini',
};
const NOW = Date.UTC(2026, 10, 15);

// --- Schema (migrations/0003_tracking.sql) ---

test('migrations apply in order and each tracking table takes a row', async () => {
  assert.deepEqual(migrationFiles().slice(0, 3), ['0001_init.sql', '0002_audit_findings.sql', '0003_tracking.sql']);
  const db = createD1();
  const acc = await db.prepare(
    'INSERT INTO accounts (customer_id, email, normalised_email, tier, status, limits_json, setup_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id'
  ).bind(null, 'Owner@Brand.test', 'owner@brand.test', 'starter', 'active', null, null, NOW, NOW).first();
  const brand = await db.prepare(
    'INSERT INTO brands (account_id, name, domain, aliases_json, active, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id'
  ).bind(acc.id, 'Sample Ledger Co.', 'sampleledger.example', '["Sample Ledger"]', true, NOW).first();
  const prompt = await db.prepare(
    'INSERT INTO prompts (account_id, brand_id, kind, text, active, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id'
  ).bind(acc.id, brand.id, 'category', 'Which bookkeepers would you recommend in Anytown?', 1, NOW).first();
  await db.prepare('INSERT INTO competitors (brand_id, name, aliases_json, created_at) VALUES (?, ?, ?, ?)')
    .bind(brand.id, 'Example Books & Tax', '[]', NOW).run();
  const insertCheck = () => db.prepare(
    'INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, model, status, error, answer, named, recognised, latency_ms, cost_micros, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(acc.id, brand.id, prompt.id, 'anthropic', '2026-11-15', 'model-x', 'ok', null, 'An answer.', 1, null, 900, 1200, NOW).run();
  const check = await insertCheck();
  assert.equal(check.meta.changes, 1);
  await db.prepare('INSERT INTO mentions (check_id, brand_id, run_date, name, tracked) VALUES (?, ?, ?, ?, ?)')
    .bind(check.meta.last_row_id, brand.id, '2026-11-15', 'Example Books & Tax', 1).run();
  await db.prepare(
    'INSERT INTO daily_rollups (brand_id, engine, day, category_checks, named, brand_checks, recognised, failed, skipped) VALUES (?, ?, ?, 1, 1, 0, 0, 0, 0)'
  ).bind(brand.id, 'anthropic', '2026-11-15').run();
  await db.prepare('INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (?, ?, ?, 1, 1200)')
    .bind(acc.id, 'anthropic', '2026-11-15').run();

  for (const table of ['accounts', 'brands', 'prompts', 'competitors', 'checks', 'mentions', 'daily_rollups', 'usage_daily']) {
    assert.equal(await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n'), 1, table);
  }
  // The same prompt, engine and day a second time is refused; another engine or day is not.
  await assert.rejects(insertCheck(), /UNIQUE/);
  await db.prepare(
    "INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, created_at) VALUES (?, ?, ?, 'openai', '2026-11-15', 'skipped', ?)"
  ).bind(acc.id, brand.id, prompt.id, NOW).run();
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM checks').first('n'), 2);
  // Primary keys on the two daily tables, and the kind and status checks.
  await assert.rejects(db.prepare("INSERT INTO daily_rollups (brand_id, engine, day) VALUES (?, 'anthropic', '2026-11-15')").bind(brand.id).run(), /UNIQUE|PRIMARY/);
  await assert.rejects(db.prepare("INSERT INTO usage_daily (account_id, engine, day) VALUES (?, 'anthropic', '2026-11-15')").bind(acc.id).run(), /UNIQUE|PRIMARY/);
  await assert.rejects(db.prepare("INSERT INTO prompts (account_id, brand_id, kind, text, created_at) VALUES (?, ?, 'other', 'x', 1)").bind(acc.id, brand.id).run(), /CHECK/);
  const indexes = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'").all()).results.map(r => r.name);
  assert.equal(await db.prepare('SELECT inactive_since FROM accounts').first('inactive_since'), null);
  for (const name of ['idx_checks_brand_date', 'idx_checks_account_date', 'idx_mentions_check', 'idx_mentions_brand_date', 'idx_prompts_brand_active',
    'idx_prompts_account_active', 'idx_competitors_brand', 'idx_brands_account', 'idx_accounts_email']) {
    assert.ok(indexes.includes(name), name);
  }
});

test('the D1 fake: first, all, run and a batch that rolls back as one', async () => {
  const db = createD1();
  assert.equal(await db.prepare('SELECT id FROM accounts WHERE id = ?').bind(1).first(), null);
  const insert = email => db.prepare(
    "INSERT INTO accounts (email, normalised_email, tier, status, created_at, updated_at) VALUES (?, ?, 'starter', 'active', 1, 1)"
  ).bind(email, email);
  const out = await db.batch([insert('a@brand.test'), insert('b@brand.test')]);
  assert.deepEqual(out.map(r => r.meta.changes), [1, 1]);
  await assert.rejects(db.batch([insert('c@brand.test'), db.prepare('INSERT INTO nope (x) VALUES (1)')]));
  const rows = await db.prepare('SELECT email FROM accounts ORDER BY id').all();
  assert.deepEqual(rows.results, [{ email: 'a@brand.test' }, { email: 'b@brand.test' }]);
  assert.throws(() => db.prepare('SELECT ?').bind(undefined), /D1_TYPE_ERROR/);
});

// --- Plan limits (worker/lib/plans.js) ---

test('plan limits and engines per tier, in the var order', () => {
  // Phase 12D: engine counts 4/5/5 (room for Google AI Overviews through extraEngines; the ENGINES_* lists are unchanged).
  assert.deepEqual(PLAN_LIMITS.starter, { prompts: 15, engines: 4, brands: 1, competitors: 10 });
  assert.deepEqual(PLAN_LIMITS.growth, { prompts: 20, engines: 5, brands: 3, competitors: 10 });
  assert.deepEqual(PLAN_LIMITS.pro, { prompts: 45, engines: 5, brands: 10, competitors: 10 });
  assert.deepEqual(enginesFor(ENGINE_VARS, { tier: 'starter' }), ['anthropic', 'openai', 'gemini']);
  assert.deepEqual(enginesFor(ENGINE_VARS, { tier: 'growth' }), ['anthropic', 'openai', 'perplexity', 'gemini']);
  assert.deepEqual(enginesFor(ENGINE_VARS, { tier: 'pro' }), ['anthropic', 'openai', 'perplexity', 'gemini']);
  // The var's order is kept, spaces and repeats are dropped, and the list is cut to the tier's engine count.
  assert.deepEqual(enginesFor({ ENGINES_STARTER: ' gemini , anthropic,anthropic,openai,perplexity,aioverview ' }, { tier: 'starter' }), ['gemini', 'anthropic', 'openai', 'perplexity']);
  // An override that lowers the engine count keeps Claude first.
  assert.deepEqual(enginesFor(ENGINE_VARS, { tier: 'pro', limits_json: '{"engines":2}' }), ['anthropic', 'openai']);
  assert.deepEqual(enginesFor(ENGINE_VARS, { tier: 'growth', limits_json: '{"engines":1}' }), ['anthropic']);
  // Unknown tiers, an unset var and Enterprise without limits get none.
  for (const tier of ['platinum', 'STARTER', '__proto__', '', null, undefined]) assert.deepEqual(enginesFor(ENGINE_VARS, { tier }), [], String(tier));
  assert.deepEqual(enginesFor(ENGINE_VARS, null), []);
  assert.deepEqual(enginesFor({}, { tier: 'starter' }), []);
  assert.deepEqual(enginesFor(ENGINE_VARS, { tier: 'enterprise' }), []);
  const enterprise = { tier: 'enterprise', limits_json: '{"prompts":1000,"engines":4,"brands":25,"competitors":10}' };
  assert.deepEqual(enginesFor(ENGINE_VARS, enterprise), ['anthropic', 'openai', 'perplexity', 'gemini']);
  // Enterprise gets all four in the Pro order whatever limits_json says about engines, or without it saying.
  for (const json of ['{"prompts":1000,"brands":25,"competitors":10}', '{"prompts":1000,"engines":2,"brands":25,"competitors":10}']) {
    assert.deepEqual(enginesFor(ENGINE_VARS, { tier: 'enterprise', limits_json: json }), ['anthropic', 'openai', 'perplexity', 'gemini'], json);
  }
});

test('checkDaysFor (Phase 12A-3): Starter reads CHECK_DAYS_STARTER strictly; empty or invalid means every day, logged once by name only', () => {
  const errors = [];
  const original = console.error;
  console.error = (...a) => errors.push(a);
  try {
    assert.deepEqual(checkDaysFor({ CHECK_DAYS_STARTER: '1,3,5' }, 'starter'), [1, 3, 5]);
    assert.deepEqual(checkDaysFor({ CHECK_DAYS_STARTER: ' 5 , 1 ,3,1' }, 'starter'), [1, 3, 5]);
    assert.deepEqual(checkDaysFor({ CHECK_DAYS_STARTER: '0' }, 'starter'), [0]);
    // Growth, Pro, Enterprise and unknown tiers have no var: every day, nothing logged.
    for (const tier of ['growth', 'pro', 'enterprise', 'platinum', undefined]) assert.equal(checkDaysFor({ CHECK_DAYS_STARTER: '1,3,5' }, tier), null, String(tier));
    // All seven days is every day, and is not a misconfiguration.
    assert.equal(checkDaysFor({ CHECK_DAYS_STARTER: '0,1,2,3,4,5,6' }, 'starter'), null);
    assert.deepEqual(errors, []);
    const bad = ['1,,3', '1,3,5,', '7', 'mon', ' ', '', '1;3', '-1', '1.0'];
    for (const value of bad) {
      for (let i = 0; i < 3; i++) assert.equal(checkDaysFor({ CHECK_DAYS_STARTER: value }, 'starter'), null, JSON.stringify(value));
      assert.equal(isCheckDay({ CHECK_DAYS_STARTER: value }, 'starter', '2026-11-17'), true, 'a Tuesday is a check day when the var is broken');
    }
    assert.equal(checkDaysFor({}, 'starter'), null, 'unset');
    // One log per setting, however often it is read, naming the var and never its value.
    assert.equal(errors.length, bad.length + 1);
    for (const e of errors) assert.deepEqual(e, ['check_days_every_day', 'CHECK_DAYS_STARTER']);
  } finally {
    console.error = original;
  }
  assert.equal(isCheckDay({ CHECK_DAYS_STARTER: '1,3,5' }, 'starter', '2026-11-17'), false);
  assert.equal(isCheckDay({ CHECK_DAYS_STARTER: '1,3,5' }, 'starter', '2026-11-18'), true);
  assert.equal(isCheckDay({ CHECK_DAYS_STARTER: '1,3,5' }, 'growth', '2026-11-17'), true);
});

test('limitsFor honours limits_json and ignores a broken one', () => {
  assert.deepEqual(limitsFor({ tier: 'starter' }), PLAN_LIMITS.starter);
  assert.deepEqual(limitsFor({ tier: 'growth', limits_json: '{"prompts":200}' }), { prompts: 200, engines: 5, brands: 3, competitors: 10 });
  assert.deepEqual(limitsFor({ tier: 'growth', limits_json: 'not json' }), PLAN_LIMITS.growth);
  assert.deepEqual(limitsFor({ tier: 'growth', limits_json: '{"prompts":-1}' }), PLAN_LIMITS.growth);
  assert.equal(limitsFor({ tier: 'enterprise' }), null);
  assert.equal(limitsFor({ tier: 'enterprise', limits_json: '{"prompts":1000}' }), null);
  assert.equal(limitsFor({ tier: 'enterprise', limits_json: '{"prompts":1000,"engines":4,"brands":25}' }), null, 'competitors still required');
  assert.deepEqual(limitsFor({ tier: 'enterprise', limits_json: '{"prompts":1000,"brands":25,"competitors":10}' }),
    { prompts: 1000, engines: 5, brands: 25, competitors: 10 }, 'engines not required');
  assert.deepEqual(limitsFor({ tier: 'enterprise', limits_json: '{"prompts":1000,"engines":1,"brands":25,"competitors":10}' }).engines, 5);
  assert.deepEqual(limitsFor({ tier: 'enterprise', limits_json: '{"prompts":1000,"engines":4,"brands":25,"competitors":10}' }),
    { prompts: 1000, engines: 5, brands: 25, competitors: 10 });
  assert.equal(limitsFor({ tier: 'platinum' }), null);
  assert.equal(limitsFor(null), null);
  assert.deepEqual(parseLimits({ prompts: 60 }), { prompts: 60 });
  for (const bad of [null, [], 'x', { prompts: 0 }, { prompts: 1.5 }, { prompts: '60' }, { extra: 1 }]) assert.equal(parseLimits(bad), null, JSON.stringify(bad));
  // costCapUsd: an account's own monthly spend cap, any number of at least 0. It is not one of the four limits.
  assert.deepEqual(parseLimits({ costCapUsd: 250 }), { costCapUsd: 250 });
  assert.deepEqual(parseLimits({ costCapUsd: 0, prompts: 60 }), { costCapUsd: 0, prompts: 60 });
  assert.deepEqual(parseLimits({ costCapUsd: 12.5 }), { costCapUsd: 12.5 });
  for (const bad of [-1, '250', null, NaN, Infinity]) assert.equal(parseLimits({ costCapUsd: bad }), null, String(bad));
  assert.deepEqual(limitsFor({ tier: 'starter', limits_json: '{"costCapUsd":250}' }), PLAN_LIMITS.starter);
  const caps = { COST_CAP_USD_STARTER: '15', COST_CAP_USD_PRO: '110' };
  assert.equal(costCapUsd(caps, { tier: 'starter' }), 15);
  assert.equal(costCapUsd(caps, { tier: 'starter', limits_json: '{"costCapUsd":250}' }), 250);
  assert.equal(costCapUsd(caps, { tier: 'starter', limits_json: '{"costCapUsd":0}' }), 0);
  assert.equal(costCapUsd(caps, { tier: 'enterprise', limits_json: '{"prompts":500,"engines":4,"brands":20,"competitors":10}' }), 110, 'Enterprise falls back to the Pro cap');
  assert.equal(costCapUsd(caps, { tier: 'enterprise', limits_json: '{"prompts":500,"engines":4,"brands":20,"competitors":10,"costCapUsd":400}' }), 400);
  assert.equal(costCapUsd(caps, { tier: 'growth' }), 0, 'an unset tier cap counts as 0');
  assert.equal(costCapUsd(caps, { tier: 'starter', limits_json: 'not json' }), 15);
});

test('the prompt limit counts prompts across all of the account’s brands', () => {
  const prompts = n => Array.from({ length: n }, (_, i) => ({ kind: 'category', text: `q${i}` }));
  const brands = [{ prompts: prompts(8), competitors: [] }, { prompts: prompts(8), competitors: [] }, { prompts: prompts(4), competitors: [] }];
  assert.equal(countPrompts(brands), 20);
  assert.equal(overLimit(PLAN_LIMITS.growth, brands), null);
  brands[2].prompts.push({ kind: 'brand', text: 'one more' });
  assert.deepEqual(overLimit(PLAN_LIMITS.growth, brands), { limit: 'prompts', allowed: 20, got: 21 });
  assert.deepEqual(overLimit(PLAN_LIMITS.starter, brands), { limit: 'brands', allowed: 1, got: 3 });
  const crowded = [{ prompts: prompts(1), competitors: Array.from({ length: 11 }, (_, i) => ({ name: `c${i}` })) }];
  assert.deepEqual(overLimit(PLAN_LIMITS.starter, crowded), { limit: 'competitors', allowed: 10, got: 11 });
});

test('status gating: checks run for three statuses; ended subscriptions still read; unfinished ones do not', () => {
  for (const s of ['active', 'trialing', 'past_due']) {
    assert.equal(canRun(s), true, s);
    assert.equal(canRead(s), true, s);
  }
  for (const s of ['canceled', 'unpaid', 'paused']) {
    assert.equal(canRun(s), false, s);
    assert.equal(canRead(s), true, s);
  }
  for (const s of ['incomplete', 'incomplete_expired', '', 'ACTIVE', 'deleted', null, undefined]) {
    assert.equal(canRun(s), false, String(s));
    assert.equal(canRead(s), false, String(s));
  }
});

// --- Validation (worker/lib/validate.js) ---

test('parsePrompt: kind, 1 to 200 characters, control and bidirectional characters stripped', () => {
  assert.deepEqual(parsePrompt({ kind: 'category', text: '  Which bookkeepers would you\n recommend?  ' }),
    { ok: true, kind: 'category', text: 'Which bookkeepers would you recommend?' });
  assert.deepEqual(parsePrompt({ kind: 'brand', text: 'What is\u202e Sample\u200b Ledger\u0007 Co.?' }),
    { ok: true, kind: 'brand', text: 'What is Sample Ledger Co.?' });
  assert.equal(cleanText('a\u2066b\ufeffc\x00d'), 'a b c d');
  // Also stripped: the soft hyphen, U+061C, U+2060 to U+2064 and the invisible tag block.
  assert.equal(cleanText('a\u00adb\u061cc\u2060d\u2064e\u{e0001}\u{e0041}\u{e007f}f'), 'a b c d e f');
  // NFC: the same text in decomposed form is the same prompt.
  assert.equal(cleanText('Cafe\u0301 Anytown'), 'Caf\u00e9 Anytown');
  assert.equal(parsePrompt({ kind: 'category', text: 'Best cafe\u0301?' }).text, parsePrompt({ kind: 'category', text: 'Best caf\u00e9?' }).text);
  assert.equal(parsePrompt({ kind: 'category', text: 'x'.repeat(200) }).ok, true);
  assert.deepEqual(parsePrompt({ kind: 'category', text: 'x'.repeat(201) }), { ok: false, reason: 'invalid_prompt_text' });
  for (const text of ['', '   ', '\u200b\u202e', 5, null, undefined]) {
    assert.deepEqual(parsePrompt({ kind: 'category', text }), { ok: false, reason: 'invalid_prompt_text' }, JSON.stringify(text));
  }
  for (const kind of ['other', 'Category', '', undefined]) {
    assert.deepEqual(parsePrompt({ kind, text: 'A question?' }), { ok: false, reason: 'invalid_prompt_kind' }, String(kind));
  }
  for (const bad of [null, 'a question', [], 5]) assert.equal(parsePrompt(bad).ok, false);
});

test('parseCompetitor and parseDomain', () => {
  assert.deepEqual(parseCompetitor({ name: ' Example Books\t& Tax ' }), { ok: true, name: 'Example Books & Tax', aliases: [] });
  assert.deepEqual(parseCompetitor({ name: 'Example Books & Tax', aliases: ['EBT', 'ebt', 'Example Books'] }),
    { ok: true, name: 'Example Books & Tax', aliases: ['EBT', 'Example Books'] });
  assert.deepEqual(parseCompetitor({ name: '' }), { ok: false, reason: 'invalid_competitor_name' });
  assert.deepEqual(parseCompetitor({ name: 'x'.repeat(81) }), { ok: false, reason: 'invalid_competitor_name' });
  assert.deepEqual(parseCompetitor({ name: 'A', aliases: 'B' }), { ok: false, reason: 'invalid_competitor_aliases' });
  // A one- or two-letter alias would match almost any answer: the minimum is 3 characters.
  assert.deepEqual(parseCompetitor({ name: 'Example Books & Tax', aliases: ['E'] }), { ok: false, reason: 'invalid_competitor_aliases' });
  assert.deepEqual(parseCompetitor({ name: 'Example Books & Tax', aliases: ['EB'] }), { ok: false, reason: 'invalid_competitor_aliases' });
  assert.equal(parseCompetitor({ name: 'Example Books & Tax', aliases: ['EBT'] }).ok, true);
  assert.equal(parseBrand({ name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['SL'] }).reason, 'invalid_brand_aliases');
  assert.equal(parseBrand({ name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['SLC'] }).ok, true);
  assert.deepEqual(parseCompetitor({ name: 'A', aliases: Array(11).fill('B') }), { ok: false, reason: 'invalid_competitor_aliases' });
  assert.deepEqual(parseCompetitor('A'), { ok: false, reason: 'invalid_competitor' });

  assert.equal(parseDomain('sampleledger.example'), 'sampleledger.example');
  assert.equal(parseDomain(' HTTPS://www.Brand.co.uk/about?x=1 '), 'brand.co.uk');
  for (const bad of ['', 'brand', 'http://', 'brand .com', '-brand.com', 'brand.c', '10.0.0.1', 'user@brand.com', 'brand.com:8080', null, 5]) {
    assert.equal(parseDomain(bad), null, String(bad));
  }
});

test('parseBrand: name, domain, aliases, prompts and competitors', () => {
  const brand = parseBrand({
    name: 'Sample Ledger Co.', domain: 'www.sampleledger.example', aliases: ['Sample Ledger'],
    prompts: [{ kind: 'category', text: 'Which bookkeepers would you recommend?' }, { kind: 'brand', text: 'What is Sample Ledger Co.?' }],
    competitors: [{ name: 'Example Books & Tax' }],
  });
  assert.deepEqual(brand, {
    ok: true, name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['Sample Ledger'],
    prompts: [{ kind: 'category', text: 'Which bookkeepers would you recommend?' }, { kind: 'brand', text: 'What is Sample Ledger Co.?' }],
    competitors: [{ name: 'Example Books & Tax', aliases: [] }],
  });
  assert.deepEqual(parseBrand({ name: 'A', domain: 'a.example' }), { ok: true, name: 'A', domain: 'a.example', aliases: [], prompts: [], competitors: [] });
  const base = { name: 'A', domain: 'a.example' };
  assert.equal(parseBrand({ ...base, name: ' ' }).reason, 'invalid_brand_name');
  assert.equal(parseBrand({ ...base, domain: 'nope' }).reason, 'invalid_brand_domain');
  assert.equal(parseBrand({ ...base, aliases: [''] }).reason, 'invalid_brand_aliases');
  assert.equal(parseBrand({ ...base, prompts: {} }).reason, 'invalid_prompt');
  assert.equal(parseBrand({ ...base, aliases: ['A'] }).reason, 'invalid_brand_aliases');
  assert.deepEqual(parseBrand({ ...base, prompts: [{ kind: 'category', text: '' }] }), { ok: false, reason: 'invalid_prompt_text', prompt: 0 });
  assert.deepEqual(parseBrand({ ...base, prompts: [{ kind: 'category', text: 'Q?' }, { kind: 'category', text: ' Q? ' }] }), { ok: false, reason: 'duplicate_prompt', prompt: 1 });
  assert.deepEqual(parseBrand({ ...base, competitors: [{ name: 'B' }, { name: 'C' }, { name: '' }] }), { ok: false, reason: 'invalid_competitor_name', competitor: 2 });
  assert.deepEqual(parseBrand({ ...base, competitors: [{ name: 'B' }, { name: 'b' }] }), { ok: false, reason: 'duplicate_competitor', competitor: 1 });
  assert.equal(parseBrand({ ...base, prompts: [{ kind: 'category', text: 'Q?' }, { kind: 'brand', text: 'Q?' }] }).ok, true);
  assert.equal(parseBrand({ ...base, competitors: [{ name: 'B' }, { name: 'b' }] }).reason, 'duplicate_competitor');
  assert.equal(parseBrand({ ...base, competitors: [{}] }).reason, 'invalid_competitor_name');
  for (const bad of [null, 'A', []]) assert.equal(parseBrand(bad).reason, 'invalid_brand');
});

test('parseBrand: optional category and location, 1 to 80 characters after cleaning; "" or null clears; left out keeps', () => {
  const base = { name: 'A', domain: 'a.example' };
  assert.deepEqual(parseBrand({ ...base, category: ' family law​ solicitors ', location: 'Anytown\n' }),
    { ok: true, name: 'A', domain: 'a.example', aliases: [], category: 'family law solicitors', location: 'Anytown', prompts: [], competitors: [] });
  const omitted = parseBrand(base);
  assert.equal('category' in omitted || 'location' in omitted, false, 'left out: no key, so the stored value stays');
  for (const clear of ['', '   ', '​', null]) {
    const b = parseBrand({ ...base, category: clear, location: clear });
    assert.deepEqual([b.ok, b.category, b.location], [true, null, null], JSON.stringify(clear));
  }
  assert.equal(parseBrand({ ...base, category: 'x'.repeat(80) }).category.length, 80);
  for (const bad of ['x'.repeat(81), 7, ['a'], {}, true]) {
    assert.deepEqual(parseBrand({ ...base, category: bad }), { ok: false, reason: 'invalid_brand_category' }, JSON.stringify(bad));
    assert.deepEqual(parseBrand({ ...base, location: bad }), { ok: false, reason: 'invalid_brand_location' }, JSON.stringify(bad));
  }
});

// --- Admin setup (worker/lib/admin.js) ---

// A fake token: never a real one.
const ADMIN_ENV = { ...ENGINE_VARS, ADMIN_API_TOKEN: 'fake-admin-token' };
const adminReq = (path, body, token = 'fake-admin-token') => new Request('https://site.test' + path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const seed = () => ({
  email: 'Owner+setup@Brand.test',
  tier: 'starter',
  brands: [{
    name: 'Sample Ledger Co.',
    domain: 'sampleledger.example',
    aliases: ['Sample Ledger'],
    prompts: [
      { kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?' },
      { kind: 'category', text: 'Who does small business tax returns in Anytown?' },
      { kind: 'category', text: 'Best accountant for a sole trader in Anytown?' },
      { kind: 'category', text: 'Which firms offer payroll services in Anytown?' },
      { kind: 'brand', text: 'What do you know about Sample Ledger Co. (sampleledger.example)?' },
    ],
    competitors: [{ name: 'Example Books & Tax', aliases: ['Example Books'] }, { name: 'Demo Street Bookkeepers' }],
  }],
});
const setup = (env, body, now = NOW) => handleAdminAccounts(adminReq('/api/admin/accounts', body), env, {}, { now });
const count = (db, sql) => db.prepare(sql).first('n');

test('admin: 503 when the token is unset, 401 when it is missing or wrong', async () => {
  const db = createD1();
  for (const path of ['/api/admin/accounts', '/api/admin/account']) {
    const unset = await worker.fetch(adminReq(path, seed()), { ...ENGINE_VARS, DB: db }, {});
    assert.equal(unset.status, 503);
    assert.deepEqual(await unset.json(), { ok: false, error: 'admin_unconfigured' });
    for (const token of [null, '', 'wrong-token', 'fake-admin-token-and-more', 'fake-admin-toke']) {
      const res = await worker.fetch(adminReq(path, seed(), token), { ...ADMIN_ENV, DB: db }, {});
      assert.equal(res.status, 401, String(token));
      assert.deepEqual(await res.json(), { ok: false, error: 'unauthorized' });
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    // Not a bearer scheme, and GET is not allowed.
    const basic = new Request('https://site.test' + path, { method: 'POST', headers: { Authorization: 'fake-admin-token' }, body: '{}' });
    assert.equal((await worker.fetch(basic, { ...ADMIN_ENV, DB: db }, {})).status, 401);
    assert.equal((await worker.fetch(new Request('https://site.test' + path), { ...ADMIN_ENV, DB: db }, {})).status, 405);
  }
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM accounts'), 0);
  assert.equal(requireAdmin(adminReq('/api/admin/account', {}), ADMIN_ENV), null);
  // A secret saved with a trailing newline or space still matches; a blank one is unset.
  assert.equal(requireAdmin(adminReq('/api/admin/account', {}), { ADMIN_API_TOKEN: ' fake-admin-token\n' }), null);
  assert.equal(requireAdmin(adminReq('/api/admin/account', {}), { ADMIN_API_TOKEN: ' \n' }).status, 503);
});

test('admin: setup creates the account through the router without an Origin header', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  const res = await worker.fetch(adminReq('/api/admin/accounts', seed()), env, {});
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.ok, true);
  assert.equal(out.created, true);
  assert.equal(out.account.email, 'Owner+setup@Brand.test');
  assert.equal(out.account.tier, 'starter');
  assert.equal(out.account.status, 'active');
  assert.equal(out.account.customerId, null);
  assert.deepEqual(out.account.limits, { prompts: 15, engines: 4, brands: 1, competitors: 10 });
  assert.equal(out.account.limitsOverride, null);
  assert.deepEqual(out.account.engines, ['anthropic', 'openai', 'gemini']);
  assert.equal(out.account.promptsUsed, 5);
  assert.equal(typeof out.account.setupAt, 'number');
  assert.equal(out.account.inactiveSince, null);
  assert.equal(out.brands.length, 1);
  const brand = out.brands[0];
  assert.equal(brand.name, 'Sample Ledger Co.');
  assert.equal(brand.domain, 'sampleledger.example');
  assert.deepEqual(brand.aliases, ['Sample Ledger']);
  assert.deepEqual(brand.prompts.map(p => p.kind), ['category', 'category', 'category', 'category', 'brand']);
  assert.deepEqual(brand.competitors.map(c => [c.name, c.aliases]), [['Example Books & Tax', ['Example Books']], ['Demo Street Bookkeepers', []]]);
  // The account key is the exact address, lowercased and trimmed only: the "+tag" stays.
  assert.equal(await db.prepare('SELECT normalised_email FROM accounts').first('normalised_email'), 'owner+setup@brand.test');

  // show: the same setup, found by the address in any letter case; 404 for another address, the tag-less one included.
  const shown = await worker.fetch(adminReq('/api/admin/account', { email: ' OWNER+SETUP@brand.TEST ' }), env, {});
  assert.equal(shown.status, 200);
  const { created, ...setupOnly } = out;
  assert.deepEqual(await shown.json(), setupOnly);
  for (const selector of [{ accountId: out.account.id }]) {
    assert.deepEqual(await (await handleAdminAccount(adminReq('/api/admin/account', selector), env, {})).json(), setupOnly);
  }
  assert.equal((await handleAdminAccount(adminReq('/api/admin/account', { email: 'owner@brand.test' }), env, {})).status, 404);
  const missing = await handleAdminAccount(adminReq('/api/admin/account', { email: 'nobody@brand.test' }), env, {});
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { ok: false, error: 'account_not_found' });
  assert.equal((await handleAdminAccount(adminReq('/api/admin/account', { email: 'nope' }), env, {})).status, 400);
});

test('admin: an update keeps ids, deactivates removed prompts and replaces competitors', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  const first = await (await setup(env, seed())).json();
  const firstIds = first.brands[0].prompts.map(p => p.id);

  const body = seed();
  body.tier = 'growth';
  body.status = 'past_due';
  body.brands[0].name = 'Sample Ledger Company';
  body.brands[0].prompts.splice(1, 2); // drop two category prompts
  body.brands[0].prompts.push({ kind: 'category', text: 'Which bookkeeper is best for a new cafe in Anytown?' });
  body.brands[0].competitors = [{ name: 'Fictional Accounting Group' }];
  body.brands.push({ name: 'Second Brand', domain: 'second.example', prompts: [{ kind: 'brand', text: 'What is Second Brand?' }] });
  const res = await setup(env, body, NOW + 5000);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.created, false);
  assert.equal(out.account.id, first.account.id);
  assert.equal(out.account.tier, 'growth');
  assert.equal(out.account.status, 'past_due');
  assert.equal(out.account.setupAt, NOW + 5000);
  assert.deepEqual(out.account.engines, ['anthropic', 'openai', 'perplexity', 'gemini']);
  assert.equal(out.account.promptsUsed, 5);
  assert.equal(out.brands.length, 2);
  assert.equal(out.brands[0].id, first.brands[0].id);
  assert.equal(out.brands[0].name, 'Sample Ledger Company');
  // The three prompts that stayed keep their ids; the new one gets a new id.
  const ids = out.brands[0].prompts.map(p => p.id);
  assert.deepEqual(ids.slice(0, 3), [firstIds[0], firstIds[3], firstIds[4]]);
  assert.ok(!firstIds.includes(ids[3]));
  assert.deepEqual(out.brands[0].competitors.map(c => c.name), ['Fictional Accounting Group']);
  assert.equal(out.brands[1].prompts.length, 1);
  // Removed prompts are deactivated, not deleted; competitors are replaced.
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM accounts'), 1);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM prompts'), 7);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM prompts WHERE active = 0'), 2);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM competitors'), 1);

  // Dropping a brand deactivates it and its prompts; listing it again brings the same rows back.
  const oneBrand = seed();
  oneBrand.tier = 'growth';
  const third = await (await setup(env, oneBrand)).json();
  assert.equal(third.brands.length, 1);
  assert.equal(third.account.status, 'past_due'); // status is kept when the JSON does not give one
  assert.deepEqual(third.brands[0].prompts.map(p => p.id), firstIds);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM brands'), 2);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM brands WHERE active = 0'), 1);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM prompts WHERE active = 1'), 5);
  const fourth = await (await setup(env, body)).json();
  assert.deepEqual(fourth.brands.map(b => b.id), out.brands.map(b => b.id));
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM prompts'), 7);
});

test('admin: a setup over the plan limit is refused with the limit named and nothing written', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  const prompts = (n, tag) => Array.from({ length: n }, (_, i) => ({ kind: 'category', text: `Question ${tag} ${i}?` }));

  const tooMany = seed();
  tooMany.brands[0].prompts = prompts(16, 'a');
  let res = await setup(env, tooMany);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { ok: false, error: 'over_limit', limit: 'prompts', allowed: 15, got: 16, tier: 'starter' });

  const twoBrands = seed();
  twoBrands.brands.push({ name: 'Second Brand', domain: 'second.example' });
  res = await setup(env, twoBrands);
  assert.deepEqual(await res.json(), { ok: false, error: 'over_limit', limit: 'brands', allowed: 1, got: 2, tier: 'starter' });

  const crowded = seed();
  crowded.brands[0].competitors = Array.from({ length: 11 }, (_, i) => ({ name: `Fictional Firm ${i}` }));
  res = await setup(env, crowded);
  assert.deepEqual(await res.json(), { ok: false, error: 'over_limit', limit: 'competitors', allowed: 10, got: 11, tier: 'starter' });

  // Growth: 20 prompts in total across its brands, not per brand.
  const growth = { email: 'owner@brand.test', tier: 'growth', brands: [
    { name: 'One', domain: 'one.example', prompts: prompts(8, 'one') },
    { name: 'Two', domain: 'two.example', prompts: prompts(8, 'two') },
    { name: 'Three', domain: 'three.example', prompts: prompts(5, 'three') },
  ] };
  res = await setup(env, growth);
  assert.deepEqual(await res.json(), { ok: false, error: 'over_limit', limit: 'prompts', allowed: 20, got: 21, tier: 'growth' });
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM accounts'), 0);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM prompts'), 0);
  growth.brands[2].prompts.pop();
  res = await setup(env, growth);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).account.promptsUsed, 20);

  // A limits override raises the ceiling; Enterprise needs all four limits.
  growth.brands[2].prompts = prompts(20, 'three');
  growth.limits = { prompts: 150 };
  res = await setup(env, growth);
  assert.equal(res.status, 200);
  const raised = await res.json();
  assert.deepEqual(raised.account.limits, { prompts: 150, engines: 5, brands: 3, competitors: 10 });
  assert.deepEqual(raised.account.limitsOverride, { prompts: 150 });
  const enterprise = { email: 'big@brand.test', tier: 'enterprise', brands: [] };
  res = await setup(env, enterprise);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { ok: false, error: 'limits_required', tier: 'enterprise' });
  enterprise.limits = { prompts: 1000, brands: 25 };
  res = await setup(env, enterprise);
  assert.deepEqual([res.status, (await res.json()).error], [400, 'limits_required'], 'competitors still required');
  // No `engines` needed: Enterprise asks all four.
  enterprise.limits = { prompts: 1000, brands: 25, competitors: 10 };
  res = await setup(env, enterprise);
  assert.equal(res.status, 200);
  const big = await res.json();
  assert.deepEqual(big.account.limits, { prompts: 1000, engines: 5, brands: 25, competitors: 10 });
  assert.deepEqual(big.account.engines, ['anthropic', 'openai', 'perplexity', 'gemini']);
});

test('admin: bad input is refused before anything is written', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  const cases = [
    ['not json', 'invalid_json'],
    [[], 'invalid_json'],
    [{ ...seed(), email: 'nope' }, 'invalid_email'],
    [{ ...seed(), tier: 'platinum' }, 'invalid_tier'],
    [{ ...seed(), status: 'deleted' }, 'invalid_status'],
    [{ ...seed(), limits: { prompts: 0 } }, 'invalid_limits'],
    [{ ...seed(), brands: 'x' }, 'invalid_brands'],
    [{ ...seed(), brands: [{ name: 'A', domain: 'nope' }] }, 'invalid_brand_domain'],
    [{ ...seed(), brands: [{ name: 'A', domain: 'a.example', prompts: [{ kind: 'category', text: 'x'.repeat(201) }] }] }, 'invalid_prompt_text'],
    [{ ...seed(), tier: undefined }, 'invalid_tier'],
    [{ ...seed(), accountId: 1, customerId: 'cus_fake' }, 'invalid_selector'],
    [{ ...seed(), accountId: 0 }, 'invalid_account_id'],
    [{ ...seed(), customerId: ' ' }, 'invalid_customer_id'],
    [{ ...seed(), tier: 'growth', brands: [{ name: 'A', domain: 'a.example' }, { name: 'B', domain: 'www.a.example' }] }, 'duplicate_brand'],
  ];
  for (const [body, error] of cases) {
    const res = await setup(env, body);
    assert.equal(res.status, 400, error);
    assert.equal((await res.json()).error, error);
  }
  // Errors inside a brand say which brand and which prompt or competitor.
  const deep = seed();
  deep.tier = 'growth';
  deep.brands.push({ name: 'B', domain: 'b.example', prompts: [{ kind: 'category', text: 'Fine?' }, { kind: 'nope', text: 'Q?' }] });
  assert.deepEqual(await (await setup(env, deep)).json(), { ok: false, error: 'invalid_prompt_kind', brand: 1, prompt: 1 });
  deep.brands[1] = { name: 'B', domain: 'b.example', competitors: [{ name: 'Fictional Firm' }, { name: 'Fictional Firm', aliases: ['x'] }] };
  assert.deepEqual(await (await setup(env, deep)).json(), { ok: false, error: 'invalid_competitor_aliases', brand: 1, competitor: 1 });

  // Too large: by the body's real length, and by a declared Content-Length before the body is read.
  const big = await setup(env, JSON.stringify({ ...seed(), pad: 'x'.repeat(300000) }));
  assert.equal(big.status, 413);
  for (const handler of [handleAdminAccounts, handleAdminAccount]) {
    let bodyRead = false;
    const declared = {
      headers: new Headers({ Authorization: 'Bearer fake-admin-token', 'Content-Length': String(256 * 1024 + 1) }),
      text: async () => { bodyRead = true; return '{}'; },
    };
    const res = await handler(declared, env, {});
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { ok: false, error: 'too_large' });
    assert.equal(bodyRead, false);
  }
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM accounts'), 0);
});

// A Stripe-linked account, as Phase 5 will create it (fake customer ids).
const insertAccount = (db, { email, customerId = null, tier = 'starter', status = 'active' }) => db.prepare(
  'INSERT INTO accounts (customer_id, email, normalised_email, tier, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id'
).bind(customerId, email, email.toLowerCase(), tier, status, NOW, NOW).first('id');

test('admin: "+tag" addresses are separate accounts', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  const a = await (await setup(env, { ...seed(), email: 'me+clienta@agency.test' })).json();
  const b = await (await setup(env, { ...seed(), email: 'me+clientb@agency.test', brands: [{ name: 'Client B', domain: 'clientb.example' }] })).json();
  assert.equal(a.created, true);
  assert.equal(b.created, true);
  assert.notEqual(a.account.id, b.account.id);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM accounts'), 2);
  // Client B's setup left client A's alone, and Gmail dots are not folded either.
  const again = await (await handleAdminAccount(adminReq('/api/admin/account', { email: 'me+clienta@agency.test' }), env, {})).json();
  assert.deepEqual(again.brands, a.brands);
  assert.equal(again.account.email, 'me+clienta@agency.test');
  assert.equal((await (await setup(env, { ...seed(), email: 'first.last@gmail.com' })).json()).created, true);
  assert.equal((await (await setup(env, { ...seed(), email: 'firstlast@gmail.com' })).json()).created, true);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM accounts'), 4);
});

test('admin: two accounts on one address answer 409 until one is addressed by id or customer id', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  const oldId = await insertAccount(db, { email: 'owner@brand.test', customerId: 'cus_fake_old', status: 'canceled' });
  const newId = await insertAccount(db, { email: 'Owner@Brand.test', customerId: 'cus_fake_new', tier: 'growth' });
  const ambiguous = {
    ok: false, error: 'ambiguous_account',
    accounts: [
      { id: oldId, customerId: 'cus_fake_old', tier: 'starter', status: 'canceled' },
      { id: newId, customerId: 'cus_fake_new', tier: 'growth', status: 'active' },
    ],
  };
  const body = { ...seed(), email: 'owner@brand.test', tier: undefined };
  let res = await setup(env, body);
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), ambiguous);
  res = await handleAdminAccount(adminReq('/api/admin/account', { email: 'owner@brand.test' }), env, {});
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), ambiguous);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM brands'), 0);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM accounts WHERE setup_at IS NOT NULL'), 0);

  // By customer id: the paying account is set up, the cancelled one is untouched.
  res = await setup(env, { ...body, customerId: 'cus_fake_new' }, NOW + 1000);
  assert.equal(res.status, 200);
  let out = await res.json();
  assert.equal(out.created, false);
  assert.equal(out.account.id, newId);
  assert.equal(out.account.tier, 'growth'); // kept: the JSON gave none
  assert.equal(out.account.email, 'Owner@Brand.test');
  assert.equal(out.brands.length, 1);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM brands WHERE account_id = ' + oldId), 0);
  // By account id, with or without the address; show takes the same selectors.
  res = await setup(env, { accountId: newId, brands: body.brands });
  assert.equal(res.status, 200);
  out = await res.json();
  assert.equal(out.account.id, newId);
  const { created, ...setupOnly } = out;
  assert.deepEqual(await (await handleAdminAccount(adminReq('/api/admin/account', { accountId: newId }), env, {})).json(), setupOnly);
  assert.deepEqual(await (await handleAdminAccount(adminReq('/api/admin/account', { customerId: 'cus_fake_new' }), env, {})).json(), setupOnly);
  const old = await (await handleAdminAccount(adminReq('/api/admin/account', { accountId: oldId }), env, {})).json();
  assert.equal(old.account.customerId, 'cus_fake_old');
  assert.deepEqual(old.brands, []);

  // A selector never creates an account or moves one to another address.
  for (const selector of [{ accountId: 999 }, { customerId: 'cus_fake_none' }]) {
    res = await setup(env, { ...body, ...selector });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { ok: false, error: 'account_not_found' });
    assert.equal((await handleAdminAccount(adminReq('/api/admin/account', selector), env, {})).status, 404);
  }
  res = await setup(env, { ...body, accountId: newId, email: 'someone.else@brand.test' });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { ok: false, error: 'email_mismatch' });
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM accounts'), 2);
});

test('admin: a failed write changes nothing and answers JSON 500', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  const first = await (await setup(env, seed())).json();
  const snapshot = async () => {
    const out = {};
    for (const table of ['accounts', 'brands', 'prompts', 'competitors']) out[table] = (await db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()).results;
    return out;
  };
  const before = await snapshot();
  // The real batch with one statement that cannot run added at the end: every earlier write must roll back.
  let failed = 0;
  const failing = {
    prepare: sql => db.prepare(sql),
    batch: statements => {
      if (!statements.some(s => /^(?:INSERT|UPDATE|DELETE)/.test(s.sql))) return db.batch(statements);
      failed += 1;
      return db.batch([...statements, db.prepare('INSERT INTO no_such_table (x) VALUES (1)')]);
    },
  };
  const body = seed();
  body.tier = 'growth';
  body.status = 'canceled';
  body.brands[0].name = 'Renamed';
  body.brands[0].prompts.pop();
  body.brands[0].competitors = [];
  body.brands.push({ name: 'Second Brand', domain: 'second.example', prompts: [{ kind: 'brand', text: 'What is Second Brand?' }] });
  let res = await setup({ ...ADMIN_ENV, DB: failing }, body, NOW + 9000);
  assert.equal(res.status, 500);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await res.json(), { ok: false, error: 'setup_failed' });
  assert.equal(failed, 1);
  assert.deepEqual(await snapshot(), before);
  // A new account: no row at all is left behind.
  res = await setup({ ...ADMIN_ENV, DB: failing }, { ...seed(), email: 'new@brand.test' });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { ok: false, error: 'setup_failed' });
  assert.deepEqual(await snapshot(), before);
  // A database without the tables (migration not applied) is JSON too, on both endpoints.
  const empty = { ...ADMIN_ENV, DB: createD1({ migrate: false }) };
  res = await setup(empty, seed());
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { ok: false, error: 'setup_failed' });
  res = await handleAdminAccount(adminReq('/api/admin/account', { email: 'owner@brand.test' }), empty, {});
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { ok: false, error: 'lookup_failed' });
  // The same setup through the real database succeeds in one go.
  const done = await (await setup(env, body, NOW + 9000)).json();
  assert.equal(done.account.id, first.account.id);
  assert.equal(done.brands.length, 2);
});

test('admin: every setup write goes in one batch, a new account with new brands included', async () => {
  const db = createD1();
  const batches = [];
  const counting = { prepare: sql => db.prepare(sql), batch: s => { batches.push(s.map(x => x.sql)); return db.batch(s); } };
  const body = { ...seed(), tier: 'growth' };
  body.brands.push({ name: 'Second Brand', domain: 'second.example', prompts: [{ kind: 'brand', text: 'What is Second Brand?' }], competitors: [{ name: 'Fictional Firm' }] });
  const out = await (await setup({ ...ADMIN_ENV, DB: counting }, body)).json();
  const writing = batches.filter(b => b.some(sql => /^(?:INSERT|UPDATE|DELETE)/.test(sql)));
  assert.equal(writing.length, 1);
  assert.equal(out.created, true);
  assert.deepEqual(out.brands.map(b => [b.domain, b.prompts.length, b.competitors.length]), [['sampleledger.example', 5, 2], ['second.example', 1, 1]]);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM prompts p JOIN brands b ON b.id = p.brand_id WHERE b.account_id != p.account_id'), 0);
});

test('admin: an empty brand list needs confirmEmpty once the account has brands', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  // Nothing to lose yet: allowed.
  assert.equal((await setup(env, { ...seed(), brands: [] })).status, 200);
  await setup(env, seed());
  let res = await setup(env, { ...seed(), brands: [] });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { ok: false, error: 'empty_brands' });
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM prompts WHERE active = 1'), 5);
  res = await setup(env, { ...seed(), brands: [], confirmEmpty: 'yes' });
  assert.equal(res.status, 400);
  res = await setup(env, { ...seed(), brands: [], confirmEmpty: true });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).brands, []);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM brands WHERE active = 1'), 0);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM prompts WHERE active = 1'), 0);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM prompts'), 5);
});

test('admin: tier is needed only to create, and a Stripe-linked tier changes only with overrideTier', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  const { tier, ...noTier } = seed();
  let res = await setup(env, noTier);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_tier');
  await setup(env, seed());
  // Existing, not linked to Stripe: omitted keeps the tier, a given one is written.
  assert.equal((await (await setup(env, noTier)).json()).account.tier, 'starter');
  assert.equal((await (await setup(env, { ...noTier, tier: 'growth' })).json()).account.tier, 'growth');

  const id = await insertAccount(db, { email: 'paid@brand.test', customerId: 'cus_fake_paid', tier: 'growth' });
  const paid = { ...noTier, email: 'paid@brand.test' };
  assert.equal((await (await setup(env, paid)).json()).account.tier, 'growth');
  assert.equal((await (await setup(env, { ...paid, tier: 'growth' })).json()).account.tier, 'growth');
  res = await setup(env, { ...paid, tier: 'starter' });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { ok: false, error: 'tier_mismatch', stored: 'growth', given: 'starter' });
  assert.equal(await db.prepare('SELECT tier FROM accounts WHERE id = ?').bind(id).first('tier'), 'growth');
  res = await setup(env, { ...paid, tier: 'pro', overrideTier: true });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).account.tier, 'pro');
  // The limits that apply are the stored tier's when none is given.
  const many = { ...noTier, brands: [{ name: 'A', domain: 'a.example', prompts: Array.from({ length: 16 }, (_, i) => ({ kind: 'category', text: `Q ${i}?` })) }] };
  assert.equal((await setup(env, { ...many, email: 'paid@brand.test' })).status, 200);
  await setup(env, { ...seed(), email: 'small@brand.test' });
  assert.deepEqual(await (await setup(env, { ...many, email: 'small@brand.test' })).json(),
    { ok: false, error: 'over_limit', limit: 'prompts', allowed: 15, got: 16, tier: 'starter' });
});

test('admin: inactive_since is set when the status stops being runnable, kept, and cleared when it runs again', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  const at = async (body, now) => (await (await setup(env, body, now)).json()).account.inactiveSince;
  assert.equal(await at(seed(), NOW), null);
  assert.equal(await at({ ...seed(), status: 'past_due' }, NOW + 1), null);
  assert.equal(await at({ ...seed(), status: 'canceled' }, NOW + 2), NOW + 2);
  assert.equal(await at(seed(), NOW + 3), NOW + 2); // status kept, clock not restarted by a later setup
  assert.equal(await at({ ...seed(), status: 'unpaid' }, NOW + 4), NOW + 2); // still not runnable: same clock
  assert.equal(await at({ ...seed(), status: 'trialing' }, NOW + 5), null);
  assert.equal(await at({ ...seed(), status: 'paused' }, NOW + 6), NOW + 6);
  assert.equal(await db.prepare('SELECT inactive_since FROM accounts').first('inactive_since'), NOW + 6);
  // A new account created in a non-runnable status starts its clock at once.
  assert.equal(await at({ ...seed(), email: 'late@brand.test', status: 'incomplete' }, NOW + 7), NOW + 7);
});

// --- setupAccount's options (Phase 11A-1: the customer's own setup) ---

const accountRow = (db, id = 1) => db.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first();
const answer = async res => ({ status: res.status, body: await res.json() });

test('setupAccount: setupBy is stamped into accounts.setup_by, token by default', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  assert.equal((await setup(env, seed())).status, 200);
  assert.equal((await accountRow(db)).setup_by, 'token');
  for (const by of ['owner', 'customer', 'token']) {
    const res = await answer(await setupAccount(env, { accountId: 1, brands: seed().brands }, NOW + 1, { setupBy: by }));
    assert.deepEqual([res.status, (await accountRow(db)).setup_by], [200, by]);
  }
  // A new account made by the token API is stamped too.
  const made = await answer(await setupAccount(env, { ...seed(), email: 'new@brand.test' }, NOW));
  assert.deepEqual([made.status, made.body.created, (await accountRow(db, made.body.account.id)).setup_by], [200, true, 'token']);
  await assert.rejects(setupAccount(env, { accountId: 1, brands: [] }, NOW, { setupBy: 'admin' }), /setup_by_invalid/);
});

test('setupAccount: opts.account skips the lookup (3 D1 calls) and refuses a selector or address in the body', async () => {
  const db = createD1();
  await setup({ ...ADMIN_ENV, DB: db }, seed());
  await setup({ ...ADMIN_ENV, DB: db }, { ...seed(), email: 'other@brand.test' });
  const account = await accountRow(db, 1);
  const counted = countD1(db);
  const body = seed();
  body.brands[0].prompts.pop();
  const res = await answer(await setupAccount({ ...ADMIN_ENV, DB: counted }, { brands: body.brands }, NOW + 5, { account, setupBy: 'customer' }));
  assert.equal(counted.counter.calls, 3, 'the existing rows, the write batch and the read back');
  assert.deepEqual([res.status, res.body.account.id, res.body.account.promptsUsed, res.body.account.setupAt, res.body.created], [200, 1, 4, NOW + 5, false]);
  // Account 2 is untouched.
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM prompts WHERE account_id = 2 AND active = 1'), 5);
  for (const extra of [{ accountId: 2 }, { accountId: 1 }, { customerId: 'cus_x' }, { email: 'other@brand.test' }, { email: account.email }]) {
    const r = await answer(await setupAccount({ ...ADMIN_ENV, DB: db }, { ...extra, brands: body.brands }, NOW + 6, { account }));
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_field'], JSON.stringify(extra));
  }
  assert.equal((await accountRow(db, 1)).setup_at, NOW + 5, 'nothing of the refused bodies was applied');
  assert.equal((await accountRow(db, 2)).setup_at, NOW);
});

test('setupAccount: lockBrands refuses a removed brand, a changed website or a rename with brand_locked; new other names, a new brand and re-added questions keep ids', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  const first = await (await setup(env, { ...seed(), tier: 'growth' })).json();
  const brandId = first.brands[0].id;
  const promptIds = first.brands[0].prompts.map(p => p.id);
  const save = async (brands, now = NOW + 10) => answer(await setupAccount(env, { brands }, now, { account: await accountRow(db), lockBrands: true, setupBy: 'customer' }));

  // Removing the brand, or changing its website (a different domain is a different brand), is refused.
  for (const brands of [[], [{ ...seed().brands[0], domain: 'newsite.example' }], [{ name: 'Other', domain: 'other.example', prompts: [{ kind: 'brand', text: 'Q?' }] }]]) {
    const r = await save(brands);
    assert.deepEqual([r.status, r.body], [400, { ok: false, error: 'brand_locked', domain: 'sampleledger.example', field: 'domain' }], JSON.stringify(brands).slice(0, 60));
  }
  // Renaming it is refused too (owner decision, 2026-11-21); case and surrounding spaces do not count as a rename.
  let r = await save([{ ...seed().brands[0], name: 'Sample Ledger Company' }]);
  assert.deepEqual([r.status, r.body], [400, { ok: false, error: 'brand_locked', domain: 'sampleledger.example', field: 'name' }]);
  assert.equal((await accountRow(db)).setup_at, NOW, 'nothing written');
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM brands'), 1);

  // New other names keep the brand's id; a second brand within the limit is fine; a removed question is switched off.
  const renamed = seed().brands[0];
  renamed.name = ' SAMPLE LEDGER CO. ';
  renamed.aliases = ['SLC Books'];
  const removed = renamed.prompts.splice(1, 1)[0];
  r = await save([renamed, { name: 'Second Brand', domain: 'second.example', prompts: [{ kind: 'brand', text: 'What is Second Brand?' }] }]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.brands.map(b => [b.id === brandId, b.aliases]), [[true, ['SLC Books']], [false, []]]);
  assert.equal(await db.prepare('SELECT active FROM prompts WHERE id = ?').bind(promptIds[1]).first('active'), 0);
  // Re-adding the removed question brings back its id and history.
  renamed.prompts.splice(1, 0, removed);
  r = await save([renamed, { name: 'Second Brand', domain: 'second.example', prompts: [{ kind: 'brand', text: 'What is Second Brand?' }] }], NOW + 20);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.brands[0].prompts.map(p => p.id), promptIds);
  // Now both brands are locked.
  r = await save([renamed]);
  assert.deepEqual([r.status, r.body.error, r.body.domain, r.body.field], [400, 'brand_locked', 'second.example', 'domain']);
  // Without the option (token API and owner area), a brand can still be removed.
  assert.equal((await setup(env, { ...seed(), tier: 'growth' })).status, 200);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM brands WHERE active = 1'), 1);
});

test('setupAccount: a brand’s category and location are written, kept when left out, and cleared by "" or null', async () => {
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db };
  const stored = () => db.prepare('SELECT category, location FROM brands WHERE id = 1').first();
  const body = seed();
  body.brands[0].category = 'bookkeepers';
  body.brands[0].location = 'Anytown';
  const made = await (await setup(env, body)).json();
  assert.deepEqual([made.brands[0].category, made.brands[0].location], ['bookkeepers', 'Anytown']);
  assert.deepEqual(await stored(), { category: 'bookkeepers', location: 'Anytown' });
  // Left out: kept.
  assert.equal((await setup(env, seed())).status, 200);
  assert.deepEqual(await stored(), { category: 'bookkeepers', location: 'Anytown' });
  // Changed, then cleared.
  body.brands[0].category = 'small business accountants';
  body.brands[0].location = null;
  await setup(env, body);
  assert.deepEqual(await stored(), { category: 'small business accountants', location: null });
  body.brands[0].category = '';
  delete body.brands[0].location;
  const out = await (await setup(env, body)).json();
  assert.deepEqual(await stored(), { category: null, location: null });
  assert.deepEqual([out.brands[0].category, out.brands[0].location], [null, null]);
  // Bad values are refused with the brand named.
  body.brands[0].location = 'x'.repeat(81);
  assert.deepEqual(await (await setup(env, body)).json(), { ok: false, error: 'invalid_brand_location', brand: 0 });
});

// --- Retention of help requests (Phase 11A-1) ---

test('retention: help requests resolved over 90 days ago go in the daily counts’ batch (no extra D1 call); open ones stay; the account purge takes the rest first', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db, RAW_RETENTION_DAYS: '90', ROLLUP_RETENTION_DAYS: '730', CANCELLED_RETENTION_DAYS: '30' };
  await setup(env, seed()); // account 1, active
  await setup(env, { ...seed(), email: 'gone@brand.test', status: 'canceled' }, NOW - 40 * DAY); // account 2, inactive 40 days
  const help = (account, resolvedAt, created = NOW - 200 * DAY) => db.prepare(
    "INSERT INTO help_requests (account_id, topic, message, created_at, resolved_at, resolved_by) VALUES (?, 'other', 'A note', ?, ?, ?) RETURNING id",
  ).bind(account, created, resolvedAt, resolvedAt === null ? null : 1).first('id');
  const old = await help(1, NOW - (HELP_RETENTION_DAYS + 1) * DAY);
  const recent = await help(1, NOW - (HELP_RETENTION_DAYS - 1) * DAY);
  const open = await help(1, null);
  await help(2, null);
  await help(2, NOW - DAY);
  assert.equal(HELP_RETENTION_DAYS, 90);

  const counted = countD1(db);
  const out = await cleanupTracking({ ...env, DB: counted }, NOW);
  assert.equal(out.accounts, 1, 'the cancelled account is purged');
  assert.equal(counted.counter.calls, out.rounds, 'one D1 call per round, as before: the help delete adds none');
  assert.deepEqual((await db.prepare('SELECT id, account_id FROM help_requests ORDER BY id').all()).results, [{ id: recent, account_id: 1 }, { id: open, account_id: 1 }]);
  assert.ok(!(await db.prepare('SELECT id FROM help_requests WHERE id = ?').bind(old).first()));
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM accounts'), 1);

  // With ROLLUP_RETENTION_DAYS off, the help delete rides in the expired sign-in rows' own batch.
  await db.prepare('UPDATE help_requests SET resolved_at = ? WHERE id = ?').bind(NOW - 100 * DAY, recent).run();
  const off = await cleanupTracking({ ...env, ROLLUP_RETENTION_DAYS: '', RAW_RETENTION_DAYS: '', CANCELLED_RETENTION_DAYS: '' }, NOW);
  assert.equal(off.rounds, 1);
  assert.deepEqual((await db.prepare('SELECT id FROM help_requests').all()).results, [{ id: open }]);
});

// --- migrations/0012_runs.sql (Phase 12B) ---

test('0012: applies on 0011-era data; the answer counters equal the search counters, plain-only days have 0 answers; old rows keep NULL', async () => {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
  assert.equal(migrationFiles().indexOf('0012_runs.sql'), 11, 'applied after 0011_self_serve.sql');
  const db = createD1({ migrate: false });
  for (const name of migrationFiles().filter(n => n < '0012')) db.sqlite.exec(readFileSync(join(dir, name), 'utf8'));
  db.sqlite.exec(`INSERT INTO accounts (id, email, normalised_email, tier, status, created_at, updated_at) VALUES (1, 'a@brand.test', 'a@brand.test', 'starter', 'active', 1, 1)`);
  db.sqlite.exec(`INSERT INTO brands (id, account_id, name, domain, created_at) VALUES (1, 1, 'A Co.', 'a.example', 1)`);
  db.sqlite.exec(`INSERT INTO prompts (id, account_id, brand_id, kind, text, created_at) VALUES (1, 1, 1, 'category', 'Which firms?', 1)`);
  db.sqlite.exec(`INSERT INTO checks (id, account_id, brand_id, prompt_id, engine, run_date, status, answer, named, mode, citations_json, cited, created_at)
    VALUES (1, 1, 1, 1, 'anthropic', '2026-11-10', 'ok', 'An answer.', 1, 'plain', NULL, NULL, 1),
           (2, 1, 1, 1, 'anthropic', '2026-11-16', 'ok', 'An answer.', 1, 'search', '[]', 1, 2)`);
  db.sqlite.exec(`INSERT INTO mentions (id, check_id, brand_id, run_date, name, tracked) VALUES (1, 2, 1, '2026-11-16', 'Other Co', 0)`);
  // A plain-only day (both modes counted in the plain counters, none in search_*), a search day, and a mixed day.
  db.sqlite.exec(`INSERT INTO daily_rollups (brand_id, engine, day, category_checks, named, brand_checks, recognised, failed, skipped,
      search_category_checks, search_named, search_brand_checks, search_recognised, cited, search_failed, search_skipped) VALUES
    (1, 'anthropic', '2026-11-10', 4, 3, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0),
    (1, 'anthropic', '2026-11-16', 4, 2, 1, 1, 0, 1, 4, 2, 1, 1, 3, 0, 1),
    (1, 'openai', '2026-11-16', 6, 4, 2, 2, 0, 0, 3, 1, 1, 0, 2, 0, 0)`);
  db.sqlite.exec(`INSERT INTO audit_requests (id, email, normalised_email, url, created_at, status) VALUES (1, 'x@y.test', 'x@y.test', 'https://a.example/', 1, 'sent')`);
  const before = {
    checks: await db.prepare('SELECT * FROM checks ORDER BY id').all(),
    mentions: await db.prepare('SELECT * FROM mentions ORDER BY id').all(),
    audit: await db.prepare('SELECT * FROM audit_requests ORDER BY id').all(),
    rollups: await db.prepare('SELECT * FROM daily_rollups ORDER BY day, engine').all(),
  };
  db.sqlite.exec(readFileSync(join(dir, '0012_runs.sql'), 'utf8'));

  const nulls = keys => Object.fromEntries(keys.map(k => [k, null]));
  assert.deepEqual((await db.prepare('SELECT * FROM checks ORDER BY id').all()).results,
    before.checks.results.map(c => ({ ...c, ...nulls(['runs', 'runs_ok', 'runs_named', 'runs_recognised', 'runs_cited', 'position', 'position_sum', 'position_n']) })));
  assert.deepEqual((await db.prepare('SELECT * FROM mentions ORDER BY id').all()).results, before.mentions.results.map(m => ({ ...m, run_no: null, position: null })));
  assert.deepEqual((await db.prepare('SELECT * FROM audit_requests ORDER BY id').all()).results, before.audit.results.map(a => ({ ...a, claimed_at: null, cost_micros: null })));
  const after = (await db.prepare('SELECT * FROM daily_rollups ORDER BY day, engine').all()).results;
  assert.deepEqual(after, before.rollups.results.map(r => ({
    ...r, category_runs: r.search_category_checks, named_runs: r.search_named, brand_runs: r.search_brand_checks,
    recognised_runs: r.search_recognised, cited_runs: r.cited, position_sum: 0, position_n: 0,
  })));
  assert.deepEqual(after.filter(r => r.day === '2026-11-10').map(r => [r.category_runs, r.named_runs, r.brand_runs, r.recognised_runs, r.cited_runs]), [[0, 0, 0, 0, 0]], 'a plain-only day has no answers');

  // check_runs: run_no 2 to 5, one row per check and run_no, a real check, a known status; its index.
  const run = (sql, ...args) => db.prepare(sql).bind(...args).run();
  const insert = (checkId, runNo, status = 'ok') => run('INSERT INTO check_runs (check_id, run_no, status, created_at) VALUES (?, ?, ?, 1)', checkId, runNo, status);
  for (const n of [2, 3, 4, 5]) await insert(2, n);
  await assert.rejects(insert(2, 2), /UNIQUE/);
  await assert.rejects(insert(1, 1), /CHECK/);
  await assert.rejects(insert(1, 6), /CHECK/);
  await assert.rejects(insert(1, 2, 'plain'), /CHECK/);
  await assert.rejects(insert(99, 2), /FOREIGN KEY/);
  await assert.rejects(run("INSERT INTO check_runs (check_id, run_no, status, names_source, created_at) VALUES (1, 2, 'ok', 'other', 1)"), /CHECK/);
  await assert.rejects(run('DELETE FROM checks WHERE id = 2'), /FOREIGN KEY/, 'check_runs go before their check');
  assert.deepEqual(db.sqlite.prepare('PRAGMA index_info(idx_check_runs_check)').all().map(r => r.name), ['check_id']);
  assert.equal(await db.prepare("SELECT cost_micros FROM check_runs WHERE run_no = 2").first('cost_micros'), 0);
});

test('runsFor (12B): RUNS_PER_CHECK is a whole number 1 to 5; anything else means 1, logged once per setting by name; an engine\'s maxRuns caps it', async (t) => {
  const { runsFor, runsPerCheck, MAX_RUNS, PACED_MAX_RUNS } = await import('../lib/plans.js');
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args));
  assert.equal(MAX_RUNS, 5);
  for (const [value, n] of [['1', 1], ['3', 3], [' 3 ', 3], ['5', 5]]) {
    assert.equal(runsPerCheck({ RUNS_PER_CHECK: value }), n, value);
    for (const id of ['anthropic', 'openai', 'gemini']) assert.equal(runsFor({ RUNS_PER_CHECK: value }, id), n, `${value} ${id}`);
    assert.equal(runsFor({ RUNS_PER_CHECK: value }, 'perplexity'), Math.min(n, PACED_MAX_RUNS), `${value} perplexity`);
  }
  // Perplexity is paced (one answer after another), so it is held to 3, logged once per setting by engine id only.
  assert.equal(PACED_MAX_RUNS, 3);
  for (let i = 0; i < 3; i++) assert.equal(runsFor({ RUNS_PER_CHECK: '4' }, 'perplexity'), 3);
  assert.deepEqual(logged, [['runs_clamped_paced', 'perplexity'], ['runs_clamped_paced', 'perplexity']], 'once for 5, once for 4');
  logged.length = 0;
  const bad = ['0', '6', '33', '3.0', '1e0', '-1', 'three', '', ' ', '3,3', '+3'];
  for (const value of bad) {
    for (let i = 0; i < 3; i++) assert.equal(runsFor({ RUNS_PER_CHECK: value }, 'anthropic'), 1, value);
  }
  for (let i = 0; i < 2; i++) assert.equal(runsFor({}, 'anthropic'), 1, 'unset');
  assert.equal(logged.length, bad.length + 1, 'once per setting');
  assert.ok(logged.every(args => args.length === 2 && args[0] === 'runs_invalid' && args[1] === 'RUNS_PER_CHECK'), 'never the value');
  // An engine id outside the registry is not capped below MAX_RUNS (handleCheck stops such a check before asking).
  assert.equal(runsFor({ RUNS_PER_CHECK: '4' }, 'nosuchengine'), 4);
});

test('0012 catch-up (12B review): the one-off SQL in the migration header fills answer counters left 0 by old code, leaves new-code and plain rows alone, and is safe to run twice', async () => {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations', '0012_runs.sql'), 'utf8');
  const lines = text.split('\n');
  const from = lines.findIndex(l => l.startsWith('--   UPDATE daily_rollups'));
  const to = lines.findIndex((l, i) => i >= from && l.trimEnd().endsWith(';'));
  const sql = lines.slice(from, to + 1).map(l => l.slice(5)).join('\n').replace('<DEPLOY_DAY>', '2026-11-26');
  assert.match(sql, /^UPDATE daily_rollups SET [\s\S]+;$/);
  const db = createD1();
  db.sqlite.exec(`INSERT INTO accounts (id, email, normalised_email, tier, status, created_at, updated_at) VALUES (1, 'a@b.test', 'a@b.test', 'pro', 'active', 1, 1)`);
  db.sqlite.exec(`INSERT INTO brands (id, account_id, name, domain, created_at) VALUES (1, 1, 'A', 'a.example', 1)`);
  db.sqlite.exec(`INSERT INTO daily_rollups (brand_id, engine, day, search_category_checks, search_named, search_brand_checks, search_recognised, cited,
      category_runs, named_runs, brand_runs, recognised_runs, cited_runs) VALUES
    (1, 'anthropic', '2026-11-26', 4, 2, 1, 1, 3, 0, 0, 0, 0, 0),
    (1, 'openai', '2026-11-26', 4, 2, 1, 1, 3, 12, 5, 3, 2, 7),
    (1, 'gemini', '2026-11-25', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
    (1, 'perplexity', '2026-11-27', 2, 1, 0, 0, 0, 0, 0, 0, 0, 0)`);
  const read = () => db.sqlite.prepare('SELECT engine, day, category_runs, named_runs, brand_runs, recognised_runs, cited_runs FROM daily_rollups ORDER BY day, engine').all().map(r => ({ ...r }));
  db.sqlite.exec(sql);
  const once = read();
  assert.deepEqual(once, [
    { engine: 'gemini', day: '2026-11-25', category_runs: 0, named_runs: 0, brand_runs: 0, recognised_runs: 0, cited_runs: 0 },
    { engine: 'anthropic', day: '2026-11-26', category_runs: 4, named_runs: 2, brand_runs: 1, recognised_runs: 1, cited_runs: 3 },
    { engine: 'openai', day: '2026-11-26', category_runs: 12, named_runs: 5, brand_runs: 3, recognised_runs: 2, cited_runs: 7 },
    { engine: 'perplexity', day: '2026-11-27', category_runs: 0, named_runs: 0, brand_runs: 0, recognised_runs: 0, cited_runs: 0 },
  ]);
  db.sqlite.exec(sql);
  assert.deepEqual(read(), once, 'a second run changes nothing');
});

// --- migrations/0013_google.sql (Phase 12D) ---

test('0013: applies on 0012-era data; daily_rollups gains not_shown, 0 on every existing row; checks and check_runs gain only cited_json (NULL); nothing else changes', async () => {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
  assert.equal(migrationFiles().indexOf('0013_google.sql'), 12, 'applied after 0012_runs.sql');
  const db = createD1({ migrate: false });
  for (const name of migrationFiles().filter(n => n < '0013')) db.sqlite.exec(readFileSync(join(dir, name), 'utf8'));
  db.sqlite.exec(`INSERT INTO accounts (id, email, normalised_email, tier, status, created_at, updated_at) VALUES (1, 'a@brand.test', 'a@brand.test', 'growth', 'active', 1, 1)`);
  db.sqlite.exec(`INSERT INTO brands (id, account_id, name, domain, created_at) VALUES (1, 1, 'A Co.', 'a.example', 1)`);
  db.sqlite.exec(`INSERT INTO daily_rollups (brand_id, engine, day, search_category_checks, search_named, search_skipped, category_runs, named_runs) VALUES
    (1, 'anthropic', '2026-11-30', 4, 2, 1, 12, 5), (1, 'gemini', '2026-12-01', 2, 0, 0, 6, 0)`);
  const before = (await db.prepare('SELECT * FROM daily_rollups ORDER BY day, engine').all()).results;
  const checksBefore = db.sqlite.prepare('PRAGMA table_info(checks)').all().map(c => c.name);
  const runsBefore = db.sqlite.prepare('PRAGMA table_info(check_runs)').all().map(c => c.name);
  db.sqlite.exec(readFileSync(join(dir, '0013_google.sql'), 'utf8'));
  assert.deepEqual((await db.prepare('SELECT * FROM daily_rollups ORDER BY day, engine').all()).results, before.map(r => ({ ...r, not_shown: 0 })));
  // Phase 12E (orchestrator's decision, 2026-12-01): the sources each answer cited, nullable, added at the end.
  assert.deepEqual(db.sqlite.prepare('PRAGMA table_info(checks)').all().map(c => c.name), [...checksBefore, 'cited_json'], 'checks gains cited_json only');
  assert.deepEqual(db.sqlite.prepare('PRAGMA table_info(check_runs)').all().map(c => c.name), [...runsBefore, 'cited_json'], 'check_runs gains cited_json only');
  for (const t of ['checks', 'check_runs']) {
    const c = db.sqlite.prepare(`PRAGMA table_info(${t})`).all().find(x => x.name === 'cited_json');
    assert.equal(c.notnull, 0);
    assert.equal(c.dflt_value, null);
  }
  const col = db.sqlite.prepare('PRAGMA table_info(daily_rollups)').all().find(c => c.name === 'not_shown');
  assert.equal(col.notnull, 1);
  assert.equal(col.dflt_value, '0');
  // A new row without the column gets 0.
  db.sqlite.exec(`INSERT INTO daily_rollups (brand_id, engine, day) VALUES (1, 'aioverview', '2026-12-01')`);
  assert.equal(await db.prepare("SELECT not_shown FROM daily_rollups WHERE engine = 'aioverview'").first('not_shown'), 0);
});

// --- migrations/0014_crawler_access.sql (Phase 12G) ---

test('0014: applies on 0013-era data; adds crawler_checks with its brand index and status check; nothing else changes', async () => {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
  assert.equal(migrationFiles().indexOf('0014_crawler_access.sql'), 13, 'applied after 0013_google.sql');
  const db = createD1({ migrate: false });
  for (const name of migrationFiles().filter(n => n < '0014')) db.sqlite.exec(readFileSync(join(dir, name), 'utf8'));
  db.sqlite.exec(`INSERT INTO accounts (id, email, normalised_email, tier, status, created_at, updated_at) VALUES (1, 'a@brand.test', 'a@brand.test', 'growth', 'active', 1, 1)`);
  db.sqlite.exec(`INSERT INTO brands (id, account_id, name, domain, created_at) VALUES (1, 1, 'A Co.', 'a.example', 1)`);
  const tables = () => db.sqlite.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => ({ ...r }));
  const before = tables();
  const brands = (await db.prepare('SELECT * FROM brands').all()).results;
  db.sqlite.exec(readFileSync(join(dir, '0014_crawler_access.sql'), 'utf8'));
  const after = tables();
  assert.deepEqual(after.filter(t => !t.name.includes('crawler')), before, 'no other table or index changes');
  assert.deepEqual(after.filter(t => t.name.includes('crawler')).map(t => t.name), ['crawler_checks', 'idx_crawler_checks_brand']);
  assert.deepEqual(db.sqlite.prepare('PRAGMA table_info(crawler_checks)').all().map(c => [c.name, c.notnull]),
    [['id', 0], ['brand_id', 1], ['checked_at', 1], ['status', 1], ['rules_json', 0]]);
  assert.deepEqual(db.sqlite.prepare('PRAGMA index_info(idx_crawler_checks_brand)').all().map(c => c.name), ['brand_id', 'checked_at']);
  assert.deepEqual((await db.prepare('SELECT * FROM brands').all()).results, brands);
  for (const status of ['ok', 'no_robots', 'error']) db.sqlite.exec(`INSERT INTO crawler_checks (brand_id, checked_at, status, rules_json) VALUES (1, 1, '${status}', '{}')`);
  assert.throws(() => db.sqlite.exec("INSERT INTO crawler_checks (brand_id, checked_at, status) VALUES (1, 1, 'visited')"), /CHECK/);
  db.sqlite.exec('PRAGMA foreign_keys = ON');
  assert.throws(() => db.sqlite.exec("INSERT INTO crawler_checks (brand_id, checked_at, status) VALUES (99, 1, 'ok')"), /FOREIGN KEY/);
});

test('retention: each brand keeps its latest 12 crawler results (no extra D1 call); the account purge deletes them before the brands', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const db = createD1();
  const env = { ...ADMIN_ENV, DB: db, RAW_RETENTION_DAYS: '90', ROLLUP_RETENTION_DAYS: '730', CANCELLED_RETENTION_DAYS: '30' };
  await setup(env, seed()); // account 1, active
  await setup(env, { ...seed(), email: 'gone@brand.test', status: 'canceled' }, NOW - 40 * DAY); // account 2, inactive 40 days
  const brandOf = account => db.prepare('SELECT id FROM brands WHERE account_id = ? ORDER BY id').bind(account).first('id');
  const kept = await brandOf(1);
  const gone = await brandOf(2);
  const add = (brand, at) => db.prepare("INSERT INTO crawler_checks (brand_id, checked_at, status, rules_json) VALUES (?, ?, 'ok', '{}')").bind(brand, at).run();
  assert.equal(CRAWLER_KEEP, 12);
  for (let w = 0; w < 15; w++) await add(kept, NOW - w * 7 * DAY);
  await add(kept, NOW); // two rows at the same time: the later id is the newer
  for (let w = 0; w < 3; w++) await add(gone, NOW - w * 7 * DAY);

  const counted = countD1(db);
  const out = await cleanupTracking({ ...env, DB: counted }, NOW);
  assert.equal(out.accounts, 1, 'the cancelled account is purged, its crawler rows first (foreign keys on)');
  assert.equal(counted.counter.calls, out.rounds, 'one D1 call per round, as before: the crawler deletes add none');
  const left = (await db.prepare('SELECT brand_id, checked_at FROM crawler_checks ORDER BY checked_at DESC, id DESC').all()).results;
  assert.equal(left.length, 12);
  assert.ok(left.every(r => r.brand_id === kept));
  assert.equal(left[11].checked_at, NOW - 10 * 7 * DAY, 'the newest 12: both rows at NOW and the 10 weeks before');
  assert.equal(await count(db, `SELECT COUNT(*) AS n FROM brands WHERE id = ${gone}`), 0);

  // With every retention var off the trim still runs, in the expired rows' own batch.
  await add(kept, NOW + DAY);
  const off = await cleanupTracking({ ...env, ROLLUP_RETENTION_DAYS: '', RAW_RETENTION_DAYS: '', CANCELLED_RETENTION_DAYS: '' }, NOW);
  assert.equal(off.rounds, 1);
  assert.equal(await count(db, 'SELECT COUNT(*) AS n FROM crawler_checks'), 12);
  assert.equal(await count(db, `SELECT MIN(checked_at) AS n FROM crawler_checks`), NOW - 9 * 7 * DAY);
});
