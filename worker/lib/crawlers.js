// AI crawler access, v1 (Phase 12G): "Can AI crawlers read your site?" Once a week each brand's robots.txt is fetched
// and read the way RFC 9309 says a crawler reads it, and the result per AI crawler token is stored in crawler_checks
// (migrations/0014_crawler_access.sql). It says what the file asks of each crawler, never that one visited: v1 has no
// visit evidence (that is v2, log upload, not built), and asks nothing of the customer.
//
// Politeness. One request a week per brand, for /robots.txt only, through worker/lib/fetchpage.js unchanged: every hop
// validated (no private hosts, ports 80/443 only), at most 3 redirects, an 8-second timeout per hop, the body capped at
// 200 KB, text types only. The fetch it is given (robotsFetch) refuses any URL whose path is not /robots.txt, so a
// redirect to the homepage or anywhere else is never followed (stored as an error), and sends this check's own
// User-Agent (ROBOTS_USER_AGENT) instead of the preview's. No other page of the site is ever fetched.
//
// Queue message: { kind: 'crawler', brandId }, sent by the 03:00 UTC cron on Sundays (enqueueCrawlers, from
// worker/index.js runScheduled) for every active brand of a runnable account while TRACKING_ENABLED is "true". The
// consumer (handleCrawlerMessage) makes 2 D1 calls (the brand, then one conditional INSERT) and at most 4 subrequests
// (the first request and 3 redirects). A brand checked in the last DUPLICATE_MS is not checked again, so a redelivery
// or a second trigger the same week stores nothing. A failed fetch is stored as an 'error' row and not retried: the
// next week tries again. Nothing here logs a domain or the file's text.
//
// Read: GET /api/dashboard/crawlers?brand= (handleCrawlers), `auth: true`, scoped by the session's account like the
// other dashboard reads: the brand's latest result with each token's company and purpose. 3 D1 calls including the
// session lookup.
import { jsonResponse } from './http.js';
import { fetchHomepage } from './fetchpage.js';
import { RUN_STATUSES, canRun } from './plans.js';

export const ROBOTS_USER_AGENT = 'LegibleRobotsCheck/1.0 (+https://legibletechnologies.com/methodology; reads robots.txt only, once a week)';
export const DUPLICATE_MS = 6 * 24 * 60 * 60 * 1000;
export const SEND_BATCH_MAX = 100;
const ID = /^[1-9]\d{0,15}$/;

// The AI crawler tokens checked, in the order the dashboard lists them, with the company and what each is for
// (wording items 12G-05 to 12G-17). `setting: true` marks a token that is a robots.txt control only, not a crawler:
// Google-Extended and Applebot-Extended never fetch anything and never appear in server logs; Google's AI features
// read pages as Googlebot, Apple's as Applebot.
export const CRAWLERS = Object.freeze([
  { token: 'GPTBot', company: 'OpenAI', purpose: 'Collects pages that may be used to train OpenAI’s models.' },
  { token: 'OAI-SearchBot', company: 'OpenAI', purpose: 'Finds pages to show and link in ChatGPT’s search answers.' },
  { token: 'ChatGPT-User', company: 'OpenAI', purpose: 'Fetches a page when a person using ChatGPT asks for it.' },
  { token: 'ClaudeBot', company: 'Anthropic', purpose: 'Collects pages that may be used to train Anthropic’s Claude models.' },
  { token: 'Claude-SearchBot', company: 'Anthropic', purpose: 'Finds pages to improve Claude’s search answers.' },
  { token: 'Claude-User', company: 'Anthropic', purpose: 'Fetches a page when a person using Claude asks for it.' },
  { token: 'PerplexityBot', company: 'Perplexity', purpose: 'Finds pages to show and link in Perplexity’s answers.' },
  { token: 'Perplexity-User', company: 'Perplexity', purpose: 'Fetches a page when a person using Perplexity asks for it.' },
  { token: 'Google-Extended', company: 'Google', setting: true,
    purpose: 'Not a crawler: a robots.txt setting only, so it never appears in your server logs. It tells Google whether pages Googlebot has read may be used for its Gemini models.' },
  { token: 'Googlebot', company: 'Google', purpose: 'Google Search’s crawler. Google’s AI features in Search, such as AI Overviews, use the pages Googlebot reads.' },
  { token: 'Bingbot', company: 'Microsoft', purpose: 'Bing’s search crawler. Microsoft Copilot draws on Bing’s results.' },
  { token: 'Applebot-Extended', company: 'Apple', setting: true,
    purpose: 'Not a crawler: a robots.txt setting only, so it never appears in your server logs. It tells Apple whether pages Applebot has read may be used to train its AI models.' },
  { token: 'CCBot', company: 'Common Crawl', purpose: 'Builds Common Crawl’s open archive of the web, which many AI models are trained on.' },
]);
export const TOKENS = Object.freeze(CRAWLERS.map(c => c.token));

