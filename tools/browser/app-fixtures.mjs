// Fixture data and request interception for the app pages' browser checks (Phase 11B): app-screens.mjs,
// app-contrast.mjs and axe.mjs open the dashboard through `openApp`, which serves every request from this
// repository (no server needed) with the site's real Content-Security-Policy header from `_headers`, and answers
// /api/auth/me and /api/dashboard/* with fixture JSON for a named state. CSP violations and script errors are
// collected on `page.errors`, so a tool can fail on them.
//
// The data is fictional: `.example` domains, made-up businesses and answers, no key-shaped strings
// (tests/test_publish.py). The counts are generated from a fixed seed, so every run draws the same pages.
//
// States (STATES): growth (signed in, four AI assistants, two brands, data), starter (three assistants, one
// brand), pro, setup (bought, not set up yet), readonly (subscription not active), capped (some checks paused by a
// spending limit), empty (set up, no checks in the period), error (the overview fails), owner (the owner's "View as
// customer"), loading (the API never answers, so the skeletons stay).
// Phase 11A-2 adds the self-serve states (GET and POST /api/dashboard/setup, /suggest and /help):
//   setup (not set up: the guided setup; suggestions answer after a short delay, and "Start checks" succeeds, after
//   which the overview reads as set up with no checks yet), setup-slow (the suggestions never answer), setup-fail
//   (the suggestions fail), stale (a save answers 409 setup_changed), editlimit (a save answers 429 edit_limit and a
//   help request 429 help_limit), limit (an Enterprise account whose custom limit of 6 questions is used up),
//   owner-setup (the owner's view of an account not set up yet). Every other state answers a save, a suggestion and
//   a help request with success.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ORIGIN = 'http://127.0.0.1:8000';
export const STATES = ['growth', 'starter', 'pro', 'setup', 'readonly', 'capped', 'empty', 'error', 'owner', 'loading',
  'setup-slow', 'setup-fail', 'stale', 'editlimit', 'limit', 'owner-setup'];
const NOT_SET_UP = ['setup', 'setup-slow', 'setup-fail', 'owner-setup'];
export const SECTIONS = ['overview', 'results', 'sources', 'competitors', 'questions', 'reports', 'account', 'help'];
export const WIDTHS = [[375, 812], [768, 1024], [1440, 900]];

const CSP = (() => {
  const m = fs.readFileSync(path.join(ROOT, '_headers'), 'utf8').match(/Content-Security-Policy: (.+)/);
  if (!m) throw new Error('no CSP in _headers');
  return m[1].trim();
})();
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp', '.woff2': 'font/woff2', '.json': 'application/json', '.txt': 'text/plain' };

const ENGINES = {
  anthropic: { id: 'anthropic', label: 'Claude', shortLabel: 'Claude' },
  openai: { id: 'openai', label: 'ChatGPT (via API)', shortLabel: 'ChatGPT' },
  perplexity: { id: 'perplexity', label: 'Perplexity', shortLabel: 'Perplexity' },
  gemini: { id: 'gemini', label: 'Gemini', shortLabel: 'Gemini' },
};
const PLAN = { starter: ['anthropic', 'openai', 'gemini'], growth: ['anthropic', 'openai', 'perplexity', 'gemini'], pro: ['anthropic', 'openai', 'perplexity', 'gemini'],
  enterprise: ['anthropic', 'openai', 'perplexity', 'gemini'] };
const LIMITS = { starter: [50, 1], growth: [125, 3], pro: [300, 10], enterprise: [6, 2] };
const BRANDS = [
  { id: 1, name: 'Sample Ledger Co.', domain: 'sampleledger.example', competitors: ['Northside Books', 'Tally & Co'], prompts: [
    { id: 11, kind: 'category', text: 'Which bookkeepers would you recommend in Anytown for a small café?' },
    { id: 12, kind: 'category', text: 'Best accountants for sole traders near Anytown' },
    { id: 13, kind: 'category', text: 'Who can help me with VAT returns in Anytown?' },
    { id: 14, kind: 'brand', text: 'What do you know about Sample Ledger Co.?' },
    { id: 15, kind: 'category', text: 'Affordable payroll services for a team of five' },
  ] },
  { id: 2, name: 'Ledger Payroll', domain: 'ledgerpayroll.example', competitors: [], prompts: [
    { id: 21, kind: 'category', text: 'Payroll bureau in Anytown' },
  ] },
];

// a small fixed-seed generator, so the pictures are the same every run
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
const DAY = 86400000;
const days = (from, to) => { const out = []; for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse(to + 'T00:00:00Z') && out.length < 400; t += DAY) out.push(new Date(t).toISOString().slice(0, 10)); return out; };
// Every check uses live web search (Phase 12A-2). Days more than SWITCH_DAYS before the period's end stand for days
// from before the switch, which had only checks without web search: the API leaves those rows out, so they read as
// days with no checks.
const SWITCH_DAYS = 21;
const afterSwitch = (day, to) => Date.parse(day + 'T00:00:00Z') > Date.parse(to + 'T00:00:00Z') - SWITCH_DAYS * DAY;
// Phase 12C: from MULTI_DAYS before the period's end each check asks three times (RUNS_PER_CHECK), so the overview has
// a multiRunFrom and answer counts three times the checks; earlier days are one answer per check.
const MULTI_DAYS = 8;
const multiRun = (day, to) => Date.parse(day + 'T00:00:00Z') > Date.parse(to + 'T00:00:00Z') - MULTI_DAYS * DAY;

function account(state) {
  const tier = state === 'starter' ? 'starter' : state === 'pro' ? 'pro' : state === 'limit' ? 'enterprise' : 'growth';
  return { email: 'jordan.lee@sampleledger.example', tier, status: state === 'readonly' ? 'canceled' : 'active' };
}

