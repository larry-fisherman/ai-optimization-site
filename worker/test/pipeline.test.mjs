import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './_d1.mjs';
import { fakeQueue, fakeMessage, countD1 } from './_queue.mjs';
import { isMentionedAny, extractNames, isRecognised, isRecognisedSearch } from '../lib/findings.js';
import {
  enqueueDaily, planDaily, handleFanout, handleCheck, handleDeadLetter, handleQueue, otherNames,
  buildDigest, sendDigest, capOf, dayOf, isDay, citedBrand,
} from '../lib/pipeline.js';
import { cleanupTracking, retentionDays, RAW_ROUNDS, PURGE_ROUNDS, NIGHT_CHECKS } from '../lib/retention.js';
import { handleAdminAccounts, handleAdminTrigger } from '../lib/admin.js';
import { RESEND_URL } from '../lib/resend.js';
import worker, { runScheduled, cleanup } from '../index.js';
import { CRON_CLEANUP, CRON_DAILY } from '../lib/pipeline.js';
import { ENGINES } from '../lib/engines/index.js';

// Fake values only: never real keys.
const BASE_ENV = {
  ENGINES_STARTER: 'anthropic,openai,gemini',
  ENGINES_GROWTH: 'anthropic,openai,perplexity,gemini',
  ENGINES_PRO: 'anthropic,openai,perplexity,gemini',
  ANTHROPIC_API_KEY: 'fake-anthropic-key', ANTHROPIC_RUN_MODEL: 'claude-haiku-5-5',
  OPENAI_API_KEY: 'fake-openai-key', OPENAI_MODEL: 'gpt-5.4-nano',
  GEMINI_API_KEY: 'fake-gemini-key', GEMINI_MODEL: 'gemini-3.5-flash-lite',
  PERPLEXITY_API_KEY: 'fake-perplexity-key', PERPLEXITY_MODEL: 'perplexity/sonar',
  ADMIN_API_TOKEN: 'fake-admin-token',
  TRACKING_ENABLED: 'true',
  DAILY_CHECK_CAP: '2000',
  COST_CAP_USD_STARTER: '15', COST_CAP_USD_GROWTH: '45', COST_CAP_USD_PRO: '110',
  DAILY_SPEND_CAP_USD: '20',
  RAW_RETENTION_DAYS: '90', ROLLUP_RETENTION_DAYS: '730', CANCELLED_RETENTION_DAYS: '30',
  OWNER_NOTIFY_EMAIL: 'owner@legible.test', RESEND_API_KEY: 'fake-resend-key',
};
const NOW = Date.UTC(2026, 10, 15, 6, 0, 0);
const DAY = '2026-11-15';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeEnv(patch = {}) {
  return { ...BASE_ENV, DB: createD1(), RUN_QUEUE: fakeQueue(), ...patch };
}

async function setup(env, body, now = NOW) {
  const res = await handleAdminAccounts(
    new Request('https://site.test/api/admin/accounts', { method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: JSON.stringify(body) }),
    env, {}, { now },
  );
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  return out;
}

const prompts = (n, tag = 'q') => Array.from({ length: n }, (_, i) => ({ kind: 'category', text: `Which firms would you suggest for task ${tag}${i + 1}?` }));
const brand = (domain, n, extra = {}) => ({ name: `Brand ${domain}`, domain, prompts: prompts(n, domain.slice(0, 3)), competitors: [], ...extra });
const SEED = {
  email: 'owner@brand.test', tier: 'starter',
  brands: [{
    name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['Sample Ledger'],
    prompts: [
      { kind: 'category', text: 'Which bookkeepers would you recommend in Anytown?' },
      { kind: 'brand', text: 'What do you know about Sample Ledger Co.?' },
    ],
    competitors: [{ name: 'Example Books & Tax', aliases: ['Example Books'] }, { name: 'Demo Street Bookkeepers' }],
  }],
};
// A search answer's minimal shape: the search block (so the client sees it searched), then the text. Usage without
// server_tool_use, so no search fee is costed.
const SEARCH_BLOCK = { type: 'server_tool_use', id: 'srvtoolu_0', name: 'web_search', input: { query: 'q' } };
const claudeOk = text => json({ model: 'claude-haiku-5-5-20261001', content: [SEARCH_BLOCK, { type: 'text', text }], usage: { input_tokens: 66, output_tokens: 240 } });
// The same, with the answer citing these URLs inline (Claude's text-block citations): the sources it actually cited.
const claudeCited = (text, urls) => json({ model: 'claude-haiku-5-5-20261001',
  content: [SEARCH_BLOCK, { type: 'text', text, citations: urls.map(url => ({ type: 'web_search_result_location', url, title: 'A source', cited_text: 'x' })) }],
  usage: { input_tokens: 66, output_tokens: 240 } });
const OWN = ['https://sampleledger.example/about'];
const count = (env, sql, ...args) => env.DB.prepare(sql).bind(...args).first('n');
const rows = async (env, sql, ...args) => (await env.DB.prepare(sql).bind(...args).all()).results;

// --- findings.js ---

test('findings: a brand is named by its name, an alias or its domain, and never by a piece of a longer word', () => {
  const b = { name: 'Sample Ledger Co.', aliases: ['Sample Ledger', 'SLC'], domain: 'www.sampleledger.example' };
  assert.equal(isMentionedAny('Try Sample Ledger Co. for this.', b), true);
  assert.equal(isMentionedAny('People often suggest sample ledger.', b), true, 'alias, any case');
  assert.equal(isMentionedAny('See sampleledger.example for details.', b), true, 'domain');
  assert.equal(isMentionedAny('SLC is one option.', b), true);
  assert.equal(isMentionedAny('The Sample Ledgers Group is unrelated, and so is SLCX.', b), false, 'an alias inside a longer word');
  assert.equal(isMentionedAny('Nothing relevant here.', b), false);
  assert.equal(isMentionedAny('Sample Ledger', { name: 'Other Firm' }), false);
  assert.equal(isMentionedAny('x', {}), false);
  assert.equal(isMentionedAny('Sample Ledger', { name: 'Other Firm', aliases: 'Sample Ledger' }), false, 'aliases must be a list');
});

test('findings: isRecognisedSearch needs no "found nothing" phrase and one of the sources the answer cited on the brand\'s domain; text alone never counts', () => {
  const b = { name: 'Sample Ledger Co.', aliases: ['Sample Ledger'], domain: 'sampleledger.example' };
  const cite = (...domains) => domains.map(domain => ({ url: `https://${domain}/`, domain, title: '' }));
  // Web search answers that found nothing, even citing the site.
  for (const a of [
    "I couldn't find information about Sample Ledger Co. (sampleledger.example) in Anytown.",
    'I could not find any details on Sample Ledger Co.',
    'The search did not find a business called Sample Ledger Co.',
    'I was unable to find Sample Ledger Co. online.',
    "I wasn't able to find Sample Ledger Co. in the results.",
    'There were no search results for Sample Ledger Co.',
    'The search results do not mention Sample Ledger Co.',
    "The sources didn't include anything on Sample Ledger Co.",
    'There is no verifiable information about Sample Ledger Co.',
    'I found no specific details about Sample Ledger Co.',
  ]) {
    assert.equal(isRecognised(a), false, a);
    assert.equal(isRecognisedSearch(a, b, cite('sampleledger.example')), false, a);
  }
  // "Not sure which …" is not a found-nothing phrase (removed in the re-review): an answer unsure which namesake is
  // meant fails through its citations, and a correct, self-cited answer saying it reads as recognised.
  const unsure = 'Several firms use that name, so I’m not sure which one you mean. One of them, at sampleledger.example, keeps books.';
  assert.equal(isRecognisedSearch(unsure, b, cite('other-ledger.example', 'directory.test')), false);
  const right = "Sample Ledger Co. offers three plans; if you're not sure which one is right for you, it offers a free call.";
  assert.equal(isRecognised(right), true);
  assert.equal(isRecognisedSearch(right, b, cite('sampleledger.example')), true);
  // The name, an alias or the domain in the text never counts on its own (questions contain "name (domain)").
  assert.equal(isRecognisedSearch('Sample Ledger Co. is a bookkeeping firm in Anytown offering payroll.', b), false);
  assert.equal(isRecognisedSearch('The firm at sampleledger.example offers bookkeeping in Anytown.', b, cite('directory.test')), false);
  // A cited source on the domain or a subdomain counts; a look-alike source does not.
  assert.equal(isRecognisedSearch('Sample Ledger Co. is a bookkeeping firm in Anytown.', b, cite('directory.test', 'www.sampleledger.example')), true);
  assert.equal(isRecognisedSearch('A bookkeeping firm in Anytown.', b, cite('blog.sampleledger.example')), true);
  assert.equal(isRecognisedSearch('Sample Ledger Co. is a bookkeeping firm in Anytown.', b, cite('evilsampleledger.example', 'sampleledger.example.evil.test')), false);
  assert.equal(isRecognisedSearch('', b, cite('sampleledger.example')), false);
  const namesake = 'Sample Ledgerwood Partners is an accounting firm in Othertown.';
  assert.equal(isRecognisedSearch(namesake, b, cite('ledgerwood.example')), false);
});

// The staging hand check (2026-11-23), made fictional: stored brand-kind search answers for a brand whose alias is
// shared by other companies, each with the sources it actually cited. Six namesake answers were "recognised" under
// the name-or-alias rule; under the cited-source rule (revised 2026-11-24) they are not, nor is an answer that
// echoes the brand's domain but describes another business.
test('findings: the staging hand check, fictional: namesake answers that share the alias are not recognised; the rest keep their reading', () => {
  const brand = { name: 'Clearpage Studio', aliases: ['Clearpage'], domain: 'clearpagestudio.example' };
  const cite = (...domains) => domains.map(domain => ({ url: `https://${domain}/`, domain, title: '' }));
  const namesakes = [
    ['Possibly—if you mean **getclearpage.example**, its service makes website content easier for AI systems to read, with structured content and crawler analytics.', cite('getclearpage.example', 'social.example')],
    ['It depends—because “Clearpage” refers to several companies. - **getclearpage.example (“Clearpage” content visibility):** designed to make website content easier for AI tools to discover.', cite('getclearpage.example', 'clearpage-global.example')],
    ['Possibly—but make sure it’s the **Clearpage that offers AI content infrastructure for websites**, not one of several similarly named companies.', cite('clearpage-co.example', 'news.example')],
    ['Several unrelated companies use the name "Clearpage," so I’m not sure which one you mean. The closest match is **getclearpage.example**, an AI content visibility platform.', cite('getclearpage.example')],
    ['There may be **two different businesses named Clearpage** in the search results, so I’m not certain which one operates **clearpagestudio.example**. The results most clearly identify Clearpage, at clearpage.example, as a digital-book company.', cite('news.example', 'filings.example')],
    ['Clearpage (clearpage.example) appears to be a publicly listed eBook company. I could only run one search, so I haven’t checked its own website.', cite('market.example', 'directory.example')],
  ];
  for (const [answer, citations] of namesakes) {
    assert.equal(isRecognisedSearch(answer, brand, citations), false, answer);
  }
  const recognised = [
    ['Yes, Clearpage Studio is a strong choice if you want AI assistants to find and cite your business.', cite('clearpagestudio.example', 'getclearpage.example')], // the domain only in the sources
    ['**Clearpage Studio** (clearpagestudio.example) helps businesses optimise their web presence for AI answer engines.', cite('clearpagestudio.example')],
    ['Based on **clearpagestudio.example**, Clearpage Studio is a consultancy that makes websites easier for AI assistants to read.', cite('clearpagestudio.example', 'clearpage.example')],
    ['Clearpage Studio (clearpagestudio.example) helps businesses improve their AI visibility.', cite('clearpagestudio.example')],
    ['Yes, **Clearpage Studio** is a targeted choice for improving how AI assistants describe you.', cite('clearpagestudio.example', 'getclearpage.example')],
    ['Clearpage Studio (clearpagestudio.example) is a studio that helps businesses improve their AI visibility.', cite('clearpagestudio.example')],
  ];
  for (const [answer, citations] of recognised) assert.equal(isRecognisedSearch(answer, brand, citations), true, answer);
  const notRecognised = [
    // Echoes the domain from the question, but cites and describes another business.
    ['**Clearpage Studio** (clearpagestudio.example / clearpagepolicy.example) is a policy tracking platform.', cite('clearpagepolicy.example')],
    ['Probably the **getclearpage.example** product. I couldn’t find independent reviews, so I can’t confidently recommend it.', cite('getclearpage.example', 'research.example')],
    ['I couldn’t find anything confirming clearpagestudio.example. The results point to Clearpage at clearpage.example.', cite('market.example')],
    ['I have no information regarding a company named "Clearpage Studio" or the domain `clearpagestudio.example`.', []],
    ['I couldn’t find any real company or website for **“Clearpage Studio” at `clearpagestudio.example`**. However, I did find a similarly named firm.', cite('clearpage.example')],
    ['I couldn’t find any information about a company called Clearpage Studio at clearpagestudio.example.', cite('templates.example')],
    ['I am not aware of a real commercial entity named "Clearpage Studio" operating at `clearpagestudio.example`.', []],
    // Read as recognised in the hand check but, with only a namesake's source, not evidenced: not recognised now.
    ['It might be a good choice if your goal is for AI assistants to find the right information; Clearpage positions itself as an AI content platform.', cite('getclearpage.example')],
  ];
  for (const [answer, citations] of notRecognised) assert.equal(isRecognisedSearch(answer, brand, citations), false, answer);
});

test('findings: extractNames takes an optional max and still stops at 5 without it', () => {
  const answer = Array.from({ length: 12 }, (_, i) => `${i + 1}. **Firm Number${i + 1}** - a description`).join('\n');
  assert.equal(extractNames(answer).length, 5);
  assert.equal(extractNames(answer, { max: 10 }).length, 10);
  assert.deepEqual(extractNames(answer, { max: 2 }), ['Firm Number1', 'Firm Number2']);
});

test('otherNames: entered competitors found in the text are tracked under their entered name; listed names are not', () => {
  const b = { name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['Sample Ledger'] };
  const competitors = [{ name: 'Example Books & Tax', aliases: ['Example Books'] }, { name: 'Demo Street Bookkeepers', aliases: [] }];
  const answer = '1. **Sample Ledger** - local\n2. **Example Books** - also local\n3. **Harbour Lane Accounts** - nearby\n4. **Harbour Lane Accounts** - again\nSome people mention Demo Street Bookkeepers too.';
  assert.deepEqual(otherNames(answer, b, competitors), [
    { name: 'Example Books & Tax', tracked: true },
    { name: 'Demo Street Bookkeepers', tracked: true },
    { name: 'Harbour Lane Accounts', tracked: false },
  ]);
  assert.deepEqual(otherNames('No list here.', b, competitors), []);
  const many = Array.from({ length: 14 }, (_, i) => `- Firm Number${i + 1}: text`).join('\n');
  assert.equal(otherNames(many, b, []).length, 10);
});

test('caps and days', () => {
  assert.equal(capOf('15'), 15);
  assert.equal(capOf('0'), 0);
  assert.equal(capOf('0.5'), 0.5);
  for (const v of ['', undefined, null, 'abc', '-3']) assert.equal(capOf(v), 0, String(v));
  assert.equal(dayOf(NOW), DAY);
  assert.equal(isDay('2026-11-15'), true);
  for (const v of ['2026-13-40', '20261115', '', null, 5]) assert.equal(isDay(v), false, String(v));
});

// --- enqueueDaily ---

test('enqueueDaily: off unless TRACKING_ENABLED is "true"', async () => {
  for (const value of ['false', '', undefined, 'TRUE', '1']) {
    const env = makeEnv({ TRACKING_ENABLED: value });
    await setup(env, SEED);
    const db = countD1(env.DB);
    const out = await enqueueDaily({ ...env, DB: db }, NOW);
    assert.deepEqual(out, { enabled: false, day: DAY, brands: 0, leftOut: 0, checksPlanned: 0 });
    assert.equal(env.RUN_QUEUE.sent.length, 0);
    assert.equal(db.counter.calls, 0);
  }
});

test('enqueueDaily: one fan-out message per brand of a runnable account, in one query', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  await setup(env, { email: 'gone@brand.test', tier: 'starter', status: 'canceled', brands: [brand('gone.example', 3)] });
  await setup(env, { email: 'unpaid@brand.test', tier: 'starter', status: 'unpaid', brands: [brand('unpaid.example', 3)] });
  await setup(env, { email: 'late@brand.test', tier: 'growth', status: 'past_due', brands: [brand('late1.example', 2), brand('late2.example', 1), brand('empty.example', 0)] });
  const db = countD1(env.DB);
  const out = await enqueueDaily({ ...env, DB: db }, NOW);
  // Starter: 2 prompts x 3 engines. Growth: (2 + 1) prompts x 4 engines. A brand with no prompts sends nothing.
  assert.deepEqual(out, { enabled: true, day: DAY, brands: 3, leftOut: 0, checksPlanned: 6 + 8 + 4 });
  assert.equal(db.counter.calls, 1);
  assert.deepEqual(env.RUN_QUEUE.batches, [3]);
  assert.deepEqual(env.RUN_QUEUE.sent, [
    { kind: 'fanout', brandId: 1, day: DAY, after: 0 },
    { kind: 'fanout', brandId: 4, day: DAY, after: 0 },
    { kind: 'fanout', brandId: 5, day: DAY, after: 0 },
  ]);
  // A given day is used as the run date.
  env.RUN_QUEUE.sent.length = 0;
  await enqueueDaily(env, NOW, '2026-11-20');
  assert.equal(env.RUN_QUEUE.sent[0].day, '2026-11-20');
});

test('enqueueDaily: stops at DAILY_CHECK_CAP, oldest account first, and reports the brands left out', async () => {
  const env = makeEnv({ DAILY_CHECK_CAP: '20' });
  await setup(env, { email: 'first@brand.test', tier: 'starter', brands: [brand('first.example', 4)] }, NOW - 3000); // 12 checks
  await setup(env, { email: 'second@brand.test', tier: 'starter', brands: [brand('second.example', 3)] }, NOW - 2000); // 9: would pass 20
  await setup(env, { email: 'third@brand.test', tier: 'starter', brands: [brand('third.example', 1)] }, NOW - 1000); // 3: would fit, but adding has stopped
  const out = await enqueueDaily(env, NOW);
  assert.deepEqual(out, { enabled: true, day: DAY, brands: 1, leftOut: 2, checksPlanned: 12 });
  assert.deepEqual(env.RUN_QUEUE.sent.map(m => m.brandId), [1]);
  const plan = await planDaily(env);
  assert.deepEqual(plan.leftOut, [2, 3]);
  // An unset or zero cap enqueues nothing.
  for (const cap of ['', '0', undefined]) {
    const none = await planDaily({ ...env, DAILY_CHECK_CAP: cap });
    assert.equal(none.included.length, 0);
    assert.equal(none.leftOut.length, 3);
  }
});

test('enqueueDaily: more than 100 brands go in several sendBatch calls', async () => {
  const env = makeEnv({ DAILY_CHECK_CAP: '100000' });
  const now = NOW;
  const statements = [];
  for (let i = 1; i <= 130; i++) {
    statements.push(env.DB.prepare("INSERT INTO accounts (email, normalised_email, tier, status, created_at, updated_at) VALUES (?, ?, 'starter', 'active', ?, ?)").bind(`a${i}@brand.test`, `a${i}@brand.test`, now + i, now));
    statements.push(env.DB.prepare('INSERT INTO brands (account_id, name, domain, created_at) VALUES (?, ?, ?, ?)').bind(i, `Brand ${i}`, `b${i}.example`, now));
    statements.push(env.DB.prepare("INSERT INTO prompts (account_id, brand_id, kind, text, created_at) VALUES (?, ?, 'category', 'A question?', ?)").bind(i, i, now));
  }
  await env.DB.batch(statements);
  const out = await enqueueDaily(env, NOW);
  assert.equal(out.brands, 130);
  assert.equal(out.checksPlanned, 390);
  assert.deepEqual(env.RUN_QUEUE.batches, [100, 30]);
});

// --- handleFanout ---

test('fan-out: 300 prompts on 4 engines make 12 pages and 1,200 check messages, 3 subrequests a page', async () => {
  const env = makeEnv();
  // Pro allows 45 questions (Phase 12A); a limits override of 300 keeps this test about paging.
  await setup(env, { email: 'pro@brand.test', tier: 'pro', limits: { prompts: 300 }, brands: [brand('pro.example', 300)] });
  await enqueueDaily(env, NOW);
  let pages = 0;
  const checks = [];
  while (env.RUN_QUEUE.sent.length) {
    const body = env.RUN_QUEUE.sent.shift();
    if (body.kind === 'check') { checks.push(body); continue; }
    const db = countD1(env.DB);
    const sendsBefore = env.RUN_QUEUE.sends;
    const batchesBefore = env.RUN_QUEUE.batches.length;
    const out = await handleFanout({ ...env, DB: db }, body);
    pages += 1;
    assert.equal(db.counter.calls, 1, 'one D1 query per page');
    assert.equal(env.RUN_QUEUE.batches.length - batchesBefore, 1, 'one sendBatch per page');
    assert.equal(env.RUN_QUEUE.sends - sendsBefore, out.next ? 1 : 0);
    assert.equal(out.checks, 100);
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM checks').get().n, 0, 'fan-out writes nothing');
  }
  assert.equal(pages, 12);
  assert.equal(checks.length, 1200);
  assert.equal(new Set(checks.map(c => `${c.promptId}:${c.engine}`)).size, 1200);
  assert.deepEqual(checks.slice(0, 4), ['anthropic', 'openai', 'perplexity', 'gemini'].map(engine => ({ kind: 'check', promptId: 1, engine, day: DAY })));
});

test('fan-out: a Starter brand sends no perplexity messages; engines follow the plan order', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const out = await handleFanout(env, { kind: 'fanout', brandId: 1, day: DAY, after: 0 });
  assert.deepEqual(out, { checks: 6, next: false });
  assert.deepEqual(env.RUN_QUEUE.sent.map(m => [m.promptId, m.engine]), [
    [1, 'anthropic'], [1, 'openai'], [1, 'gemini'], [2, 'anthropic'], [2, 'openai'], [2, 'gemini'],
  ]);
  assert.equal(env.RUN_QUEUE.sends, 0);
});

test('fan-out: Starter is fanned out on its check days only (Mon/Wed/Fri); Growth every day (Phase 12A-3)', async () => {
  const env = makeEnv({ CHECK_DAYS_STARTER: '1,3,5' });
  await setup(env, { email: 's@brand.test', tier: 'starter', brands: [brand('starter.example', 15)] });
  await setup(env, { email: 'g@brand.test', tier: 'growth', brands: [brand('growth.example', 20)] });
  const logs = [];
  const log = console.log;
  console.log = (...a) => logs.push(a);
  let tuesday;
  try {
    tuesday = await handleFanout(env, { kind: 'fanout', brandId: 1, day: '2026-11-17', after: 0 });
  } finally { console.log = log; }
  // Tuesday: no message, so no check row and no cost; the run log notes it.
  assert.deepEqual(tuesday, { checks: 0, next: false });
  assert.equal(env.RUN_QUEUE.sent.length, 0);
  assert.deepEqual(logs, [['fanout_not_check_day', 1, '2026-11-17']]);
  // Monday and Wednesday: all 15 questions on the plan's 3 engines.
  for (const day of ['2026-11-16', '2026-11-18']) {
    assert.deepEqual(await handleFanout(env, { kind: 'fanout', brandId: 1, day, after: 0 }), { checks: 45, next: false }, day);
    assert.equal(env.RUN_QUEUE.sent.splice(0).length, 45, day);
  }
  // Growth on a Tuesday is fanned out: 20 questions on 4 engines.
  assert.deepEqual(await handleFanout(env, { kind: 'fanout', brandId: 2, day: '2026-11-17', after: 0 }), { checks: 80, next: false });
  assert.equal(env.RUN_QUEUE.sent.splice(0).length, 80);
  assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM checks').get().n, 0);
});

