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
import { fetchHomepage, MAX_PAGE_BYTES } from './fetchpage.js';
import { RUN_STATUSES, canRun } from './plans.js';

export const ROBOTS_USER_AGENT = 'LegibleRobotsCheck/1.0 (+https://legibletechnologies.com/methodology; reads robots.txt only, once a week)';
export const DUPLICATE_MS = 6 * 24 * 60 * 60 * 1000;
export const SEND_BATCH_MAX = 100;
// Bounds on the work one untrusted file can cause. The parser is plain scans (indexOf, trim, startsWith), no regular
// expression on the file's text at all. A file cut at fetchpage.js's size cap, one past MAX_LINES lines, MAX_GROUPS groups
// or MAX_RULES rules, one with a rule whose path is longer than MAX_PATH, or one whose rules would take more than MAX_WORK steps to apply, is stored as an
// error (too_complex, "could not be read"): a result from part of a file could call a blocked crawler allowed.
export const MAX_PATH = 2048;
export const MAX_LINES = 20000;
export const MAX_GROUPS = 1000;
export const MAX_RULES = 5000;
export const MAX_WORK = 150000;
const tooComplex = () => new Error('too_complex');
const ID = /^[1-9]\d{0,15}$/;

// The AI crawler tokens checked, in the order the dashboard lists them, with the company and what each is for
// (wording items 12G-05 to 12G-17). `setting: true` marks a token that is a robots.txt control only, not a crawler:
// Google-Extended and Applebot-Extended never fetch anything and never appear in server logs; Google's AI features
// read pages as Googlebot, Apple's as Applebot. `advisory: true` marks a fetcher whose maker says robots.txt may not apply
// to it (a person asked for the page), so a Disallow is shown as what the file asks, never as "Blocked". The wording was
// checked against the companies' own pages on 2026-12-02 (sources in .agent/wording-for-approval.md section 27).
export const CRAWLERS = Object.freeze([
  { token: 'GPTBot', company: 'OpenAI', purpose: 'Collects pages that may be used to train OpenAI’s models.' },
  { token: 'OAI-SearchBot', company: 'OpenAI', purpose: 'Finds pages to show and link in ChatGPT’s search answers.' },
  { token: 'ChatGPT-User', company: 'OpenAI', purpose: 'Fetches a page when a person using ChatGPT asks for it. OpenAI says robots.txt rules may not apply to it, so the file may not stop it.', advisory: true },
  { token: 'ClaudeBot', company: 'Anthropic', purpose: 'Collects pages that may be used to train Anthropic’s Claude models.' },
  { token: 'Claude-SearchBot', company: 'Anthropic', purpose: 'Finds pages to improve Claude’s search answers.' },
  { token: 'Claude-User', company: 'Anthropic', purpose: 'Fetches a page when a person using Claude asks for it.' },
  { token: 'PerplexityBot', company: 'Perplexity', purpose: 'Finds pages to show and link in Perplexity’s answers.' },
  { token: 'Perplexity-User', company: 'Perplexity', purpose: 'Fetches a page when a person using Perplexity asks for it. Perplexity says it generally ignores robots.txt rules, so the file may not stop it.', advisory: true },
  { token: 'Google-Extended', company: 'Google', setting: true,
    purpose: 'Not a crawler: a robots.txt setting only, so it never appears in your server logs. It limits how Google may use your pages to train some of its AI products and to ground their answers.' },
  { token: 'Googlebot', company: 'Google', purpose: 'Google Search’s crawler. What it reads may be used in Google Search, including AI Overviews.' },
  { token: 'Bingbot', company: 'Microsoft', purpose: 'Bing’s search crawler. Microsoft Copilot may use Bing search results.' },
  { token: 'Applebot-Extended', company: 'Apple', setting: true,
    purpose: 'Not a crawler: a robots.txt setting only, so it never appears in your server logs. It tells Apple whether pages Applebot has read may be used to train its AI models.' },
  { token: 'CCBot', company: 'Common Crawl', purpose: 'Builds Common Crawl’s open archive of the web.' },
]);
export const TOKENS = Object.freeze(CRAWLERS.map(c => c.token));

// --- Parser (RFC 9309) ---