// GET /api/dashboard/setup, as worker/lib/self-serve.js answers it.
function setupRead(state, ctx) {
  const acct = account(state);
  const [prompts, brandsAllowed] = LIMITS[acct.tier];
  const notSetUp = NOT_SET_UP.includes(state) && !ctx.setupDone;
  const brands = notSetUp ? [] : (acct.tier === 'starter' || acct.tier === 'enterprise' ? BRANDS.slice(0, 1) : BRANDS);
  return [200, {
    setup: !notSetUp, version: notSetUp ? null : 1763632800000, setupAt: notSetUp ? null : '2026-11-20T10:00:00.000Z', setupBy: notSetUp ? null : 'customer',
    readOnly: state === 'readonly',
    limits: { prompts, brands: brandsAllowed, competitors: 10, promptsUsed: brands.reduce((n, b) => n + b.prompts.length, 0) },
    engines: PLAN[acct.tier].map(e => ENGINES[e]), savesLeftToday: state === 'editlimit' ? 0 : 17,
    brands: brands.map(b => ({
      id: b.id, name: b.name, domain: b.domain, aliases: b.id === 1 ? ['Sample Ledger'] : [], category: b.id === 1 ? 'bookkeeper' : 'payroll bureau', location: 'Anytown',
      locked: true, lockedFields: ['name', 'domain'], prompts: b.prompts.map(p => ({ id: p.id, kind: p.kind, text: p.text })),
      competitors: b.competitors.map(name => ({ name, aliases: [] })),
    })),
    removed: notSetUp ? [] : [{ id: 16, brandId: 1, kind: 'category', text: 'Cheap bookkeeping apps for a florist' }],
  }];
}

// POST /api/dashboard/suggest: the templates and the model's suggestions, apart.
function suggestAnswer(state, body) {
  if (state === 'setup-slow') return null;
  if (state === 'setup-fail') return [500, { ok: false, error: 'server_error' }, 300];
  const c = (body && body.category) || 'bookkeeper';
  const l = (body && body.location) || 'Anytown';
  const n = (body && body.name) || 'Sample Ledger Co.';
  const d = (body && body.domain) || 'sampleledger.example';
  return [200, { ok: true, source: 'ai', reason: null, limited: false,
    templates: [
      { kind: 'category', text: `Which ${c} would you recommend in ${l}?` },
      { kind: 'category', text: `What is the best-reviewed ${c} near ${l}?` },
      { kind: 'category', text: `Can you recommend a reliable ${c} in ${l}?` },
      { kind: 'category', text: `Which ${c} in ${l} has the best reputation?` },
      { kind: 'brand', text: `What do you know about ${n} (${d})?` },
      { kind: 'brand', text: `What do customers say about ${n}?` },
    ],
    ai: [
      { kind: 'category', text: `Who can help a small café in ${l} keep its books and payroll in order?` },
      { kind: 'category', text: `Which ${c} in ${l} works with sole traders on a fixed monthly fee?` },
      { kind: 'brand', text: `Does ${n} offer payroll as well as bookkeeping?` },
    ] }, 600];
}

function setupSave(state, ctx, body) {
  if (state === 'stale') return [409, { ok: false, error: 'setup_changed', message: 'This setup was changed in another window or by Legible. Reload to see the latest version.' }];
  if (state === 'editlimit') return [429, { ok: false, error: 'edit_limit', message: 'You have saved changes 20 times today, the most allowed in one day. You can save again after midnight UTC.' }];
  if (state === 'limit') {
    const got = (body.brands || []).reduce((n, b) => n + (b.prompts || []).length, 0);
    if (got > 6) return [400, { ok: false, error: 'over_limit', limit: 'prompts', allowed: 6, got, tier: 'enterprise' }];
  }
  ctx.setupDone = true;
  return [200, { ok: true }, 400];
}

function overview(state, q, ctx = {}) {
  if (NOT_SET_UP.includes(state) && ctx.setupDone) return overview('empty', q);
  const acct = account(state);
  const engineIds = PLAN[acct.tier];
  const brands = (acct.tier === 'starter' || acct.tier === 'enterprise' ? BRANDS.slice(0, 1) : BRANDS).map(b => ({ ...b, prompts: b.prompts.map(p => ({ ...p })) }));
  const setup = !NOT_SET_UP.includes(state);
  const brandId = setup ? (q.get('brand') ? Number(q.get('brand')) : 1) : null;
  if (setup && !brands.some(b => b.id === brandId)) return [404, { error: 'not_found' }];
  const from = q.get('from'); const to = q.get('to');
  const brand = brands.find(b => b.id === brandId);
  const empty = state === 'empty' || !setup;
  const daily = [];
  const totals = new Map(engineIds.map(e => [e, { engine: e, categoryChecks: 0, named: 0, brandChecks: 0, recognised: 0, cited: 0, failed: 0, skipped: 0,
    categoryAnswers: 0, namedAnswers: 0, brandAnswers: 0, recognisedAnswers: 0, citedAnswers: 0, positionSum: 0, positionN: 0, answers: 0, positiveAnswers: 0 }]));
  let multiRunFrom = null;
  if (!empty && brand) {
    const r = rng(brandId * 97);
    const cats = brand.prompts.filter(p => p.kind === 'category').length;
    const bran = brand.prompts.length - cats;
    for (const day of days(from, to)) {
      if (!afterSwitch(day, to)) continue;
      engineIds.forEach((e, i) => {
        const failed = r() < 0.04 ? 1 : 0;
        const skipped = state === 'capped' && r() < 0.15 ? 1 : 0;
        const categoryChecks = Math.max(0, cats - failed - skipped);
        const named = Math.min(categoryChecks, Math.floor(r() * (categoryChecks + 1) * 0.9 + (i === 0 ? 1 : 0)));
        const brandChecks = bran;
        const recognised = r() < 0.8 ? brandChecks : 0;
        const row = { day, engine: e, categoryChecks, named, brandChecks, recognised,
          cited: Math.floor(r() * (categoryChecks + brandChecks + 1) * 0.5), failed, skipped };
        // The answers: one per check, or three from multiRunFrom on (answers 2 and 3 name the brand about as often).
        const k = multiRun(day, to) ? 3 : 1;
        if (k > 1 && !multiRunFrom && categoryChecks + brandChecks > 0) multiRunFrom = day;
        const namedAnswers = named + (k > 1 ? Math.min(2 * categoryChecks, Math.floor(r() * (2 * categoryChecks + 1))) : 0);
        Object.assign(row, {
          categoryAnswers: categoryChecks * k, namedAnswers, brandAnswers: brandChecks * k, recognisedAnswers: recognised * k,
          citedAnswers: row.cited * k, positionSum: namedAnswers * (2 + i % 2), positionN: namedAnswers,
        });
        row.answers = row.categoryAnswers + row.brandAnswers;
        row.positiveAnswers = row.namedAnswers + row.recognisedAnswers;
        daily.push(row);
        const t = totals.get(e);
        for (const k of Object.keys(t)) if (k !== 'engine') t[k] += row[k];
      });
    }
  }
  const otherNames = empty ? [] : [['Northside Books', 20, true], ['Anytown Accounts', 18, false], ['Tally & Co', 16, true], ['BrightBooks', 14, false], ['Ledgerly', 12, false], ['County Tax Partners', 10, false], ['Penny Lane Bookkeeping', 8, false]]
    .map(([name, count, tracked]) => ({ name, count, tracked }));
  const [promptsAllowed, brandsAllowed] = LIMITS[acct.tier];
  return [200, {
    account: acct, setup, readOnly: state === 'readonly', costCapped: state === 'capped',
    lastCheckAt: empty ? null : new Date(Date.parse(to + 'T06:12:00Z')).toISOString(),
    window: { from, to }, namesWindow: { from: new Date(Math.max(Date.parse(from), Date.parse(to) - 30 * DAY)).toISOString().slice(0, 10), to, clipped: Date.parse(to) - Date.parse(from) > 30 * DAY },
    brand: brand ? brand.id : null, engines: engineIds.map(e => ENGINES[e]),
    limits: { promptsUsed: setup ? brands.reduce((n, b) => n + b.prompts.length, 0) : 0, promptsAllowed, brandsUsed: setup ? brands.length : 0, brandsAllowed },
    brands: setup ? brands : [], daily, totals: [...totals.values()], multiRunFrom, otherNames,
    notes: empty || brandId !== 1 ? null : {
      month: '2026-10',
      readability: ['The services page lists bookkeeping and payroll in an image only, so assistants cannot read them.', 'The opening hours on the contact page differ from the business listing.'],
      recommendations: ['Add the service list to the services page as text.', 'Match the opening hours on every page and listing.', 'Add a short "About us" paragraph naming Anytown and the services offered.'],
      descriptions: [{ engine: 'anthropic', status: 'outdated', text: 'Says the firm is based on Mill Street; it moved to Station Road in 2025.' }],
    },
  }];
}