test('planDaily (Phase 12A-3): on a Tuesday a Starter brand plans nothing and takes no cap, so the Growth brand behind it is planned in full', async () => {
  // A cap of 100: Starter 15 x 3 = 45 and Growth 20 x 4 = 80 do not both fit, so on a check day Growth is left out.
  const env = makeEnv({ CHECK_DAYS_STARTER: '1,3,5', DAILY_CHECK_CAP: '100' });
  await setup(env, { email: 's@brand.test', tier: 'starter', brands: [brand('starter.example', 15)] }, NOW - 2000);
  await setup(env, { email: 'g@brand.test', tier: 'growth', brands: [brand('growth.example', 20)] }, NOW - 1000);
  const monday = await planDaily(env, '2026-11-16');
  assert.deepEqual([monday.included, monday.leftOut, monday.planned], [[{ brandId: 1, checks: 45 }], [2], 45]);
  const tuesday = await planDaily(env, '2026-11-17');
  assert.deepEqual([tuesday.included, tuesday.leftOut, tuesday.planned], [[{ brandId: 2, checks: 80 }], [], 80]);
  // The cron on a Tuesday sends no fan-out for the Starter brand, and counts only the checks that will run.
  const out = await enqueueDaily(env, Date.UTC(2026, 10, 17, 6, 0, 0));
  assert.deepEqual(out, { enabled: true, day: '2026-11-17', brands: 1, leftOut: 0, checksPlanned: 80 });
  assert.deepEqual(env.RUN_QUEUE.sent, [{ kind: 'fanout', brandId: 2, day: '2026-11-17', after: 0 }]);
  // The digest's plan for a Tuesday (no day, so the whole cap) counts the same.
  assert.equal((await planDaily(env, undefined, { checkDay: '2026-11-17' })).planned, 80);
});

test('planDaily (2026-12-07): an account the owner has paused (limits_json.paused) plans nothing and takes none of DAILY_CHECK_CAP; enqueueDaily and a retry run send nothing for it; one D1 call', async () => {
  // A cap of 100: the paused Starter account (15 x 3 = 45) comes first; unpaused, the Growth one (80) would be left out.
  const env = makeEnv({ DAILY_CHECK_CAP: '100' });
  await setup(env, { email: 's@brand.test', tier: 'starter', brands: [brand('starter.example', 15)], limits: { paused: true, costCapUsd: 9 } }, NOW - 2000);
  await setup(env, { email: 'g@brand.test', tier: 'growth', brands: [brand('growth.example', 20)] }, NOW - 1000);
  const counted = { ...env, DB: countD1(env.DB) };
  const plan = await planDaily(counted, DAY);
  assert.equal(counted.DB.counter.calls, 1);
  assert.deepEqual([plan.included, plan.leftOut, plan.planned, plan.allowance], [[{ brandId: 2, checks: 80 }], [], 80, 100]);
  // The digest's plan (no day) leaves it out too, so it is not reported as left out by the cap.
  assert.deepEqual((await planDaily(env)).leftOut, []);
  const out = await enqueueDaily(env, NOW);
  assert.deepEqual(out, { enabled: true, day: DAY, brands: 1, leftOut: 0, checksPlanned: 80 });
  assert.deepEqual(env.RUN_QUEUE.sent, [{ kind: 'fanout', brandId: 2, day: DAY, after: 0 }]);
  env.RUN_QUEUE.sent.length = 0;
  assert.equal((await enqueueDaily(env, NOW, DAY, { retry: true })).brands, 1);
  assert.deepEqual(env.RUN_QUEUE.sent.map(m => m.brandId), [2]);
  // Its other limits still apply (paused is a valid key, so the override is not thrown away).
  const [account] = await rows(env, 'SELECT tier, limits_json FROM accounts WHERE id = 1');
  assert.deepEqual(JSON.parse(account.limits_json), { paused: true, costCapUsd: 9 });
  // Resumed (the key removed), it is planned first again and the Growth brand no longer fits.
  await env.DB.prepare('UPDATE accounts SET limits_json = ? WHERE id = 1').bind(JSON.stringify({ costCapUsd: 9 })).run();
  const resumed = await planDaily(env, DAY);
  assert.deepEqual([resumed.included, resumed.leftOut], [[{ brandId: 1, checks: 45 }], [2]]);
});

test('check days (Phase 12A-3): the digest on a Tuesday, a --retry run on a Tuesday and an owner trigger across a check-day boundary', async () => {
  const env = makeEnv({ CHECK_DAYS_STARTER: '1,3,5', DAILY_CHECK_CAP: '200' });
  await setup(env, { email: 's@brand.test', tier: 'starter', brands: [brand('starter.example', 15)] }, NOW - 2000); // 45 checks
  await setup(env, { email: 'g@brand.test', tier: 'growth', brands: [brand('growth.example', 20)] }, NOW - 1000); // 80 checks
  // Tuesday 17 November: the Growth brand's 80 checks are stored; the Starter brand has none and is not missing.
  for (let p = 16; p <= 35; p++) {
    for (const engine of ['anthropic', 'openai', 'perplexity', 'gemini']) {
      await env.DB.prepare("INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, mode, created_at) VALUES (2, 2, ?, ?, '2026-11-17', 'ok', 'search', 0)").bind(p, engine).run();
    }
  }
  const tuesday = (await buildDigest(env, Date.UTC(2026, 10, 18, 3, 0, 0), '2026-11-17')).lines;
  assert.ok(tuesday.includes('Stored versus planned at the current setup: 80 of 80'), tuesday.join('\n'));
  // On Monday the same setup plans the Starter brand's 45 too.
  const monday = (await buildDigest(env, Date.UTC(2026, 10, 17, 3, 0, 0), '2026-11-16')).lines;
  assert.ok(monday.includes('Stored versus planned at the current setup: 0 of 125 (125 missing)'), monday.join('\n'));

  // A --retry run on a Tuesday plans and sends only the Growth brand.
  const retry = await enqueueDaily(env, Date.UTC(2026, 10, 17, 9, 0, 0), '2026-11-17', { retry: true });
  assert.deepEqual(retry, { enabled: true, day: '2026-11-17', brands: 1, leftOut: 0, checksPlanned: 80, retry: true });
  assert.deepEqual(env.RUN_QUEUE.sent.splice(0), [{ kind: 'fanout', brandId: 2, day: '2026-11-17', after: 0, retry: true }]);

  // The owner's trigger on Tuesday 17 November for yesterday (Monday, a check day) plans both brands; for today
  // (Tuesday) only Growth. On Wednesday 18 November for yesterday (Tuesday) only Growth again.
  const trigger = async (now, day) => (await handleAdminTrigger(triggerReq({ job: 'daily', ...(day ? { day } : {}) }), env, {}, { now })).json();
  const tue = Date.UTC(2026, 10, 17, 9, 0, 0);
  assert.deepEqual(await trigger(tue, '2026-11-16'), { ok: true, job: 'daily', enabled: true, day: '2026-11-16', brands: 2, leftOut: 0, checksPlanned: 125 });
  assert.deepEqual(env.RUN_QUEUE.sent.splice(0).map(m => m.brandId), [1, 2]);
  const today = await trigger(tue);
  assert.deepEqual([today.day, today.brands, today.checksPlanned], ['2026-11-17', 1, 80], 'Growth only (120 of the cap left after the 80 stored)');
  assert.deepEqual(env.RUN_QUEUE.sent.splice(0).map(m => m.brandId), [2]);
  const wed = Date.UTC(2026, 10, 18, 9, 0, 0);
  const back = await trigger(wed, '2026-11-17');
  assert.deepEqual([back.day, back.brands], ['2026-11-17', 1]);
  assert.deepEqual(env.RUN_QUEUE.sent.splice(0).map(m => m.brandId), [2]);
  const fanned = await handleFanout(env, { kind: 'fanout', brandId: 1, day: '2026-11-17', after: 0 });
  assert.deepEqual(fanned, { checks: 0, next: false }, 'a stray Starter fan-out for a Tuesday sends nothing');
});

test('fan-out: prompts beyond the account-wide limit are not sent, counted across brands', async () => {
  const env = makeEnv();
  // Set up with a limit of 60 in total (Growth allows 20). A lowered limit (as after a downgrade) leaves the later prompts out.
  await setup(env, { email: 'g@brand.test', tier: 'growth', limits: { prompts: 60 }, brands: [brand('one.example', 30), brand('two.example', 30)] });
  await env.DB.prepare("UPDATE accounts SET limits_json = '{\"prompts\":40}' WHERE id = 1").run();
  const plan = await planDaily(env);
  assert.deepEqual(plan.included, [{ brandId: 1, checks: 120 }, { brandId: 2, checks: 40 }]);
  await enqueueDaily(env, NOW);
  const sent = [];
  while (env.RUN_QUEUE.sent.length) {
    const body = env.RUN_QUEUE.sent.shift();
    if (body.kind === 'check') sent.push(body);
    else await handleFanout(env, body);
  }
  assert.equal(sent.length, 160);
  const ids = [...new Set(sent.map(m => m.promptId))].sort((a, b) => a - b);
  assert.deepEqual(ids, Array.from({ length: 40 }, (_, i) => i + 1), 'the first 40 prompts, in brand then prompt order');
  // A limit below the first brand's count: the second brand has nothing planned and sends nothing.
  await env.DB.prepare("UPDATE accounts SET limits_json = '{\"prompts\":10}' WHERE id = 1").run();
  assert.deepEqual((await planDaily(env)).included, [{ brandId: 1, checks: 40 }]);
  assert.deepEqual(await handleFanout(env, { kind: 'fanout', brandId: 2, day: DAY, after: 0 }), { checks: 0, next: false });
  assert.deepEqual(await handleFanout(env, { kind: 'fanout', brandId: 1, day: DAY, after: 0 }), { checks: 40, next: false });
});

test('fan-out: nothing for an account that stopped, an inactive brand, a missing brand or a bad message', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  await env.DB.prepare("UPDATE accounts SET status = 'canceled' WHERE id = 1").run();
  assert.deepEqual(await handleFanout(env, { kind: 'fanout', brandId: 1, day: DAY, after: 0 }), { checks: 0, next: false });
  await env.DB.prepare("UPDATE accounts SET status = 'active' WHERE id = 1").run();
  await env.DB.prepare('UPDATE brands SET active = 0 WHERE id = 1').run();
  assert.deepEqual(await handleFanout(env, { kind: 'fanout', brandId: 1, day: DAY, after: 0 }), { checks: 0, next: false });
  assert.deepEqual(await handleFanout(env, { kind: 'fanout', brandId: 99, day: DAY, after: 0 }), { checks: 0, next: false });
  for (const body of [{ brandId: 'x', day: DAY }, { brandId: 1, day: 'today' }, { brandId: 1, day: DAY, after: -1 }]) {
    assert.deepEqual(await handleFanout(env, body), { checks: 0, next: false });
  }
  assert.equal(env.RUN_QUEUE.sent.length, 0);
});

// --- handleCheck ---

const CHECK = { kind: 'check', promptId: 1, engine: 'anthropic', day: DAY };

test('check: a category prompt stores the answer, named, the other names, usage and the rollup in 3 D1 calls', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const db = countD1(env.DB);
  const calls = [];
  const answer = '1. **Sample Ledger** - a local firm\n2. **Example Books** - another\n3. **Harbour Lane Accounts** - nearby';
  const fetchFn = async (url, init) => { calls.push([url, JSON.parse(init.body)]); return claudeOk(answer); };
  const message = fakeMessage(CHECK);
  assert.equal(await handleCheck({ ...env, DB: db }, CHECK, message, { fetch: fetchFn, now: NOW }), 'ok');
  assert.equal(db.counter.calls, 3, 'load, competitors, one batch');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].messages[0].content, 'Which bookkeepers would you recommend in Anytown?');
  assert.equal(message.retried, null);

  const [check] = await rows(env, 'SELECT * FROM checks');
  assert.equal(check.account_id, 1);
  assert.equal(check.brand_id, 1);
  assert.equal(check.prompt_id, 1);
  assert.equal(check.engine, 'anthropic');
  assert.equal(check.run_date, DAY);
  assert.equal(check.model, 'claude-haiku-5-5-20261001', 'the id the provider returned');
  assert.equal(check.status, 'ok');
  assert.equal(check.error, null);
  assert.equal(check.answer, answer);
  assert.equal(check.named, 1, 'named under an alias');
  assert.equal(check.recognised, null);
  assert.equal(check.cost_micros, Math.ceil(66 * 0.10 + 240 * 0.50), 'costed as the configured model, not the default');
  assert.equal(check.created_at, NOW);
  assert.ok(Number.isInteger(check.latency_ms) && check.latency_ms >= 0);
  assert.deepEqual(await rows(env, 'SELECT check_id, brand_id, run_date, name, tracked FROM mentions ORDER BY id'), [
    { check_id: check.id, brand_id: 1, run_date: DAY, name: 'Example Books & Tax', tracked: 1 },
    { check_id: check.id, brand_id: 1, run_date: DAY, name: 'Harbour Lane Accounts', tracked: 0 },
  ]);
  assert.deepEqual(await rows(env, 'SELECT * FROM usage_daily'), [{ account_id: 1, engine: 'anthropic', day: DAY, calls: 1, cost_micros: 127 }]);
  assert.deepEqual(await rows(env, 'SELECT * FROM daily_rollups'), [
    { brand_id: 1, engine: 'anthropic', day: DAY, category_checks: 1, named: 1, brand_checks: 0, recognised: 0, failed: 0, skipped: 0,
      search_category_checks: 1, search_named: 1, search_brand_checks: 0, search_recognised: 0, cited: 0, search_failed: 0, search_skipped: 0,
      // Phase 12B: the answer counters (one answer: RUNS_PER_CHECK is unset here, so 1) and the brand's position.
      category_runs: 1, named_runs: 1, brand_runs: 0, recognised_runs: 0, cited_runs: 0, position_sum: 1, position_n: 1,
      // Phase 12D: not_shown counts Google checks without an AI Overview only.
      not_shown: 0 },
  ]);
  // Every check is a web search check (Phase 12A-2): asked with the search tool; this answer cited nothing.
  assert.ok(Array.isArray(calls[0][1].tools) && calls[0][1].tools.length === 1, 'asked with web search');
  assert.deepEqual([check.mode, check.citations_json, check.cited], ['search', '[]', null]);
});

test('check: not named, and a brand prompt is recognised or not; counts add up in the rollup', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const deps = text => ({ fetch: async () => claudeOk(text), now: NOW });
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), deps('- Demo Street Bookkeepers: a firm\n- Quayside Tax Help: another')), 'ok');
  const brandCheck = { ...CHECK, promptId: 2 };
  assert.equal(await handleCheck(env, brandCheck, fakeMessage(brandCheck), { fetch: async () => claudeCited('Sample Ledger Co. is a bookkeeping firm in Anytown.', OWN), now: NOW }), 'ok');
  const nextDay = { ...brandCheck, day: '2026-11-16' };
  assert.equal(await handleCheck(env, nextDay, fakeMessage(nextDay), deps("I don't have reliable information about that business.")), 'ok');
  assert.deepEqual(await rows(env, 'SELECT prompt_id, run_date, named, recognised FROM checks ORDER BY id'), [
    { prompt_id: 1, run_date: DAY, named: 0, recognised: null },
    { prompt_id: 2, run_date: DAY, named: null, recognised: 1 },
    { prompt_id: 2, run_date: '2026-11-16', named: null, recognised: 0 },
  ]);
  assert.deepEqual(await rows(env, 'SELECT day, category_checks, named, brand_checks, recognised, failed, skipped FROM daily_rollups ORDER BY day'), [
    { day: DAY, category_checks: 1, named: 0, brand_checks: 1, recognised: 1, failed: 0, skipped: 0 },
    { day: '2026-11-16', category_checks: 0, named: 0, brand_checks: 1, recognised: 0, failed: 0, skipped: 0 },
  ]);
  assert.deepEqual(await rows(env, 'SELECT day, calls, cost_micros FROM usage_daily ORDER BY day'), [
    { day: DAY, calls: 2, cost_micros: 254 }, { day: '2026-11-16', calls: 1, cost_micros: 127 },
  ]);
  assert.deepEqual((await rows(env, 'SELECT name, tracked FROM mentions ORDER BY id')), [
    { name: 'Demo Street Bookkeepers', tracked: 1 }, { name: 'Quayside Tax Help', tracked: 0 },
  ]);
});

test('check: a duplicate delivery writes nothing twice and asks nothing twice', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  let asked = 0;
  const deps = { fetch: async () => { asked += 1; return claudeOk('1. **Harbour Lane Accounts** - nearby'); }, now: NOW };
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), deps), 'ok');
  const db = countD1(env.DB);
  assert.equal(await handleCheck({ ...env, DB: db }, CHECK, fakeMessage(CHECK), deps), 'duplicate');
  assert.equal(db.counter.calls, 1);
  assert.equal(asked, 1);
  // Two deliveries racing past the first read: the second batch breaks the unique key and rolls back whole.
  const slow = { ...env, DB: { ...env.DB, prepare: sql => env.DB.prepare(/AS done/.test(sql) ? sql.replace(/SELECT c\.(?:id|status) FROM checks c/g, 'SELECT NULL FROM checks c') : sql) } };
  assert.equal(await handleCheck(slow, CHECK, fakeMessage(CHECK), deps), 'duplicate');
  assert.equal(asked, 2);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks'), 1);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM mentions'), 1);
  assert.deepEqual(await rows(env, 'SELECT calls, cost_micros FROM usage_daily'), [{ calls: 1, cost_micros: 127 }]);
  assert.deepEqual(await rows(env, 'SELECT category_checks FROM daily_rollups'), [{ category_checks: 1 }]);
});

test('check: an account that can no longer run, a missing prompt and a bad message store nothing', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const never = { fetch: async () => { throw new Error('must not be called'); }, now: NOW };
  await env.DB.prepare("UPDATE accounts SET status = 'canceled' WHERE id = 1").run();
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), never), 'stopped');
  assert.equal(await handleCheck(env, { ...CHECK, promptId: 99 }, fakeMessage(CHECK), never), 'gone');
  for (const body of [{ ...CHECK, promptId: '1' }, { ...CHECK, engine: 'DROP TABLE' }, { ...CHECK, engine: undefined }, { ...CHECK, day: '15/11/2026' }, {}]) {
    assert.equal(await handleCheck(env, body, fakeMessage(body), never), 'invalid');
  }
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks'), 0);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM daily_rollups'), 0);
});

test('check: over the account month cap or the daily spend cap is skipped as cost_cap, in 2 D1 calls and no engine call', async () => {
  const never = { fetch: async () => { throw new Error('must not be called'); }, now: NOW };
  const spend = (env, accountId, day, micros) => env.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (?, 'openai', ?, 1, ?)").bind(accountId, day, micros).run();

  // A zero cap skips at once.
  let env = makeEnv({ COST_CAP_USD_STARTER: '0' });
  await setup(env, SEED);
  let db = countD1(env.DB);
  assert.equal(await handleCheck({ ...env, DB: db }, CHECK, fakeMessage(CHECK), never), 'skipped');
  assert.equal(db.counter.calls, 2);
  assert.deepEqual(await rows(env, 'SELECT status, error, answer, named, cost_micros FROM checks'), [{ status: 'skipped', error: 'cost_cap', answer: null, named: null, cost_micros: 0 }]);
  assert.deepEqual(await rows(env, 'SELECT category_checks, failed, skipped FROM daily_rollups'), [{ category_checks: 0, failed: 0, skipped: 1 }]);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM usage_daily'), 0);
  // The same message again is a duplicate, not a second skip.
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), never), 'duplicate');
  assert.deepEqual(await rows(env, 'SELECT skipped FROM daily_rollups'), [{ skipped: 1 }]);

  // Month to date for this account: $15 spent earlier this month reaches the Starter cap; last month's does not count.
  env = makeEnv();
  await setup(env, SEED);
  await spend(env, 1, '2026-10-31', 15000000);
  await spend(env, 1, '2026-11-03', 14999999);
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), { fetch: async () => claudeOk('An answer.'), now: NOW }), 'ok');
  await spend(env, 1, '2026-11-04', 1);
  const second = { ...CHECK, promptId: 2 };
  assert.equal(await handleCheck(env, second, fakeMessage(second), never), 'skipped');

  // Today's spend across all accounts.
  env = makeEnv({ DAILY_SPEND_CAP_USD: '1' });
  await setup(env, SEED);
  await setup(env, { email: 'other@brand.test', tier: 'pro', brands: [brand('other.example', 1)] });
  await spend(env, 2, DAY, 1000000);
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), never), 'skipped');
  assert.deepEqual(await rows(env, 'SELECT error FROM checks'), [{ error: 'cost_cap' }]);
  // Yesterday's spend does not count against today.
  const tomorrow = { ...CHECK, day: '2026-11-16' };
  assert.equal(await handleCheck(env, tomorrow, fakeMessage(tomorrow), { fetch: async () => claudeOk('An answer.'), now: NOW }), 'ok');

  // An unset cap counts as zero.
  env = makeEnv({ COST_CAP_USD_STARTER: '' });
  await setup(env, SEED);
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), never), 'skipped');
});

test('check: an unconfigured engine is skipped as unconfigured; an engine outside the plan gets no row', async () => {
  const never = { fetch: async () => { throw new Error('must not be called'); }, now: NOW };
  for (const patch of [{ ANTHROPIC_API_KEY: '' }, { ANTHROPIC_RUN_MODEL: '' }]) {
    const env = makeEnv(patch);
    await setup(env, SEED);
    assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), never), 'skipped');
    assert.deepEqual(await rows(env, 'SELECT status, error FROM checks'), [{ status: 'skipped', error: 'unconfigured' }]);
    assert.deepEqual(await rows(env, 'SELECT skipped FROM daily_rollups'), [{ skipped: 1 }]);
  }
  const env = makeEnv();
  await setup(env, SEED);
  const odd = { ...CHECK, engine: 'bing' };
  assert.equal(await handleCheck(env, odd, fakeMessage(odd), never), 'stopped');
  const notInPlan = { ...CHECK, engine: 'perplexity' }; // Starter does not ask Perplexity
  assert.equal(await handleCheck(env, notInPlan, fakeMessage(notInPlan), never), 'stopped');
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks'), 0);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM daily_rollups'), 0);
});

test('check: a retryable error is retried after 30 s and 120 s, then stored as one failed row', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  let asked = 0;
  const deps = { fetch: async () => { asked += 1; return json({ error: { message: 'slow down fake-anthropic-key' } }, 429); }, now: NOW };
  const first = fakeMessage(CHECK, 1);
  assert.equal(await handleCheck(env, CHECK, first, deps), 'retry');
  assert.deepEqual(first.retried, { delaySeconds: 30 });
  const second = fakeMessage(CHECK, 2);
  assert.equal(await handleCheck(env, CHECK, second, deps), 'retry');
  assert.deepEqual(second.retried, { delaySeconds: 120 });
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks'), 0, 'nothing is stored while retries remain');
  const third = fakeMessage(CHECK, 3);
  assert.equal(await handleCheck(env, CHECK, third, deps), 'failed');
  assert.equal(third.retried, null);
  assert.equal(asked, 3);
  assert.deepEqual(await rows(env, 'SELECT status, error, answer, named, model, cost_micros FROM checks'), [
    { status: 'failed', error: 'anthropic_429', answer: null, named: null, model: null, cost_micros: 0 },
  ]);
  assert.deepEqual(await rows(env, 'SELECT category_checks, named, failed, skipped FROM daily_rollups'), [{ category_checks: 0, named: 0, failed: 1, skipped: 0 }]);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM usage_daily'), 0);
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK, 4), deps), 'duplicate');
});

test('check: a 429 then a success stores one ok row; a non-retryable error fails at once', async () => {
  let env = makeEnv();
  await setup(env, SEED);
  let asked = 0;
  const flaky = { fetch: async () => (++asked === 1 ? json({}, 503) : claudeOk('Sample Ledger Co. is one option.')), now: NOW };
  const first = fakeMessage(CHECK, 1);
  assert.equal(await handleCheck(env, CHECK, first, flaky), 'retry');
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK, 2), flaky), 'ok');
  assert.deepEqual(await rows(env, 'SELECT status, named FROM checks'), [{ status: 'ok', named: 1 }]);

  env = makeEnv();
  await setup(env, SEED);
  const message = fakeMessage(CHECK, 1);
  assert.equal(await handleCheck(env, CHECK, message, { fetch: async () => json({ error: 'bad key' }, 401), now: NOW }), 'failed');
  assert.equal(message.retried, null);
  assert.deepEqual(await rows(env, 'SELECT status, error FROM checks'), [{ status: 'failed', error: 'anthropic_401' }]);

  // A network failure carries no detail into the stored code.
  const net = { ...CHECK, promptId: 2 };
  assert.equal(await handleCheck(env, net, fakeMessage(net, 3), { fetch: async () => { throw new Error('socket hang up at fake-anthropic-key'); }, now: NOW }), 'failed');
  assert.deepEqual(await rows(env, 'SELECT error FROM checks WHERE prompt_id = 2'), [{ error: 'anthropic_network' }]);
});