// --- Parser (RFC 9309) ---

// Groups of the file: [{ agents: [lowercased product tokens], rules: [{ allow, path }] }]. A group is one or more
// user-agent lines followed by its rules; a user-agent line after a rule starts a new group. Rules before any
// user-agent line are ignored, as are other lines (sitemap, crawl-delay, Cloudflare's content-signal) and comments.
// Keys are case-insensitive; an empty allow or disallow matches nothing and is dropped.
export function parseRobots(text) {
  const groups = [];
  let current = null;
  let inAgents = false;
  for (const raw of String(text ?? '').split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'user-agent') {
      if (!inAgents) {
        current = { agents: [], rules: [] };
        groups.push(current);
        inAgents = true;
      }
      const token = value.split(/[\s/]/)[0].toLowerCase();
      if (token) current.agents.push(token);
    } else if (key === 'allow' || key === 'disallow') {
      inAgents = false;
      if (current && value) current.rules.push({ allow: key === 'allow', path: value });
    }
  }
  return groups;
}

// The rules that apply to `token`: every group naming it (merged), else every '*' group (merged), else none.
// Returns { from: 'own' | 'any' | 'none', rules }. Matching is case-insensitive on the whole product token.
export function rulesFor(groups, token) {
  const t = String(token).toLowerCase();
  const own = groups.filter(g => g.agents.includes(t));
  if (own.length) return { from: 'own', rules: own.flatMap(g => g.rules) };
  const any = groups.filter(g => g.agents.includes('*'));
  if (any.length) return { from: 'any', rules: any.flatMap(g => g.rules) };
  return { from: 'none', rules: [] };
}

// A rule's path as a pattern: '*' any run of characters, a final '$' the end of the path. Matched from the start.
function patternOf(path) {
  const anchored = path.endsWith('$');
  const body = (anchored ? path.slice(0, -1) : path).split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

// Whether `path` may be read under `rules`: the longest matching rule wins, Allow wins a tie, no match means allowed.
export function isAllowed(rules, path) {
  let best = null;
  for (const r of rules) {
    if (!patternOf(r.path).test(path)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow && !best.allow)) best = r;
  }
  return !best || best.allow;
}

// What the file asks of one token: 'blocked' (the home page, so in practice the site, may not be read), 'partial'
// (the home page may be read but some disallow rule still blocks the path it names or a page below it) or 'allowed'.
// { access, from }.
export function accessFor(groups, token) {
  const { from, rules } = rulesFor(groups, token);
  if (!isAllowed(rules, '/')) return { access: 'blocked', from };
  const probes = r => {
    const p = r.path.replace(/\$$/, '').replace(/\*/g, '') || '/';
    return [p, p.endsWith('/') ? `${p}x` : `${p}/x`];
  };
  const partial = rules.some(r => !r.allow && probes(r).some(p => !isAllowed(rules, p)));
  return { access: partial ? 'partial' : 'allowed', from };
}

// Every token's result for a file's text, in CRAWLERS order.
export function evaluateRobots(text) {
  const groups = parseRobots(text);
  return TOKENS.map(token => ({ token, ...accessFor(groups, token) }));
}

// --- Fetch ---