// Groups of the file: [{ agents: [lowercased product tokens], rules: [{ allow, path }] }]. A group is one or more
// user-agent lines followed by its rules; a user-agent line after a rule starts a new group. Rules before any
// user-agent line are ignored, as are other lines (sitemap, crawl-delay, Cloudflare's content-signal) and comments.
// Keys are case-insensitive; an empty allow or disallow matches nothing and is dropped, and so is a path that starts with
// neither "/" nor "*": a path pattern begins with "/" (RFC 9309), so it can match no address.
export function parseRobots(text) {
  const s = String(text ?? '');
  const groups = [];
  let current = null;
  let inAgents = false;
  let lines = 0;
  let ruleCount = 0;
  for (let start = 0; start <= s.length;) {
    // The line's end: the next CR or LF (a CRLF is one empty line more, which changes nothing).
    let end = start;
    while (end < s.length && s.charCodeAt(end) !== 10 && s.charCodeAt(end) !== 13) end += 1;
    let line = s.slice(start, end);
    start = end + 1;
    if (++lines > MAX_LINES) throw tooComplex();
    const hash = line.indexOf('#');
    if (hash >= 0) line = line.slice(0, hash);
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (key !== 'user-agent' && key !== 'allow' && key !== 'disallow') continue;
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!inAgents) {
        if (groups.length >= MAX_GROUPS) throw tooComplex();
        current = { agents: [], rules: [] };
        groups.push(current);
        inAgents = true;
      }
      const token = productToken(value);
      if (token) current.agents.push(token);
    } else {
      inAgents = false;
      if (!current || (value[0] !== '/' && value[0] !== '*')) continue;
      if (value.length > MAX_PATH) throw tooComplex();
      if (++ruleCount > MAX_RULES) throw tooComplex();
      current.rules.push({ allow: key === 'allow', path: value });
    }
  }
  return groups;
}

// A user-agent value's product token, lowercased: its leading run of letters, "-" and "_" (RFC 9309), so "GPTBot/1.2",
// "GPTBot," and "GPTBot; v2" are all gptbot; or "*" standing alone. '' for anything else. No token checked is near 100
// characters, so a longer value is cut there.
function productToken(value) {
  const v = value.slice(0, 100).toLowerCase();
  if (v[0] === '*') return v.length === 1 || v[1].trim() === '' ? '*' : '';
  let end = 0;
  while (end < v.length && ((v[end] >= 'a' && v[end] <= 'z') || v[end] === '-' || v[end] === '_')) end += 1;
  return v.slice(0, end);
}

// Whether fetchpage.js may have cut the file at its cap (it does not say): the text is as long as the cap, less the 3
// bytes of a byte order mark the decoder drops. A character split by the cut decodes to one at least as long.
const maybeCut = text => new TextEncoder().encode(text).length >= MAX_PAGE_BYTES - 3;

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

// Whether a rule's path matches `path` from its start: '*' is any run of characters, a final '$' the end of the path.
// A plain left-to-right scan, not a regular expression: the file is untrusted, and a pattern with many '*' would make a
// regular expression backtrack for minutes. `work` ({ left }) is the file's remaining steps: each match takes off what it
// can cost at most, and running out throws too_complex.
function matches(pattern, path, work) {
  const spend = n => { if (work && (work.left -= n) < 0) throw tooComplex(); };
  if (!pattern.includes('*') && !pattern.endsWith('$')) {
    spend(1 + (Math.min(pattern.length, path.length) >> 4));
    return path.startsWith(pattern);
  }
  spend(1 + (pattern.length >> 4));
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(parts[0])) return false;
  let at = parts[0].length;
  if (parts.length === 1) return !anchored || at === path.length;
  const last = anchored ? parts.pop() : null;
  for (const part of parts.slice(1)) {
    spend(1 + (((path.length - at) * part.length) >> 4));
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return last === null || (path.length - last.length >= at && path.endsWith(last));
}

// Whether `path` may be read under `rules`: the longest matching rule wins, Allow wins a tie, no match means allowed.
export function isAllowed(rules, path, work = null) {
  let best = null;
  for (const r of rules) {
    if (!matches(r.path, path, work)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow && !best.allow)) best = r;
  }
  return !best || best.allow;
}

// A path below the root that no ordinary rule names: with '/', it tells "the whole site" from "the home page only".
export const INNER_PROBE = '/x';

// What the file asks of one token: 'blocked' (neither the home page nor a page below it, INNER_PROBE, may be read: in
// practice the site), 'partial' (some disallow rule blocks the path it names or a page below it, or only the home page,
// as `Disallow: /$` does) or 'allowed'. { access, from }.
export function accessFor(groups, token, work = null) {
  const { from, rules } = rulesFor(groups, token);
  const root = isAllowed(rules, '/', work);
  if (!root && !isAllowed(rules, INNER_PROBE, work)) return { access: 'blocked', from };
  if (!root) return { access: 'partial', from };
  const probes = r => {
    const p = (r.path.endsWith('$') ? r.path.slice(0, -1) : r.path).split('*').join('') || '/';
    return [p, p.endsWith('/') ? `${p}x` : `${p}/x`];
  };
  const partial = rules.some(r => !r.allow && probes(r).some(p => !isAllowed(rules, p, work)));
  return { access: partial ? 'partial' : 'allowed', from };
}