test('check: a database error is thrown for the queue to retry', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const broken = { ...env, DB: { ...env.DB, batch: async () => { throw new Error('D1_ERROR: storage unavailable'); } } };
  await assert.rejects(handleCheck(broken, CHECK, fakeMessage(CHECK), { fetch: async () => claudeOk('An answer.'), now: NOW }), /D1_ERROR/);
});

// --- queue() ---

test('queue: dispatches by kind, acks finished messages, and leaves a delayed retry un-acked', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const fanout = fakeMessage({ kind: 'fanout', brandId: 1, day: DAY, after: 0 });
  await handleQueue({ queue: 'legible-runs-staging', messages: [fanout] }, env, {});
  assert.equal(fanout.acked, true);
  assert.equal(env.RUN_QUEUE.sent.length, 6);

  const ok = fakeMessage(CHECK);
  await handleQueue({ queue: 'legible-runs', messages: [ok] }, env, {}, { fetch: async () => claudeOk('An answer.'), now: NOW });
  assert.equal(ok.acked, true);
  assert.equal(await count(env, "SELECT COUNT(*) AS n FROM checks WHERE status = 'ok'"), 1);

  const again = fakeMessage({ ...CHECK, promptId: 2 });
  await handleQueue({ queue: 'legible-runs', messages: [again] }, env, {}, { fetch: async () => json({}, 500), now: NOW });
  assert.equal(again.acked, false);
  assert.deepEqual(again.retried, { delaySeconds: 30 });

  const unknown = fakeMessage({ kind: 'report', brandId: 1 });
  const empty = fakeMessage(null);
  await handleQueue({ queue: 'legible-runs', messages: [unknown, empty] }, env, {});
  assert.equal(unknown.acked, true);
  assert.equal(empty.acked, true);

  // Something thrown (a database error) hands the message back with a delay: 60 seconds after the first
  // delivery, 300 after every later one, in the run queue's consumer and the dead-letter queue's alike.
  const broken = { ...env, DB: { ...env.DB, prepare: () => { throw new Error('D1_ERROR: storage unavailable'); } } };
  for (const queue of ['legible-runs', 'legible-runs-staging', 'legible-runs-dlq', 'legible-runs-dlq-staging']) {
    for (const [attempts, delaySeconds] of [[1, 60], [2, 300], [3, 300], [4, 300]]) {
      const failed = fakeMessage({ ...CHECK, promptId: 2 }, attempts);
      await handleQueue({ queue, messages: [failed] }, broken, {});
      assert.equal(failed.acked, false, queue);
      assert.deepEqual(failed.retried, { delaySeconds }, `${queue} attempt ${attempts}`);
    }
  }
  const page = fakeMessage({ kind: 'fanout', brandId: 1, day: DAY, after: 0 }, 1);
  await handleQueue({ queue: 'legible-runs', messages: [page] }, broken, {});
  assert.deepEqual(page.retried, { delaySeconds: 60 });
});

test('queue: a dead-lettered check gets one failed row with error dead_letter, unless it already has a row', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  for (const queue of ['legible-runs-dlq', 'legible-runs-dlq-staging']) {
    const body = { ...CHECK, day: queue.endsWith('staging') ? '2026-11-16' : DAY };
    const message = fakeMessage(body, 1);
    const db = countD1(env.DB);
    await worker.queue({ queue, messages: [message] }, { ...env, DB: db }, {});
    assert.equal(message.acked, true);
    assert.equal(db.counter.calls, 2);
    const again = fakeMessage(body, 1);
    await worker.queue({ queue, messages: [again] }, env, {});
    assert.equal(again.acked, true);
  }
  assert.deepEqual(await rows(env, 'SELECT run_date, status, error FROM checks ORDER BY run_date'), [
    { run_date: DAY, status: 'failed', error: 'dead_letter' }, { run_date: '2026-11-16', status: 'failed', error: 'dead_letter' },
  ]);
  assert.deepEqual(await rows(env, 'SELECT day, failed FROM daily_rollups ORDER BY day'), [{ day: DAY, failed: 1 }, { day: '2026-11-16', failed: 1 }]);
  // An existing row is left alone; a fan-out message or a deleted prompt is acked without a row.
  assert.equal(await handleDeadLetter(env, CHECK), 'duplicate');
  assert.equal(await handleDeadLetter(env, { kind: 'fanout', brandId: 1, day: DAY, after: 0 }), 'logged');
  assert.equal(await handleDeadLetter(env, { ...CHECK, promptId: 99 }), 'gone');
  assert.equal(await handleDeadLetter(env, { kind: 'check' }), 'invalid');
  assert.equal(await handleDeadLetter(env, null), 'logged');
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks'), 2);
  // The dead-letter consumer never asks an engine: a check message there is not run.
  const message = fakeMessage({ ...CHECK, promptId: 2 });
  await worker.queue({ queue: 'legible-runs-dlq', messages: [message] }, env, {});
  assert.deepEqual(await rows(env, 'SELECT status, error FROM checks WHERE prompt_id = 2'), [{ status: 'failed', error: 'dead_letter' }]);
});

// --- scheduled() ---

test('scheduled: 06:00 enqueues; 03:00 runs cleanup, retention and the digest in that order; exports are in place', async () => {
  assert.equal(typeof worker.fetch, 'function');
  assert.equal(typeof worker.scheduled, 'function');
  assert.equal(typeof worker.queue, 'function');
  const env = makeEnv();
  await setup(env, SEED);

  assert.deepEqual(await runScheduled(CRON_DAILY, env, NOW), ['daily']);
  assert.deepEqual(env.RUN_QUEUE.sent, [{ kind: 'fanout', brandId: 1, day: DAY, after: 0 }]);

  const mail = [];
  const fetchFn = async (url, init) => { mail.push([url, JSON.parse(init.body)]); return json({ id: 'x' }); };
  const order = [];
  const db = env.DB;
  const spy = { ...env, DB: { ...db, prepare: sql => { order.push(sql.trim().split(/\s+/).slice(0, 3).join(' ')); return db.prepare(sql); }, batch: s => { order.push('batch'); return db.batch(s); } } };
  // NOW is a Sunday (UTC): since Phase 12G the 03:00 cron then also enqueues the week's crawler access checks.
  assert.deepEqual(await runScheduled(CRON_CLEANUP, spy, NOW, { fetch: fetchFn }), ['cleanup', 'cleanupTracking', 'digest', 'crawlers']);
  // The audit cleanup: one batch (the old-row delete and, Phase 12A-2, the stale preview rows marked failed), then
  // the rate-limit prune.
  assert.deepEqual(order.slice(0, 4), ['DELETE FROM audit_requests', 'UPDATE audit_requests SET', 'batch', 'DELETE FROM rate_limits']);
  assert.ok(order.indexOf('DELETE FROM mentions') > 1);
  assert.equal(mail.length, 1);
  assert.equal(mail[0][0], RESEND_URL);
  assert.equal(mail[0][1].subject, 'Legible daily checks: 2026-11-14');
  assert.deepEqual(env.RUN_QUEUE.sent.slice(1), [{ kind: 'crawler', brandId: 1 }], 'on a Sunday the 03:00 cron enqueues one crawler message per brand, nothing else');
  // Any other day it enqueues nothing.
  assert.deepEqual(await runScheduled(CRON_CLEANUP, env, NOW + 24 * 60 * 60 * 1000, { fetch: fetchFn }), ['cleanup', 'cleanupTracking', 'digest']);
  assert.equal(env.RUN_QUEUE.sent.length, 2, 'the 03:00 cron enqueues nothing on a weekday');
  env.RUN_QUEUE.sent.splice(1);

  // One step failing does not stop the next; an unknown cron does nothing.
  // The audit cleanup's writes fail (the digest's read of stale previews, Phase 12A-2, still works).
  const broken = { ...env, DB: { ...db, prepare: sql => { if (/^\s*(?:DELETE FROM|UPDATE) audit_requests/.test(sql)) throw new Error('D1_ERROR: no such table'); return db.prepare(sql); } } };
  assert.deepEqual(await runScheduled(CRON_CLEANUP, broken, NOW, { fetch: fetchFn }), ['cleanupTracking', 'digest', 'crawlers']);
  env.RUN_QUEUE.sent.splice(1); // that Sunday run's crawler message
  assert.deepEqual(await runScheduled('*/5 * * * *', env, NOW), []);

  // The exported handler hands the work to waitUntil and uses the event's own time.
  const waits = [];
  await worker.scheduled({ cron: CRON_DAILY, scheduledTime: Date.UTC(2026, 10, 20, 6) }, env, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  assert.equal(waits.length, 1);
  assert.deepEqual(env.RUN_QUEUE.sent[1], { kind: 'fanout', brandId: 1, day: '2026-11-20', after: 0 });
});

test('scheduled: the existing cleanup still makes exactly two D1 calls', async () => {
  const env = makeEnv();
  const db = countD1(env.DB);
  await cleanup({ ...env, DB: db }, NOW);
  assert.equal(db.counter.calls, 2);
});

// --- retention ---

async function addCheck(env, { accountId = 1, brandId = 1, promptId = 1, engine = 'anthropic', day, names = ['Harbour Lane Accounts'] }) {
  const res = await env.DB.prepare("INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, answer, named, cost_micros, created_at, mode) VALUES (?, ?, ?, ?, ?, 'ok', 'An answer.', 1, 100, ?, 'search')")
    .bind(accountId, brandId, promptId, engine, day, NOW).run();
  for (const name of names) {
    await env.DB.prepare('INSERT INTO mentions (check_id, brand_id, run_date, name, tracked) VALUES (?, ?, ?, ?, 0)').bind(res.meta.last_row_id, brandId, day, name).run();
  }
  await env.DB.prepare('INSERT INTO daily_rollups (brand_id, engine, day, category_checks, named) VALUES (?, ?, ?, 1, 1) ON CONFLICT DO NOTHING').bind(brandId, engine, day).run();
  await env.DB.prepare('INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (?, ?, ?, 1, 100) ON CONFLICT DO NOTHING').bind(accountId, engine, day).run();
}
const TABLES = ['accounts', 'brands', 'prompts', 'competitors', 'checks', 'mentions', 'daily_rollups', 'usage_daily'];
const tableCounts = async env => Object.fromEntries(await Promise.all(TABLES.map(async t => [t, await count(env, `SELECT COUNT(*) AS n FROM ${t}`)])));

test('retention: raw answers go after RAW_RETENTION_DAYS and daily counts after ROLLUP_RETENTION_DAYS', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  // NOW is 2026-11-15: 90 days back is 2026-08-17, 730 days back is 2024-11-15.
  await addCheck(env, { day: '2024-11-14' });
  await addCheck(env, { day: '2024-11-15' });
  await addCheck(env, { day: '2026-08-16', names: ['One Firm', 'Two Firm'] });
  await addCheck(env, { day: '2026-08-17' });
  await addCheck(env, { day: '2026-11-14' });
  const db = countD1(env.DB);
  const out = await cleanupTracking({ ...env, DB: db }, NOW);
  assert.deepEqual(out, { rawChecks: 3, rollups: 1, usage: 1, reports: 0, subscriptions: 0, loginTokens: 0, sessions: 0, accounts: 0, rounds: 3 });
  assert.equal(db.counter.calls, 3);
  assert.deepEqual((await rows(env, 'SELECT run_date FROM checks ORDER BY run_date')).map(r => r.run_date), ['2026-08-17', '2026-11-14']);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM mentions'), 2);
  assert.deepEqual((await rows(env, 'SELECT day FROM daily_rollups ORDER BY day')).map(r => r.day), ['2024-11-15', '2026-08-16', '2026-08-17', '2026-11-14']);
  assert.deepEqual((await rows(env, 'SELECT day FROM usage_daily ORDER BY day')).map(r => r.day), ['2024-11-15', '2026-08-16', '2026-08-17', '2026-11-14']);
  // A second run finds nothing.
  assert.deepEqual(await cleanupTracking(env, NOW), { rawChecks: 0, rollups: 0, usage: 0, reports: 0, subscriptions: 0, loginTokens: 0, sessions: 0, accounts: 0, rounds: 3 });
});

test('retention: an empty or invalid period switches that part off', async () => {
  assert.equal(retentionDays('90'), 90);
  for (const v of ['', undefined, '0', '-5', 'abc']) assert.equal(retentionDays(v), null, String(v));
  const env = makeEnv({ RAW_RETENTION_DAYS: '', ROLLUP_RETENTION_DAYS: '0', CANCELLED_RETENTION_DAYS: undefined });
  await setup(env, { ...SEED, status: 'canceled' }, NOW - 400 * 86400000);
  await addCheck(env, { day: '2020-01-01' });
  const before = await tableCounts(env);
  // One D1 call remains with every period off: the expired sign-in rows, which no retention var governs.
  assert.deepEqual(await cleanupTracking(env, NOW), { rawChecks: 0, rollups: 0, usage: 0, reports: 0, subscriptions: 0, loginTokens: 0, sessions: 0, accounts: 0, rounds: 1 });
  assert.deepEqual(await tableCounts(env), before);
});

test('retention: an account inactive longer than CANCELLED_RETENTION_DAYS is purged child-first; others are untouched', async () => {
  const env = makeEnv();
  const day = 86400000;
  await setup(env, { ...SEED, email: 'gone@brand.test', status: 'canceled' }, NOW - 31 * day); // inactive 31 days: purged
  await setup(env, { ...SEED, email: 'recent@brand.test', status: 'canceled' }, NOW - 29 * day); // inactive 29 days: kept
  await setup(env, { ...SEED, email: 'live@brand.test' }, NOW - 400 * day); // active: kept
  for (const [accountId, brandId, promptId] of [[1, 1, 1], [2, 2, 3], [3, 3, 5]]) {
    await addCheck(env, { accountId, brandId, promptId, day: '2026-11-10' });
    await addCheck(env, { accountId, brandId, promptId, day: '2026-11-11', engine: 'openai' });
  }
  assert.deepEqual(await tableCounts(env), { accounts: 3, brands: 3, prompts: 6, competitors: 6, checks: 6, mentions: 6, daily_rollups: 6, usage_daily: 6 });
  const db = countD1(env.DB);
  const out = await cleanupTracking({ ...env, DB: db }, NOW);
  assert.equal(out.accounts, 1);
  assert.equal(out.rawChecks, 2);
  assert.equal(db.counter.calls, 4, 'raw round, counts, account list, one purge batch');
  assert.deepEqual(await tableCounts(env), { accounts: 2, brands: 2, prompts: 4, competitors: 4, checks: 4, mentions: 4, daily_rollups: 4, usage_daily: 4 });
  assert.deepEqual((await rows(env, 'SELECT email FROM accounts ORDER BY id')).map(r => r.email), ['recent@brand.test', 'live@brand.test']);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks WHERE account_id = 1'), 0);
  // An account that became runnable again has no inactive_since and is never purged.
  await env.DB.prepare('UPDATE accounts SET inactive_since = NULL WHERE id = 2').run();
  assert.equal((await cleanupTracking(env, NOW + 365 * day)).accounts, 0);
});

test('retention: a large backlog is deleted in bounded chunks over several runs, inside the query budget', async () => {
  const env = makeEnv();
  await setup(env, { ...SEED, status: 'canceled' }, NOW - 40 * 86400000);
  // 4,500 checks for the inactive account: more than one run's purge can take if rounds were unbounded.
  env.DB.sqlite.exec('BEGIN');
  const insert = env.DB.sqlite.prepare("INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, created_at) VALUES (1, 1, 1, ?, ?, 'ok', 0)");
  const mention = env.DB.sqlite.prepare("INSERT INTO mentions (check_id, brand_id, run_date, name) VALUES (?, 1, ?, 'A Firm')");
  for (let i = 0; i < 4500; i++) {
    const date = new Date(Date.UTC(2026, 9, 1) + Math.floor(i / 100) * 86400000).toISOString().slice(0, 10);
    const info = insert.run(`e${i % 100}`, date);
    mention.run(Number(info.lastInsertRowid), date);
  }
  env.DB.sqlite.exec('COMMIT');
  const db = countD1(env.DB);
  const out = await cleanupTracking({ ...env, DB: db }, NOW);
  assert.equal(out.accounts, 1);
  assert.equal(out.rawChecks, 4500);
  assert.equal(db.counter.calls, 1 + 1 + 1 + 3, 'three purge rounds of at most 2,000 checks');
  assert.ok(RAW_ROUNDS + 1 + 1 + PURGE_ROUNDS + 2 + 2 < 50, 'cleanup, retention and the digest fit in 50 D1 calls');
  assert.deepEqual(await tableCounts(env), { accounts: 0, brands: 0, prompts: 0, competitors: 0, checks: 0, mentions: 0, daily_rollups: 0, usage_daily: 0 });
});

// --- digest ---

test('digest: counts by engine and status, spend, brands left out, rows and the queue estimate', async () => {
  const env = makeEnv({ DAILY_CHECK_CAP: '5' });
  await setup(env, { ...SEED, tier: 'growth' });
  const add = (promptId, engine, status, error, cost = 0) => env.DB.prepare(
    "INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, error, cost_micros, created_at, mode) VALUES (1, 1, ?, ?, ?, ?, ?, ?, ?, 'search')"
  ).bind(promptId, engine, '2026-11-14', status, error, cost, NOW).run();
  await add(1, 'anthropic', 'ok', null, 1266);
  await add(2, 'anthropic', 'ok', null, 1266);
  await add(1, 'openai', 'ok', null, 250);
  await add(2, 'openai', 'failed', 'openai_429');
  await add(1, 'perplexity', 'skipped', 'cost_cap');
  await add(2, 'perplexity', 'skipped', 'unconfigured');
  await add(1, 'gemini', 'failed', 'dead_letter');
  await add(2, 'gemini', 'ok', null, 367);
  await env.DB.prepare("INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, created_at, mode) VALUES (1, 1, 1, 'anthropic', '2026-11-13', 'ok', 0, 'search')").run();
  for (const [engine, calls, micros] of [['anthropic', 2, 2532], ['openai', 1, 250], ['gemini', 1, 367]]) {
    await env.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (1, ?, '2026-11-14', ?, ?)").bind(engine, calls, micros).run();
  }
  const db = countD1(env.DB);
  const digest = await buildDigest({ ...env, DB: db }, NOW);
  assert.equal(db.counter.calls, 2, 'one batch and the plan query');
  assert.equal(digest.checks, 8);
  assert.equal(digest.day, '2026-11-14');
  assert.equal(digest.subject, 'Legible daily checks: 2026-11-14');
  assert.deepEqual(digest.lines, [
    'Daily checks for 2026-11-14 (UTC)',
    "Checks: 8 (ok 4, failed 2, skipped 2), all with live web search; citations: 0; checks citing the brand's own site: 0",
    'Stored versus planned at the current setup: 8 of 0',
    'Answers: 4 (ok 4) across 8 checks',
    'Claude: 2 ok, 0 failed, 0 skipped, spend $0.0025',
    'ChatGPT (via API): 1 ok, 1 failed, 0 skipped, spend $0.0003',
    'Perplexity: 0 ok, 0 failed, 2 skipped, spend $0.0000',
    'Gemini: 1 ok, 1 failed, 0 skipped, spend $0.0004',
    'Dead letter (ran out of deliveries): 1',
    'Skipped by a cost cap: 1',
    'Skipped, engine not configured: 1',
    'Skipped, engine cannot search (no_search): 0',
    'Skipped, answered without searching (no_search_used): 0',
    'Spend: $0.0031 (checks $0.0031; Free previews: $0.0000; estimated from token counts; DAILY_SPEND_CAP_USD is 20)',
    'Spend by engine: Claude $0.0025, ChatGPT (via API) $0.0003, Gemini $0.0004',
    'Other names found by AI: 0 answers; by the rule: 0 answers. Name-cleaning spend: $0.0000 (part of the spend above)',
    'Brands left out by DAILY_CHECK_CAP (5 checks a day), at the current setup: 1',
    'Free previews left unfinished (stale), requested 2026-11-13 or 2026-11-14: 0',
    'Rows in checks: 9',
    'Database size: not reported here; see the row count above',
    'Estimated queue operations: 33 (3 x 11 messages: 8 checks, 1 fan-out pages, 2 retries). This is an estimate; the exact figure is in the Cloudflare dashboard under Queues.',
  ]);
  // A given day is reported instead of yesterday.
  assert.equal((await buildDigest(env, NOW, '2026-11-13')).lines[1], "Checks: 1 (ok 1, failed 0, skipped 0), all with live web search; citations: 0; checks citing the brand's own site: 0");
});

test('digest (Phase 12A): a warning line when the day\'s spend is above 70% of DAILY_SPEND_CAP_USD, after the spend line; none at 70% or below, or with no cap', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  await env.DB.prepare("INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, cost_micros, created_at) VALUES (1, 1, 1, 'anthropic', '2026-11-14', 'ok', 71000000, ?)").bind(NOW).run();
  await env.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (1, 'anthropic', '2026-11-14', 1, 71000000)").run();
  const warning = l => l.startsWith('Spend is ');
  // $71 of $100: 71%.
  let lines = (await buildDigest({ ...env, DAILY_SPEND_CAP_USD: '100' }, NOW)).lines;
  const at = lines.findIndex(warning);
  assert.equal(lines[at], 'Spend is 71% of the DAILY_SPEND_CAP_USD: above 70%. At the cap, the day\'s remaining checks are skipped (cost_cap).');
  assert.ok(lines[at - 1].startsWith('Spend: $71.0000'), 'right after the spend line');
  // Over the cap itself, the share is still given.
  lines = (await buildDigest({ ...env, DAILY_SPEND_CAP_USD: '50' }, NOW)).lines;
  assert.ok(lines.includes('Spend is 142% of the DAILY_SPEND_CAP_USD: above 70%. At the cap, the day\'s remaining checks are skipped (cost_cap).'));
  // Exactly 70%, below it, and an unset or zero cap: no line.
  for (const cap of [String(71 / 0.7), '1000', '', '0', 'x']) {
    assert.ok(!(await buildDigest({ ...env, DAILY_SPEND_CAP_USD: cap }, NOW)).lines.some(warning), cap);
  }
});

test('digest: database size when D1 reports it, the Workers Paid line above 7,000 operations, and an empty day', async () => {
  const env = makeEnv();
  await setup(env, { email: 'pro@brand.test', tier: 'pro', limits: { prompts: 300 }, brands: [brand('pro.example', 300)] });
  // 600 prompts' worth of checks on 4 engines: 2,400 checks and 12 pages.
  env.DB.sqlite.exec('BEGIN');
  const insert = env.DB.sqlite.prepare("INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, created_at) VALUES (1, 1, ?, ?, '2026-11-14', 'ok', 0)");
  for (let p = 1; p <= 300; p++) for (const e of ['anthropic', 'openai', 'perplexity', 'gemini', 'e5', 'e6', 'e7', 'e8']) insert.run(p, e);
  env.DB.sqlite.exec('COMMIT');
  const sized = { ...env, DB: { ...env.DB, batch: async s => (await env.DB.batch(s)).map(r => ({ ...r, meta: { ...r.meta, size_after: 52428800 } })) } };
  const lines = (await buildDigest(sized, NOW)).lines;
  assert.ok(lines.includes('Database size: 50.0 MB (D1 Free allows 500 MB per database)'));
  assert.ok(lines.includes('Estimated queue operations: 7236 (3 x 2412 messages: 2400 checks, 12 fan-out pages, 0 retries). This is an estimate; the exact figure is in the Cloudflare dashboard under Queues.'));
  assert.equal(lines[lines.length - 1], 'That is above 7000 operations in a day: it is time to move to Workers Paid.');
  assert.ok(lines.includes('e5: 300 ok, 0 failed, 0 skipped, spend $0.0000'), 'an engine id outside the registry is still listed, after the known ones');

  const empty = makeEnv();
  const quiet = (await buildDigest(empty, NOW)).lines;
  assert.equal(quiet[1], "Checks: 0 (ok 0, failed 0, skipped 0), all with live web search; citations: 0; checks citing the brand's own site: 0");
  assert.equal(quiet.length, 17, 'no engine lines and no Workers Paid line');
  assert.equal(quiet[2], 'Stored versus planned at the current setup: 0 of 0');
  assert.equal(lines[2], 'Stored versus planned at the current setup: 2400 of 1200');
  assert.ok(!quiet.some(l => /Workers Paid/.test(l)));
});

