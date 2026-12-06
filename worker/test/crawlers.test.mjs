// AI crawler access, v1 (worker/lib/crawlers.js, Phase 12G): the RFC 9309 reading of robots.txt per AI crawler token,
// the polite fetch (robots.txt only, through fetchpage.js), the weekly queue message, the Sunday enqueue and the
// dashboard read. Fictional robots files and domains only; fake fetch, no network; in-memory SQLite with the real
// migrations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './_d1.mjs';
import { MAX_PAGE_BYTES } from '../lib/fetchpage.js';
import { countD1, fakeQueue, fakeMessage } from './_queue.mjs';
import { handleQueue } from '../lib/pipeline.js';
import worker, { runScheduled } from '../index.js';
import { createLoginToken, handleAuthVerify } from '../lib/auth.js';
import { CRON_CLEANUP, CRON_DAILY } from '../lib/pipeline.js';
import {
  CRAWLERS, TOKENS, ROBOTS_USER_AGENT, DUPLICATE_MS, parseRobots, rulesFor, isAllowed, accessFor, evaluateRobots, INNER_PROBE,
  checkRobots, handleCrawlerMessage, enqueueCrawlers, MAX_LINES, MAX_GROUPS, MAX_RULES,
} from '../lib/crawlers.js';

const NOW = Date.UTC(2026, 11, 6, 3, 0, 0); // a Sunday
const DAY = 24 * 60 * 60 * 1000;
const byToken = bots => Object.fromEntries(bots.map(b => [b.token, `${b.access}/${b.from}`]));

// A site's own rules followed by a Cloudflare managed AI-block section, as Cloudflare prepends it (fictional copy).
const CLOUDFLARE = `# BEGIN Cloudflare Managed content

# As a condition of accessing this website, you agree to abide by the following content signals:
User-Agent: *
Content-Signal: search=yes,ai-train=no
Allow: /

User-agent: Amazonbot
Disallow: /

User-agent: Applebot-Extended
Disallow: /

User-agent: Bytespider
Disallow: /

User-agent: CCBot
Disallow: /

User-agent: ClaudeBot
Disallow: /

User-agent: Google-Extended
Disallow: /

User-agent: GPTBot
Disallow: /

User-agent: meta-externalagent
Disallow: /

# END Cloudflare Managed Content

User-agent: *
Disallow: /cart
Sitemap: https://shop.example.com/sitemap.xml
`;

test('tokens: the thirteen the plan lists, each with a company and a purpose; the two settings say they never appear in logs', () => {
  assert.deepEqual(TOKENS, ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot',
    'Perplexity-User', 'Google-Extended', 'Googlebot', 'Bingbot', 'Applebot-Extended', 'CCBot']);
  for (const c of CRAWLERS) {
    assert.ok(c.company && c.purpose, c.token);
    assert.ok(!/visit(?:s|ed)\b/i.test(c.purpose), `${c.token}: no visit claim`);
  }
  const settings = CRAWLERS.filter(c => c.setting).map(c => c.token);
  assert.deepEqual(settings, ['Google-Extended', 'Applebot-Extended']);
  for (const c of CRAWLERS.filter(x => x.setting)) {
    assert.match(c.purpose, /^Not a crawler: a robots\.txt setting only, so it never appears in your server logs\./);
  }
  assert.match(CRAWLERS.find(c => c.token === 'Googlebot').purpose, /AI Overviews/);
});

test('parser: groups, comments, case, rules before any user-agent, other keys, empty rules', () => {
  const groups = parseRobots(`Disallow: /before-any-group
# a comment
USER-AGENT: GPTBot   # inline comment
user-agent: ClaudeBot/1.0
crawl-delay: 10
DISALLOW: /private
allow: /private/open
disallow:
User-agent: *
Disallow: /tmp\r\nUser-agent: Bingbot\r\n\r\nAllow: /`);
  assert.deepEqual(groups, [
    { agents: ['gptbot', 'claudebot'], rules: [{ allow: false, path: '/private' }, { allow: true, path: '/private/open' }] },
    { agents: ['*'], rules: [{ allow: false, path: '/tmp' }] },
    { agents: ['bingbot'], rules: [{ allow: true, path: '/' }] },
  ]);
  assert.equal(rulesFor(groups, 'GPTBot').from, 'own');
  assert.equal(rulesFor(groups, 'CCBot').from, 'any');
  assert.deepEqual(rulesFor(parseRobots('User-agent: GPTBot\nDisallow: /'), 'CCBot'), { from: 'none', rules: [] });
  assert.deepEqual(parseRobots(''), []);
});