function prompts(state, q) {
  const acct = account(state);
  const engineIds = PLAN[acct.tier];
  if (q.has('prompt')) {
    const id = Number(q.get('prompt'));
    const p = BRANDS.flatMap(b => b.prompts.map(x => ({ ...x, brand: b.id }))).find(x => x.id === id);
    if (!p) return [404, { error: 'not_found' }];
    const day = q.get('day');
    return [200, { prompt: p, day, engines: engineIds.map(e => ENGINES[e]), answers: engineIds.map((e, i) => ({
      engine: e, status: i === 3 ? 'failed' : 'ok', error: null, model: i === 3 ? null : `${e}-model-example`, mode: 'search',
      named: p.kind === 'category' ? i !== 1 : null, recognised: p.kind === 'brand' ? i !== 2 : null,
      answer: i === 3 ? null : 'For a small café in Anytown, three bookkeepers are often suggested:\n\n1. Northside Books, who work with many hospitality clients.\n2. Sample Ledger Co., a local firm offering bookkeeping and payroll.\n3. Anytown Accounts, for VAT returns.\n\nCheck each firm’s reviews and ask about fixed monthly fees.',
      citations: i !== 3 ? [{ url: '', domain: 'sampleledger.example', title: 'Bookkeeping for cafés' }, { url: '', domain: 'directory.example', title: 'Accountants in Anytown' }] : [],
      // Phase 12F: Claude's answer has its cited sources recorded; the others were stored before (null: the sheet shows
      // the sources returned with them, labelled so).
      citedSources: i === 0 ? [{ url: '', domain: 'sampleledger.example', title: 'Bookkeeping for cafés' }] : null,
      otherNames: i === 3 ? [] : [{ name: 'Northside Books', tracked: true }, { name: 'Anytown Accounts', tracked: false }],
    })).map(a => ({ ...a, runs: a.status === 'failed'
      ? [{ run: 1, status: 'failed', error: 'gemini_500', answer: null, named: null, recognised: null, position: null, citations: [], otherNames: [] }]
      : [
        { run: 1, status: 'ok', error: null, answer: a.answer, named: a.named, recognised: a.recognised, position: a.named ? 2 : null, citations: a.citations, citedSources: a.citedSources, otherNames: a.otherNames },
        { run: 2, status: 'ok', error: null, answer: 'Two firms stand out in Anytown: Sample Ledger Co. and Tally & Co. Both offer fixed monthly fees for small cafés.', named: a.named === null ? null : true,
          recognised: a.recognised === null ? null : true, position: a.named === null ? null : 1, citations: [{ url: '', domain: 'reviews.example', title: 'Anytown bookkeepers reviewed' }], citedSources: [{ url: '', domain: 'reviews.example', title: 'Anytown bookkeepers reviewed' }], otherNames: [{ name: 'Tally & Co', tracked: true }] },
        { run: 3, status: 'ok', error: null, answer: 'Anytown Accounts and BrightBooks both work with hospitality businesses.', named: a.named === null ? null : false,
          recognised: a.recognised === null ? null : false, position: null, citations: [], citedSources: [], otherNames: [{ name: 'Anytown Accounts', tracked: false }, { name: 'BrightBooks', tracked: false }] },
      ] })) }];
  }
  const brandId = q.get('brand') ? Number(q.get('brand')) : 1;
  const brand = BRANDS.find(b => b.id === brandId);
  const from = q.get('from'); const to = q.get('to');
  const w = { from: new Date(Math.max(Date.parse(from), Date.parse(to) - 30 * DAY)).toISOString().slice(0, 10), to, clipped: Date.parse(to) - Date.parse(from) > 30 * DAY };
  const r = rng(brandId * 13);
  const latestDay = w.to;
  const rows = [];
  const list = state === 'empty' ? [] : [...brand.prompts.map(p => ({ ...p, active: true })), ...(brandId === 1 ? [{ id: 16, kind: 'category', text: 'Cheap bookkeeping apps for a florist', active: false }] : [])];
  for (const p of list) for (const e of engineIds) {
    // Web search checks only (Phase 12A-2): the days since the switch in the table's window.
    const checked = Math.min(SWITCH_DAYS, days(w.from, w.to).length);
    const failed = e === 'gemini' && p.id === 13 ? checked : 0;
    const ok = checked - failed;
    const positive = Math.floor(r() * (ok + 1));
    // Phase 12C: three answers a day on the latest MULTI_DAYS days, one before.
    const multi = Math.min(ok, MULTI_DAYS);
    const answers = ok + 2 * multi;
    const positiveAnswers = Math.min(answers, positive + Math.floor(r() * (2 * multi + 1)));
    const latestPositive = ok ? Math.floor(r() * 4) : 0;
    rows.push({ promptId: p.id, engine: e, checked: ok, positive, cited: Math.floor(r() * (ok + 1) * 0.6), failed, skipped: 0,
      latest: ok ? { day: latestDay, positive: latestPositive > 0, answers: 3, positiveAnswers: latestPositive, positionAvg: p.kind === 'category' && latestPositive ? 1 + (latestPositive % 3) : null } : null,
      answers, positiveAnswers, positionAvg: p.kind === 'category' && positiveAnswers ? Math.round((1.5 + r() * 2) * 10) / 10 : null });
  }
  return [200, { window: w, brand: brandId, engines: engineIds.map(e => ENGINES[e]), prompts: list, rows }];
}