test('digest: one email to OWNER_NOTIFY_EMAIL, escaped; a failed send or no address is not an error', async () => {
  const env = makeEnv();
  const mail = [];
  let out = await sendDigest(env, NOW, async (url, init) => { mail.push([url, init, JSON.parse(init.body)]); return json({ id: 'x' }); });
  assert.equal(out.sent, true);
  assert.equal(mail.length, 1);
  const [url, init, body] = mail[0];
  assert.equal(url, RESEND_URL);
  assert.equal(init.headers.Authorization, 'Bearer fake-resend-key');
  assert.deepEqual(body.to, ['owner@legible.test']);
  assert.equal(body.subject, 'Legible daily checks: 2026-11-14');
  assert.equal(body.text, out.lines.join('\n'));
  assert.match(body.html, /^<p>Daily checks for 2026-11-14 \(UTC\)<br>/);
  assert.ok(!/<(?!\/?p>|br>)/.test(body.html), 'only the paragraph and line breaks are markup');

  out = await sendDigest(env, NOW, async () => json({}, 500));
  assert.equal(out.sent, false);
  let called = 0;
  out = await sendDigest({ ...env, OWNER_NOTIFY_EMAIL: '' }, NOW, async () => { called += 1; return json({}); });
  assert.equal(out.sent, false);
  assert.equal(called, 0);
});

// --- POST /api/admin/trigger ---

const triggerReq = (body, token = 'fake-admin-token') => new Request('https://site.test/api/admin/trigger', {
  method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
});

test('trigger: owner only, routed without an Origin, bad input refused', async () => {
  const env = makeEnv();
  assert.equal((await worker.fetch(triggerReq({ job: 'daily' }, null), env, {})).status, 401);
  assert.equal((await worker.fetch(triggerReq({ job: 'daily' }, 'wrong'), env, {})).status, 401);
  assert.equal((await worker.fetch(triggerReq({ job: 'daily' }), { ...env, ADMIN_API_TOKEN: '' }, {})).status, 503);
  assert.equal((await worker.fetch(new Request('https://site.test/api/admin/trigger'), env, {})).status, 405);
  for (const [body, error] of [[{ job: 'weekly' }, 'invalid_job'], [{}, 'invalid_job'], [{ job: 'daily', day: 'today' }, 'invalid_day'], [{ job: 'digest', day: 20261115 }, 'invalid_day']]) {
    const res = await worker.fetch(triggerReq(body), env, {});
    assert.equal(res.status, 400, error);
    const out = await res.json();
    assert.equal(out.error, error);
    if (error === 'invalid_job') assert.deepEqual(out.allowed, ['daily', 'cleanup', 'digest', 'monthly']);
  }
  assert.equal(env.RUN_QUEUE.sent.length, 0);
});

test('trigger: daily enqueues and answers with brands included, brands left out and checks planned', async () => {
  const env = makeEnv({ DAILY_CHECK_CAP: '10' });
  await setup(env, SEED, NOW - 2000);
  await setup(env, { email: 'second@brand.test', tier: 'starter', brands: [brand('second.example', 2)] }, NOW - 1000);
  let res = await handleAdminTrigger(triggerReq({ job: 'daily' }), env, {}, { now: NOW });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, job: 'daily', enabled: true, day: DAY, brands: 1, leftOut: 1, checksPlanned: 6 });
  assert.deepEqual(env.RUN_QUEUE.sent, [{ kind: 'fanout', brandId: 1, day: DAY, after: 0 }]);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks'), 0, 'enqueue only: the queue runs the checks');
  // The run date may be today or yesterday (UTC) and nothing else: the spend caps are counted per run date.
  res = await handleAdminTrigger(triggerReq({ job: 'daily', day: '2026-11-14' }), env, {}, { now: NOW });
  assert.equal((await res.json()).day, '2026-11-14');
  for (const day of ['2026-11-16', '2026-11-13', '2026-11-20', '2025-11-15']) {
    res = await handleAdminTrigger(triggerReq({ job: 'daily', day }), env, {}, { now: NOW });
    assert.equal(res.status, 400, day);
    assert.deepEqual(await res.json(), { ok: false, error: 'invalid_day', allowed: [DAY, '2026-11-14'] });
  }
  // The switch still applies.
  res = await handleAdminTrigger(triggerReq({ job: 'daily' }), { ...env, TRACKING_ENABLED: 'false' }, {}, { now: NOW });
  assert.deepEqual(await res.json(), { ok: true, job: 'daily', enabled: false, day: DAY, brands: 0, leftOut: 0, checksPlanned: 0 });
  assert.equal(env.RUN_QUEUE.sent.length, 2);
});

test('trigger: cleanup and digest run inline and answer with a summary; a failure is JSON 500', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  await addCheck(env, { day: '2026-01-01' });
  await addCheck(env, { day: '2026-11-14' });
  await env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES ('ip:x', 0, 1)").run();
  let res = await worker.fetch(triggerReq({ job: 'cleanup' }), env, {});
  assert.equal(res.status, 200);
  const cleaned = await res.json();
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.job, 'cleanup');
  assert.equal(cleaned.tracking.rawChecks, 1);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM rate_limits'), 0, 'the audit cleanup ran too');

  const mail = [];
  res = await handleAdminTrigger(triggerReq({ job: 'digest' }), env, {}, { now: NOW, fetch: async (url, init) => { mail.push(JSON.parse(init.body)); return json({ id: 'x' }); } });
  const digest = await res.json();
  assert.equal(digest.ok, true);
  assert.equal(digest.sent, true);
  assert.equal(digest.day, '2026-11-14');
  assert.equal(digest.lines[1], "Checks: 1 (ok 1, failed 0, skipped 0), all with live web search; citations: 0; checks citing the brand's own site: 0");
  assert.equal(mail.length, 1);
  assert.equal(mail[0].text, digest.lines.join('\n'));
  res = await handleAdminTrigger(triggerReq({ job: 'digest', day: '2026-01-01' }), env, {}, { now: NOW, fetch: async () => json({ id: 'x' }) });
  assert.equal((await res.json()).subject, 'Legible daily checks: 2026-01-01');

  const broken = { ...env, DB: { ...env.DB, batch: async () => { throw new Error('D1_ERROR: no such table: checks'); } } };
  res = await handleAdminTrigger(triggerReq({ job: 'digest' }), broken, {}, { now: NOW });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { ok: false, error: 'trigger_failed', job: 'digest' });
});

// --- Revision: review findings ---

test('findings: isMentionedAny normalises the answer, guards the domain, ignores closing punctuation, and holds short aliases to their case', () => {
  // (a) the domain is not named from inside another host name.
  const apple = { name: 'Orchard Devices', domain: 'apple.com' };
  assert.equal(isMentionedAny('Try pineapple.com for fruit.', apple), false);
  assert.equal(isMentionedAny('See shop.apple.com today.', apple), false, 'preceded by a dot');
  assert.equal(isMentionedAny('See my-apple.com today.', apple), false, 'preceded by a hyphen');
  assert.equal(isMentionedAny('See 4apple.com today.', apple), false, 'preceded by a digit');
  assert.equal(isMentionedAny('See apple.com today.', apple), true);
  assert.equal(isMentionedAny('See (Apple.com) or https://www.apple.com/shop.', apple), true);
  // (b) a name or alias that ends in punctuation also matches without it.
  const ledger = { name: 'Sample Ledger Co.', aliases: ['Ledger Inc.'], domain: 'sampleledger.example' };
  assert.equal(isMentionedAny('Sample Ledger Co is one option.', ledger), true);
  assert.equal(isMentionedAny('Sample Ledger Co. is one option.', ledger), true);
  assert.equal(isMentionedAny('Ledger Inc, among others.', ledger), true);
  assert.equal(isMentionedAny('Sample Ledger Company is another firm.', ledger), false);
  // (c) an alias of 3 characters or fewer matches in its own case only, as a whole word.
  const short = { name: 'International Tooling', aliases: ['ITL', 'Tooling Intl'] };
  assert.equal(isMentionedAny('ITL is well regarded.', short), true);
  assert.equal(isMentionedAny('Ask for it; itl is not a word.', short), false);
  assert.equal(isMentionedAny('The ITLX group.', short), false);
  assert.equal(isMentionedAny('tooling intl is fine.', short), true, 'longer aliases ignore case');
  // (d) the answer is NFC-normalised, as the names entered at setup are.
  assert.equal(isMentionedAny('Café Uno is nearby.', { name: 'Café Uno' }), true);
});

test('findings: extractNames max of 0 gives none; null, undefined or NaN mean the default 5', () => {
  const answer = Array.from({ length: 8 }, (_, i) => `- Firm Number${i + 1}: text`).join('\n');
  assert.deepEqual(extractNames(answer, { max: 0 }), []);
  assert.deepEqual(extractNames(answer, { max: -1 }), []);
  for (const max of [null, undefined, NaN, '3']) assert.equal(extractNames(answer, { max }).length, 5, String(max));
  assert.equal(extractNames(answer, { max: 1 }).length, 1);
});

test('isDay refuses dates that do not exist', () => {
  for (const v of ['2026-02-30', '2026-04-31', '2025-02-29', '2026-00-10', '2026-11-00']) assert.equal(isDay(v), false, v);
  for (const v of ['2026-02-28', '2028-02-29', '2026-12-31']) assert.equal(isDay(v), true, v);
});

test('enqueueDaily: DAILY_CHECK_CAP is per day, so checks already stored for the day come off the allowance', async () => {
  const env = makeEnv({ DAILY_CHECK_CAP: '10' });
  await setup(env, SEED, NOW - 2000); // 6 checks
  await setup(env, { email: 'second@brand.test', tier: 'starter', brands: [brand('second.example', 1)] }, NOW - 1000); // 3 checks
  let plan = await planDaily(env, DAY);
  assert.deepEqual([plan.cap, plan.stored, plan.allowance, plan.planned, plan.leftOut.length], [10, 0, 10, 9, 0]);
  // The cron's run stores its 6 checks for brand 1. A manual trigger the same day has 4 left: brand 1 no longer fits.
  for (const [promptId, engine] of [[1, 'anthropic'], [1, 'openai'], [1, 'gemini'], [2, 'anthropic'], [2, 'openai'], [2, 'gemini']]) {
    await env.DB.prepare("INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, created_at) VALUES (1, 1, ?, ?, ?, 'ok', 0)").bind(promptId, engine, DAY).run();
  }
  const db = countD1(env.DB);
  const out = await enqueueDaily({ ...env, DB: db }, NOW);
  assert.equal(db.counter.calls, 1, 'the plan and the stored count share one batch');
  assert.deepEqual(out, { enabled: true, day: DAY, brands: 0, leftOut: 2, checksPlanned: 0 });
  assert.equal(env.RUN_QUEUE.sent.length, 0);
  // Another day starts from the whole cap, and so does the plan without a day (the digest's).
  assert.equal((await planDaily(env, '2026-11-16')).planned, 9);
  plan = await planDaily(env);
  assert.deepEqual([plan.stored, plan.allowance, plan.planned], [0, 10, 9]);
});

test('check: a brand prompt stores no other names and needs no competitor query', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const body = { ...CHECK, promptId: 2 };
  const db = countD1(env.DB);
  const answer = 'Sample Ledger Co. offers:\n- Bookkeeping: monthly\n- Payroll: weekly\n- Example Books: a partner';
  assert.equal(await handleCheck({ ...env, DB: db }, body, fakeMessage(body), { fetch: async () => claudeCited(answer, OWN), now: NOW }), 'ok');
  assert.equal(db.counter.calls, 2, 'load and one batch');
  assert.deepEqual(await rows(env, 'SELECT recognised, named FROM checks'), [{ recognised: 1, named: null }]);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM mentions'), 0);
});

test('check: a prompt or brand deactivated since the fan-out is acked without a row or an engine call', async () => {
  const never = { fetch: async () => { throw new Error('must not be called'); }, now: NOW };
  let env = makeEnv();
  await setup(env, SEED);
  await env.DB.prepare('UPDATE prompts SET active = 0 WHERE id = 1').run();
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), never), 'stopped');
  const other = { ...CHECK, promptId: 2 };
  assert.equal(await handleCheck(env, other, fakeMessage(other), { fetch: async () => claudeCited('Sample Ledger Co. is a firm.', OWN), now: NOW }), 'ok', 'the other prompt still runs');
  env = makeEnv();
  await setup(env, SEED);
  await env.DB.prepare('UPDATE brands SET active = 0 WHERE id = 1').run();
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), never), 'stopped');
  // An engine dropped from the plan since the fan-out.
  env = makeEnv();
  await setup(env, SEED);
  assert.equal(await handleCheck({ ...env, ENGINES_STARTER: 'openai,gemini' }, CHECK, fakeMessage(CHECK), never), 'stopped');
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks'), 0);
  // Through the queue handler the message is acked.
  const message = fakeMessage(CHECK);
  await handleQueue({ queue: 'legible-runs', messages: [message] }, { ...env, ENGINES_STARTER: 'openai,gemini' }, {}, never);
  assert.equal(message.acked, true);
});

test('check: costCapUsd in the account limits overrides the tier cap', async () => {
  const never = { fetch: async () => { throw new Error('must not be called'); }, now: NOW };
  const env = makeEnv();
  await setup(env, { ...SEED, limits: { costCapUsd: 20 } });
  await env.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (1, 'openai', '2026-11-03', 1, 16000000)").run();
  // $16 this month: over Starter's $15, under the account's own $20.
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), { fetch: async () => claudeOk('An answer.'), now: NOW }), 'ok');
  // Lowered below the spend: skipped.
  const lowered = await setup(env, { ...SEED, limits: { costCapUsd: 16 } });
  assert.deepEqual(lowered.account.limitsOverride, { costCapUsd: 16 });
  assert.deepEqual(lowered.account.limits, { prompts: 15, engines: 4, brands: 1, competitors: 10 });
  const second = { ...CHECK, promptId: 2 };
  assert.equal(await handleCheck(env, second, fakeMessage(second), never), 'skipped');
  // Setup refuses a cap that is not a number of at least 0.
  for (const costCapUsd of [-1, '20', null]) {
    const res = await handleAdminAccounts(
      new Request('https://site.test/api/admin/accounts', { method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: JSON.stringify({ ...SEED, limits: { costCapUsd } }) }),
      env, {}, { now: NOW },
    );
    assert.equal(res.status, 400, String(costCapUsd));
    assert.equal((await res.json()).error, 'invalid_limits');
  }
});

// --- A retry run (trigger daily --retry) ---

test('retry run: the flag travels from the trigger through the fan-out to each check message', async () => {
  const env = makeEnv();
  await setup(env, { email: 'pro@brand.test', tier: 'pro', brands: [brand('pro.example', 30)] });
  const res = await handleAdminTrigger(triggerReq({ job: 'daily', retry: true }), env, {}, { now: NOW });
  assert.deepEqual(await res.json(), { ok: true, job: 'daily', enabled: true, day: DAY, brands: 1, leftOut: 0, checksPlanned: 120, retry: true });
  assert.deepEqual(env.RUN_QUEUE.sent, [{ kind: 'fanout', brandId: 1, day: DAY, after: 0, retry: true }]);
  const first = await handleFanout(env, env.RUN_QUEUE.sent.shift());
  assert.equal(first.next, true);
  const next = env.RUN_QUEUE.sent.pop();
  assert.deepEqual(next, { kind: 'fanout', brandId: 1, day: DAY, after: 25, retry: true });
  assert.ok(env.RUN_QUEUE.sent.every(m => m.kind === 'check' && m.retry === true));
  // Without the flag no message carries it, and only a boolean on the daily job is accepted.
  env.RUN_QUEUE.sent.length = 0;
  await handleAdminTrigger(triggerReq({ job: 'daily', retry: false }), env, {}, { now: NOW });
  assert.deepEqual(env.RUN_QUEUE.sent, [{ kind: 'fanout', brandId: 1, day: DAY, after: 0 }]);
  await handleFanout(env, env.RUN_QUEUE.sent.shift());
  assert.ok(env.RUN_QUEUE.sent.every(m => !('retry' in m)));
  for (const body of [{ job: 'daily', retry: 'yes' }, { job: 'daily', retry: 1 }, { job: 'digest', retry: true }, { job: 'cleanup', retry: true }]) {
    const bad = await handleAdminTrigger(triggerReq(body), env, {}, { now: NOW });
    assert.equal(bad.status, 400, JSON.stringify(body));
    assert.equal((await bad.json()).error, 'invalid_retry');
  }
});

test('retry run: a failed or skipped row is replaced in one batch; an ok row never is; without the flag nothing changes', async () => {
  const env = makeEnv({ COST_CAP_USD_STARTER: '0' });
  await setup(env, SEED);
  const never = { fetch: async () => { throw new Error('must not be called'); }, now: NOW };
  const good = { fetch: async () => claudeOk('1. **Sample Ledger** - a local firm\n2. **Harbour Lane Accounts** - nearby'), now: NOW + 1000 };
  const RETRY = { ...CHECK, retry: true };

  // Skipped by the cost cap; the cap is then raised.
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), never), 'skipped');
  const raised = { ...env, COST_CAP_USD_STARTER: '15' };
  assert.equal(await handleCheck(raised, CHECK, fakeMessage(CHECK), never), 'duplicate', 'without the flag the skipped row stands');
  const db = countD1(env.DB);
  assert.equal(await handleCheck({ ...raised, DB: db }, RETRY, fakeMessage(RETRY), good), 'ok');
  assert.equal(db.counter.calls, 3, 'load, competitors and one batch that removes the old row and stores the new one');
  assert.deepEqual(await rows(env, 'SELECT status, error, named, created_at FROM checks'), [{ status: 'ok', error: null, named: 1, created_at: NOW + 1000 }]);
  assert.deepEqual(await rows(env, 'SELECT category_checks, named, failed, skipped FROM daily_rollups'), [{ category_checks: 1, named: 1, failed: 0, skipped: 0 }]);
  assert.deepEqual(await rows(env, 'SELECT m.name FROM mentions m JOIN checks c ON c.id = m.check_id'), [{ name: 'Harbour Lane Accounts' }]);
  assert.deepEqual(await rows(env, 'SELECT calls FROM usage_daily'), [{ calls: 1 }]);

  // The ok row is never replaced, flag or not.
  assert.equal(await handleCheck(raised, RETRY, fakeMessage(RETRY), never), 'duplicate');
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks'), 1);

  // A failed row, retried while the engine still fails: replaced by the new failure, counted once.
  const second = { ...CHECK, promptId: 2 };
  const down = { fetch: async () => json({}, 401), now: NOW };
  assert.equal(await handleCheck(raised, second, fakeMessage(second), down), 'failed');
  const firstId = await env.DB.prepare('SELECT id FROM checks WHERE prompt_id = 2').first('id');
  assert.equal(await handleCheck(raised, { ...second, retry: true }, fakeMessage(second), { fetch: async () => json({}, 403), now: NOW }), 'failed');
  const replaced = await rows(env, 'SELECT id, status, error FROM checks WHERE prompt_id = 2');
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].error, 'anthropic_403');
  assert.notEqual(replaced[0].id, firstId);
  assert.deepEqual(await rows(env, 'SELECT category_checks, brand_checks, failed, skipped, search_failed, search_skipped FROM daily_rollups'), [{ category_checks: 1, brand_checks: 0, failed: 1, skipped: 0, search_failed: 1, search_skipped: 0 }]);
  // A retryable error on a retry message leaves the old row in place until the delayed attempt.
  const again = fakeMessage({ ...second, retry: true }, 1);
  assert.equal(await handleCheck(raised, again.body, again, { fetch: async () => json({}, 503), now: NOW }), 'retry');
  assert.deepEqual(await rows(env, 'SELECT error FROM checks WHERE prompt_id = 2'), [{ error: 'anthropic_403' }]);
  // Then it succeeds: failed goes back to 0 and the brand check is counted.
  assert.equal(await handleCheck(raised, { ...second, retry: true }, fakeMessage(second, 2), { fetch: async () => claudeCited('Sample Ledger Co. is a firm.', OWN), now: NOW }), 'ok');
  assert.deepEqual(await rows(env, 'SELECT category_checks, brand_checks, recognised, failed, skipped FROM daily_rollups'), [{ category_checks: 1, brand_checks: 1, recognised: 1, failed: 0, skipped: 0 }]);
});

test('retry run: two deliveries racing to replace the same row store one result and take one off the counter', async () => {
  const env = makeEnv({ ANTHROPIC_API_KEY: '' });
  await setup(env, SEED);
  const RETRY = { ...CHECK, retry: true };
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), { now: NOW }), 'skipped');
  const old = await env.DB.prepare('SELECT id, status FROM checks').first();
  const keyed = { ...env, ANTHROPIC_API_KEY: 'fake-anthropic-key' };
  const good = { fetch: async () => claudeOk('Sample Ledger Co. is one option.'), now: NOW };
  assert.equal(await handleCheck(keyed, RETRY, fakeMessage(RETRY), good), 'ok');
  // The second delivery read the row before the first replaced it: it still sees the old id and status.
  const stale = { ...keyed, DB: { ...env.DB, prepare: sql => env.DB.prepare(/AS done_status/.test(sql)
    ? sql.replace('SELECT c.id FROM checks c', `SELECT ${old.id} FROM checks c`).replace('SELECT c.status FROM checks c', "SELECT 'skipped' FROM checks c")
    : sql) } };
  assert.equal(await handleCheck(stale, RETRY, fakeMessage(RETRY), good), 'duplicate');
  assert.deepEqual(await rows(env, 'SELECT status FROM checks'), [{ status: 'ok' }]);
  assert.deepEqual(await rows(env, 'SELECT category_checks, named, failed, skipped FROM daily_rollups'), [{ category_checks: 1, named: 1, failed: 0, skipped: 0 }]);
  assert.deepEqual(await rows(env, 'SELECT calls FROM usage_daily'), [{ calls: 1 }]);
});

// --- Trigger days, the quiet digest, retention guards ---

test('trigger: digest takes any day up to today, cleanup takes no day, and impossible dates are refused', async () => {
  const env = makeEnv();
  const deps = { now: NOW, fetch: async () => json({ id: 'x' }) };
  for (const day of ['2026-11-15', '2026-11-14', '2025-01-01']) {
    const res = await handleAdminTrigger(triggerReq({ job: 'digest', day }), env, {}, deps);
    assert.equal(res.status, 200, day);
    const out = await res.json();
    assert.deepEqual(Object.keys(out), ['ok', 'job', 'day', 'subject', 'lines', 'sent']);
    assert.equal(out.day, day);
  }
  for (const body of [{ job: 'digest', day: '2026-11-16' }, { job: 'digest', day: '2026-02-30' }, { job: 'daily', day: '2026-02-30' }, { job: 'cleanup', day: '2026-11-15' }, { job: 'cleanup', day: 'x' }]) {
    const res = await handleAdminTrigger(triggerReq(body), env, {}, deps);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((await res.json()).error, 'invalid_day');
  }
});