// The fetch handed to fetchHomepage: /robots.txt only (any other path, a redirect included, is refused before a
// request is made), with this check's own User-Agent and Accept.
export function robotsFetch(fetchFn) {
  return async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname !== '/robots.txt' || u.search) throw new Error('redirect_off_robots');
    return fetchFn(url, { ...init, headers: { Accept: 'text/plain', 'User-Agent': ROBOTS_USER_AGENT } });
  };
}

const KNOWN_ERRORS = new Set(['blocked_url', 'bad_redirect', 'too_many_redirects', 'redirect_off_robots', 'not_html']);
const looksLikeHtml = text => /^\s*(?:<!doctype\s+html|<html[\s>]|<head[\s>])/i.test(text);

// Fetches and reads one domain's robots.txt. Returns { status, rules } for crawler_checks:
//   'ok'         { bots };
//   'no_robots'  { bots (all allowed), reason: 'http_4xx' | 'html' }: a 4xx other than 429 (RFC 9309: the file is
//                unavailable, so nothing is asked), or a page of HTML served in its place (a catch-all site);
//   'error'      { error }: a 429 or 5xx, a timeout, a refused or looping redirect, a type that is not text, a failed
//                connection. No result is claimed.
export async function checkRobots(domain, fetchFn = fetch) {
  let text;
  try {
    text = await fetchHomepage(new URL(`https://${domain}/robots.txt`), robotsFetch(fetchFn));
  } catch (e) {
    const msg = String((e && e.message) || '');
    const http = /^http_(\d{3})$/.exec(msg);
    if (http) {
      const code = Number(http[1]);
      if (code >= 400 && code < 500 && code !== 429) return { status: 'no_robots', rules: { bots: evaluateRobots(''), reason: 'http_4xx' } };
      return { status: 'error', rules: { error: `http_${code}` } };
    }
    if (e && e.name === 'AbortError') return { status: 'error', rules: { error: 'timeout' } };
    return { status: 'error', rules: { error: KNOWN_ERRORS.has(msg) ? (msg === 'not_html' ? 'not_text' : msg) : 'fetch_failed' } };
  }
  if (looksLikeHtml(text)) return { status: 'no_robots', rules: { bots: evaluateRobots(''), reason: 'html' } };
  return { status: 'ok', rules: { bots: evaluateRobots(text) } };
}

// --- Weekly enqueue (the 03:00 cron on Sundays) ---

const ENQUEUE_SQL = `SELECT b.id FROM brands b JOIN accounts a ON a.id = b.account_id
  WHERE b.active = 1 AND b.domain <> '' AND a.status IN (${RUN_STATUSES.map(() => '?').join(', ')}) ORDER BY b.id`;

// One message per active brand of a runnable account. Does nothing unless TRACKING_ENABLED is "true". One D1 call.
// Returns { enabled, brands }.
export async function enqueueCrawlers(env) {
  if (env.TRACKING_ENABLED !== 'true') return { enabled: false, brands: 0 };
  const rows = (await env.DB.prepare(ENQUEUE_SQL).bind(...RUN_STATUSES).all()).results;
  const bodies = rows.map(r => ({ kind: 'crawler', brandId: r.id }));
  for (let i = 0; i < bodies.length; i += SEND_BATCH_MAX) {
    await env.RUN_QUEUE.sendBatch(bodies.slice(i, i + SEND_BATCH_MAX).map(body => ({ body })));
  }
  console.log('crawlers_enqueued', bodies.length);
  return { enabled: true, brands: bodies.length };
}

// --- One brand (queue consumer) ---

const BRAND_SQL = `SELECT b.id, b.domain, b.active, a.status,
    (SELECT MAX(c.checked_at) FROM crawler_checks c WHERE c.brand_id = b.id) AS last
  FROM brands b JOIN accounts a ON a.id = b.account_id WHERE b.id = ?`;
// Stored only if no row for the brand is newer than the duplicate window, so two deliveries cannot both store.
const INSERT_SQL = `INSERT INTO crawler_checks (brand_id, checked_at, status, rules_json)
  SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM crawler_checks WHERE brand_id = ? AND checked_at > ?)`;