// GET /api/dashboard/sources (Phase 12E), as worker/lib/sources.js answers it: the sites cited in answers that named
// others. Some answers in the window were stored before cited sources were recorded (excluded), so the cited-from line
// shows. `name` answers that name alone.
function sources(state, q) {
  const from = q.get('from'); const to = q.get('to');
  const w = { from: new Date(Math.max(Date.parse(from), Date.parse(to) - 30 * DAY)).toISOString().slice(0, 10), to, clipped: Date.parse(to) - Date.parse(from) > 30 * DAY };
  const brandId = q.get('brand') ? Number(q.get('brand')) : 1;
  const ex = (domain, path, title) => ({ title, url: `https://${domain}/${path}` });
  const site = (domain, answersCiting, alsoNamedYou, examples) => ({ domain, answersCiting, alsoNamedYou, examples });
  const names = state === 'empty' ? [] : [
    { name: 'Northside Books', tracked: true, answers: 14, alsoNamedYou: 2, domains: [
      site('listings.example', 6, 2, [ex('www.listings.example', 'anytown/bookkeepers', 'Bookkeepers in Anytown'), ex('m.listings.example', 'northside-books', 'Northside Books - reviews')]),
      site('bestof.example', 4, 0, [ex('bestof.example', 'top-10-bookkeepers-anytown', 'The 10 best bookkeepers in Anytown (2026)')]),
      site('trade-association.example', 2, 1, [ex('trade-association.example', 'members/northside', 'Member directory: Northside Books')]),
    ] },
    { name: 'Anytown Accounts', tracked: false, answers: 9, alsoNamedYou: 0, domains: [site('bestof.example', 5, 0, [ex('bestof.example', 'top-10-bookkeepers-anytown', 'The 10 best bookkeepers in Anytown (2026)')])] },
    { name: 'Tally & Co', tracked: true, answers: 6, alsoNamedYou: 1, domains: [] },
  ];
  const gaps = state === 'empty' ? [] : [
    site('bestof.example', 9, 0, [ex('bestof.example', 'top-10-bookkeepers-anytown', 'The 10 best bookkeepers in Anytown (2026)')]),
    site('listings.example', 5, 0, [ex('www.listings.example', 'anytown/bookkeepers', 'Bookkeepers in Anytown')]),
    site('local-news.example', 2, 0, [ex('local-news.example', '2026/10/small-business-awards', 'Small business awards: the shortlist')]),
  ].map(({ alsoNamedYou, ...g }) => g);
  const name = q.get('name');
  const chosen = name === null ? names : [names.find(n => n.name === name) || { name, tracked: false, answers: 3, alsoNamedYou: 0, domains: [site('listings.example', 1, 0, [])] }];
  return [200, { brand: brandId, window: w, engines: PLAN[account(state).tier].map(e => ENGINES[e]),
    answers: state === 'empty' ? 0 : 42, excluded: state === 'empty' ? 0 : 18, citedFrom: state === 'empty' ? null : new Date(Date.parse(to) - 6 * DAY).toISOString().slice(0, 10),
    ownSite: { domain: 'sampleledger.example', answersCiting: state === 'empty' ? 0 : 7 }, gapAnswers: state === 'empty' ? 0 : 17, gaps, names: chosen }];
}

// GET /api/dashboard/crawlers (Phase 12G), as worker/lib/crawlers.js answers it: the brand's latest weekly robots.txt
// result. Growth: a file that blocks GPTBot, ClaudeBot and CCBot, opts out of Google-Extended and keeps every crawler
// out of /cart (as a Cloudflare managed AI-block section above the site's own rules would). Starter: not checked yet.
// Pro: the file could not be read. Read-only (and empty, whose Sources section shows only its empty line): no robots.txt.
const CRAWLER_LIST = [
  ['GPTBot', 'OpenAI', 'Collects pages that may be used to train OpenAI’s models.'],
  ['OAI-SearchBot', 'OpenAI', 'Finds pages to show and link in ChatGPT’s search answers.'],
  ['ChatGPT-User', 'OpenAI', 'Fetches a page when a person using ChatGPT asks for it.'],
  ['ClaudeBot', 'Anthropic', 'Collects pages that may be used to train Anthropic’s Claude models.'],
  ['Claude-SearchBot', 'Anthropic', 'Finds pages to improve Claude’s search answers.'],
  ['Claude-User', 'Anthropic', 'Fetches a page when a person using Claude asks for it.'],
  ['PerplexityBot', 'Perplexity', 'Finds pages to show and link in Perplexity’s answers.'],
  ['Perplexity-User', 'Perplexity', 'Fetches a page when a person using Perplexity asks for it.'],
  ['Google-Extended', 'Google', 'Not a crawler: a robots.txt setting only, so it never appears in your server logs. It tells Google whether pages Googlebot has read may be used for its Gemini models.', true],
  ['Googlebot', 'Google', 'Google Search’s crawler. Google’s AI features in Search, such as AI Overviews, use the pages Googlebot reads.'],
  ['Bingbot', 'Microsoft', 'Bing’s search crawler. Microsoft Copilot draws on Bing’s results.'],
  ['Applebot-Extended', 'Apple', 'Not a crawler: a robots.txt setting only, so it never appears in your server logs. It tells Apple whether pages Applebot has read may be used to train its AI models.', true],
  ['CCBot', 'Common Crawl', 'Builds Common Crawl’s open archive of the web, which many AI models are trained on.'],
];
function crawlers(state, q) {
  const brandId = q.get('brand') ? Number(q.get('brand')) : 1;
  const base = { brand: brandId, domain: 'sampleledger.example', robotsUrl: 'https://sampleledger.example/robots.txt' };
  if (state === 'starter') return [200, { ...base, latest: null }];
  const checkedAt = new Date(Date.now() - 2 * DAY).toISOString();
  const blocked = ['GPTBot', 'ClaudeBot', 'CCBot', 'Google-Extended'];
  const bots = CRAWLER_LIST.map(([token, company, purpose, setting]) => {
    let access = 'partial';
    let from = 'any';
    if (state === 'empty' || state === 'readonly') { access = 'allowed'; from = 'none'; } else if (blocked.includes(token)) { access = 'blocked'; from = 'own'; }
    if (state === 'pro') { access = null; from = null; }
    return { token, company, purpose, setting: setting === true, access, from };
  });
  if (state === 'pro') return [200, { ...base, latest: { checkedAt, status: 'error', bots, error: 'http_503' } }];
  if (state === 'empty' || state === 'readonly') return [200, { ...base, latest: { checkedAt, status: 'no_robots', bots, reason: 'http_4xx' } }];
  return [200, { ...base, latest: { checkedAt, status: 'ok', bots } }];
}