test('matching: longest match wins, Allow wins a tie, * and $ patterns, no match is allowed', () => {
  const rules = [{ allow: false, path: '/' }, { allow: true, path: '/blog' }, { allow: false, path: '/blog/drafts' }];
  assert.equal(isAllowed(rules, '/'), false);
  assert.equal(isAllowed(rules, '/blog/post'), true);
  assert.equal(isAllowed(rules, '/blog/drafts/1'), false);
  assert.equal(isAllowed([{ allow: false, path: '/a' }, { allow: true, path: '/a' }], '/a'), true, 'a tie goes to Allow');
  assert.equal(isAllowed([{ allow: false, path: '/*.pdf$' }], '/files/x.pdf'), false);
  assert.equal(isAllowed([{ allow: false, path: '/*.pdf$' }], '/files/x.pdf?v=1'), true);
  assert.equal(isAllowed([{ allow: false, path: '/$' }], '/'), false);
  assert.equal(isAllowed([{ allow: false, path: '/$' }], '/about'), true);
  assert.equal(isAllowed([{ allow: false, path: '/a.b(c)' }], '/a.b(c)/d'), false, 'regex characters are literal');
  assert.equal(isAllowed([{ allow: false, path: '/a.b' }], '/axb'), true);
  assert.equal(isAllowed([], '/anything'), true);
});

test('access: blocked, partial and allowed, from its own group, the * group or no rule', () => {
  const g = parseRobots(`User-agent: GPTBot
Disallow: /

User-agent: PerplexityBot
Disallow: /members

User-agent: Bingbot
Disallow: /x
Allow: /x

User-agent: Googlebot
Disallow: /
Allow: /$
`);
  assert.deepEqual(accessFor(g, 'GPTBot'), { access: 'blocked', from: 'own' });
  assert.deepEqual(accessFor(g, 'gptbot'), { access: 'blocked', from: 'own' }, 'tokens match case-insensitively');
  assert.deepEqual(accessFor(g, 'PerplexityBot'), { access: 'partial', from: 'own' });
  assert.deepEqual(accessFor(g, 'Bingbot'), { access: 'allowed', from: 'own' }, 'a disallow its tie overrides blocks nothing');
  assert.deepEqual(accessFor(g, 'Googlebot'), { access: 'partial', from: 'own' }, 'the home page alone allowed');
  assert.deepEqual(accessFor(g, 'CCBot'), { access: 'allowed', from: 'none' });
  // A file that blocks GPTBot only: GPTBot alone is blocked (the plan's staging check).
  const only = byToken(evaluateRobots('User-agent: GPTBot\nDisallow: /\n'));
  assert.equal(only.GPTBot, 'blocked/own');
  for (const t of TOKENS.filter(x => x !== 'GPTBot')) assert.equal(only[t], 'allowed/none', t);
});

test('access: a rule that blocks only some paths, the home page included, is partial, never blocked', () => {
  const access = text => accessFor(parseRobots(text), 'GPTBot').access;
  assert.equal(access('User-agent: GPTBot\nDisallow: /$\n'), 'partial', 'the home URL only');
  assert.equal(access('User-agent: GPTBot\nDisallow: /\nAllow: /x\n'), 'partial', 'the home page blocked, pages below it allowed');
  assert.equal(access('User-agent: GPTBot\nDisallow: /*?\n'), 'partial', 'addresses with a query only');
  assert.equal(access('User-agent: GPTBot\nDisallow: /\nAllow: /$\n'), 'partial', 'the home page alone allowed');
  // The whole site, however it is written, stays blocked.
  for (const text of ['User-agent: GPTBot\nDisallow: /\n', 'User-agent: GPTBot\nDisallow: /*\n', 'User-agent: GPTBot\nDisallow: *\n']) {
    assert.equal(access(text), 'blocked', text);
  }
  assert.equal(INNER_PROBE, '/x');
});