// Returns 'stored', 'duplicate', 'gone' (no such brand, inactive, or its account cannot run) or 'invalid'.
export async function handleCrawlerMessage(env, body, deps = {}) {
  const now = deps.now || Date.now();
  const brandId = body && body.brandId;
  if (!Number.isInteger(brandId) || brandId < 1) {
    console.error('crawler_invalid_message');
    return 'invalid';
  }
  const row = await env.DB.prepare(BRAND_SQL).bind(brandId).first();
  if (!row || row.active !== 1 || !canRun(row.status) || !row.domain) return 'gone';
  if (row.last !== null && row.last > now - DUPLICATE_MS) return 'duplicate';
  const result = await checkRobots(row.domain, deps.fetch || fetch);
  const out = await env.DB.prepare(INSERT_SQL)
    .bind(brandId, now, result.status, JSON.stringify(result.rules), brandId, now - DUPLICATE_MS).run();
  if (!out.meta.changes) return 'duplicate';
  console.log('crawler_checked', brandId, result.status);
  return 'stored';
}

// --- GET /api/dashboard/crawlers?brand= ---

const BRANDS_SQL = 'SELECT id, name, domain FROM brands WHERE account_id = ? AND active = 1 ORDER BY id';
const LATEST_SQL = 'SELECT checked_at, status, rules_json FROM crawler_checks WHERE brand_id = ? ORDER BY checked_at DESC, id DESC LIMIT 1';

const parseJson = s => { try { return JSON.parse(s); } catch { return null; } };

// The stored row as the page reads it: { checkedAt (ISO), status, reason?, error?, bots: [{ token, company, purpose,
// setting, access, from }] }. A token the row does not have (added to CRAWLERS after it was stored) reads access null.
export function latestFrom(row) {
  if (!row) return null;
  const rules = parseJson(row.rules_json) || {};
  const stored = Object.create(null);
  if (row.status !== 'error' && Array.isArray(rules.bots)) {
    for (const b of rules.bots) if (b && typeof b.token === 'string') stored[b.token] = b;
  }
  const bots = CRAWLERS.map(c => {
    const b = stored[c.token];
    return { token: c.token, company: c.company, purpose: c.purpose, setting: c.setting === true,
      access: b && ['allowed', 'partial', 'blocked'].includes(b.access) ? b.access : null,
      from: b && ['own', 'any', 'none'].includes(b.from) ? b.from : null };
  });
  const out = { checkedAt: new Date(row.checked_at).toISOString(), status: row.status, bots };
  if (row.status === 'no_robots' && typeof rules.reason === 'string') out.reason = rules.reason;
  if (row.status === 'error') out.error = typeof rules.error === 'string' ? rules.error : 'error';
  return out;
}

// Returns { brand, domain, robotsUrl, latest }. 400 for a malformed brand, 404 for a brand not the account's.
export async function handleCrawlers(request, env, ctx, account) {
  const q = new URL(request.url).searchParams;
  const asked = q.get('brand');
  if (asked !== null && !ID.test(asked)) return jsonResponse({ error: 'invalid_brand' }, 400);
  try {
    const brands = (await env.DB.prepare(BRANDS_SQL).bind(account.id).all()).results;
    const brand = asked === null ? brands[0] || null : brands.find(b => b.id === Number(asked));
    if (asked !== null && !brand) return jsonResponse({ error: 'not_found' }, 404);
    if (!brand) return jsonResponse({ brand: null, domain: '', robotsUrl: '', latest: null }, 200);
    const row = await env.DB.prepare(LATEST_SQL).bind(brand.id).first();
    return jsonResponse({ brand: brand.id, domain: brand.domain, robotsUrl: brand.domain ? `https://${brand.domain}/robots.txt` : '', latest: latestFrom(row) }, 200);
  } catch (e) {
    console.error('dashboard_crawlers_failed', String((e && e.message) || 'error').split(':')[0].slice(0, 60));
    return jsonResponse({ error: 'server_error' }, 500);
  }
}