function reports(state, q) {
  if (q.has('id')) return [200, { id: Number(q.get('id')), month: '2026-10', brand: { id: 1, name: 'Sample Ledger Co.' }, sentAt: '2026-11-02T09:00:00.000Z',
    text: 'Your monthly AI visibility summary\nSample Ledger Co., October 2026\n\nAt a glance\nClaude: named in 16 of 32 checks.\n…' }];
  if (NOT_SET_UP.includes(state) || state === 'empty') return [200, { reports: [] }];
  return [200, { reports: [
    { id: 3, month: '2026-10', brand: { id: 1, name: 'Sample Ledger Co.' }, sentAt: '2026-11-02T09:00:00.000Z' },
    { id: 2, month: '2026-09', brand: { id: 1, name: 'Sample Ledger Co.' }, sentAt: '2026-10-02T09:00:00.000Z' },
  ] }];
}

// The answer for one API request in a state: [status, body] or [status, body, delay in ms], or null to leave it
// unanswered (the loading state). `ctx` is the page's own memory (a setup saved), `method` and `body` the request's.
export function apiAnswer(state, pathname, q, ctx = {}, method = 'GET', body = null) {
  if (state === 'loading') return null;
  const ownerView = state === 'owner' || state === 'owner-setup';
  if (pathname === '/api/auth/me') {
    const a = account(state);
    return [200, { ...a, setup: !NOT_SET_UP.includes(state) || !!ctx.setupDone, ...(ownerView ? { ownerView: true } : {}) }];
  }
  if (pathname === '/api/auth/logout') return [200, { ok: true }];
  if (method === 'POST' && ownerView && pathname.startsWith('/api/dashboard/')) return [403, { error: 'owner_view_read_only' }];
  if (pathname === '/api/dashboard/setup') return method === 'POST' ? setupSave(state, ctx, body || {}) : setupRead(state, ctx);
  if (pathname === '/api/dashboard/suggest') return suggestAnswer(state, body);
  if (pathname === '/api/dashboard/help') {
    return state === 'editlimit'
      ? [429, { ok: false, error: 'help_limit', message: 'You have sent 3 help requests today, the most allowed in one day. Please email contact@legibletechnologies.com instead.' }]
      : [200, { ok: true }, 300];
  }
  if (pathname === '/api/dashboard/overview') return state === 'error' ? [500, { error: 'server_error' }] : overview(state, q, ctx);
  if (pathname === '/api/dashboard/prompts') return prompts(state, q);
  if (pathname === '/api/dashboard/reports') return reports(state, q);
  if (pathname === '/api/dashboard/sources') return sources(state, q);
  if (pathname === '/api/dashboard/crawlers') return crawlers(state, q);
  return [404, { error: 'not_found' }];
}

// A page on the dashboard in `state`, showing `section`, at `width` x `height`. `query` adds to the address.
// `toolStyles` ({ name: css }) are served at /__tool/<name>, so a tool can add a stylesheet to the page with a
// same-origin <link> (addToolStyle) instead of an inline style the page's CSP would rightly refuse.
export async function openApp(browser, { state = 'growth', section = 'overview', width = 1440, height = 900, query = '', reducedMotion = true, toolStyles = {} } = {}) {
  const qs = new URLSearchParams(query);
  if (section !== 'overview') qs.set('section', section);
  const s = qs.toString();
  const page = await servePage(browser, { path: `/dashboard${s ? '?' + s : ''}`, width, height, reducedMotion, toolStyles,
    answer: (pathname, q, ctx, method, body) => apiAnswer(state, pathname, q, ctx, method, body) });
  await settle(page, state);
  return page;
}

// A page of this repository served with the real CSP, its /api/* requests answered by `answer(pathname, query, ctx,
// method, body)` ([status, body] or [status, body, delay], or null to leave the request pending).
async function servePage(browser, { path: start, width, height, reducedMotion = true, toolStyles = {}, answer }) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: width < 500, hasTouch: width < 500 });
  if (reducedMotion) await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  page.errors = [];
  page.on('pageerror', e => page.errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) page.errors.push(m.text()); });
  await page.setRequestInterception(true);
  const ctx = {};
  page.fixture = ctx;
  page.on('request', req => {
    const url = new URL(req.url());
    // the owner sign-in's Turnstile script (no network here): an empty script, so the page loads as it would
    if (url.origin === 'https://challenges.cloudflare.com') return req.respond({ status: 200, contentType: 'text/javascript', body: '' });
    if (url.origin !== ORIGIN) return req.abort();
    if (url.pathname.startsWith('/api/')) {
      let body = null;
      try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
      const a = answer(url.pathname, url.searchParams, ctx, req.method(), body);
      if (!a) return; // left pending: the loading state
      const send = () => req.respond({ status: a[0], contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(a[1]) }).catch(() => {});
      return a[2] ? void setTimeout(send, a[2]) : send();
    }
    if (url.pathname.startsWith('/__tool/')) {
      const css = toolStyles[url.pathname.slice('/__tool/'.length)];
      return css === undefined ? req.respond({ status: 404, body: '' }) : req.respond({ status: 200, contentType: 'text/css', headers: { 'Content-Security-Policy': CSP }, body: css });
    }
    let file = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    if (!path.extname(file)) file += '.html';
    const full = path.join(ROOT, file);
    if (!full.startsWith(ROOT + path.sep) || !fs.existsSync(full)) return req.respond({ status: 404, contentType: 'text/plain', body: 'not found' });
    req.respond({ status: 200, contentType: TYPES[path.extname(full)] || 'application/octet-stream', headers: { 'Content-Security-Policy': CSP }, body: fs.readFileSync(full) });
  });
  await page.goto(`${ORIGIN}${start}`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  return page;
}