test('a Cloudflare managed AI-block section: the named AI tokens blocked; the others under the merged * groups (partly blocked by the site’s /cart)', () => {
  const r = byToken(evaluateRobots(CLOUDFLARE));
  for (const t of ['GPTBot', 'ClaudeBot', 'Google-Extended', 'Applebot-Extended', 'CCBot']) assert.equal(r[t], 'blocked/own', t);
  for (const t of ['OAI-SearchBot', 'ChatGPT-User', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Perplexity-User', 'Googlebot', 'Bingbot']) {
    assert.equal(r[t], 'partial/any', t);
  }
  // Without the site's own section, the * group's Allow: / leaves them allowed.
  const managedOnly = byToken(evaluateRobots(CLOUDFLARE.split('# END')[0]));
  assert.equal(managedOnly.Googlebot, 'allowed/any');
  assert.equal(managedOnly.GPTBot, 'blocked/own');
});

// --- Fetch ---

const text = (body, status = 200, type = 'text/plain; charset=utf-8', headers = {}) => new Response(body, { status, headers: { 'Content-Type': type, ...headers } });

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const answer = routes[url];
    if (!answer) throw new Error(`unexpected request ${url}`);
    return typeof answer === 'function' ? answer() : answer;
  };
  fn.calls = calls;
  return fn;
}