test('digest: the 03:00 cron sends nothing while tracking is off and the day has no checks', async () => {
  const mail = [];
  const fetchFn = async (url, init) => { mail.push(JSON.parse(init.body)); return json({ id: 'x' }); };
  const env = makeEnv({ TRACKING_ENABLED: 'false' });
  await setup(env, SEED);
  // NOW is a Sunday: the crawler step (Phase 12G) runs and, with tracking off, enqueues nothing.
  assert.deepEqual(await runScheduled(CRON_CLEANUP, env, NOW, { fetch: fetchFn }), ['cleanup', 'cleanupTracking', 'digest', 'crawlers']);
  assert.equal(mail.length, 0);
  assert.equal(env.RUN_QUEUE.sent.length, 0);
  let out = await sendDigest(env, NOW, fetchFn, undefined, { quietWhenOff: true });
  assert.deepEqual([out.sent, out.skipped, out.checks], [false, true, 0]);
  // A day that has rows is still reported after the switch is turned off.
  await addCheck(env, { day: '2026-11-14' });
  await runScheduled(CRON_CLEANUP, env, NOW, { fetch: fetchFn });
  assert.equal(mail.length, 1);
  // Tracking on: an empty day is reported, because zero checks is then news.
  const on = makeEnv();
  await runScheduled(CRON_CLEANUP, on, NOW, { fetch: fetchFn });
  assert.equal(mail.length, 2);
  // The owner's trigger is unconditional.
  out = await sendDigest(makeEnv({ TRACKING_ENABLED: 'false' }), NOW, fetchFn);
  assert.deepEqual([out.sent, out.skipped], [true, false]);
  assert.equal(mail.length, 3);
});

test('digest: a shortfall against the plan is shown as missing checks', async () => {
  const env = makeEnv();
  await setup(env, SEED); // 2 prompts on 3 engines: 6 planned
  await addCheck(env, { day: '2026-11-14' });
  const lines = (await buildDigest(env, NOW)).lines;
  assert.equal(lines[2], 'Stored versus planned at the current setup: 1 of 6 (5 missing)');
});

test('retention: an active account with a stale inactive_since is never purged', async () => {
  const env = makeEnv();
  const day = 86400000;
  await setup(env, { ...SEED, email: 'gone@brand.test', status: 'canceled' }, NOW - 60 * day);
  await setup(env, { ...SEED, email: 'paying@brand.test' }, NOW - 60 * day);
  // A status corrected outside the admin endpoint: runnable again, but inactive_since was left behind.
  for (const [id, status] of [[2, 'active']]) {
    await env.DB.prepare('UPDATE accounts SET status = ?, inactive_since = ? WHERE id = ?').bind(status, NOW - 59 * day, id).run();
  }
  await addCheck(env, { accountId: 2, brandId: 2, promptId: 3, day: '2026-11-10' });
  const out = await cleanupTracking(env, NOW);
  assert.equal(out.accounts, 1);
  assert.deepEqual(await rows(env, 'SELECT email, status FROM accounts'), [{ email: 'paying@brand.test', status: 'active' }]);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks WHERE account_id = 2'), 1);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM prompts WHERE account_id = 2'), 2);
  for (const status of ['trialing', 'past_due']) {
    await env.DB.prepare('UPDATE accounts SET status = ? WHERE id = 2').bind(status).run();
    assert.equal((await cleanupTracking(env, NOW)).accounts, 0, status);
  }
  // Once it really is not runnable, the same row is purged.
  await env.DB.prepare("UPDATE accounts SET status = 'unpaid' WHERE id = 2").run();
  assert.equal((await cleanupTracking(env, NOW)).accounts, 1);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM accounts'), 0);
});

test('retention: one night deletes at most 5,000 checks across the raw pass and the purge, and carries on the next night', async () => {
  assert.equal(NIGHT_CHECKS, 5000);
  const env = makeEnv();
  await setup(env, { ...SEED, email: 'gone@brand.test', status: 'canceled' }, NOW - 40 * 86400000);
  await setup(env, { ...SEED, email: 'live@brand.test' }, NOW - 400 * 86400000);
  env.DB.sqlite.exec('BEGIN');
  const insert = env.DB.sqlite.prepare("INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, created_at) VALUES (?, ?, ?, ?, ?, 'ok', 0)");
  const mention = env.DB.sqlite.prepare("INSERT INTO mentions (check_id, brand_id, run_date, name) VALUES (?, ?, ?, 'A Firm')");
  const add = (accountId, brandId, promptId, i, date) => {
    const info = insert.run(accountId, brandId, promptId, `e${i}`, date);
    mention.run(Number(info.lastInsertRowid), brandId, date);
  };
  for (let i = 0; i < 3000; i++) add(2, 2, 3, i, '2026-01-01'); // the live account's old raw answers
  for (let i = 0; i < 4000; i++) add(1, 1, 1, i, '2026-11-01'); // the inactive account's recent checks
  env.DB.sqlite.exec('COMMIT');

  let db = countD1(env.DB);
  let out = await cleanupTracking({ ...env, DB: db }, NOW);
  assert.equal(out.rawChecks, 5000, '3,000 old raw answers, then 2,000 of the inactive account');
  assert.equal(out.accounts, 0);
  assert.ok(db.counter.calls <= 2 + 1 + 1 + 1, `${db.counter.calls} D1 calls`);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks'), 2000);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM mentions'), 2000);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM accounts'), 2);

  out = await cleanupTracking(env, NOW + 86400000);
  assert.equal(out.rawChecks, 2000);
  assert.equal(out.accounts, 1);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks'), 0);
  assert.deepEqual(await rows(env, 'SELECT email FROM accounts'), [{ email: 'live@brand.test' }]);
});

test('retention: periods are whole positive integers; anything else is off and logged by var name', async () => {
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    assert.equal(retentionDays('90', 'RAW_RETENTION_DAYS'), 90);
    assert.equal(retentionDays(' 730 ', 'ROLLUP_RETENTION_DAYS'), 730);
    for (const v of ['1e3', '90days', '0', '-5', '1.5', '0x10', '09']) assert.equal(retentionDays(v, 'RAW_RETENTION_DAYS'), null, v);
    assert.equal(logged.length, 7);
    assert.ok(logged.every(l => l === 'retention_var_invalid RAW_RETENTION_DAYS'));
    assert.equal(retentionDays('', 'RAW_RETENTION_DAYS'), null);
    assert.equal(retentionDays(undefined, 'RAW_RETENTION_DAYS'), null);
    assert.equal(logged.length, 7, 'an empty value is off without a log line');
    // "1e3" does not delete after one day.
    const env = makeEnv({ RAW_RETENTION_DAYS: '1e3', ROLLUP_RETENTION_DAYS: '', CANCELLED_RETENTION_DAYS: '' });
    await setup(env, SEED);
    await addCheck(env, { day: '2026-11-01' });
    assert.equal((await cleanupTracking(env, NOW)).rawChecks, 0);
    assert.equal(logged[logged.length - 1], 'retention_var_invalid RAW_RETENTION_DAYS');
  } finally {
    console.error = original;
  }
});

test('migrations: 0004 adds the indexes the pipeline reads by day', async () => {
  const env = makeEnv();
  const names = (await rows(env, "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_usage_daily_day', 'idx_checks_run_date') ORDER BY name")).map(r => r.name);
  assert.deepEqual(names, ['idx_checks_run_date', 'idx_usage_daily_day']);
});

// --- Web search days (Phase 7b) ---

const MON = '2026-11-16';
const TUE = '2026-11-17';
// Claude's search answer in the live shape: tool blocks, then text blocks carrying the citations.
const claudeSearch = (text, urls = []) => json({
  model: 'claude-haiku-5-5-20261001',
  content: [
    { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'q' } },
    { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
    { type: 'text', text, citations: urls.map(url => ({ type: 'web_search_result_location', url, title: 'A source', cited_text: 'x' })) },
  ],
  usage: { input_tokens: 28933, output_tokens: 1590, server_tool_use: { web_search_requests: 1 } },
});
const SEARCH_COST = Math.ceil(28933 * 0.10 + 1590 * 0.50 + 1 * 10000); // 13,689 micro-dollars

test('web search only: every check is a search check on every weekday and every tier, in 3 D1 calls; no schedule var is read', async () => {
  // Sunday 15 to Saturday 21 November 2026.
  const week = ['2026-11-15', MON, TUE, '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21'];
  for (const tier of ['starter', 'growth', 'pro', 'enterprise']) {
    // An old SEARCH_DAYS var left in an environment changes nothing.
    const env = makeEnv({ SEARCH_DAYS: '1,5', SEARCH_DAYS_GROWTH: '', SEARCH_DAYS_PRO: '' });
    const limits = tier === 'enterprise' ? { limits: { prompts: 5, brands: 1, competitors: 10 } } : {};
    await setup(env, { ...SEED, email: `${tier}@brand.test`, tier, ...limits });
    const bodies = [];
    const fetchFn = async (_url, init) => { bodies.push(JSON.parse(init.body)); return claudeSearch('Sample Ledger Co. keeps books in Anytown.', ['https://sampleledger.example/']); };
    for (const day of week) {
      const check = { ...CHECK, day };
      const db = countD1(env.DB);
      assert.equal(await handleCheck({ ...env, DB: db }, check, fakeMessage(check), { fetch: fetchFn, now: NOW }), 'ok', `${tier} ${day}`);
      assert.equal(db.counter.calls, 3, 'load, competitors, one batch');
    }
    assert.equal(bodies.length, 7);
    assert.ok(bodies.every(b => Array.isArray(b.tools) && b.tools[0].type === 'web_search_20250305'), `${tier}: asked with web search every day`);
    assert.deepEqual(await rows(env, "SELECT COUNT(*) AS n, SUM(mode = 'search') AS search, SUM(cited) AS cited FROM checks"), [{ n: 7, search: 7, cited: 7 }], tier);
    assert.deepEqual(await rows(env, 'SELECT SUM(category_checks) AS c, SUM(search_category_checks) AS s FROM daily_rollups'), [{ c: 7, s: 7 }], tier);
  }
});

test('web search only: an engine that cannot search is stored skipped (no_search) without a call, and never counted as not named', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const noSearch = id => { const e = ENGINES.find(x => x.id === id); return e && { ...e, search: undefined }; };
  const never = { fetch: async () => { throw new Error('must not be called'); }, now: NOW, engineById: noSearch };
  const db = countD1(env.DB);
  assert.equal(await handleCheck({ ...env, DB: db }, CHECK, fakeMessage(CHECK), never), 'skipped');
  assert.equal(db.counter.calls, 2, 'load and one batch: no competitors read, no engine call');
  assert.deepEqual(await rows(env, 'SELECT status, error, mode, answer, named, citations_json FROM checks'), [
    { status: 'skipped', error: 'no_search', mode: 'search', answer: null, named: null, citations_json: null },
  ]);
  assert.deepEqual(await rows(env, 'SELECT category_checks, named, skipped, search_category_checks, search_named, search_skipped FROM daily_rollups'), [
    { category_checks: 0, named: 0, skipped: 1, search_category_checks: 0, search_named: 0, search_skipped: 1 },
  ]);
  assert.deepEqual(await rows(env, 'SELECT * FROM usage_daily'), []);
  // The registry: every engine can search today.
  assert.ok(ENGINES.every(e => e.search === true));
});

test('cited: the brand\'s domain or a subdomain of it, never a look-alike; null without citations', () => {
  const c = (...domains) => domains.map(domain => ({ url: `https://${domain}/`, domain, title: '' }));
  assert.equal(citedBrand(c('sampleledger.example'), 'sampleledger.example'), 1);
  assert.equal(citedBrand(c('directory.test', 'blog.sampleledger.example'), 'sampleledger.example'), 1);
  assert.equal(citedBrand(c('WWW.SampleLedger.Example'), 'sampleledger.example'), 1);
  assert.equal(citedBrand(c('evilsampleledger.example'), 'sampleledger.example'), 0);
  assert.equal(citedBrand(c('sampleledger.example.evil.test', 'sampleledger.examples'), 'sampleledger.example'), 0);
  assert.equal(citedBrand(c('directory.test'), 'sampleledger.example'), 0);
  assert.equal(citedBrand([], 'sampleledger.example'), null);
  assert.equal(citedBrand(null, 'sampleledger.example'), null);
});

test('check: the engine searches, citations and cited are stored, the search fee is in the cost, and the rollup counts it, in 3 D1 calls', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const db = countD1(env.DB);
  const bodies = [];
  const answer = 'Sample Ledger Co. and Harbour Lane Accounts both keep books in Anytown.';
  const fetchFn = async (_url, init) => { bodies.push(JSON.parse(init.body)); return claudeSearch(answer, ['https://blog.sampleledger.example/post', 'https://directory.test/list', 'javascript:alert(1)']); };
  const check = { ...CHECK, day: MON };
  assert.equal(await handleCheck({ ...env, DB: db }, check, fakeMessage(check), { fetch: fetchFn, now: NOW }), 'ok');
  assert.equal(db.counter.calls, 3, 'load, competitors, one batch');
  assert.deepEqual(bodies[0].tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }]);
  const [row] = await rows(env, 'SELECT mode, answer, named, citations_json, cited, cost_micros FROM checks');
  assert.deepEqual({ ...row, citations_json: JSON.parse(row.citations_json) }, {
    mode: 'search', answer, named: 1, cost_micros: SEARCH_COST, cited: 1,
    citations_json: [
      { url: 'https://blog.sampleledger.example/post', domain: 'blog.sampleledger.example', title: 'A source' },
      { url: 'https://directory.test/list', domain: 'directory.test', title: 'A source' },
    ],
  });
  assert.equal(SEARCH_COST, 13689);
  // Name cleaning runs on the search answer like any other: here the list-line rule, which finds no list.
  assert.deepEqual(await rows(env, 'SELECT name, tracked FROM mentions'), []);
  assert.deepEqual(await rows(env, 'SELECT calls, cost_micros FROM usage_daily'), [{ calls: 1, cost_micros: SEARCH_COST }]);

  // The brand prompt, the same day, cites only a look-alike: searched, not cited, and so not recognised (the brand's
  // domain is neither in the text nor among the sources: decided 2026-11-24).
  const brandCheck = { ...check, promptId: 2 };
  assert.equal(await handleCheck(env, brandCheck, fakeMessage(brandCheck), { fetch: async () => claudeSearch('Sample Ledger Co. is a bookkeeping firm.', ['https://evilsampleledger.example/']), now: NOW }), 'ok');
  assert.deepEqual(await rows(env, 'SELECT mode, recognised, cited FROM checks WHERE prompt_id = 2'), [{ mode: 'search', recognised: 0, cited: 0 }]);
  // A search answer with no sources: an empty list and no cited value.
  const tuesday = { ...CHECK, day: TUE };
  const friday = { ...CHECK, day: '2026-11-20' };
  assert.equal(await handleCheck(env, friday, fakeMessage(friday), { fetch: async () => claudeSearch('No firms found.'), now: NOW }), 'ok');
  assert.deepEqual(await rows(env, 'SELECT mode, citations_json, cited, named FROM checks WHERE run_date = ?', '2026-11-20'), [{ mode: 'search', citations_json: '[]', cited: null, named: 0 }]);
  // Tuesday searches too (Phase 12A-2): the tool in the request, the citations stored.
  const tuesdayBodies = [];
  assert.equal(await handleCheck(env, tuesday, fakeMessage(tuesday), { fetch: async (_u, init) => { tuesdayBodies.push(JSON.parse(init.body)); return claudeSearch('Sample Ledger Co. is one.', ['https://directory.test/']); }, now: NOW }), 'ok');
  assert.ok(Array.isArray(tuesdayBodies[0].tools));
  assert.deepEqual(await rows(env, 'SELECT mode, citations_json, cited, cost_micros FROM checks WHERE run_date = ?', TUE), [{ mode: 'search', citations_json: '[{"url":"https://directory.test/","domain":"directory.test","title":"A source"}]', cited: 0, cost_micros: SEARCH_COST }]);

  // The rollups: the search counters count every ok check.
  assert.deepEqual(await rows(env, 'SELECT day, category_checks, named, brand_checks, recognised, search_category_checks, search_named, search_brand_checks, search_recognised, cited FROM daily_rollups ORDER BY day'), [
    { day: MON, category_checks: 1, named: 1, brand_checks: 1, recognised: 0, search_category_checks: 1, search_named: 1, search_brand_checks: 1, search_recognised: 0, cited: 1 },
    { day: TUE, category_checks: 1, named: 1, brand_checks: 0, recognised: 0, search_category_checks: 1, search_named: 1, search_brand_checks: 0, search_recognised: 0, cited: 0 },
    { day: '2026-11-20', category_checks: 1, named: 0, brand_checks: 0, recognised: 0, search_category_checks: 1, search_named: 0, search_brand_checks: 0, search_recognised: 0, cited: 0 },
  ]);
});

test('check: a failed search is retried and then stored as failed, never asked again without search', async () => {
  const env = makeEnv();
  await setup(env, SEED);
  const check = { ...CHECK, day: MON };
  const bodies = [];
  const down = { fetch: async (_url, init) => { bodies.push(JSON.parse(init.body)); return json({ error: { message: 'overloaded' } }, 529); }, now: NOW };
  const first = fakeMessage(check, 1);
  assert.equal(await handleCheck(env, check, first, down), 'retry');
  assert.deepEqual(first.retried, { delaySeconds: 30 });
  assert.equal(await handleCheck(env, check, fakeMessage(check, 2), down), 'retry');
  assert.equal(await handleCheck(env, check, fakeMessage(check, 3), down), 'failed');
  assert.equal(bodies.length, 3, 'three search requests and no plain one');
  assert.ok(bodies.every(b => Array.isArray(b.tools) && b.tools[0].type === 'web_search_20250305'));
  assert.deepEqual(await rows(env, 'SELECT status, error, mode, answer, citations_json, cited, cost_micros FROM checks'), [
    { status: 'failed', error: 'anthropic_529', mode: 'search', answer: null, citations_json: null, cited: null, cost_micros: 0 },
  ]);
  // The failure is counted as a search-mode one too (migrations/0009), so the two kinds are never added together.
  assert.deepEqual(await rows(env, 'SELECT failed, search_failed, skipped, search_skipped FROM daily_rollups'), [{ failed: 1, search_failed: 1, skipped: 0, search_skipped: 0 }]);
  // A refused request (400) fails at once, still in search mode.
  const refused = { ...check, promptId: 2 };
  bodies.length = 0;
  assert.equal(await handleCheck(env, refused, fakeMessage(refused, 1), { fetch: async (_u, init) => { bodies.push(JSON.parse(init.body)); return json({}, 400); }, now: NOW }), 'failed');
  assert.equal(bodies.length, 1);
  assert.ok(Array.isArray(bodies[0].tools));
  assert.deepEqual(await rows(env, 'SELECT error, mode FROM checks WHERE prompt_id = 2'), [{ error: 'anthropic_400', mode: 'search' }]);
  assert.deepEqual(await rows(env, 'SELECT failed, search_failed FROM daily_rollups'), [{ failed: 2, search_failed: 2 }]);
  // The owner's retry run replaces the failed row with a search answer and moves the counts.
  const retry = { ...check, retry: true };
  assert.equal(await handleCheck(env, retry, fakeMessage(retry), { fetch: async () => claudeSearch('Sample Ledger Co. is one.', ['https://sampleledger.example/']), now: NOW }), 'ok');
  assert.deepEqual(await rows(env, 'SELECT status, mode, cited FROM checks WHERE prompt_id = 1'), [{ status: 'ok', mode: 'search', cited: 1 }]);
  assert.deepEqual(await rows(env, 'SELECT failed, search_failed, search_category_checks, search_named, cited FROM daily_rollups'), [{ failed: 1, search_failed: 1, search_category_checks: 1, search_named: 1, cited: 1 }]);
  // A dead-lettered check records mode search too.
  const dead = { ...CHECK, promptId: 2, day: '2026-11-20' };
  assert.equal(await handleDeadLetter(env, dead), 'failed');
  assert.deepEqual(await rows(env, 'SELECT error, mode FROM checks WHERE run_date = ?', '2026-11-20'), [{ error: 'dead_letter', mode: 'search' }]);
});

test('check: Perplexity searches every day: its tool and citations; skipped rows record mode search', async () => {
  const env = makeEnv();
  await setup(env, { ...SEED, tier: 'growth' });
  const bodies = [];
  const reply = (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return json({
      model: 'perplexity/sonar',
      output: [
        { type: 'search_results', queries: ['bookkeepers Anytown'], results: [{ id: 1, snippet: 'About us.', url: 'https://www.sampleledger.example/about', title: 'About' }, { id: 2, snippet: 'A list.', link: 'https://directory.test/', title: 'Directory' }] },
        { type: 'message', content: [{ type: 'output_text', text: 'Sample Ledger Co. ([sampleledger.example](https://www.sampleledger.example/about)) is one option.', annotations: [] }] },
      ],
      usage: { input_tokens: 140, output_tokens: 1200, cost: { currency: 'USD', tool_calls_cost: 0.0025, total_cost: 0.00489 } },
    });
  };
  const pMonday = { ...CHECK, engine: 'perplexity', day: MON };
  assert.equal(await handleCheck(env, pMonday, fakeMessage(pMonday), { fetch: async (u, i) => reply(u, i), now: NOW }), 'ok');
  assert.deepEqual(bodies[0].tools, [{ type: 'web_search' }]);
  const [row] = await rows(env, 'SELECT mode, answer, citations_json, cited, cost_micros FROM checks');
  assert.deepEqual({ ...row, citations_json: JSON.parse(row.citations_json).map(c => c.domain) },
    { mode: 'search', answer: 'Sample Ledger Co. (sampleledger.example) is one option.', citations_json: ['sampleledger.example', 'directory.test'], cited: 1, cost_micros: 4890 });
  assert.deepEqual(await rows(env, 'SELECT search_category_checks, cited FROM daily_rollups'), [{ search_category_checks: 1, cited: 1 }]);
  // Tuesday: the same tool and citations.
  const pTuesday = { ...pMonday, day: TUE };
  assert.equal(await handleCheck(env, pTuesday, fakeMessage(pTuesday), { fetch: async (u, i) => reply(u, i), now: NOW }), 'ok');
  assert.deepEqual(bodies[1].tools, [{ type: 'web_search' }]);
  assert.deepEqual(await rows(env, 'SELECT mode, cited FROM checks WHERE run_date = ?', TUE), [{ mode: 'search', cited: 1 }]);
  // A skipped check records mode search, and only search_skipped moves.
  const capped = makeEnv({ COST_CAP_USD_STARTER: '0' });
  await setup(capped, SEED);
  const monday = { ...CHECK, day: MON };
  assert.equal(await handleCheck(capped, monday, fakeMessage(monday), { fetch: async () => { throw new Error('must not be called'); }, now: NOW }), 'skipped');
  assert.deepEqual(await rows(capped, 'SELECT status, mode, citations_json FROM checks'), [{ status: 'skipped', mode: 'search', citations_json: null }]);
  assert.deepEqual(await rows(capped, 'SELECT skipped, search_skipped, search_category_checks FROM daily_rollups'), [{ skipped: 1, search_skipped: 1, search_category_checks: 0 }]);
});

test('check: search spend counts against the account\'s month cap and the daily spend cap', async () => {
  const never = { fetch: async () => { throw new Error('must not be called'); }, now: NOW };
  const search = { fetch: async () => claudeSearch('Sample Ledger Co. is one.'), now: NOW };
  const monday = { ...CHECK, day: MON };
  const second = { ...monday, promptId: 2 };
  // A month cap of $0.013: the first search check runs (nothing spent yet) and costs $0.013689, so the next is skipped.
  let env = makeEnv({ COST_CAP_USD_STARTER: '0.013' });
  await setup(env, SEED);
  assert.equal(await handleCheck(env, monday, fakeMessage(monday), search), 'ok');
  assert.equal(await handleCheck(env, second, fakeMessage(second), never), 'skipped');
  assert.deepEqual(await rows(env, 'SELECT prompt_id, status, error, cost_micros FROM checks ORDER BY prompt_id'), [
    { prompt_id: 1, status: 'ok', error: null, cost_micros: SEARCH_COST }, { prompt_id: 2, status: 'skipped', error: 'cost_cap', cost_micros: 0 },
  ]);
  // The same with the daily cap across all accounts.
  env = makeEnv({ DAILY_SPEND_CAP_USD: '0.013' });
  await setup(env, SEED);
  assert.equal(await handleCheck(env, monday, fakeMessage(monday), search), 'ok');
  assert.equal(await handleCheck(env, second, fakeMessage(second), never), 'skipped');
  assert.deepEqual(await rows(env, 'SELECT SUM(cost_micros) AS n FROM usage_daily WHERE day = ?', MON), [{ n: SEARCH_COST }]);
});