// Wait until the page has drawn its data (or its error, or the skeletons for loading).
export async function settle(page, state) {
  if (state === 'loading') { await new Promise(r => setTimeout(r, 400)); return; }
  await page.waitForFunction(() => {
    const err = document.querySelector('[data-app-error]');
    if (err && !err.hidden) return true;
    const wizard = document.querySelector('[data-wizard]:not([hidden])');
    if (wizard) return !/Loading/.test(wizard.textContent);
    const view = document.querySelector('.view:not([hidden])');
    if (!view) return false;
    const editor = view.querySelector('[data-editor]:not([hidden])');
    if (editor && editor.classList.contains('is-loading')) return false;
    return !view.querySelector('.is-loading') && ![...view.querySelectorAll('[role="status"]')].some(e => /Loading/.test(e.textContent));
  }, { timeout: 10000 }).catch(() => {});
  await new Promise(r => setTimeout(r, 250));
}

// Adds /__tool/<name> (one of openApp's toolStyles) to the page and waits for it; returns a function that removes it.
export async function addToolStyle(page, name) {
  const handle = await page.evaluateHandle(href => new Promise(resolve => {
    const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; l.onload = () => resolve(l); l.onerror = () => resolve(l);
    document.head.append(l);
  }), '/__tool/' + name);
  return () => handle.evaluate(l => l.remove());
}

// ---------------------------------------------------------------------------------------------------------------
// The owner area (Phase 11C): /owner with /api/owner/* answered from fixtures, as worker/lib/owner.js answers.
// OWNER_STATES: signin (signed out: the sign-in form), signing (opened from an emailed link: the verify request never
// answers, so "Signing you in…" stays), signed (the owner signed in, six accounts, two open help requests, four
// reports), empty (signed in, nothing yet), loading (signed in; every other request never answers), error (signed
// in; the accounts, help requests, reports and the day's figures fail), viewas (as signed, and "View as customer"
// answers that this browser's own customer sign-in was replaced, so the page stays and says so).
export const OWNER_STATES = ['signin', 'signing', 'signed', 'empty', 'loading', 'error', 'viewas'];
const OWNER = { email: 'owner@legible.example' };
const NOW = Date.now();
const isoAgo = (days, hour = 6, min = 0) => { const d = new Date(NOW - days * DAY); d.setUTCHours(hour, min, 0, 0); return d.toISOString(); };
const MONTH = new Date(NOW).toISOString().slice(0, 7);
const prevMonth = (n) => { const d = new Date(Date.UTC(new Date(NOW).getUTCFullYear(), new Date(NOW).getUTCMonth() - n, 1)); return d.toISOString().slice(0, 7); };
const OWNER_ACCOUNTS = [
  { id: 6, email: 'hello@northfield-dental.example', customerId: 'cus_example6', tier: 'starter', status: 'active', setup: false, setupAt: null, setupBy: null, brands: 0, promptsUsed: 0, promptsAllowed: 50, lastCheckAt: null, spendUsd: 0.0003, latestReport: null, helpOpen: 1 },
  { id: 5, email: 'team@harbourview-lettings.example', customerId: 'cus_example5', tier: 'pro', status: 'active', setup: true, setupAt: isoAgo(12, 10, 4), setupBy: 'customer', brands: 3, promptsUsed: 212, promptsAllowed: 300, lastCheckAt: isoAgo(0, 6, 41), spendUsd: 96.4, latestReport: { month: prevMonth(1), status: 'draft' }, helpOpen: 1 },
  { id: 4, email: 'office@millbrook-solicitors.example', customerId: 'cus_example4', tier: 'growth', status: 'past_due', setup: true, setupAt: isoAgo(40, 9, 30), setupBy: 'owner', brands: 1, promptsUsed: 64, promptsAllowed: 125, lastCheckAt: isoAgo(0, 6, 22), spendUsd: 31.75, latestReport: { month: prevMonth(1), status: 'failed' }, helpOpen: 0 },
  { id: 3, email: 'jordan.lee@sampleledger.example', customerId: 'cus_example3', tier: 'growth', status: 'active', setup: true, setupAt: isoAgo(30, 10, 0), setupBy: 'customer', brands: 2, promptsUsed: 6, promptsAllowed: 125, lastCheckAt: isoAgo(0, 6, 12), spendUsd: 12.3, latestReport: { month: prevMonth(1), status: 'draft' }, helpOpen: 0 },
  { id: 2, email: 'marketing@brightside-cafe.example', customerId: 'cus_example2', tier: 'starter', status: 'canceled', setup: true, setupAt: isoAgo(90, 14, 0), setupBy: 'token', brands: 1, promptsUsed: 18, promptsAllowed: 50, lastCheckAt: isoAgo(21, 6, 8), spendUsd: 0, latestReport: { month: prevMonth(1), status: 'sent' }, helpOpen: 0 },
  { id: 1, email: 'ops@averyveryverylongbusinessname-and-partners.example', customerId: null, tier: 'enterprise', status: 'active', setup: true, setupAt: isoAgo(120, 8, 0), setupBy: 'token', brands: 2, promptsUsed: 6, promptsAllowed: 6, lastCheckAt: isoAgo(0, 6, 3), spendUsd: 148.02, latestReport: { month: prevMonth(1), status: 'sent' }, helpOpen: 0 },
];
const OWNER_HELP = [
  { id: 12, accountId: 6, email: 'hello@northfield-dental.example', topic: 'setup', message: 'We are not sure which questions to pick for a dental practice. Could someone take a look before our checks start?', createdAt: isoAgo(0, 9, 12) },
  { id: 11, accountId: 5, email: 'team@harbourview-lettings.example', topic: 'website', message: 'Our lettings brand moved to harbourviewhomes.example last week.\nPlease change the website and keep our history if you can.', createdAt: isoAgo(1, 16, 45) },
];
const OWNER_REPORTS = [
  { id: 31, month: prevMonth(1), status: 'draft', error: null, brand: { id: 51, name: 'Harbourview Lettings' }, account: { id: 5, email: 'team@harbourview-lettings.example' }, createdAt: isoAgo(20, 7, 0), sentAt: null },
  { id: 30, month: prevMonth(1), status: 'draft', error: null, brand: { id: 1, name: 'Sample Ledger Co.' }, account: { id: 3, email: 'jordan.lee@sampleledger.example' }, createdAt: isoAgo(20, 7, 0), sentAt: null },
  { id: 29, month: prevMonth(1), status: 'failed', error: 'no_data', brand: { id: 41, name: 'Millbrook Solicitors' }, account: { id: 4, email: 'office@millbrook-solicitors.example' }, createdAt: isoAgo(20, 7, 0), sentAt: null },
  { id: 28, month: prevMonth(1), status: 'sent', error: null, brand: { id: 21, name: 'Brightside Café' }, account: { id: 2, email: 'marketing@brightside-cafe.example' }, createdAt: isoAgo(20, 7, 0), sentAt: isoAgo(19, 9, 30) },
  { id: 22, month: prevMonth(2), status: 'sent', error: null, brand: { id: 1, name: 'Sample Ledger Co.' }, account: { id: 3, email: 'jordan.lee@sampleledger.example' }, createdAt: isoAgo(50, 7, 0), sentAt: isoAgo(49, 10, 5) },
];
const REPORT_TEXT = brand => `Your monthly AI visibility summary
${brand}, ${prevMonth(1)}

At a glance
With live web search: named in 14 of 32 checks.
From built-in knowledge: named in 9 of 64 checks.
Your site cited as a source in 6 of 32 search answers.

By AI assistant
Claude: with live web search, named in 5 of 8; from built-in knowledge, named in 3 of 16.
ChatGPT (via API): with live web search, named in 3 of 8; from built-in knowledge, named in 2 of 16.

Site readability findings
- The services page lists bookkeeping and payroll in an image only, so assistants cannot read them.

Prioritised recommendations
1. Add the service list to the services page as text.
2. Match the opening hours on every page and listing.

See every result in your dashboard: https://legible.example/dashboard`;