test('fetch: https://<domain>/robots.txt only, with its own User-Agent; a redirect to the www host is followed', async () => {
  const f = fakeFetch({
    'https://shop.example.com/robots.txt': () => new Response(null, { status: 301, headers: { Location: 'https://www.shop.example.com/robots.txt' } }),
    'https://www.shop.example.com/robots.txt': () => text('User-agent: GPTBot\nDisallow: /\n'),
  });
  const out = await checkRobots('shop.example.com', f);
  assert.equal(out.status, 'ok');
  assert.equal(byToken(out.rules.bots).GPTBot, 'blocked/own');
  assert.deepEqual(f.calls.map(c => c.url), ['https://shop.example.com/robots.txt', 'https://www.shop.example.com/robots.txt']);
  for (const c of f.calls) {
    assert.equal(c.init.headers['User-Agent'], ROBOTS_USER_AGENT);
    assert.equal(c.init.redirect, 'manual');
    assert.ok(c.init.signal, 'the fetchpage.js timeout applies');
  }
  assert.match(ROBOTS_USER_AGENT, /^Legible\S+ \(\+https:\/\/legibletechnologies\.com\//);
});

test('fetch: a redirect away from robots.txt is refused before any request to it; nothing else on the site is fetched', async () => {
  const f = fakeFetch({
    'https://shop.example.com/robots.txt': () => new Response(null, { status: 302, headers: { Location: '/' } }),
  });
  assert.deepEqual(await checkRobots('shop.example.com', f), { status: 'error', rules: { error: 'redirect_off_robots' } });
  assert.deepEqual(f.calls.map(c => c.url), ['https://shop.example.com/robots.txt']);
  const q = fakeFetch({ 'https://shop.example.com/robots.txt': () => new Response(null, { status: 302, headers: { Location: '/robots.txt?x=1' } }) });
  assert.equal((await checkRobots('shop.example.com', q)).rules.error, 'redirect_off_robots');
  assert.equal(q.calls.length, 1);
});

test('fetch: only 404 and 410 mean no robots.txt (everything allowed); 401, 403 and every other 4xx, 429, 5xx, a loop, a private host, a binary type and a failed connection are errors', async () => {
  for (const status of [404, 410]) {
    const out = await checkRobots('shop.example.com', fakeFetch({ 'https://shop.example.com/robots.txt': () => text('Not found', status) }));
    assert.equal(out.status, 'no_robots', String(status));
    assert.ok(out.rules.bots.every(b => b.access === 'allowed' && b.from === 'none'));
  }
  for (const status of [400, 401, 403, 405, 406, 418, 429, 451, 500, 503]) {
    assert.deepEqual(await checkRobots('shop.example.com', fakeFetch({ 'https://shop.example.com/robots.txt': () => text('busy', status) })),
      { status: 'error', rules: { error: `http_${status}` } });
  }
  const loop = fakeFetch({ 'https://shop.example.com/robots.txt': () => new Response(null, { status: 301, headers: { Location: 'https://shop.example.com/robots.txt' } }) });
  assert.deepEqual(await checkRobots('shop.example.com', loop), { status: 'error', rules: { error: 'too_many_redirects' } });
  assert.equal(loop.calls.length, 4, 'the first request and 3 redirects');
  const priv = fakeFetch({ 'https://shop.example.com/robots.txt': () => new Response(null, { status: 301, headers: { Location: 'http://localhost/robots.txt' } }) });
  assert.deepEqual(await checkRobots('shop.example.com', priv), { status: 'error', rules: { error: 'blocked_url' } });
  assert.equal(priv.calls.length, 1);
  assert.deepEqual(await checkRobots('shop.example.com', fakeFetch({ 'https://shop.example.com/robots.txt': () => text('x', 200, 'application/octet-stream') })),
    { status: 'error', rules: { error: 'not_text' } });
  assert.deepEqual(await checkRobots('shop.example.com', async () => { throw new TypeError('network down'); }), { status: 'error', rules: { error: 'fetch_failed' } });
  const aborted = async () => { const e = new Error('The operation was aborted'); e.name = 'AbortError'; throw e; };
  assert.deepEqual(await checkRobots('shop.example.com', aborted), { status: 'error', rules: { error: 'timeout' } });
});

test('fetch: an HTML page served as robots.txt (a catch-all site) could not be read, so nothing is claimed; nor from a file cut at the fetchpage.js cap', async () => {
  const html = await checkRobots('shop.example.com', fakeFetch({ 'https://shop.example.com/robots.txt': () => text('<!DOCTYPE html><html><body>Shop</body></html>', 200, 'text/html') }));
  assert.deepEqual(html, { status: 'error', rules: { error: 'html' } });
  for (const page of ['  \n<html lang="en">', '<!-- a comment --><html>', '<?xml version="1.0"?><x/>', '\uFEFF<head>']) {
    assert.deepEqual(await checkRobots('shop.example.com', fakeFetch({ 'https://shop.example.com/robots.txt': () => text(page) })), { status: 'error', rules: { error: 'html' } }, page);
  }
  const big = 'User-agent: GPTBot\nDisallow: /\n' + '# filler line for size\n'.repeat(20000);
  const out = await checkRobots('shop.example.com', fakeFetch({ 'https://shop.example.com/robots.txt': () => text(big) }));
  assert.deepEqual(out, { status: 'error', rules: { error: 'too_complex' } });
  const read = body => checkRobots('shop.example.com', fakeFetch({ 'https://shop.example.com/robots.txt': () => text(body) }));
  // At the cap, just under it, and cut inside a two-byte character or after a byte order mark.
  const pad = n => `User-agent: GPTBot\nDisallow: /\n#${'x'.repeat(n - 32)}`;
  assert.equal(new TextEncoder().encode(pad(MAX_PAGE_BYTES)).length, MAX_PAGE_BYTES);
  assert.equal((await read(pad(MAX_PAGE_BYTES))).status, 'error');
  assert.equal((await read(`${pad(MAX_PAGE_BYTES - 1)}é`)).status, 'error');
  assert.equal((await read(`\uFEFF${pad(MAX_PAGE_BYTES)}`)).status, 'error');
  const under = await read(pad(MAX_PAGE_BYTES - 100));
  assert.deepEqual([under.status, byToken(under.rules.bots).GPTBot], ['ok', 'blocked/own']);
});

test('parser: a product token is its leading letters, "-" and "_"; "*" stands alone; a path without a leading "/" or "*" matches nothing', () => {
  for (const ua of ['GPTBot', 'GPTBot,', 'GPTBot;', 'GPTBot/1.2', 'gptbot (compatible)', 'GPTBot\tx', 'GPTBot:']) {
    assert.equal(byToken(evaluateRobots(`User-agent: ${ua}\nDisallow: /`)).GPTBot, 'blocked/own', ua);
  }
  for (const ua of ['GPTBot-Other', 'GPTBot_x', 'xGPTBot', '1GPTBot']) assert.equal(byToken(evaluateRobots(`User-agent: ${ua}\nDisallow: /`)).GPTBot, 'allowed/none', ua);
  assert.equal(byToken(evaluateRobots('User-agent: *\nDisallow: /')).GPTBot, 'blocked/any');
  assert.equal(byToken(evaluateRobots('User-agent: * # everyone\nDisallow: /')).GPTBot, 'blocked/any');
  assert.equal(byToken(evaluateRobots('User-agent: *bot\nDisallow: /')).GPTBot, 'allowed/none');
  for (const path of ['private', 'https://shop.example.com/', '$', './x']) {
    assert.equal(byToken(evaluateRobots(`User-agent: *\nDisallow: ${path}`)).GPTBot, 'allowed/any', path);
  }
  assert.equal(byToken(evaluateRobots('User-agent: *\nDisallow: *.pdf')).GPTBot, 'partial/any');
  // A rule that matches nothing still ends the list of user-agents.
  const r = byToken(evaluateRobots('User-agent: GPTBot\nDisallow: private\nUser-agent: CCBot\nDisallow: /'));
  assert.deepEqual([r.GPTBot, r.CCBot], ['allowed/own', 'blocked/own']);
});

// --- The queue message ---

async function world(status = 'active') {
  const db = createD1();
  const account = (await db.prepare("INSERT INTO accounts (email, normalised_email, tier, status, setup_at, created_at, updated_at) VALUES ('a@brand.test', 'a@brand.test', 'growth', ?, 1, 1, 1) RETURNING id").bind(status).first()).id;
  const brand = (await db.prepare("INSERT INTO brands (account_id, name, domain, aliases_json, active, created_at) VALUES (?, 'Shop Co.', 'shop.example.com', '[]', 1, 1) RETURNING id").bind(account).first()).id;
  return { db, account, brand };
}
const blocksGpt = () => fakeFetch({ 'https://shop.example.com/robots.txt': () => text('User-agent: GPTBot\nDisallow: /\n') });

test('message: stores one row per brand a week (2 D1 calls); a redelivery the same week stores nothing and fetches nothing', async () => {
  const { db, brand } = await world();
  const counted = countD1(db);
  const f = blocksGpt();
  assert.equal(await handleCrawlerMessage({ DB: counted }, { kind: 'crawler', brandId: brand }, { now: NOW, fetch: f }), 'stored');
  assert.equal(counted.counter.calls, 2);
  const row = await db.prepare('SELECT * FROM crawler_checks').first();
  assert.equal(row.brand_id, brand);
  assert.equal(row.checked_at, NOW);
  assert.equal(row.status, 'ok');
  const rules = JSON.parse(row.rules_json);
  assert.deepEqual(rules.bots.find(b => b.token === 'GPTBot'), { token: 'GPTBot', access: 'blocked', from: 'own' });
  assert.ok(rules.bots.filter(b => b.token !== 'GPTBot').every(b => b.access === 'allowed'));

  const again = blocksGpt();
  assert.equal(await handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId: brand }, { now: NOW + 3 * DAY, fetch: again }), 'duplicate');
  assert.equal(again.calls.length, 0);
  assert.equal(await handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId: brand }, { now: NOW + 7 * DAY, fetch: blocksGpt() }), 'stored');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM crawler_checks').first('n'), 2);
  assert.ok(DUPLICATE_MS < 7 * DAY && DUPLICATE_MS > 5 * DAY);
});