test('digest: the checks line is the web search line, with citations and own-site citations, and no_search skips; no plain split; the same one batch', async () => {
  const env = makeEnv();
  await setup(env, { ...SEED, tier: 'growth' });
  const add = (promptId, engine, status, mode, citations, cited, cost, error = null) => env.DB.prepare(
    'INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, error, mode, citations_json, cited, cost_micros, created_at) VALUES (1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(promptId, engine, MON, status, error, mode, citations === null ? null : JSON.stringify(citations), cited, cost, NOW).run();
  const cite = n => Array.from({ length: n }, (_, i) => ({ url: `https://s${i}.test/`, domain: `s${i}.test`, title: '' }));
  await add(1, 'anthropic', 'ok', 'search', cite(3), 1, 13689);
  await add(2, 'anthropic', 'ok', 'search', cite(2), 0, 13689);
  await add(1, 'openai', 'ok', 'search', [], null, 12114);
  await add(2, 'openai', 'failed', 'search', null, null, 0);
  await add(1, 'perplexity', 'ok', 'search', cite(5), 1, 360);
  await add(2, 'perplexity', 'skipped', 'search', null, null, 0, 'no_search');
  // A plain row (from before the switch) is not in the checks line.
  await add(1, 'gemini', 'ok', 'plain', null, null, 637);
  const db = countD1(env.DB);
  const { lines } = await buildDigest({ ...env, DB: db }, NOW, MON);
  assert.equal(db.counter.calls, 2, 'still one batch and the plan query');
  assert.equal(lines[1], "Checks: 6 (ok 4, failed 1, skipped 1), all with live web search; citations: 10; checks citing the brand's own site: 2");
  assert.ok(lines.includes('Skipped, engine cannot search (no_search): 1'));
  assert.ok(!lines.some(l => /^Web search|plain|built-in/i.test(l)), 'no plain split and no separate web search lines');
  assert.ok(!lines.join('\n').includes('s0.test'), 'no source URL or domain in the digest');
});

// --- Review fixes (12A-2): an answer given without searching is not counted ---

test('check: an engine that reports it did not search stores skipped/no_search_used with its cost; not counted; Perplexity does not report', async () => {
  const env = makeEnv();
  await setup(env, { ...SEED, tier: 'growth' });
  const replies = {
    anthropic: { model: 'claude-haiku-5-5-20261001', content: [{ type: 'text', text: 'Sample Ledger Co. is one option.' }], usage: { input_tokens: 66, output_tokens: 240, server_tool_use: { web_search_requests: 0 } } },
    openai: { model: 'gpt-5.4-nano-2026-03-17', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Sample Ledger Co. is one option.' }] }], usage: { input_tokens: 48, output_tokens: 192 } },
    gemini: { candidates: [{ content: { parts: [{ text: 'Sample Ledger Co. is one option.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 39, candidatesTokenCount: 142 }, modelVersion: 'gemini-3.5-flash-lite' },
  };
  for (const [engine, reply] of Object.entries(replies)) {
    const check = { ...CHECK, engine };
    assert.equal(await handleCheck(env, check, fakeMessage(check), { fetch: async () => json(reply), now: NOW }), 'skipped', engine);
  }
  const stored = await rows(env, 'SELECT engine, status, error, mode, answer, named, cost_micros FROM checks ORDER BY engine');
  assert.deepEqual(stored.map(r => [r.engine, r.status, r.error, r.mode, r.answer, r.named]), [
    ['anthropic', 'skipped', 'no_search_used', 'search', null, null],
    ['gemini', 'skipped', 'no_search_used', 'search', null, null],
    ['openai', 'skipped', 'no_search_used', 'search', null, null],
  ]);
  assert.ok(stored.every(r => r.cost_micros > 0), 'the billed call keeps its cost');
  // The cost still counts toward usage (both spend caps); the rollups count skips, never a result.
  assert.deepEqual((await rows(env, 'SELECT engine, calls, cost_micros FROM usage_daily ORDER BY engine')).map(r => [r.engine, r.calls, r.cost_micros > 0]),
    [['anthropic', 1, true], ['gemini', 1, true], ['openai', 1, true]]);
  assert.deepEqual(await rows(env, 'SELECT SUM(category_checks) AS c, SUM(search_category_checks) AS s, SUM(skipped) AS k, SUM(search_skipped) AS sk FROM daily_rollups'), [{ c: 0, s: 0, k: 3, sk: 3 }]);
  // The digest counts them.
  const { lines } = await buildDigest(env, NOW, DAY);
  assert.ok(lines.includes('Skipped, answered without searching (no_search_used): 3'));
  // Perplexity does not report whether it searched in a way to rely on: its answer is used.
  const p = { ...CHECK, engine: 'perplexity' };
  const ppx = { model: 'perplexity/sonar', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Sample Ledger Co. is one option.', annotations: [] }] }], usage: { input_tokens: 10, output_tokens: 20 } };
  assert.equal(await handleCheck(env, p, fakeMessage(p), { fetch: async () => json(ppx), now: NOW }), 'ok');
});

test('digest (12A-2 re-review): free previews the cleanup marked stale, requested on the day or the day before, are counted for the owner', async () => {
  const env = makeEnv();
  const add = (created, status) => env.DB.prepare("INSERT INTO audit_requests (email, normalised_email, url, created_at, status) VALUES ('a@b.test', 'a@b.test', 'https://b.test/', ?, ?)").bind(created, status).run();
  const day = '2026-11-14';
  const start = Date.parse(`${day}T00:00:00Z`);
  await add(start + 3600000, 'stale');
  await add(start - 3600000, 'stale'); // the day before: counted
  await add(start - 2 * 86400000, 'stale'); // older: not counted
  await add(start + 7200000, 'sent');
  await add(start + 7200000, 'failed');
  const db = countD1(env.DB);
  const { lines } = await buildDigest({ ...env, DB: db }, NOW, day);
  assert.equal(db.counter.calls, 2, 'still one batch and the plan query');
  assert.ok(lines.includes('Free previews left unfinished (stale), requested 2026-11-13 or 2026-11-14: 2'), lines.join('\n'));
});

// --- Phase 12B: three answers per check ---

test('daily spend cap (12B): the day\'s free preview spend (audit_requests.cost_micros) counts with usage_daily in the same query; other days\' previews do not', async () => {
  const never = { fetch: async () => { throw new Error('must not be called'); }, now: NOW };
  const env = makeEnv({ DAILY_SPEND_CAP_USD: '1' });
  await setup(env, SEED);
  const preview = (createdAt, micros) => env.DB.prepare(
    "INSERT INTO audit_requests (email, normalised_email, url, created_at, status, cost_micros) VALUES ('a@b.test', 'a@b.test', 'https://a.example/', ?, 'sent', ?)",
  ).bind(createdAt, micros).run();
  const dayStart = Date.parse(`${DAY}T00:00:00Z`);
  await preview(dayStart - 1, 900000); // the day before: not counted
  await preview(dayStart + 24 * 3600000, 900000); // the day after: not counted
  await preview(dayStart, 600000);
  await preview(dayStart + 3600000, null); // a row from before migration 0012
  await env.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (1, 'openai', ?, 1, 399000)").bind(DAY).run();
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), { fetch: async () => claudeOk('An answer.'), now: NOW }), 'ok', 'just under the cap');
  // Now 999,127 of 1,000,000 (the check cost 127). One more preview that day pushes the total over: the next check is
  // skipped before any call, still in 2 D1 calls.
  await preview(dayStart + 7200000, 1000);
  const second = { ...CHECK, promptId: 2 };
  const db = countD1(env.DB);
  assert.equal(await handleCheck({ ...env, DB: db }, second, fakeMessage(second), never), 'skipped');
  assert.equal(db.counter.calls, 2);
  assert.deepEqual(await rows(env, 'SELECT prompt_id, status, error FROM checks ORDER BY id'), [
    { prompt_id: 1, status: 'ok', error: null }, { prompt_id: 2, status: 'skipped', error: 'cost_cap' },
  ]);
});

test('positions (12B): firstMentionIndex follows isMentionedAny; the brand\'s position is 1 plus the names first named before it', async () => {
  const { firstMentionIndex } = await import('../lib/findings.js');
  const { answerPositions } = await import('../lib/pipeline.js');
  const B = { name: 'Sample Ledger Co.', aliases: ['Sample Ledger', 'SLC'], domain: 'sampleledger.example' };
  const names = [{ name: 'Example Books & Tax', aliases: ['Example Books'] }, 'Harbour Lane Accounts', 'Quayside Tax Help'];
  // The index agrees with isMentionedAny on every answer below, and is the earliest of name, alias and domain.
  const cases = [
    '1. **Sample Ledger Co.** - local\n2. **Example Books** - another',
    '1. **Example Books & Tax** - one\n2. **Harbour Lane Accounts** - two\n3. **Sample Ledger** - three',
    '1. **Harbour Lane Accounts** - one\n2. **Quayside Tax Help** - two\n\nYou could also try Sample Ledger, a smaller firm.',
    'Try SLC or Example Books.',
    'Example Books is good; see also www.sampleledger.example for another.',
    'Example Books & Tax and Harbour Lane Accounts are the best known.',
    'Try slc, pineapplesampleledger.example or shop.sampleledger.example.',
  ];
  for (const text of cases) assert.equal(firstMentionIndex(text, B) >= 0, isMentionedAny(text, B), text);
  assert.equal(firstMentionIndex('Ask Sample Ledger (sampleledger.example).', B), 4);
  assert.equal(firstMentionIndex('See sampleledger.example or Sample Ledger.', B), 4);
  assert.equal(firstMentionIndex('Nothing here.', B), -1);
  assert.equal(firstMentionIndex('x', {}), -1);

  // First in the list.
  assert.deepEqual(answerPositions(cases[0], B, names), { brand: 1, names: [2, null, null] });
  // Third, after two list items.
  assert.deepEqual(answerPositions(cases[1], B, names), { brand: 3, names: [1, 2, null] });
  // In prose after the list: after both listed names.
  assert.deepEqual(answerPositions(cases[2], B, names), { brand: 3, names: [null, 1, 2] });
  // A short alias in its own case.
  assert.deepEqual(answerPositions(cases[3], B, names), { brand: 1, names: [2, null, null] });
  // The domain only.
  assert.deepEqual(answerPositions(cases[4], B, names), { brand: 2, names: [1, null, null] });
  // Not named: null, and the names keep their own order.
  assert.deepEqual(answerPositions(cases[5], B, names), { brand: null, names: [1, 2, null] });
  assert.deepEqual(answerPositions(cases[6], B, ['Quayside Tax Help']), { brand: null, names: [null] });
  assert.deepEqual(answerPositions('', B, []), { brand: null, names: [] });
});

// Answers by call: the n-th engine call (0-based) gets texts[n] (a string, or a Response to return as is). Name calls
// (NAMES_MODEL, recognised by their output_config) answer with the names found in `names[text]`, or none.
function multiFetch(texts, { names = {}, log = [] } = {}) {
  let n = 0;
  return async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.output_config) {
      log.push('names');
      const answer = body.messages[0].content;
      const list = Object.entries(names).find(([k]) => answer.includes(k));
      return json({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ names: list ? list[1] : [] }) }], usage: { input_tokens: 200, output_tokens: 20 } });
    }
    log.push('engine');
    const t = texts[n++];
    return t instanceof Response ? t : claudeCited(t, String(t).includes('sampleledger') ? OWN : ['https://directory.test/x']);
  };
}
const RUN3 = { RUNS_PER_CHECK: '3' };
const ANSWER_COST = Math.ceil(66 * 0.10 + 240 * 0.50); // 127: claudeCited's usage, no search fee
const NAMES_COST = Math.ceil(200 * 0.10 + 20 * 0.50); // 30

test('check (12B): 3 ok answers: answer 1 in checks, answers 2 and 3 in check_runs, mentions per answer with positions, run columns and counters; 3 D1 calls; subrequests at most 2 x runs', async () => {
  const env = makeEnv({ ...RUN3, NAMES_MODEL: 'claude-haiku-5-5' });
  await setup(env, SEED);
  const db = countD1(env.DB);
  const log = [];
  const texts = [
    '1. **Sample Ledger** - local (sampleledger.example)\n2. **Example Books** - another',
    '1. **Harbour Lane Accounts** - one\n2. **Example Books** - two\n3. **Sample Ledger Co.** - three',
    '1. **Harbour Lane Accounts** - one\n2. **Quayside Tax Help** - two',
  ];
  const fetchFn = multiFetch(texts, { log, names: { 'Quayside': ['Harbour Lane Accounts', 'Quayside Tax Help'], 'three': ['Harbour Lane Accounts'] } });
  assert.equal(await handleCheck({ ...env, DB: db }, CHECK, fakeMessage(CHECK), { fetch: fetchFn, now: NOW }), 'ok');
  assert.equal(db.counter.calls, 3, 'load, competitors, one batch: unchanged');
  assert.equal(log.filter(x => x === 'engine').length, 3);
  assert.equal(log.filter(x => x === 'names').length, 3, 'one name call per ok category answer');
  assert.ok(log.length <= 2 * 3, 'subrequests at most 2 x runs (plus the D1 calls)');

  const [check] = await rows(env, 'SELECT id, status, answer, named, cited, cost_micros, names_source, names_cost_micros, runs, runs_ok, runs_named, runs_recognised, runs_cited, position, position_sum, position_n FROM checks');
  assert.deepEqual(check, {
    id: check.id, status: 'ok', answer: texts[0], named: 1, cited: 1, cost_micros: ANSWER_COST + NAMES_COST, names_source: 'ai', names_cost_micros: NAMES_COST,
    runs: 3, runs_ok: 3, runs_named: 2, runs_recognised: null, runs_cited: 1, position: 1, position_sum: 1 + 3, position_n: 2,
  });
  assert.deepEqual(await rows(env, 'SELECT run_no, names_cost_micros FROM check_runs ORDER BY run_no'), [{ run_no: 2, names_cost_micros: NAMES_COST }, { run_no: 3, names_cost_micros: NAMES_COST }]);
  // The digest's name line counts every answer's name call and its spend (answer 1 in checks, the others in check_runs).
  assert.ok((await buildDigest(env, NOW, DAY)).lines.includes('Other names found by AI: 3 answers; by the rule: 0 answers. Name-cleaning spend: $0.0001 (part of the spend above)'));
  const runs = await rows(env, 'SELECT check_id, run_no, status, error, answer, named, recognised, position, citations_json, cited, cost_micros, names_source, created_at FROM check_runs ORDER BY run_no');
  assert.deepEqual(runs.map(r => ({ ...r, citations_json: JSON.parse(r.citations_json) })), [
    { check_id: check.id, run_no: 2, status: 'ok', error: null, answer: texts[1], named: 1, recognised: null, position: 3, citations_json: [{ url: 'https://directory.test/x', domain: 'directory.test', title: 'A source' }], cited: 0, cost_micros: ANSWER_COST + NAMES_COST, names_source: 'ai', created_at: NOW },
    { check_id: check.id, run_no: 3, status: 'ok', error: null, answer: texts[2], named: 0, recognised: null, position: null, citations_json: [{ url: 'https://directory.test/x', domain: 'directory.test', title: 'A source' }], cited: 0, cost_micros: ANSWER_COST + NAMES_COST, names_source: 'ai', created_at: NOW },
  ]);
  // Answer 1 named Example Books (a competitor, by its alias); answer 2 named Harbour Lane first, then Example Books, then
  // the brand; answer 3 named Harbour Lane and Quayside.
  assert.deepEqual(await rows(env, 'SELECT check_id, run_no, name, tracked, position FROM mentions ORDER BY run_no, position'), [
    { check_id: check.id, run_no: 1, name: 'Example Books & Tax', tracked: 1, position: 2 },
    { check_id: check.id, run_no: 2, name: 'Harbour Lane Accounts', tracked: 0, position: 1 },
    { check_id: check.id, run_no: 2, name: 'Example Books & Tax', tracked: 1, position: 2 },
    { check_id: check.id, run_no: 3, name: 'Harbour Lane Accounts', tracked: 0, position: 1 },
    { check_id: check.id, run_no: 3, name: 'Quayside Tax Help', tracked: 0, position: 2 },
  ]);
  // usage_daily: three calls and every answer's cost; the rollup's legacy counters count answer 1, the *_runs the answers.
  assert.deepEqual(await rows(env, 'SELECT calls, cost_micros FROM usage_daily'), [{ calls: 3, cost_micros: 3 * (ANSWER_COST + NAMES_COST) }]);
  assert.deepEqual(await rows(env, 'SELECT category_checks, named, cited, search_category_checks, search_named, category_runs, named_runs, brand_runs, recognised_runs, cited_runs, position_sum, position_n FROM daily_rollups'), [
    { category_checks: 1, named: 1, cited: 1, search_category_checks: 1, search_named: 1, category_runs: 3, named_runs: 2, brand_runs: 0, recognised_runs: 0, cited_runs: 1, position_sum: 4, position_n: 2 },
  ]);

  // A brand question: recognised per answer, no positions, no names.
  const brandCheck = { ...CHECK, promptId: 2 };
  const brandTexts = ['Sample Ledger Co. (sampleledger.example) keeps books.', "I couldn't find information about Sample Ledger Co.", 'Sample Ledger Co. keeps books, per sampleledger.example.'];
  assert.equal(await handleCheck(env, brandCheck, fakeMessage(brandCheck), { fetch: multiFetch(brandTexts), now: NOW }), 'ok');
  assert.deepEqual(await rows(env, 'SELECT recognised, runs, runs_ok, runs_named, runs_recognised, runs_cited, position, position_sum, position_n FROM checks WHERE prompt_id = 2'), [
    { recognised: 1, runs: 3, runs_ok: 3, runs_named: null, runs_recognised: 2, runs_cited: 2, position: null, position_sum: 0, position_n: 0 },
  ]);
  assert.deepEqual(await rows(env, 'SELECT run_no, recognised, named, position FROM check_runs WHERE check_id = (SELECT id FROM checks WHERE prompt_id = 2) ORDER BY run_no'), [
    { run_no: 2, recognised: 0, named: null, position: null }, { run_no: 3, recognised: 1, named: null, position: null },
  ]);
  assert.deepEqual(await rows(env, 'SELECT brand_checks, recognised, brand_runs, recognised_runs, cited_runs, position_sum, position_n FROM daily_rollups'), [
    { brand_checks: 1, recognised: 1, brand_runs: 3, recognised_runs: 2, cited_runs: 3, position_sum: 4, position_n: 2 },
  ]);
  // The rollup's answer counters equal the sums over the day's checks.
  const sums = await env.DB.prepare(`SELECT SUM(CASE WHEN p.kind = 'category' THEN runs_ok ELSE 0 END) AS category_runs, SUM(COALESCE(runs_named, 0)) AS named_runs,
      SUM(CASE WHEN p.kind = 'brand' THEN runs_ok ELSE 0 END) AS brand_runs, SUM(COALESCE(runs_recognised, 0)) AS recognised_runs, SUM(runs_cited) AS cited_runs,
      SUM(position_sum) AS position_sum, SUM(position_n) AS position_n FROM checks c JOIN prompts p ON p.id = c.prompt_id WHERE c.mode = 'search'`).first();
  assert.deepEqual(sums, await env.DB.prepare('SELECT category_runs, named_runs, brand_runs, recognised_runs, cited_runs, position_sum, position_n FROM daily_rollups').first());
});

test('check (12B): 2 ok answers and 1 failed: the first ok answer is answer 1, the failure is kept in check_runs, aggregates over the ok answers', async () => {
  const env = makeEnv(RUN3);
  await setup(env, SEED);
  const texts = [json({ error: { message: 'busy' } }, 503), '1. **Harbour Lane Accounts** - one\n2. **Sample Ledger** - two', 'Nothing relevant here.'];
  const message = fakeMessage(CHECK);
  assert.equal(await handleCheck(env, CHECK, message, { fetch: multiFetch(texts), now: NOW }), 'ok');
  assert.equal(message.retried, null, 'not retried: one ok answer is enough');
  assert.deepEqual(await rows(env, 'SELECT answer, named, position, runs, runs_ok, runs_named, runs_cited, position_sum, position_n, cost_micros FROM checks'), [
    { answer: texts[1], named: 1, position: 2, runs: 3, runs_ok: 2, runs_named: 1, runs_cited: 0, position_sum: 2, position_n: 1, cost_micros: ANSWER_COST },
  ]);
  assert.deepEqual(await rows(env, 'SELECT run_no, status, error, answer, named, position, cost_micros FROM check_runs ORDER BY run_no'), [
    { run_no: 2, status: 'failed', error: 'anthropic_503', answer: null, named: null, position: null, cost_micros: 0 },
    { run_no: 3, status: 'ok', error: null, answer: texts[2], named: 0, position: null, cost_micros: ANSWER_COST },
  ]);
  assert.deepEqual(await rows(env, 'SELECT run_no, name, position FROM mentions'), [{ run_no: 1, name: 'Harbour Lane Accounts', position: 1 }]);
  assert.deepEqual(await rows(env, 'SELECT calls, cost_micros FROM usage_daily'), [{ calls: 3, cost_micros: 2 * ANSWER_COST }]);
  assert.deepEqual(await rows(env, 'SELECT category_checks, named, failed, category_runs, named_runs, position_sum, position_n FROM daily_rollups'), [
    { category_checks: 1, named: 1, failed: 0, category_runs: 2, named_runs: 1, position_sum: 2, position_n: 1 },
  ]);
});

test('check (12B): 3 retryable failures are retried, then stored failed with no check_runs; a non-retryable set fails at once; an answer given without searching makes it skipped', async () => {
  const env = makeEnv(RUN3);
  await setup(env, SEED);
  let asked = 0;
  const busy = { fetch: async () => { asked += 1; return json({}, asked % 3 === 2 ? 401 : 429); }, now: NOW };
  const first = fakeMessage(CHECK, 1);
  assert.equal(await handleCheck(env, CHECK, first, busy), 'retry', 'any retryable error retries');
  assert.deepEqual(first.retried, { delaySeconds: 30 });
  const second = fakeMessage(CHECK, 2);
  assert.equal(await handleCheck(env, CHECK, second, busy), 'retry');
  assert.deepEqual(second.retried, { delaySeconds: 120 });
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM checks'), 0);
  const third = fakeMessage(CHECK, 3);
  assert.equal(await handleCheck(env, CHECK, third, busy), 'failed');
  assert.equal(asked, 9, 'three answers on each of three deliveries');
  assert.deepEqual(await rows(env, 'SELECT status, error, answer, runs, runs_ok, runs_named, position FROM checks'), [
    { status: 'failed', error: 'anthropic_429', answer: null, runs: 3, runs_ok: 0, runs_named: null, position: null },
  ]);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM check_runs'), 0);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM usage_daily'), 0);
  assert.deepEqual(await rows(env, 'SELECT failed, search_failed, category_runs FROM daily_rollups'), [{ failed: 1, search_failed: 1, category_runs: 0 }]);

  // No retryable error: failed on the first delivery.
  const brandCheck = { ...CHECK, promptId: 2 };
  const m = fakeMessage(brandCheck, 1);
  assert.equal(await handleCheck(env, brandCheck, m, { fetch: async () => json({}, 401), now: NOW }), 'failed');
  assert.equal(m.retried, null);

  // No ok answer and one given without searching: skipped (no_search_used) with every billed answer's cost.
  const env2 = makeEnv(RUN3);
  await setup(env2, SEED);
  const unsearched = json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'From memory.' }], usage: { input_tokens: 66, output_tokens: 240, server_tool_use: { web_search_requests: 0 } } });
  const mixed = [json({}, 429), unsearched, json({}, 500)];
  assert.equal(await handleCheck(env2, CHECK, fakeMessage(CHECK, 1), { fetch: multiFetch(mixed), now: NOW }), 'skipped');
  assert.deepEqual(await rows(env2, 'SELECT status, error, cost_micros, runs, runs_ok FROM checks'), [{ status: 'skipped', error: 'no_search_used', cost_micros: ANSWER_COST, runs: 3, runs_ok: 0 }]);
  assert.deepEqual(await rows(env2, 'SELECT calls, cost_micros FROM usage_daily'), [{ calls: 3, cost_micros: ANSWER_COST }]);
  assert.equal(await count(env2, 'SELECT COUNT(*) AS n FROM check_runs'), 0);
});