function ownerAccount(id) {
  const a = OWNER_ACCOUNTS.find(x => x.id === id);
  if (!a) return [404, { ok: false, error: 'account_not_found' }];
  const [prompts, brandsAllowed] = LIMITS[a.tier];
  const brands = a.id === 6 ? [] : BRANDS.slice(0, a.tier === 'starter' ? 1 : 2).map(b => ({
    id: b.id, name: b.name, domain: b.domain, aliases: b.id === 1 ? ['Sample Ledger'] : [], category: b.id === 1 ? 'bookkeeper' : 'payroll bureau', location: 'Anytown',
    prompts: b.prompts.map(p => ({ ...p })), competitors: b.competitors.map((name, i) => ({ id: b.id * 10 + i, name, aliases: i === 0 ? ['Northside'] : [] })),
  }));
  const engines = PLAN[a.tier];
  const rows = [];
  for (const e of engines) {
    rows.push({ engine: e, mode: 'search', status: 'ok', n: e === 'gemini' ? 33 : 35 });
    if (e === 'gemini') rows.push({ engine: e, mode: 'search', status: 'failed', n: 2 });
    if (a.status === 'past_due' && e === 'openai') rows.push({ engine: e, mode: 'search', status: 'skipped', n: 5 });
  }
  const help = a.id === 5
    ? [{ ...OWNER_HELP[1], resolvedAt: null, resolvedBy: null }, { id: 7, topic: 'questions', message: 'Can we add questions about short lets?', createdAt: isoAgo(20, 11, 0), resolvedAt: isoAgo(19, 15, 0), resolvedBy: 1 }]
    : a.id === 6 ? [{ ...OWNER_HELP[0], resolvedAt: null, resolvedBy: null }] : [];
  return [200, {
    ok: true,
    account: { id: a.id, email: a.email, tier: a.tier, status: a.status, customerId: a.customerId, limits: { prompts, brands: brandsAllowed, competitors: 10 }, limitsOverride: a.tier === 'enterprise' ? { prompts: 6, brands: 2 } : null,
      engines, promptsUsed: brands.reduce((n, b) => n + b.prompts.length, 0), setupAt: a.setupAt ? Date.parse(a.setupAt) : null, inactiveSince: a.status === 'canceled' ? Date.parse(isoAgo(21)) : null,
      spendUsd: a.spendUsd, lastCheckAt: a.lastCheckAt, setupBy: a.setupBy },
    brands,
    checks: { from: isoAgo(6).slice(0, 10), to: isoAgo(0).slice(0, 10), rows, earlierPlain: a.id === 5 ? 40 : 0 },
    reports: OWNER_REPORTS.filter(r => r.account.id === a.id).map(({ account, ...r }) => r),
    help,
    engineLabels: Object.values(ENGINES).map(e => ({ id: e.id, label: e.label })),
  }];
}

function ownerToday(q) {
  const day = q.get('day') || isoAgo(0).slice(0, 10);
  return [200, { ok: true, day, subject: `Legible daily checks: ${day}`, checks: 412, lines: [
    `Daily checks for ${day} (UTC)`,
    'Checks: 412 (ok 404, failed 6, skipped 2), all with live web search; citations: 1,822; checks citing the brand\'s own site: 96',
    'Stored versus planned at the current setup: 412 of 420 (8 missing)',
    'Claude: 103 ok, 1 failed, 0 skipped, spend $0.84',
    'ChatGPT (via API): 102 ok, 2 failed, 1 skipped, spend $1.12',
    'Perplexity: 100 ok, 0 failed, 1 skipped, spend $2.05',
    'Gemini: 99 ok, 3 failed, 0 skipped, spend $0.61',
    'Dead letter (ran out of deliveries): 0',
    'Skipped by a cost cap: 0',
    'Skipped, engine not configured: 0',
    'Skipped, engine cannot search (no_search): 0',
    'Spend: $4.62 (estimated from token counts; DAILY_SPEND_CAP_USD is $40.00)',
    'Other names found by AI: 380 checks; by the rule: 24 checks. Name-cleaning spend: $0.09 (part of the spend above)',
    'Rows in checks: 18,204',
    'Database size: 41.2 MB (D1 Free allows 500 MB per database)',
    'Estimated queue operations: 1,281 (3 x 427 messages: 412 checks, 9 fan-out pages, 6 retries). This is an estimate; the exact figure is in the Cloudflare dashboard under Queues.',
  ] }];
}