test('message: two deliveries racing store one row; a failed fetch stores an error row; gone and invalid messages store nothing', async () => {
  const { db, brand } = await world();
  const both = await Promise.all([1, 2].map(() => handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId: brand }, { now: NOW, fetch: blocksGpt() })));
  assert.deepEqual(both.sort(), ['duplicate', 'stored']);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM crawler_checks').first('n'), 1);

  const failing = fakeFetch({ 'https://shop.example.com/robots.txt': () => text('down', 503) });
  assert.equal(await handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId: brand }, { now: NOW + 7 * DAY, fetch: failing }), 'stored');
  const row = await db.prepare('SELECT status, rules_json FROM crawler_checks ORDER BY id DESC').first();
  assert.deepEqual([row.status, JSON.parse(row.rules_json)], ['error', { error: 'http_503', domain: 'shop.example.com' }]);

  assert.equal(await handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId: 999 }, { now: NOW, fetch: blocksGpt() }), 'gone');
  for (const brandId of [undefined, 0, '1', 1.5]) assert.equal(await handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId }, { now: NOW }), 'invalid');
  await db.prepare('UPDATE brands SET active = 0').run();
  assert.equal(await handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId: brand }, { now: NOW + 14 * DAY, fetch: blocksGpt() }), 'gone');
  const cancelled = await world('canceled');
  const none = blocksGpt();
  assert.equal(await handleCrawlerMessage({ DB: cancelled.db }, { kind: 'crawler', brandId: cancelled.brand }, { now: NOW, fetch: none }), 'gone');
  assert.equal(none.calls.length, 0);
});

// --- Weekly enqueue (the 03:00 cron on Sundays) ---