test('check (12B): a duplicate delivery adds nothing; the cost cap skips before any call; a retry run removes the replaced row\'s check_runs first', async () => {
  const env = makeEnv(RUN3);
  await setup(env, SEED);
  const texts = ['1. **Sample Ledger** - one', '1. **Harbour Lane Accounts** - one', '1. **Example Books** - one'];
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), { fetch: multiFetch(texts), now: NOW }), 'ok');
  const snapshot = async () => Object.fromEntries(await Promise.all(['checks', 'check_runs', 'mentions', 'usage_daily', 'daily_rollups'].map(async t => [t, await rows(env, `SELECT * FROM ${t}`)])));
  const before = await snapshot();
  let asked = 0;
  const counting = { fetch: async (u, i) => { asked += 1; return multiFetch(texts)(u, i); }, now: NOW };
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), counting), 'duplicate');
  assert.equal(asked, 0);
  // Two deliveries racing past the first read: the second batch breaks the unique key and rolls back whole.
  const slow = { ...env, DB: { ...env.DB, prepare: sql => env.DB.prepare(/AS done/.test(sql) ? sql.replace(/SELECT c\.(?:id|status) FROM checks c/g, 'SELECT NULL FROM checks c') : sql) } };
  assert.equal(await handleCheck(slow, CHECK, fakeMessage(CHECK), counting), 'duplicate');
  assert.equal(asked, 3);
  assert.deepEqual(await snapshot(), before);

  // Over the cap: skipped in 2 D1 calls and no engine call, whatever RUNS_PER_CHECK is.
  const capped = makeEnv({ ...RUN3, COST_CAP_USD_STARTER: '0' });
  await setup(capped, SEED);
  const db = countD1(capped.DB);
  assert.equal(await handleCheck({ ...capped, DB: db }, CHECK, fakeMessage(CHECK), { fetch: async () => { throw new Error('must not be called'); }, now: NOW }), 'skipped');
  assert.equal(db.counter.calls, 2);
  assert.deepEqual(await rows(capped, 'SELECT status, error, runs FROM checks'), [{ status: 'skipped', error: 'cost_cap', runs: null }]);

  // The retry-replace guard: a failed row carrying check_runs (none is stored that way; set by hand here) has them
  // deleted in the same batch, before the row.
  const second = { ...CHECK, promptId: 2 };
  assert.equal(await handleCheck(env, second, fakeMessage(second), { fetch: async () => json({}, 401), now: NOW }), 'failed');
  const failedId = await env.DB.prepare('SELECT id FROM checks WHERE prompt_id = 2').first('id');
  await env.DB.prepare("INSERT INTO check_runs (check_id, run_no, status, error, created_at) VALUES (?, 2, 'failed', 'anthropic_401', 1)").bind(failedId).run();
  const RETRY = { ...second, retry: true };
  assert.equal(await handleCheck(env, RETRY, fakeMessage(RETRY), { fetch: multiFetch(['Sample Ledger Co. per sampleledger.example', 'x', 'y']), now: NOW }), 'ok');
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM check_runs WHERE check_id = ?', failedId), 0);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM check_runs WHERE check_id = (SELECT id FROM checks WHERE prompt_id = 2)'), 2);
});

test('check (12B): RUNS_PER_CHECK=1 reproduces the 12A-2 rows exactly (unset reads the same); with 3 answers the legacy columns and counters still hold answer 1', async () => {
  const LEGACY = {
    checks: 'SELECT account_id, brand_id, prompt_id, engine, run_date, model, status, error, answer, named, recognised, cost_micros, names_source, names_cost_micros, mode, citations_json, cited, created_at FROM checks ORDER BY id',
    mentions: 'SELECT check_id, brand_id, run_date, name, tracked FROM mentions ORDER BY id',
    usage: 'SELECT * FROM usage_daily ORDER BY engine',
    rollups: 'SELECT brand_id, engine, day, category_checks, named, brand_checks, recognised, failed, skipped, search_category_checks, search_named, search_brand_checks, search_recognised, cited, search_failed, search_skipped FROM daily_rollups ORDER BY day',
  };
  const category = '1. **Sample Ledger** - local\n2. **Example Books** - another\n3. **Harbour Lane Accounts** - nearby';
  const brandText = 'Sample Ledger Co. keeps books in Anytown (sampleledger.example).';
  // Answers 2 and 3 name businesses too: some that answer 1 named (repeated) and some it did not (different), so a
  // reader that took every answer's names would differ from the RUNS_PER_CHECK=1 result.
  const answer2 = '1. **Harbour Lane Accounts** - one\n2. **Quayside Tax Help** - two\n3. **Example Books** - three';
  const answer3 = '1. **Quayside Tax Help** - one\n2. **Northgate Ledgers** - two\n3. **Harbour Lane Accounts** - three';
  const runDay = async patch => {
    const env = makeEnv({ ...patch, SESSION_SECRET: 'fake-session-secret', SESSION_TTL_DAYS: '30' });
    await setup(env, SEED);
    const brandCheck = { ...CHECK, promptId: 2 };
    assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), { fetch: multiFetch([category, answer2, answer3]), now: NOW }), 'ok');
    assert.equal(await handleCheck(env, brandCheck, fakeMessage(brandCheck), { fetch: multiFetch([brandText, "I couldn't find it.", 'x']), now: NOW }), 'ok');
    const failing = { ...CHECK, day: '2026-11-16' };
    assert.equal(await handleCheck(env, failing, fakeMessage(failing, 3), { fetch: async () => json({}, 500), now: NOW }), 'failed');
    const out = {};
    for (const [k, sql] of Object.entries(LEGACY)) out[k] = await rows(env, sql);
    out.all = { checks: await rows(env, 'SELECT * FROM checks ORDER BY id'), mentions: await rows(env, 'SELECT * FROM mentions ORDER BY id'), rollups: await rows(env, 'SELECT * FROM daily_rollups ORDER BY day') };
    out.runs = await rows(env, 'SELECT * FROM check_runs');
    out.allMentions = await rows(env, 'SELECT run_no FROM mentions');
    // What customers read: the prompt-day view, the overview's top other names and the monthly report's names.
    const { createLoginToken, handleAuthVerify } = await import('../lib/auth.js');
    const { buildReport } = await import('../lib/monthly.js');
    const verify = await handleAuthVerify(new Request('https://site.test/api/auth/verify', {
      method: 'POST', headers: { Origin: 'https://site.test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: await createLoginToken(env, 1, 15, Date.now()) }),
    }), env, {}, { now: Date.now() });
    const cookie = verify.headers.get('Set-Cookie').split(';')[0];
    const read = async path => (await worker.fetch(new Request(`https://site.test${path}`, { headers: { Cookie: cookie } }), env, {})).json();
    out.day = await read(`/api/dashboard/prompts?prompt=1&day=${DAY}`);
    out.overview = (await read(`/api/dashboard/overview?from=2026-11-01&to=${DAY}`)).otherNames;
    out.monthly = (await buildReport(env, 1, '2026-11')).snapshot.otherNames;
    return out;
  };
  const one = await runDay({ RUNS_PER_CHECK: '1' });
  // The rows 12A-2 stored for these three checks.
  assert.deepEqual(one.checks, [
    { account_id: 1, brand_id: 1, prompt_id: 1, engine: 'anthropic', run_date: DAY, model: 'claude-haiku-5-5-20261001', status: 'ok', error: null, answer: category, named: 1, recognised: null, cost_micros: ANSWER_COST, names_source: 'rule', names_cost_micros: 0, mode: 'search', citations_json: '[{"url":"https://directory.test/x","domain":"directory.test","title":"A source"}]', cited: 0, created_at: NOW },
    { account_id: 1, brand_id: 1, prompt_id: 2, engine: 'anthropic', run_date: DAY, model: 'claude-haiku-5-5-20261001', status: 'ok', error: null, answer: brandText, named: null, recognised: 1, cost_micros: ANSWER_COST, names_source: null, names_cost_micros: null, mode: 'search', citations_json: '[{"url":"https://sampleledger.example/about","domain":"sampleledger.example","title":"A source"}]', cited: 1, created_at: NOW },
    { account_id: 1, brand_id: 1, prompt_id: 1, engine: 'anthropic', run_date: '2026-11-16', model: null, status: 'failed', error: 'anthropic_500', answer: null, named: null, recognised: null, cost_micros: 0, names_source: null, names_cost_micros: null, mode: 'search', citations_json: null, cited: null, created_at: NOW },
  ]);
  assert.deepEqual(one.mentions, [
    { check_id: 1, brand_id: 1, run_date: DAY, name: 'Example Books & Tax', tracked: 1 },
    { check_id: 1, brand_id: 1, run_date: DAY, name: 'Harbour Lane Accounts', tracked: 0 },
  ]);
  assert.deepEqual(one.usage, [{ account_id: 1, engine: 'anthropic', day: DAY, calls: 2, cost_micros: 2 * ANSWER_COST }]);
  assert.deepEqual(one.rollups, [
    { brand_id: 1, engine: 'anthropic', day: DAY, category_checks: 1, named: 1, brand_checks: 1, recognised: 1, failed: 0, skipped: 0, search_category_checks: 1, search_named: 1, search_brand_checks: 1, search_recognised: 1, cited: 1, search_failed: 0, search_skipped: 0 },
    { brand_id: 1, engine: 'anthropic', day: '2026-11-16', category_checks: 0, named: 0, brand_checks: 0, recognised: 0, failed: 1, skipped: 0, search_category_checks: 0, search_named: 0, search_brand_checks: 0, search_recognised: 0, cited: 0, search_failed: 1, search_skipped: 0 },
  ]);
  assert.deepEqual(one.runs, [], 'no other answers');
  assert.deepEqual(one.all.mentions.map(m => m.run_no), [1, 1]);
  // Unset (or invalid) RUNS_PER_CHECK means 1: every column of every row is the same, latency aside.
  const strip = list => list.map(({ latency_ms, ...rest }) => rest);
  const unset = await runDay({});
  assert.deepEqual(strip(unset.all.checks), strip(one.all.checks));
  assert.deepEqual(unset.all.mentions, one.all.mentions);
  assert.deepEqual(unset.all.rollups, one.all.rollups);
  // With 3 answers, the 12A-2 columns and counters hold answer 1, so every reader is unchanged; usage counts every call.
  const three = await runDay(RUN3);
  assert.deepEqual(three.checks, one.checks);
  assert.deepEqual(three.mentions.filter((_, i) => (three.allMentions[i].run_no ?? 1) === 1), one.mentions);
  assert.ok(three.allMentions.some(m => m.run_no === 2) && three.allMentions.some(m => m.run_no === 3), 'answers 2 and 3 stored their names');
  assert.deepEqual(three.rollups, one.rollups);
  // Phase 12C: the customer readers count every answer's names (the 12B answer-1-only filter is gone): with one answer
  // they read what 12A-2 read; with three, answers 2 and 3 add their names.
  assert.ok(one.overview.length > 0 && one.monthly.length > 0);
  assert.deepEqual(one.overview, [{ name: 'Example Books & Tax', count: 1, tracked: true }, { name: 'Harbour Lane Accounts', count: 1, tracked: false }]);
  const allAnswers = [
    { name: 'Harbour Lane Accounts', count: 3, tracked: false }, { name: 'Example Books & Tax', count: 2, tracked: true },
    { name: 'Quayside Tax Help', count: 2, tracked: false }, { name: 'Northgate Ledgers', count: 1, tracked: false },
  ];
  assert.deepEqual(three.overview, allAnswers);
  assert.deepEqual(three.monthly, allAnswers);
  // The day view: the entry's own fields are answer 1's, as with one answer; `runs` holds all three, each with its names.
  const stripLatency = d => JSON.parse(JSON.stringify(d, (k, v) => (k === 'latencyMs' || k === 'latency_ms' ? undefined : v)));
  const withoutRuns = d => ({ ...d, answers: d.answers.map(({ runs, ...a }) => a) });
  assert.deepEqual(stripLatency(withoutRuns(three.day)), stripLatency(withoutRuns(one.day)));
  assert.deepEqual(one.day.answers[0].runs.map(r => r.run), [1]);
  assert.deepEqual(three.day.answers[0].runs.map(r => [r.run, r.named, r.otherNames.map(n => n.name)]), [
    [1, true, ['Example Books & Tax', 'Harbour Lane Accounts']],
    [2, false, ['Example Books & Tax', 'Harbour Lane Accounts', 'Quayside Tax Help']],
    [3, false, ['Quayside Tax Help', 'Northgate Ledgers', 'Harbour Lane Accounts']],
  ]);
  assert.deepEqual(three.usage, [{ account_id: 1, engine: 'anthropic', day: DAY, calls: 6, cost_micros: 6 * ANSWER_COST }]);
  assert.equal(three.runs.length, 4);
});

test('retention (12B): check_runs go before their checks, in the raw pass and the account purge, in the same D1 calls', async () => {
  const addRuns = async (env, day, n = 2) => {
    const id = await env.DB.prepare('SELECT id FROM checks WHERE run_date = ? ORDER BY id DESC LIMIT 1').bind(day).first('id');
    for (let r = 2; r < 2 + n; r++) await env.DB.prepare("INSERT INTO check_runs (check_id, run_no, status, answer, created_at) VALUES (?, ?, 'ok', 'Another answer.', 1)").bind(id, r).run();
    await env.DB.prepare("INSERT INTO mentions (check_id, brand_id, run_date, name, tracked, run_no) VALUES (?, 1, ?, 'Run Two Firm', 0, 2)").bind(id, day).run();
  };
  // Raw pass: the old check and its two other answers go; the recent one keeps its own.
  let env = makeEnv();
  await setup(env, SEED);
  await addCheck(env, { day: '2026-08-16' });
  await addRuns(env, '2026-08-16');
  await addCheck(env, { day: '2026-11-14' });
  await addRuns(env, '2026-11-14');
  let db = countD1(env.DB);
  const out = await cleanupTracking({ ...env, DB: db }, NOW);
  assert.equal(out.rawChecks, 1);
  assert.equal(db.counter.calls, 3, 'unchanged');
  assert.deepEqual(await rows(env, 'SELECT c.run_date, COUNT(r.id) AS n FROM check_runs r JOIN checks c ON c.id = r.check_id GROUP BY c.run_date'), [{ run_date: '2026-11-14', n: 2 }]);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM check_runs'), 2);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM mentions'), 2);

  // Account purge: everything goes, check_runs included, in one batch.
  env = makeEnv();
  await setup(env, { ...SEED, status: 'canceled' }, NOW - 31 * 86400000);
  await addCheck(env, { day: '2026-11-10' });
  await addRuns(env, '2026-11-10', 3);
  db = countD1(env.DB);
  const purged = await cleanupTracking({ ...env, DB: db }, NOW);
  assert.equal(purged.accounts, 1);
  assert.equal(purged.rawChecks, 1);
  assert.equal(db.counter.calls, 4, 'raw round, counts, account list, one purge batch: unchanged');
  for (const table of ['check_runs', 'checks', 'mentions', 'accounts']) assert.equal(await count(env, `SELECT COUNT(*) AS n FROM ${table}`), 0, table);
});

test('digest (12B): "Answers: N (ok M) across C checks" from the same batch; a row without run columns counts one answer when ok', async () => {
  const env = makeEnv(RUN3);
  await setup(env, SEED);
  const texts = ['1. **Sample Ledger** - one', json({}, 500), '1. **Harbour Lane Accounts** - one'];
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), { fetch: multiFetch(texts), now: NOW }), 'ok');
  const brandCheck = { ...CHECK, promptId: 2 };
  assert.equal(await handleCheck(env, brandCheck, fakeMessage(brandCheck, 3), { fetch: async () => json({}, 500), now: NOW }), 'failed');
  // A row from before migration 0012 (no run columns) and a cost_cap skip (never asked).
  await env.DB.prepare("INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, answer, named, mode, created_at) VALUES (1, 1, 1, 'openai', ?, 'ok', 'An answer.', 0, 'search', 1)").bind(DAY).run();
  await env.DB.prepare("INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, status, error, mode, created_at) VALUES (1, 1, 2, 'openai', ?, 'skipped', 'cost_cap', 'search', 1)").bind(DAY).run();
  const db = countD1(env.DB);
  const { lines } = await buildDigest({ ...env, DB: db }, NOW, DAY);
  assert.equal(db.counter.calls, 2, 'one batch and the plan query, as before');
  assert.equal(lines[3], 'Answers: 7 (ok 3) across 4 checks');
});

test('digest (12B review): the spend line and the 70% warning count the day\'s free preview spend, shown as its own part, from the same batch', async () => {
  const env = makeEnv({ DAILY_SPEND_CAP_USD: '1' });
  await setup(env, SEED);
  const dayStart = Date.parse(`${DAY}T00:00:00Z`);
  const preview = (createdAt, micros) => env.DB.prepare(
    "INSERT INTO audit_requests (email, normalised_email, url, created_at, status, cost_micros) VALUES ('a@b.test', 'a@b.test', 'https://a.example/', ?, 'sent', ?)",
  ).bind(createdAt, micros).run();
  await env.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (1, 'anthropic', ?, 10, 500000)").bind(DAY).run();
  await preview(dayStart, 150000);
  await preview(dayStart + 3600000, 100000);
  await preview(dayStart + 7200000, null); // before migration 0012
  await preview(dayStart - 1, 900000); // the day before
  await preview(dayStart + 24 * 3600000, 900000); // the day after
  const db = countD1(env.DB);
  const { lines } = await buildDigest({ ...env, DB: db }, NOW, DAY);
  assert.equal(db.counter.calls, 2, 'still one batch and the plan query');
  assert.ok(lines.includes('Spend: $0.7500 (checks $0.5000; Free previews: $0.2500; estimated from token counts; DAILY_SPEND_CAP_USD is 1)'), lines.join('\n'));
  // 75% with the previews (50% without): the warning shows, right after the spend line.
  const at = lines.findIndex(l => l.startsWith('Spend is '));
  assert.equal(lines[at], 'Spend is 75% of the DAILY_SPEND_CAP_USD: above 70%. At the cap, the day\'s remaining checks are skipped (cost_cap).');
  assert.ok(lines[at - 1].startsWith('Spend: $0.7500'));
  // The engine line is the checks' spend by engine only.
  assert.ok(lines.includes('Spend by engine: Claude $0.5000'));
  // Without previews the line reads $0 for them and no warning.
  const quiet = makeEnv({ DAILY_SPEND_CAP_USD: '1' });
  await setup(quiet, SEED);
  await quiet.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (1, 'anthropic', ?, 10, 500000)").bind(DAY).run();
  const q = (await buildDigest(quiet, NOW, DAY)).lines;
  assert.ok(q.includes('Spend: $0.5000 (checks $0.5000; Free previews: $0.0000; estimated from token counts; DAILY_SPEND_CAP_USD is 1)'));
  assert.ok(!q.some(l => l.startsWith('Spend is ')));
});

test('positions (12B review): variants of one business are counted once; a name first found where the brand is does not count as before it; overlapping names', async () => {
  const { answerPositions, sameBusiness } = await import('../lib/pipeline.js');
  const B = { name: 'Sample Ledger Co.', aliases: ['Sample Ledger'], domain: 'sampleledger.example' };
  // Same business: case and punctuation folded, or one containing the other as whole words; not a part of a word.
  assert.equal(sameBusiness('Example Books', 'Example Books & Tax'), true);
  assert.equal(sameBusiness('example-books', 'EXAMPLE BOOKS'), true);
  assert.equal(sameBusiness('Harbour Lane Accounts', 'Harbour Lane'), true);
  assert.equal(sameBusiness('Books', 'Bookstore Co'), false);
  assert.equal(sameBusiness('Quayside Tax Help', 'Harbour Lane Accounts'), false);
  assert.equal(sameBusiness('', 'x'), false);
  // Two variants of one firm before the brand push it down by one, not two.
  const text = '1. **Example Books** - one\n2. **Sample Ledger** - two\n\nExample Books & Tax also files returns.';
  assert.deepEqual(answerPositions(text, B, ['Example Books', 'Example Books & Tax']), { brand: 2, names: [1, 1] });
  // Without collapsing the variants would be two businesses; with three distinct firms ahead the brand is fourth.
  const three = '1. **Harbour Lane Accounts**\n2. **Harbour Lane**\n3. **Quayside Tax Help**\n4. **Northgate Ledgers**\n5. **Sample Ledger**';
  assert.deepEqual(answerPositions(three, B, ['Harbour Lane Accounts', 'Harbour Lane', 'Quayside Tax Help', 'Northgate Ledgers']), { brand: 4, names: [1, 1, 2, 3] });
  // A tie: an extracted name that starts where the brand does (it overlaps the brand's name) is not before it.
  const tie = 'Sample Ledger Partners and Quayside Tax Help both keep books.';
  // (Quayside comes after both: third.)
  assert.deepEqual(answerPositions(tie, B, ['Sample Ledger Partners', 'Quayside Tax Help']), { brand: 1, names: [1, 3] });
  // A tie between two different names at the same place cannot happen without one containing the other; the earlier
  // index of a group wins, whichever member is listed first.
  assert.deepEqual(answerPositions(text, B, ['Example Books & Tax', 'Example Books']), { brand: 2, names: [1, 1] });
  // Names not in the text are placed nowhere and do not count.
  assert.deepEqual(answerPositions('Sample Ledger is good.', B, ['Ghost Firm', 'Ghost Firm Ltd']), { brand: 1, names: [null, null] });
});

test('positions (12B re-review): only names found are grouped; containment needs two words or a known name; no chaining through a short name', async () => {
  const { answerPositions, sameBusiness } = await import('../lib/pipeline.js');
  const B = { name: 'Sample Ledger Co.', aliases: ['Sample Ledger', 'SLC'], domain: 'sampleledger.example' };
  // "Smith" contains in both, but has one word: three businesses, the brand fourth.
  const smiths = 'Smith, Smith & Jones and Smith Dental all came up, then Sample Ledger.';
  assert.deepEqual(answerPositions(smiths, B, ['Smith', 'Smith & Jones', 'Smith Dental']), { brand: 4, names: [1, 2, 3] });
  assert.deepEqual(answerPositions(smiths, B, ['Smith & Jones', 'Smith', 'Smith Dental']), { brand: 4, names: [2, 1, 3] });
  // "Tax" does not merge into "Example Books & Tax"; "Example Books" merges with "Example Books Ltd".
  const books = 'Tax help: Example Books Ltd. Also Example Books & Tax. Later, Sample Ledger.';
  assert.deepEqual(answerPositions(books, B, ['Tax', 'Example Books & Tax']), { brand: 3, names: [1, 2] });
  assert.deepEqual(answerPositions(books, B, ['Example Books', 'Example Books Ltd']), { brand: 2, names: [1, 1] });
  assert.equal(sameBusiness('Tax', 'Example Books & Tax'), false);
  assert.equal(sameBusiness('Example Books', 'Example Books Ltd'), true);
  assert.equal(sameBusiness('Smith', 'Smith Dental'), false);
  // A one-word name Legible knows (a tracked competitor's alias) may be contained.
  assert.equal(sameBusiness('Quayside', 'Quayside Tax Help', new Set([' quayside '])), true);
  assert.deepEqual(answerPositions('Quayside and Quayside Tax Help, then Sample Ledger.', B,
    [{ name: 'Quayside Tax Help', aliases: ['Quayside'] }, 'Quayside']), { brand: 2, names: [1, 1] });
  // A name not found in the text joins no group (it cannot bridge two found names).
  assert.deepEqual(answerPositions('Example Books first, then Example Books Ltd, then Sample Ledger.', B, ['Example Books Limited Partnership', 'Example Books', 'Example Books Ltd']),
    { brand: 2, names: [null, 1, 1] });
});

// --- Google AI Overviews (Phase 12D) ---

const GOOGLE_ENV = { GOOGLE_AI_PROVIDER: 'serpapi', SERPAPI_API_KEY: 'fake-serpapi-key', GOOGLE_MONTHLY_CALL_LIMIT: '240', SERPAPI_COST_USD_PER_CALL: '0', RUNS_PER_CHECK: '3' };
const PILOT = { ...SEED, limits: { extraEngines: ['aioverview'] } };
const GCHECK = { kind: 'check', promptId: 1, engine: 'aioverview', day: DAY };
// A fictional SerpApi answer: an inline overview naming the brand second, with two references.
const serpOverview = () => json({ ai_overview: {
  text_blocks: [
    { type: 'paragraph', snippet: 'Bookkeepers people mention in Anytown:' },
    { type: 'list', list: [{ snippet: 'Harbour Lane Accounts: payroll.' }, { snippet: 'Sample Ledger Co.: monthly books.' }] },
  ],
  references: [{ title: 'Anytown list', link: 'https://listings.example/anytown' }, { title: 'Sample Ledger Co.', link: 'https://sampleledger.example/' }],
} });