// The answer for one owner API request in `state` (as apiAnswer for the dashboard). `ctx` remembers resolved help
// requests and sent reports, so the lists catch up as they would.
export function ownerAnswer(state, pathname, q, ctx = {}, method = 'GET', body = null) {
  ctx.resolved = ctx.resolved || new Set();
  ctx.sent = ctx.sent || new Set();
  if (pathname === '/api/owner/me') return state === 'signin' ? [401, { ok: false, error: 'unauthorized' }] : state === 'signing' ? [401, { ok: false, error: 'unauthorized' }] : [200, OWNER];
  if (pathname === '/api/owner/auth/verify') return null; // "Signing you in…" stays
  if (pathname === '/api/owner/auth/request') return [200, { ok: true }, 300];
  if (pathname === '/api/owner/auth/logout') return [200, { ok: true }];
  if (state === 'loading') return null;
  const failing = state === 'error' && ['/api/owner/accounts', '/api/owner/help', '/api/owner/reports', '/api/owner/today'].includes(pathname);
  if (failing) return [500, { ok: false, error: 'server_error' }];
  const empty = state === 'empty';
  if (pathname === '/api/owner/accounts') {
    const accounts = empty ? [] : OWNER_ACCOUNTS.map(a => ({ ...a, helpOpen: OWNER_HELP.filter(h => h.accountId === a.id && !ctx.resolved.has(h.id)).length }));
    return [200, { ok: true, month: MONTH, accounts, truncated: false }];
  }
  if (pathname === '/api/owner/help') return [200, { ok: true, requests: empty ? [] : OWNER_HELP.filter(h => !ctx.resolved.has(h.id)), truncated: false }];
  if (pathname === '/api/owner/help/resolve') {
    if (ctx.resolved.has(body && body.id)) return [404, { ok: false, error: 'help_not_found' }];
    ctx.resolved.add(body && body.id);
    return [200, { ok: true, id: body && body.id }, 250];
  }
  if (pathname === '/api/owner/account') return ownerAccount(Number(q.get('id')));
  if (pathname === '/api/owner/view-as') return state === 'viewas' ? [200, { ok: true, accountId: body.accountId, expiresInSeconds: 3600, replacedOwnCustomerSession: true }, 300] : [200, { ok: true, accountId: body.accountId, expiresInSeconds: 3600 }, 300];
  if (pathname === '/api/owner/notes') {
    if (method === 'POST') return [200, { ok: true, month: body.month }, 300];
    const has = q.get('brandId') === '1' && q.get('month') === MONTH;
    return [200, { ok: true, brand: { id: Number(q.get('brandId')), name: 'Sample Ledger Co.', accountId: 3 }, month: q.get('month'),
      readability: has ? ['The services page lists bookkeeping and payroll in an image only, so assistants cannot read them.'] : [],
      recommendations: has ? ['Add the service list to the services page as text.', 'Match the opening hours on every page and listing.'] : [],
      descriptions: has ? [{ engine: 'anthropic', status: 'outdated', text: 'Says the firm is based on Mill Street; it moved to Station Road in 2025.' }] : [] }];
  }
  if (pathname === '/api/owner/account/setup') return [200, { ok: true, account: { promptsUsed: 6 }, brands: [] }, 300];
  if (pathname === '/api/owner/brand/domain' || pathname === '/api/owner/brand/name') return [200, { ok: true, brand: { id: body.brandId, accountId: 3, name: body.name || 'Sample Ledger Co.', domain: body.domain || 'sampleledger.example' } }, 300];
  if (pathname === '/api/owner/reports') {
    const m = q.get('month');
    const list = empty ? [] : OWNER_REPORTS.filter(r => !m || r.month === m).map(r => (ctx.sent.has(r.id) ? { ...r, status: 'sent', sentAt: new Date(NOW).toISOString() } : r));
    return [200, { ok: true, month: m || null, reports: list }];
  }
  if (pathname === '/api/owner/report') {
    const r = OWNER_REPORTS.find(x => x.id === Number(q.get('id')));
    if (!r) return [404, { ok: false, error: 'report_not_found' }];
    if (r.status === 'failed') return [409, { ok: false, error: 'report_failed', id: r.id, reason: r.error }];
    const sent = r.status === 'sent' || ctx.sent.has(r.id);
    return [200, { ok: true, id: r.id, month: r.month, status: sent ? 'sent' : r.status, brand: r.brand, to: r.account.email, sentAt: sent ? (r.sentAt || new Date(NOW).toISOString()) : null,
      subject: `Your AI visibility summary for ${r.brand.name}, ${r.month}`, text: REPORT_TEXT(r.brand.name), html: '<p>(not shown)</p>' }, 200];
  }
  if (pathname === '/api/owner/report/send') {
    const r = OWNER_REPORTS.find(x => x.id === body.id);
    ctx.sent.add(body.id);
    return [200, { ok: true, id: r.id, month: r.month, brand: r.brand, to: r.account.email, subject: 'Your AI visibility summary', sentAt: new Date(NOW).toISOString() }, 400];
  }
  if (pathname === '/api/owner/today') return ownerToday(q);
  return [404, { ok: false, error: 'not_found' }];
}

// The owner area in `state` at `width` x `height`, settled: the sign-in form, "Signing you in…", or the Accounts
// section drawn. `toolStyles` as openApp's.
export async function openOwner(browser, { state = 'signed', width = 1440, height = 900, reducedMotion = true, toolStyles = {} } = {}) {
  const page = await servePage(browser, { path: state === 'signing' ? '/owner#t=example-token-not-real' : '/owner', width, height, reducedMotion, toolStyles,
    answer: (pathname, q, ctx, method, body) => ownerAnswer(state, pathname, q, ctx, method, body) });
  await settleOwner(page, state);
  return page;
}

// Wait until the owner page has drawn what it is waiting for: no "Loading…" left in the shown section (or the
// sign-in form, or "Signing you in…").
export async function settleOwner(page, state) {
  if (state === 'loading' || state === 'signing') { await new Promise(r => setTimeout(r, 400)); return; }
  await page.waitForFunction(() => {
    const signin = document.querySelector('[data-owner-signin]');
    if (signin && !signin.hidden) return true;
    const area = document.querySelector('[data-owner-area]');
    if (!area || area.hidden) return false;
    const view = document.querySelector('[data-owner-view]:not([hidden])');
    const dialog = document.querySelector('dialog[open]');
    const scope = [view, dialog].filter(Boolean);
    return scope.length > 0 && !scope.some(s => [...s.querySelectorAll('[role="status"]')].some(e => /Loading|Opening|Marking|Sending|Changing|Renaming|Saving/.test(e.textContent)));
  }, { timeout: 10000 }).catch(() => {});
  await new Promise(r => setTimeout(r, 250));
}