test('enqueue: one crawler message per active brand of a runnable account, in batches of at most 100; nothing while tracking is off', async () => {
  const db = createD1();
  const addAccount = async (status, n, domain = i => `brand${i}.example.com`) => {
    const a = (await db.prepare("INSERT INTO accounts (email, normalised_email, tier, status, setup_at, created_at, updated_at) VALUES ('x@brand.test', 'x@brand.test', 'pro', ?, 1, 1, 1) RETURNING id").bind(status).first()).id;
    const ids = [];
    for (let i = 0; i < n; i++) ids.push((await db.prepare("INSERT INTO brands (account_id, name, domain, aliases_json, active, created_at) VALUES (?, 'B', ?, '[]', 1, 1) RETURNING id").bind(a, domain(i)).first()).id);
    return ids;
  };
  const live = await addAccount('active', 120);
  const trial = await addAccount('trialing', 1);
  await addAccount('canceled', 2);
  await db.prepare('UPDATE brands SET active = 0 WHERE id = ?').bind(live[5]).run();
  const env = { DB: db, RUN_QUEUE: fakeQueue(), TRACKING_ENABLED: 'false' };
  assert.deepEqual(await enqueueCrawlers(env), { enabled: false, brands: 0 });
  assert.equal(env.RUN_QUEUE.sent.length, 0);
  env.TRACKING_ENABLED = 'true';
  const counted = countD1(db);
  assert.deepEqual(await enqueueCrawlers({ ...env, DB: counted }), { enabled: true, brands: 120 });
  assert.equal(counted.counter.calls, 1);
  assert.deepEqual(env.RUN_QUEUE.batches, [100, 20]);
  assert.deepEqual(env.RUN_QUEUE.sent, [...live.filter((_, i) => i !== 5), ...trial].map(brandId => ({ kind: 'crawler', brandId })));
});

test('cron: the 03:00 run enqueues crawler checks on Sundays only; the 06:00 run never does', async () => {
  const { db, brand } = await world();
  const env = { DB: db, RUN_QUEUE: fakeQueue(), TRACKING_ENABLED: 'true' };
  const quiet = async () => ({ ok: true, json: async () => ({}) });
  const ran = await runScheduled(CRON_CLEANUP, env, NOW, { fetch: quiet });
  assert.ok(ran.includes('crawlers'));
  assert.deepEqual(env.RUN_QUEUE.sent.filter(m => m.kind === 'crawler'), [{ kind: 'crawler', brandId: brand }]);
  for (let d = 1; d < 7; d++) {
    const other = { ...env, RUN_QUEUE: fakeQueue() };
    assert.ok(!(await runScheduled(CRON_CLEANUP, other, NOW + d * DAY, { fetch: quiet })).includes('crawlers'), `day +${d}`);
    assert.equal(other.RUN_QUEUE.sent.filter(m => m.kind === 'crawler').length, 0);
  }
  const daily = { ...env, RUN_QUEUE: fakeQueue() };
  await runScheduled(CRON_DAILY, daily, NOW + 3 * 60 * 60 * 1000);
  assert.equal(daily.RUN_QUEUE.sent.filter(m => m.kind === 'crawler').length, 0);
});

test('queue: a crawler message is handled and acked; a redelivery is acked without a fetch; the dead-letter queue only logs it', async () => {
  const { db, brand } = await world();
  const f = blocksGpt();
  const first = fakeMessage({ kind: 'crawler', brandId: brand });
  await handleQueue({ queue: 'legible-runs', messages: [first] }, { DB: db }, {}, { now: NOW, fetch: f });
  assert.equal(first.acked, true);
  assert.equal(f.calls.length, 1);
  const again = fakeMessage({ kind: 'crawler', brandId: brand });
  await handleQueue({ queue: 'legible-runs', messages: [again] }, { DB: db }, {}, { now: NOW + DAY, fetch: f });
  assert.equal(again.acked, true);
  assert.equal(f.calls.length, 1);
  const dead = fakeMessage({ kind: 'crawler', brandId: brand });
  await handleQueue({ queue: 'legible-runs-dlq', messages: [dead] }, { DB: db }, {}, { now: NOW + 8 * DAY, fetch: f });
  assert.equal(dead.acked, true);
  assert.equal(f.calls.length, 1);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM crawler_checks').first('n'), 1);
});

// --- GET /api/dashboard/crawlers ---

const SITE = 'https://site.test';
const AUTH_ENV = { ENGINES_GROWTH: 'anthropic,openai,perplexity,gemini', SESSION_SECRET: 'fake-session-secret', SESSION_TTL_DAYS: '30' };
async function signIn(env, accountId) {
  const now = Date.now();
  const res = await handleAuthVerify(new Request(`${SITE}/api/auth/verify`, {
    method: 'POST', headers: { Origin: SITE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: await createLoginToken(env, accountId, 15, now) }),
  }), env, {}, { now });
  assert.equal(res.status, 200);
  return res.headers.get('Set-Cookie').split(';')[0];
}
async function get(env, path, cookie) {
  const db = countD1(env.DB);
  const res = await worker.fetch(new Request(SITE + path, { headers: cookie ? { Cookie: cookie } : {} }), { ...env, DB: db }, {});
  return { status: res.status, body: await res.json(), calls: db.counter.calls };
}