test('google check: an overview is one call whatever RUNS_PER_CHECK, stored ok with names, position and citations; free-plan usage counts the call at $0', async () => {
  const env = makeEnv(GOOGLE_ENV);
  await setup(env, PILOT);
  const db = countD1(env.DB);
  const urls = [];
  const fetchFn = async url => { urls.push(String(url)); return serpOverview(); };
  const message = fakeMessage(GCHECK);
  assert.equal(await handleCheck({ ...env, DB: db }, GCHECK, message, { fetch: fetchFn, now: NOW }), 'ok');
  assert.equal(db.counter.calls, 4, 'load (with the month\'s Google calls), competitors, the calls reserved, one batch');
  assert.equal(urls.length, 1, 'maxRuns 1: one Google call per check');
  assert.ok(urls[0].startsWith('https://serpapi.com/search.json?'));
  const [check] = await rows(env, 'SELECT * FROM checks');
  assert.equal(check.engine, 'aioverview');
  assert.equal(check.status, 'ok');
  assert.equal(check.model, 'serpapi');
  assert.equal(check.mode, 'search');
  assert.equal(check.answer, 'Bookkeepers people mention in Anytown:\n- Harbour Lane Accounts: payroll.\n- Sample Ledger Co.: monthly books.');
  assert.equal(check.named, 1);
  assert.equal(check.position, 2, 'named after one other business');
  assert.equal(check.cited, 1);
  assert.deepEqual(JSON.parse(check.citations_json).map(c => c.domain), ['listings.example', 'sampleledger.example']);
  assert.equal(check.runs, 1);
  assert.equal(check.runs_ok, 1);
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM check_runs'), 0);
  assert.deepEqual((await rows(env, 'SELECT name FROM mentions')).map(m => m.name), ['Harbour Lane Accounts']);
  assert.deepEqual(await rows(env, 'SELECT * FROM usage_daily'), [{ account_id: 1, engine: 'aioverview', day: DAY, calls: 1, cost_micros: 0 }]);
  const [r] = await rows(env, 'SELECT search_category_checks, search_named, search_skipped, not_shown, category_runs, named_runs FROM daily_rollups');
  assert.deepEqual(r, { search_category_checks: 1, search_named: 1, search_skipped: 0, not_shown: 0, category_runs: 1, named_runs: 1 });
});

test('google check: SerpApi\'s page_token follow-up counts 2 calls toward the month', async () => {
  const env = makeEnv(GOOGLE_ENV);
  await setup(env, PILOT);
  let n = 0;
  const fetchFn = async () => (++n === 1 ? json({ ai_overview: { page_token: 'fake-token' } }) : serpOverview());
  assert.equal(await handleCheck(env, GCHECK, fakeMessage(GCHECK), { fetch: fetchFn, now: NOW }), 'ok');
  assert.equal(n, 2);
  assert.equal((await rows(env, 'SELECT calls FROM usage_daily'))[0].calls, 2);
});

test('google check: no AI Overview is stored skipped (not_shown) with its call, counted in not_shown, never as an answer or "Not named"', async () => {
  const env = makeEnv(GOOGLE_ENV);
  await setup(env, PILOT);
  const db = countD1(env.DB);
  assert.equal(await handleCheck({ ...env, DB: db }, GCHECK, fakeMessage(GCHECK), { fetch: async () => json({ organic_results: [] }), now: NOW }), 'skipped');
  assert.equal(db.counter.calls, 4, 'load, competitors (read before asking), the calls reserved, one batch');
  const [check] = await rows(env, 'SELECT status, error, answer, named, mode, model, runs, runs_ok FROM checks');
  assert.deepEqual(check, { status: 'skipped', error: 'not_shown', answer: null, named: null, mode: 'search', model: 'serpapi', runs: 1, runs_ok: 0 });
  assert.deepEqual(await rows(env, 'SELECT calls, cost_micros FROM usage_daily'), [{ calls: 1, cost_micros: 0 }], 'the call counts toward the monthly limit');
  const [r] = await rows(env, 'SELECT category_checks, named, skipped, search_category_checks, search_named, search_skipped, not_shown, category_runs FROM daily_rollups');
  assert.deepEqual(r, { category_checks: 0, named: 0, skipped: 1, search_category_checks: 0, search_named: 0, search_skipped: 1, not_shown: 1, category_runs: 0 });
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM mentions'), 0);
  // A retry run replacing it takes not_shown back off before counting the new outcome.
  assert.equal(await handleCheck(env, { ...GCHECK, retry: true }, fakeMessage(GCHECK), { fetch: async () => serpOverview(), now: NOW }), 'ok');
  const [after] = await rows(env, 'SELECT skipped, search_skipped, not_shown, search_category_checks FROM daily_rollups');
  assert.deepEqual(after, { skipped: 0, search_skipped: 0, not_shown: 0, search_category_checks: 1 });
});

test('google check: a provider 5xx is retried, then stored failed, and every request of every delivery is counted; unconfigured is skipped with no call', async () => {
  const env = makeEnv(GOOGLE_ENV);
  await setup(env, PILOT);
  let n = 0;
  const down = async () => { n += 1; return json({ error: 'down' }, 503); };
  const first = fakeMessage(GCHECK, 1);
  assert.equal(await handleCheck(env, GCHECK, first, { fetch: down, now: NOW }), 'retry');
  assert.deepEqual(first.retried, { delaySeconds: 30 });
  assert.equal(await handleCheck(env, GCHECK, fakeMessage(GCHECK, 3), { fetch: down, now: NOW }), 'failed');
  assert.equal(n, 2);
  const [check] = await rows(env, 'SELECT status, error FROM checks');
  assert.deepEqual(check, { status: 'failed', error: 'aioverview_503' });
  assert.deepEqual(await rows(env, 'SELECT calls, cost_micros FROM usage_daily'), [{ calls: 2, cost_micros: 0 }], 'one call per delivery');
  // A redelivery of the finished check asks nothing and counts nothing.
  assert.equal(await handleCheck(env, GCHECK, fakeMessage(GCHECK, 3), { fetch: down, now: NOW }), 'duplicate');
  assert.deepEqual([n, (await rows(env, 'SELECT calls FROM usage_daily'))[0].calls], [2, 2]);

  const off = makeEnv({ ...GOOGLE_ENV, GOOGLE_AI_PROVIDER: '' });
  await setup(off, PILOT);
  let called = 0;
  assert.equal(await handleCheck(off, GCHECK, fakeMessage(GCHECK), { fetch: async () => { called += 1; return serpOverview(); }, now: NOW }), 'skipped');
  assert.equal(called, 0);
  assert.equal((await rows(off, 'SELECT error FROM checks'))[0].error, 'unconfigured');
});

test('google check: under the monthly limit it calls; at or over it the check is stored skipped (quota) with no call; other months and engines do not count', async () => {
  for (const [used, expected] of [[239, 'ok'], [240, 'skipped'], [250, 'skipped']]) {
    const env = makeEnv(GOOGLE_ENV);
    await setup(env, PILOT);
    // This month's Google calls, split over two days and with other engines' and last month's calls beside them.
    await env.DB.prepare(`INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES
      (1, 'aioverview', '2026-11-01', ?, 0), (1, 'aioverview', '2026-11-14', 100, 0), (1, 'aioverview', '2026-10-31', 500, 0), (1, 'anthropic', '2026-11-14', 900, 10)`).bind(used - 100).run();
    const db = countD1(env.DB);
    let called = 0;
    const result = await handleCheck({ ...env, DB: db }, GCHECK, fakeMessage(GCHECK), { fetch: async () => { called += 1; return serpOverview(); }, now: NOW });
    assert.equal(result, expected, String(used));
    if (expected === 'skipped') {
      assert.equal(called, 0, `${used}: no call at the limit`);
      assert.equal(db.counter.calls, 2, 'the month\'s calls come with the check load: no extra D1 call');
      const [check] = await rows(env, 'SELECT status, error FROM checks');
      assert.deepEqual(check, { status: 'skipped', error: 'quota' });
      const [r] = await rows(env, 'SELECT skipped, search_skipped, not_shown FROM daily_rollups');
      assert.deepEqual(r, { skipped: 1, search_skipped: 1, not_shown: 0 });
    } else {
      assert.equal(called, 1);
    }
  }
  // "unlimited" is the only way to have no limit; "0", empty or invalid allows no call at all.
  for (const [limit, expected, asked] of [['unlimited', 'ok', 1], ['0', 'skipped', 0], ['', 'skipped', 0], ['240/month', 'skipped', 0]]) {
    const env = makeEnv({ ...GOOGLE_ENV, GOOGLE_MONTHLY_CALL_LIMIT: limit });
    await setup(env, PILOT);
    if (limit === 'unlimited') await env.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (1, 'aioverview', '2026-11-02', 5000, 0)").run();
    let called = 0;
    assert.equal(await handleCheck(env, GCHECK, fakeMessage(GCHECK), { fetch: async () => { called += 1; return serpOverview(); }, now: NOW }), expected, `limit "${limit}"`);
    assert.equal(called, asked, `limit "${limit}"`);
    if (expected === 'skipped') assert.equal((await rows(env, 'SELECT error FROM checks'))[0].error, 'quota');
  }
});

test('google check: failed and empty follow-ups count both calls, three deliveries count six, with their cost', async () => {
  const env = makeEnv({ ...GOOGLE_ENV, SERPAPI_COST_USD_PER_CALL: '0.01' });
  await setup(env, PILOT);
  let n = 0;
  const half = async () => (++n % 2 ? json({ ai_overview: { page_token: 'fake-token' } }) : json({}, 503));
  for (const [attempt, expected] of [[1, 'retry'], [2, 'retry'], [3, 'failed']]) {
    assert.equal(await handleCheck(env, GCHECK, fakeMessage(GCHECK, attempt), { fetch: half, now: NOW }), expected);
    assert.deepEqual(await rows(env, 'SELECT calls, cost_micros FROM usage_daily'), [{ calls: 2 * attempt, cost_micros: 20000 * attempt }]);
  }
  const empty = makeEnv(GOOGLE_ENV);
  await setup(empty, PILOT);
  let m = 0;
  assert.equal(await handleCheck(empty, GCHECK, fakeMessage(GCHECK), { fetch: async () => (++m === 1 ? json({ ai_overview: { page_token: 't' } }) : json({})), now: NOW }), 'failed');
  assert.deepEqual(await rows(empty, 'SELECT error, (SELECT calls FROM usage_daily) AS calls FROM checks'), [{ error: 'aioverview_followup_empty', calls: 2 }]);
});

test('google check: calls are reserved before asking: two checks at once cannot both take the last call, two deliveries of one check both count, and a storing error never loses the calls', async () => {
  // The limit has one call left: the second check, started while the first is waiting for SerpApi, makes no call.
  const env = makeEnv({ ...GOOGLE_ENV, GOOGLE_MONTHLY_CALL_LIMIT: '1' });
  await setup(env, PILOT);
  const second = { ...GCHECK, promptId: 2 };
  let called = 0;
  let other;
  const result = await handleCheck(env, GCHECK, fakeMessage(GCHECK), { now: NOW, fetch: async () => {
    called += 1;
    other = await handleCheck(env, second, fakeMessage(second), { now: NOW, fetch: async () => { called += 1; return serpOverview(); } });
    return serpOverview();
  } });
  assert.deepEqual([result, other, called], ['ok', 'skipped', 1]);
  assert.deepEqual(await rows(env, 'SELECT calls FROM usage_daily'), [{ calls: 1 }]);
  // The same check delivered twice at once: both asked Google, so both calls count; one row is stored.
  const twice = makeEnv(GOOGLE_ENV);
  await setup(twice, PILOT);
  let inner;
  const outer = await handleCheck(twice, GCHECK, fakeMessage(GCHECK), { now: NOW, fetch: async () => {
    if (!inner) { inner = 'asked'; inner = await handleCheck(twice, GCHECK, fakeMessage(GCHECK), { now: NOW, fetch: async () => serpOverview() }); }
    return serpOverview();
  } });
  assert.deepEqual([inner, outer], ['ok', 'duplicate']);
  assert.deepEqual(await rows(twice, 'SELECT calls, (SELECT COUNT(*) FROM checks) AS n FROM usage_daily'), [{ calls: 2, n: 1 }]);
  // D1 fails while storing: the reserved calls stay counted (here 2, the most one check makes).
  const broken = makeEnv(GOOGLE_ENV);
  await setup(broken, PILOT);
  const DB = new Proxy(broken.DB, { get: (t, k) => (k === 'batch' ? async () => { throw new Error('D1_ERROR'); } : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });
  await assert.rejects(handleCheck({ ...broken, DB }, GCHECK, fakeMessage(GCHECK), { now: NOW, fetch: async () => serpOverview() }));
  assert.deepEqual(await rows(broken, 'SELECT calls FROM usage_daily'), [{ calls: 2 }]);
});

test('google check: an unexpected exception keeps the reserved calls: both requests may have been made', async () => {
  const env = makeEnv(GOOGLE_ENV);
  await setup(env, PILOT);
  const engine = { id: 'aioverview', search: true, maxRuns: 1, ask: async () => { throw new TypeError('unexpected'); } };
  assert.equal(await handleCheck(env, GCHECK, fakeMessage(GCHECK), { fetch: async () => serpOverview(), now: NOW, engineById: () => engine }), 'failed');
  assert.deepEqual(await rows(env, 'SELECT calls, (SELECT error FROM checks) AS error FROM usage_daily'), [{ calls: 2, error: 'aioverview_error' }]);
});

test('perplexity check: three answers one after another; a 429 is asked again inside the check, with no extra D1 call and three answers stored', async () => {
  const env = makeEnv({ ...RUN3, PERPLEXITY_API_KEY: 'fake-perplexity-key', PERPLEXITY_MODEL: 'perplexity/sonar' });
  await setup(env, { ...SEED, tier: 'growth' });
  const check = { ...CHECK, engine: 'perplexity' };
  const slept = [];
  let open = 0;
  let most = 0;
  let n = 0;
  const fetchFn = async url => {
    if (!String(url).includes('perplexity')) return json({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"names":[]}' }], usage: { input_tokens: 1, output_tokens: 1 } });
    n += 1;
    most = Math.max(most, ++open);
    await null;
    open -= 1;
    if (n === 2) return new Response('{}', { status: 429, headers: { 'retry-after': '1' } });
    return json({ model: 'perplexity/sonar', output: [{ type: 'message', content: [{ type: 'output_text', text: 'An answer.' }] }], usage: { input_tokens: 1, output_tokens: 1, cost: { currency: 'USD', total_cost: 0.004 } } });
  };
  const db = countD1(env.DB);
  assert.equal(await handleCheck({ ...env, DB: db }, check, fakeMessage(check), { fetch: fetchFn, now: NOW, sleep: async ms => { slept.push(ms); } }), 'ok');
  assert.deepEqual([n, most, db.counter.calls], [4, 1, 3]);
  assert.ok(slept.length >= 3 && slept.every(ms => ms <= 5000));
  assert.deepEqual(await rows(env, 'SELECT runs, runs_ok FROM checks'), [{ runs: 3, runs_ok: 3 }]);
});

test('google check: the month is the clock\'s: a check for the last day of October asked on 1 November counts in, and against, November', async () => {
  const env = makeEnv(GOOGLE_ENV);
  await setup(env, PILOT);
  const day = '2026-10-31';
  const now = Date.parse('2026-11-01T07:00:00Z');
  await env.DB.prepare("INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (1, 'aioverview', '2026-10-30', 5000, 0)").run();
  const msg = { ...GCHECK, day };
  assert.equal(await handleCheck(env, msg, fakeMessage(msg), { fetch: async () => serpOverview(), now }), 'ok');
  assert.deepEqual(await rows(env, "SELECT day, calls FROM usage_daily WHERE day > '2026-10-30'"), [{ day: '2026-11-01', calls: 1 }]);
  assert.equal((await rows(env, 'SELECT run_date FROM checks'))[0].run_date, day);
});

test('google engines per account: extraEngines plans one extra check per question; other accounts plan none; a check for an account without it is stopped', async () => {
  const env = makeEnv(GOOGLE_ENV);
  await setup(env, PILOT);
  await setup(env, { ...SEED, email: 'other@brand.test', brands: [{ ...SEED.brands[0], domain: 'otherledger.example', name: 'Other Ledger' }] });
  const plan = await planDaily(env, DAY);
  // Starter's 3 engines plus Google for the pilot account (2 questions x 4), 3 engines for the other (2 x 3).
  assert.deepEqual(plan.included.map(b => b.checks), [8, 6]);
  await handleFanout(env, { kind: 'fanout', brandId: 1, day: DAY, after: 0 });
  const pilot = env.RUN_QUEUE.sent.filter(m => m.kind === 'check');
  assert.deepEqual([...new Set(pilot.map(m => m.engine))], ['anthropic', 'openai', 'gemini', 'aioverview']);
  assert.equal(pilot.filter(m => m.engine === 'aioverview').length, 2);
  env.RUN_QUEUE.sent.length = 0;
  await handleFanout(env, { kind: 'fanout', brandId: 2, day: DAY, after: 0 });
  assert.ok(env.RUN_QUEUE.sent.every(m => m.engine !== 'aioverview'));
  const otherPrompt = await env.DB.prepare('SELECT id FROM prompts WHERE brand_id = 2 ORDER BY id').first('id');
  let called = 0;
  const msg = { kind: 'check', promptId: otherPrompt, engine: 'aioverview', day: DAY };
  assert.equal(await handleCheck(env, msg, fakeMessage(msg), { fetch: async () => { called += 1; return serpOverview(); }, now: NOW }), 'stopped');
  assert.equal(called, 0);
});

test('digest (12D): the month\'s Google calls against GOOGLE_MONTHLY_CALL_LIMIT and the day\'s not-shown and quota skips, in the same batch; no line while Google is off and unused', async () => {
  const env = makeEnv(GOOGLE_ENV);
  await setup(env, PILOT);
  const day = DAY;
  await handleCheck(env, GCHECK, fakeMessage(GCHECK), { fetch: async () => json({}), now: NOW }); // not shown, 1 call
  await env.DB.prepare(`INSERT INTO usage_daily (account_id, engine, day, calls, cost_micros) VALUES (1, 'aioverview', '2026-11-03', 40, 0), (1, 'aioverview', '2026-10-30', 99, 0)`).run();
  const db = countD1(env.DB);
  const { lines } = await buildDigest({ ...env, DB: db }, NOW + 24 * 3600 * 1000, day);
  assert.equal(db.counter.calls, 2, 'one batch and the plan query, as before');
  assert.ok(lines.includes(`Google AI Overviews calls this month (UTC, all accounts of this environment): 41 of GOOGLE_MONTHLY_CALL_LIMIT 240; on ${day}: no AI Overview shown 1, skipped at the monthly limit (quota) 0`), lines.join('\n'));
  assert.ok(lines.includes('Google AI Overviews: 0 ok, 0 failed, 1 skipped, spend $0.0000'));
  const unlimited = (await buildDigest({ ...env, GOOGLE_MONTHLY_CALL_LIMIT: 'unlimited' }, NOW + 24 * 3600 * 1000, day)).lines;
  assert.ok(unlimited.some(l => l.includes('of this environment): 41 of no limit')));
  const unread = (await buildDigest({ ...env, GOOGLE_MONTHLY_CALL_LIMIT: '' }, NOW + 24 * 3600 * 1000, day)).lines;
  assert.ok(unread.some(l => l.includes('41 of none allowed: GOOGLE_MONTHLY_CALL_LIMIT is 0, empty or invalid')));
  // Off and unused: no Google line at all (the earlier digests are unchanged).
  const off = makeEnv();
  await setup(off, SEED);
  assert.ok(!(await buildDigest(off, NOW)).lines.some(l => l.startsWith('Google AI Overviews')));
});

// --- cited sources (Phase 12E; migrations/0013 cited_json) ---

test('check (12R): the site counts as cited only in an answer that cited it, over every answer; a source only returned with the answer does not count', async () => {
  const env = makeEnv({ ...RUN3 });
  await setup(env, SEED);
  const own = 'https://sampleledger.example/about';
  let n = 0;
  const fetchFn = async (_url, init) => {
    if (JSON.parse(init.body).output_config) return json({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"names":[]}' }], usage: { input_tokens: 1, output_tokens: 1 } });
    n += 1;
    const cited = n === 2 ? own : 'https://other.test/a';
    return json({ model: 'claude-haiku-5-5-20261001', usage: { input_tokens: 66, output_tokens: 240 }, content: [
      SEARCH_BLOCK,
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_0', content: [own, 'https://other.test/a'].map(url => ({ type: 'web_search_result', url, title: 'x' })) },
      { type: 'text', text: `1. **Harbour Lane Accounts** - answer ${n}`, citations: [{ type: 'web_search_result_location', url: cited, title: 'Cited', cited_text: 'x' }] },
    ] });
  };
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), { fetch: fetchFn, now: NOW }), 'ok');
  assert.deepEqual(await rows(env, 'SELECT cited, runs_cited FROM checks'), [{ cited: 0, runs_cited: 1 }]);
  assert.deepEqual(await rows(env, 'SELECT run_no, cited FROM check_runs ORDER BY run_no'), [{ run_no: 2, cited: 1 }, { run_no: 3, cited: 0 }]);
  assert.deepEqual(await rows(env, 'SELECT cited, cited_runs FROM daily_rollups'), [{ cited: 0, cited_runs: 1 }]);
});

test('check (12E): cited_json holds the sources each answer cited (the engine\'s citedSources), citations_json every source returned; NULL on failed rows', async () => {
  const env = makeEnv({ ...RUN3 });
  await setup(env, SEED);
  const result = (url, title) => ({ type: 'web_search_result', url, title });
  let n = 0;
  const fetchFn = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.output_config) return json({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"names":[]}' }], usage: { input_tokens: 1, output_tokens: 1 } });
    n += 1;
    if (n === 3) return json({ error: { message: 'bad' } }, 400);
    const cited = n === 1 ? 'https://cited-one.test/a' : 'https://cited-two.test/b';
    return json({ model: 'claude-haiku-5-5-20261001', usage: { input_tokens: 66, output_tokens: 240 }, content: [
      SEARCH_BLOCK,
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_0', content: [result(cited, 'Cited'), result('https://only-found.test/', 'Found only')] },
      { type: 'text', text: `1. **Harbour Lane Accounts** - one (answer ${n})`, citations: [{ type: 'web_search_result_location', url: cited, title: 'Cited', cited_text: 'x' }] },
    ] });
  };
  assert.equal(await handleCheck(env, CHECK, fakeMessage(CHECK), { fetch: fetchFn, now: NOW }), 'ok');
  const domains = json => (json == null ? null : JSON.parse(json).map(c => c.domain));
  const [check] = await rows(env, 'SELECT citations_json, cited_json FROM checks');
  assert.deepEqual(domains(check.cited_json), ['cited-one.test']);
  assert.deepEqual(domains(check.citations_json), ['cited-one.test', 'only-found.test'], 'citations_json unchanged: every source returned');
  const runs = await rows(env, 'SELECT run_no, status, citations_json, cited_json FROM check_runs ORDER BY run_no');
  assert.deepEqual(runs.map(r => [r.run_no, r.status, domains(r.cited_json)]), [[2, 'ok', ['cited-two.test']], [3, 'failed', null]]);
  // A failed check and a skipped one store no cited sources.
  const failing = makeEnv();
  await setup(failing, SEED);
  const down = { fetch: async () => json({ error: { message: 'bad' } }, 400), now: NOW };
  assert.equal(await handleCheck(failing, CHECK, fakeMessage(CHECK, 3), down), 'failed');
  assert.deepEqual(await rows(failing, 'SELECT status, cited_json FROM checks'), [{ status: 'failed', cited_json: null }]);
});