// Every token's result for a file's text, in CRAWLERS order. Tokens that share the same groups share one evaluation, and all of them one
// allowance of steps (MAX_WORK). Throws too_complex for a file past the bounds.
export function evaluateRobots(text) {
  const groups = parseRobots(text);
  const seen = new Map();
  const work = { left: MAX_WORK };
  return TOKENS.map(token => {
    const t = token.toLowerCase();
    const own = groups.some(g => g.agents.includes(t));
    const key = groups.map((g, i) => (g.agents.includes(own ? t : '*') ? i : '')).filter(i => i !== '').join(',');
    const id = `${own}:${key}`;
    if (!seen.has(id)) seen.set(id, accessFor(groups, token, work));
    return { token, ...seen.get(id) };
  });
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
// No robots.txt line starts with "<": a file that does is a page (HTML or XML) served in its place.
const looksLikeMarkup = text => text.trimStart().startsWith('<');

// Fetches and reads one domain's robots.txt. Returns { status, rules } for crawler_checks:
//   'ok'         { bots };
//   'no_robots'  { bots (all allowed) }: the site answered 404 or 410, the two that say there is no such file;
//   'error'      { error }: anything else, so no result is claimed. http_401, http_403 and every other 4xx (the site
//                refused this request: a firewall answers so, and may treat AI crawlers the same way or not; RFC 9309 lets
//                a crawler read that as "no rules", but it does not say there is no file), html (a page in the file's
//                place), a 429 or 5xx, a timeout, a refused or looping redirect, a type that is not text, a failed
//                connection, or too_complex (a file of 200 KB or more, or past the bounds above).
export async function checkRobots(domain, fetchFn = fetch) {
  let text;
  try {
    text = await fetchHomepage(new URL(`https://${domain}/robots.txt`), robotsFetch(fetchFn));
  } catch (e) {
    const msg = String((e && e.message) || '');
    if (msg === 'http_404' || msg === 'http_410') return { status: 'no_robots', rules: { bots: evaluateRobots('') } };
    if (/^http_\d{3}$/.test(msg)) return { status: 'error', rules: { error: msg } };
    if (e && e.name === 'AbortError') return { status: 'error', rules: { error: 'timeout' } };
    return { status: 'error', rules: { error: KNOWN_ERRORS.has(msg) ? (msg === 'not_html' ? 'not_text' : msg) : 'fetch_failed' } };
  }
  if (looksLikeMarkup(text)) return { status: 'error', rules: { error: 'html' } };
  // Part of a file can miss a group or cut a path short, so nothing is claimed from it.
  if (maybeCut(text)) return { status: 'error', rules: { error: 'too_complex' } };
  try {
    return { status: 'ok', rules: { bots: evaluateRobots(text) } };
  } catch (e) {
    if (e && e.message === 'too_complex') return { status: 'error', rules: { error: 'too_complex' } };
    throw e;
  }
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
    .bind(brandId, now, result.status, JSON.stringify({ ...result.rules, domain: row.domain }), brandId, now - DUPLICATE_MS).run();
  if (!out.meta.changes) return 'duplicate';
  console.log('crawler_checked', brandId, result.status);
  return 'stored';
}

// --- GET /api/dashboard/crawlers?brand= ---

const BRANDS_SQL = 'SELECT id, name, domain FROM brands WHERE account_id = ? AND active = 1 ORDER BY id';
const LATEST_SQL = 'SELECT checked_at, status, rules_json FROM crawler_checks WHERE brand_id = ? ORDER BY checked_at DESC, id DESC LIMIT 1';

const parseJson = s => { try { return JSON.parse(s); } catch { return null; } };

// The stored row as the page reads it: { checkedAt (ISO), status, error?, bots: [{ token, company, purpose,
// setting, advisory, access, from }] }. A token the row does not have (added to CRAWLERS after it was stored) reads access null.
// A result stored for another domain (the owner's "Change website" since) reads as not checked yet.
export function latestFrom(row, domain) {
  if (!row) return null;
  const rules = parseJson(row.rules_json) || {};
  if (rules.domain !== domain) return null;
  const stored = Object.create(null);
  if (row.status !== 'error' && Array.isArray(rules.bots)) {
    for (const b of rules.bots) if (b && typeof b.token === 'string') stored[b.token] = b;
  }
  const bots = CRAWLERS.map(c => {
    const b = stored[c.token];
    return { token: c.token, company: c.company, purpose: c.purpose, setting: c.setting === true, advisory: c.advisory === true,
      access: b && ['allowed', 'partial', 'blocked'].includes(b.access) ? b.access : null,
      from: b && ['own', 'any', 'none'].includes(b.from) ? b.from : null };
  });
  const out = { checkedAt: new Date(row.checked_at).toISOString(), status: row.status, bots };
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
    return jsonResponse({ brand: brand.id, domain: brand.domain, robotsUrl: brand.domain ? `https://${brand.domain}/robots.txt` : '', latest: latestFrom(row, brand.domain) }, 200);
  } catch (e) {
    console.error('dashboard_crawlers_failed', String((e && e.message) || 'error').split(':')[0].slice(0, 60));
    return jsonResponse({ error: 'server_error' }, 500);
  }
}