test('read: the brand’s latest result with each token’s company and purpose, in 3 D1 calls; not checked yet; another account’s brand is 404', async () => {
  const { db, account, brand } = await world();
  const env = { ...AUTH_ENV, DB: db };
  const cookie = await signIn(env, account);

  let r = await get(env, '/api/dashboard/crawlers', cookie);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { brand, domain: 'shop.example.com', robotsUrl: 'https://shop.example.com/robots.txt', latest: null });

  await handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId: brand }, { now: NOW - 7 * DAY, fetch: fakeFetch({ 'https://shop.example.com/robots.txt': () => text('', 404) }) });
  await handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId: brand }, { now: NOW, fetch: blocksGpt() });
  r = await get(env, `/api/dashboard/crawlers?brand=${brand}`, cookie);
  assert.equal(r.status, 200);
  assert.equal(r.calls, 3, 'the session, the brands, the latest row');
  assert.equal(r.body.latest.checkedAt, new Date(NOW).toISOString());
  assert.equal(r.body.latest.status, 'ok');
  assert.deepEqual(r.body.latest.bots.map(b => b.token), TOKENS);
  assert.deepEqual(r.body.latest.bots[0], { token: 'GPTBot', company: 'OpenAI', purpose: CRAWLERS[0].purpose, setting: false, advisory: false, access: 'blocked', from: 'own' });
  assert.ok(r.body.latest.bots.slice(1).every(b => b.access === 'allowed' && b.from === 'none'));
  assert.equal(r.body.latest.bots.find(b => b.token === 'Google-Extended').setting, true);
  assert.deepEqual(r.body.latest.bots.filter(b => b.advisory).map(b => b.token), ['ChatGPT-User', 'Perplexity-User']);

  // The latest is an error: no result is claimed for any token.
  await handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId: brand }, { now: NOW + 7 * DAY, fetch: fakeFetch({ 'https://shop.example.com/robots.txt': () => text('', 502) }) });
  r = await get(env, '/api/dashboard/crawlers', cookie);
  assert.equal(r.body.latest.status, 'error');
  assert.equal(r.body.latest.error, 'http_502');
  assert.ok(r.body.latest.bots.every(b => b.access === null && b.from === null));

  // The website changed since the check: the old site's result is not shown for the new one.
  await db.prepare("UPDATE brands SET domain = 'new.example.com' WHERE id = ?").bind(brand).run();
  assert.deepEqual((await get(env, '/api/dashboard/crawlers', cookie)).body, { brand, domain: 'new.example.com', robotsUrl: 'https://new.example.com/robots.txt', latest: null });

  // Another account's brand, a malformed brand, signed out, and a POST.
  const otherBrand = (await db.prepare("INSERT INTO accounts (email, normalised_email, tier, status, setup_at, created_at, updated_at) VALUES ('b@brand.test', 'b@brand.test', 'growth', 'active', 1, 1, 1) RETURNING id").first()).id;
  const theirs = (await db.prepare("INSERT INTO brands (account_id, name, domain, aliases_json, active, created_at) VALUES (?, 'Theirs', 'theirs.example.com', '[]', 1, 1) RETURNING id").bind(otherBrand).first()).id;
  assert.deepEqual((await get(env, `/api/dashboard/crawlers?brand=${theirs}`, cookie)).body, { error: 'not_found' });
  assert.equal((await get(env, `/api/dashboard/crawlers?brand=${theirs}`, cookie)).status, 404);
  assert.equal((await get(env, '/api/dashboard/crawlers?brand=abc', cookie)).status, 400);
  assert.equal((await get(env, '/api/dashboard/crawlers', null)).status, 401);
});

test('read: a no-robots result says every token is allowed; a site that refuses the request (403) claims nothing for any token; an account with no active brand reads null', async () => {
  const { db, account, brand } = await world();
  const env = { ...AUTH_ENV, DB: db };
  const cookie = await signIn(env, account);
  await handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId: brand }, { now: NOW, fetch: fakeFetch({ 'https://shop.example.com/robots.txt': () => text('', 404) }) });
  const r = await get(env, '/api/dashboard/crawlers', cookie);
  assert.equal(r.body.latest.status, 'no_robots');
  assert.ok(r.body.latest.bots.every(b => b.access === 'allowed'));
  await handleCrawlerMessage({ DB: db }, { kind: 'crawler', brandId: brand }, { now: NOW + 7 * DAY, fetch: fakeFetch({ 'https://shop.example.com/robots.txt': () => text('', 403) }) });
  const refused = (await get(env, '/api/dashboard/crawlers', cookie)).body.latest;
  assert.deepEqual([refused.status, refused.error], ['error', 'http_403']);
  assert.ok(refused.bots.every(b => b.access === null));
  await db.prepare('UPDATE brands SET active = 0').run();
  assert.deepEqual((await get(env, '/api/dashboard/crawlers', cookie)).body, { brand: null, domain: '', robotsUrl: '', latest: null });
});

