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
const isSearch = (day, tier) => (tier === 'pro' ? [1, 3, 5] : [1, 5]).includes(new Date(day + 'T00:00:00Z').getUTCDay());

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
  const totals = new Map(engineIds.map(e => [e, { engine: e, categoryChecks: 0, named: 0, brandChecks: 0, recognised: 0, failed: 0, skipped: 0,
    searchCategoryChecks: 0, searchNamed: 0, searchBrandChecks: 0, searchRecognised: 0, cited: 0, searchFailed: 0, searchSkipped: 0 }]));
  if (!empty && brand) {
    const r = rng(brandId * 97);
    const cats = brand.prompts.filter(p => p.kind === 'category').length;
    const bran = brand.prompts.length - cats;
    for (const day of days(from, to)) {
      engineIds.forEach((e, i) => {
        const search = isSearch(day, acct.tier);
        const failed = r() < 0.04 ? 1 : 0;
        const skipped = state === 'capped' && r() < 0.15 ? 1 : 0;
        const categoryChecks = Math.max(0, cats - failed - skipped);
        const named = Math.min(categoryChecks, Math.floor(r() * (categoryChecks + 1) * (search ? 0.9 : 0.6) + (i === 0 ? 1 : 0)));
        const brandChecks = bran;
        const recognised = r() < 0.8 ? brandChecks : 0;
        const row = { day, engine: e, categoryChecks, named, brandChecks, recognised, failed, skipped,
          searchCategoryChecks: search ? categoryChecks : 0, searchNamed: search ? named : 0, searchBrandChecks: search ? brandChecks : 0,
          searchRecognised: search ? recognised : 0, cited: search ? Math.floor(r() * (categoryChecks + brandChecks + 1) * 0.5) : 0,
          searchFailed: search ? failed : 0, searchSkipped: search ? skipped : 0 };
        daily.push(row);
        const t = totals.get(e);
        for (const k of Object.keys(t)) if (k !== 'engine') t[k] += row[k];
      });
    }
  }
  const otherNames = empty ? { search: [], plain: [] } : {
    search: [['Northside Books', 20, true], ['Anytown Accounts', 18, false], ['Tally & Co', 16, true], ['BrightBooks', 14, false], ['Ledgerly', 12, false], ['County Tax Partners', 10, false], ['Penny Lane Bookkeeping', 8, false]]
      .map(([name, count, tracked]) => ({ name, count, tracked })),
    plain: [['Northside Books', 20, true], ['Anytown Accounts', 18, false], ['Tally & Co', 16, true], ['BrightBooks', 14, false]]
      .map(([name, count, tracked]) => ({ name, count, tracked })),
  };
  const [promptsAllowed, brandsAllowed] = LIMITS[acct.tier];
  return [200, {
    account: acct, setup, readOnly: state === 'readonly', costCapped: state === 'capped',
    lastCheckAt: empty ? null : new Date(Date.parse(to + 'T06:12:00Z')).toISOString(),
    window: { from, to }, namesWindow: { from: new Date(Math.max(Date.parse(from), Date.parse(to) - 30 * DAY)).toISOString().slice(0, 10), to, clipped: Date.parse(to) - Date.parse(from) > 30 * DAY },
    brand: brand ? brand.id : null, engines: engineIds.map(e => ENGINES[e]), searchDays: acct.tier === 'pro' ? [1, 3, 5] : [1, 5],
    limits: { promptsUsed: setup ? brands.reduce((n, b) => n + b.prompts.length, 0) : 0, promptsAllowed, brandsUsed: setup ? brands.length : 0, brandsAllowed },
    brands: setup ? brands : [], daily, totals: [...totals.values()], otherNames,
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
    const search = isSearch(day, acct.tier);
    return [200, { prompt: p, day, engines: engineIds.map(e => ENGINES[e]), answers: engineIds.map((e, i) => ({
      engine: e, status: i === 3 ? 'failed' : 'ok', error: null, model: i === 3 ? null : `${e}-model-example`, mode: search ? 'search' : 'plain',
      named: p.kind === 'category' ? i !== 1 : null, recognised: p.kind === 'brand' ? i !== 2 : null,
      answer: i === 3 ? null : 'For a small café in Anytown, three bookkeepers are often suggested:\n\n1. Northside Books, who work with many hospitality clients.\n2. Sample Ledger Co., a local firm offering bookkeeping and payroll.\n3. Anytown Accounts, for VAT returns.\n\nCheck each firm’s reviews and ask about fixed monthly fees.',
      citations: search && i !== 3 ? [{ url: '', domain: 'sampleledger.example', title: 'Bookkeeping for cafés' }, { url: '', domain: 'directory.example', title: 'Accountants in Anytown' }] : [],
      otherNames: i === 3 ? [] : [{ name: 'Northside Books', tracked: true }, { name: 'Anytown Accounts', tracked: false }],
    })) }];
  }
  const brandId = q.get('brand') ? Number(q.get('brand')) : 1;
  const brand = BRANDS.find(b => b.id === brandId);
  const from = q.get('from'); const to = q.get('to');
  const w = { from: new Date(Math.max(Date.parse(from), Date.parse(to) - 30 * DAY)).toISOString().slice(0, 10), to, clipped: Date.parse(to) - Date.parse(from) > 30 * DAY };
  const r = rng(brandId * 13);
  const latestDay = (search) => { const ds = days(w.from, w.to).filter(d => isSearch(d, acct.tier) === search); return ds[ds.length - 1] || null; };
  const rows = [];
  const list = state === 'empty' ? [] : [...brand.prompts.map(p => ({ ...p, active: true })), ...(brandId === 1 ? [{ id: 16, kind: 'category', text: 'Cheap bookkeeping apps for a florist', active: false }] : [])];
  for (const p of list) for (const e of engineIds) {
    const part = search => {
      const checked = search ? 8 : 22;
      const failed = e === 'gemini' && p.id === 13 ? checked : 0;
      const ok = checked - failed;
      const positive = Math.floor(r() * (ok + 1));
      const d = latestDay(search);
      return { checked: ok, positive, failed, skipped: 0, ...(search ? { cited: Math.floor(r() * (ok + 1) * 0.6) } : {}), latest: ok && d ? { day: d, positive: r() < 0.6 } : null };
    };
    const s = part(true); const pl = part(false);
    rows.push({ promptId: p.id, engine: e, checked: s.checked + pl.checked, positive: s.positive + pl.positive, failed: s.failed + pl.failed, skipped: 0,
      latest: s.latest, search: s, plain: pl });
  }
  return [200, { window: w, brand: brandId, engines: engineIds.map(e => ENGINES[e]), prompts: list, rows }];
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
  return [404, { error: 'not_found' }];
}

// A page on the dashboard in `state`, showing `section`, at `width` x `height`. `query` adds to the address.
// `toolStyles` ({ name: css }) are served at /__tool/<name>, so a tool can add a stylesheet to the page with a
// same-origin <link> (addToolStyle) instead of an inline style the page's CSP would rightly refuse.
export async function openApp(browser, { state = 'growth', section = 'overview', width = 1440, height = 900, query = '', reducedMotion = true, toolStyles = {} } = {}) {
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
    if (url.origin !== ORIGIN) return req.abort();
    if (url.pathname.startsWith('/api/')) {
      let body = null;
      try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
      const a = apiAnswer(state, url.pathname, url.searchParams, ctx, req.method(), body);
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
  const qs = new URLSearchParams(query);
  if (section !== 'overview') qs.set('section', section);
  const s = qs.toString();
  await page.goto(`${ORIGIN}/dashboard${s ? '?' + s : ''}`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await settle(page, state);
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