test('untrusted files: many wildcards and thousands of rules are read quickly, with the right result', () => {
  assert.equal(isAllowed([{ allow: false, path: '/a*b*c$' }], '/a-b-b-c'), false);
  assert.equal(isAllowed([{ allow: false, path: '/a*bc*c$' }], '/abc'), true, 'the last part may not overlap the one before');
  const stars = `User-agent: *\nDisallow: /${'a*'.repeat(900)}b$\nAllow: /${'a*'.repeat(900)}\n`;
  const many = 'User-agent: *\n' + Array.from({ length: 150 }, (_, i) => `Disallow: /p${i}\nAllow: /p${i}\n`).join('');
  const start = Date.now();
  assert.ok(evaluateRobots(stars).every(b => b.from === 'any'));
  assert.ok(evaluateRobots(many).every(b => b.access === 'allowed'));
  assert.ok(Date.now() - start < 2000, 'no backtracking and no quadratic work');
});

test('hostile files: a comment or a value followed by U+2028, long lines, and files past the line, group, rule and work limits end quickly; nothing is claimed from part of a file', async () => {
  const size = 200 * 1024;
  const limit = (name, f) => {
    const start = Date.now();
    const out = f();
    assert.ok(Date.now() - start < 1000, `${name}: ${Date.now() - start} ms`);
    return out;
  };
  const ok = 'User-agent: GPTBot\nDisallow: /\n';
  for (const [name, hostile] of [
    ['hashes then U+2028', `${'#'.repeat(size)}\u2028a`],
    ['spaces after allow:', `allow:${' '.repeat(size)}x\u2028x`],
    ['spaces before a colon', `allow${' '.repeat(size)}x`],
    ['letters with no colon', 'a'.repeat(size)],
    ['a long user-agent', `User-agent: ${'x'.repeat(size)}\nDisallow: /`],
    ['colons', ':'.repeat(size)],
  ]) {
    const r = byToken(limit(name, () => evaluateRobots(`${ok}\n${hostile}`)));
    assert.equal(r.GPTBot, 'blocked/own', name);
  }
  const tooComplex = (name, file) => limit(name, () => assert.throws(() => evaluateRobots(file), /^Error: too_complex$/, name));
  tooComplex('a long rule', `User-agent: *\nDisallow: /${'x'.repeat(size)}`);
  tooComplex('lines', '\n'.repeat(MAX_LINES + 1));
  tooComplex('groups', 'User-agent: a\nAllow: /\n'.repeat(MAX_GROUPS + 1));
  tooComplex('rules', `User-agent: *\n${'Allow: /\n'.repeat(MAX_RULES + 1)}`);
  // Every disallow overridden by an equal allow, so every one is tried against every rule; alone and per token.
  const pairs = n => Array.from({ length: n }, (_, i) => `Disallow: /p${i}\nAllow: /p${i}\n`).join('');
  tooComplex('overridden rules', `User-agent: *\n${pairs(2400)}`);
  tooComplex('a group per token', TOKENS.map(t => `User-agent: ${t}\n${pairs(180)}`).join(''));
  // Long near-miss wildcard parts against long paths.
  const a = 'a'.repeat(1000);
  tooComplex('wildcards', `User-agent: *\n${`Disallow: /${a}${a}\nAllow: /${a}${a}\nDisallow: /*${a}b*\n`.repeat(40)}`);
  const stored = await checkRobots('shop.example.com', fakeFetch({ 'https://shop.example.com/robots.txt': () => text(`User-agent: *\n${'Allow: /\n'.repeat(MAX_RULES + 1)}`) }));
  assert.deepEqual(stored, { status: 'error', rules: { error: 'too_complex' } });
  // An ordinary large file (3,000 rules, wildcards among them) is within the limits.
  const shop = `User-agent: *\n${Array.from({ length: 1500 }, (_, i) => `Disallow: /cart/${i}\nAllow: /*?page=${i}$\n`).join('')}`;
  assert.ok(limit('a large ordinary file', () => evaluateRobots(shop)).every(b => b.access === 'partial'));
});
