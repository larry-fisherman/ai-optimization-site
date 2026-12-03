// Google AI Overviews through SerpApi (Phase 12D, the default provider: GOOGLE_AI_PROVIDER "serpapi", secret
// SERPAPI_API_KEY). One GET of search.json?engine=google for the question. Google's AI Overview comes back in one of
// two ways (live probe, 2026-12-01): inline, as `ai_overview.text_blocks` and `ai_overview.references`; or as only
// `ai_overview.page_token`, which a second GET (engine=google_ai_overview&page_token=...) turns into the same
// `ai_overview` object. No `ai_overview` key means Google showed none. Each GET counts as one search against the
// SerpApi plan, so a follow-up check is 2 calls (GOOGLE_MONTHLY_CALL_LIMIT counts them, worker/lib/pipeline.js).
//
// The key goes in the query string (SerpApi's api_key); getJson's errors never carry the URL, and nothing here logs.
// Cost: SERPAPI_COST_USD_PER_CALL for each call ("0" on the free plan); unset or invalid, the pricing.js fallback. It is
// never inferred from GOOGLE_MONTHLY_CALL_LIMIT, which a paid plan can have too.
//
// Every error carries `calls` and `costMicros`: the searches this check had asked SerpApi for when it failed, a timeout
// or a 5xx included, because SerpApi may have counted them. The pipeline adds them to usage_daily like any other call.
import { getJson, engineError, configuredValue, hostDomain, SEARCH_TIMEOUT_MS } from '../http.js';
import { priceFor } from '../pricing.js';

const ENGINE = 'aioverview';
export const SERPAPI_URL = 'https://serpapi.com/search.json';
export const PROVIDER = 'serpapi';

// "[Highlight start]" and "[Highlight end]": SerpApi's markers around Google's bold text, inside the snippets.
const unmark = s => String(s ?? '').replace(/\[Highlight (?:start|end)\] ?/g, '').replace(/[ \t]+/g, ' ').trim();

// The overview as plain text, in Google's order: paragraphs and headings as lines, list items as "- " lines (a title
// and snippet as "Title: snippet"; a nested list indented), table rows with " | " between cells, and the blocks of an
// expandable or comparison block in turn. Anything without text is skipped.
export function overviewText(blocks) {
  const lines = [];
  const items = (list, depth) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || typeof item !== 'object') continue;
      const text = [unmark(item.title), unmark(item.snippet)].filter(Boolean).join(': ');
      if (text) lines.push(`${'  '.repeat(depth)}- ${text}`);
      if (Array.isArray(item.list)) items(item.list, depth + 1);
      if (Array.isArray(item.text_blocks)) walk(item.text_blocks);
    }
  };
  const walk = list => {
    for (const b of Array.isArray(list) ? list : []) {
      if (!b || typeof b !== 'object') continue;
      const head = [unmark(b.title), unmark(b.snippet)].filter(Boolean).join(b.type === 'heading' ? ' ' : ': ');
      if (head) lines.push(head);
      if (Array.isArray(b.list)) items(b.list, 0);
      if (Array.isArray(b.table)) {
        for (const row of b.table) if (Array.isArray(row)) lines.push(row.map(unmark).filter(Boolean).join(' | '));
      }
      if (typeof b.code === 'string' && b.code.trim()) lines.push(b.code.trim());
      if (Array.isArray(b.text_blocks)) walk(b.text_blocks);
    }
  };
  walk(blocks);
  return lines.filter(l => l.trim()).join('\n');
}

const domainOf = url => { try { return hostDomain(new URL(url).hostname); } catch { return ''; } };
const references = refs => (Array.isArray(refs) ? refs : [])
  .filter(r => r && typeof r.link === 'string')
  .map(r => ({ url: r.link, domain: domainOf(r.link), title: typeof r.title === 'string' ? r.title : '' }));

// GOOGLE_MONTHLY_CALL_LIMIT: the Google AI Overviews provider calls allowed per UTC month across every account of this
// environment, as a whole number. "0" means none. The only way to have no limit is the word "unlimited" (Infinity). Empty
// or anything else fails closed, whatever the provider: 0 calls are allowed, so every check is stored skipped (quota),
// and it is logged once per isolate for each setting, by the var's name (never its value).
const loggedSettings = new Set();
const logOnce = (code, name, value) => {
  const key = `${name}\u0000${String(value)}`;
  if (loggedSettings.has(key)) return;
  loggedSettings.add(key);
  console.error(code, name);
};
export function callLimit(env) {
  const value = env ? env.GOOGLE_MONTHLY_CALL_LIMIT : undefined;
  const s = String(value ?? '').trim();
  if (/^\d{1,7}$/.test(s)) return Number(s);
  if (s.toLowerCase() === 'unlimited') return Infinity;
  logOnce('google_limit_invalid', 'GOOGLE_MONTHLY_CALL_LIMIT', value);
  return 0;
}

// SERPAPI_COST_USD_PER_CALL: what one SerpApi search costs, in US dollars, as a plain number ("0", "0.015"). Unset or
// invalid means the pricing.js fallback ($0.01), logged by name, so the spend caps never read a paid plan as free.
export function costPerCallUsd(env) {
  const value = env ? env.SERPAPI_COST_USD_PER_CALL : undefined;
  const s = String(value ?? '').trim();
  if (/^\d{1,3}(?:\.\d{1,6})?$/.test(s)) return Number(s);
  logOnce('serpapi_cost_invalid', 'SERPAPI_COST_USD_PER_CALL', value);
  return priceFor(ENGINE, PROVIDER).request;
}

// The adapter contract (shared with dataforseo.js): fetchAiOverview(env, query, fetchFn, { country, language,
// timeoutMs }) returns { shown, text, references: [{ url, domain, title }], costMicros, model, calls }, or throws
// engineError('aioverview', code, retryable) with `calls` and `costMicros` set. `calls` (an addition to the plan's
// contract) is the provider calls made. An overview Google offered that has no readable text is a failure
// (overview_unreadable, followup_empty), never "not shown".
// Returns null when SERPAPI_API_KEY is empty.
export async function fetchAiOverview(env, query, fetchFn = fetch, { country = 'US', language = 'en', timeoutMs } = {}) {
  const key = configuredValue(env && env.SERPAPI_API_KEY);
  if (!key) return null;
  const wait = timeoutMs ?? SEARCH_TIMEOUT_MS;
  const url = params => {
    const u = new URL(SERPAPI_URL);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    u.searchParams.set('api_key', key);
    return u.href;
  };
  let calls = 1;
  const cost = () => Math.ceil(calls * costPerCallUsd(env) * 1e6);
  const counted = e => Object.assign(e, { calls, costMicros: cost() });
  const fail = code => counted(engineError(ENGINE, code));
  const get = params => getJson(ENGINE, url(params), {}, fetchFn, wait).catch(e => { throw counted(e); });
  const data = await get({ engine: 'google', q: query, gl: String(country).toLowerCase(), hl: language, google_domain: 'google.com' });
  const notShown = () => ({ shown: false, text: '', references: [], costMicros: cost(), model: PROVIDER, calls });
  if (typeof data.error === 'string' && data.error) {
    // "Google hasn't returned any results for this query.": a search with nothing on the page, so no overview either.
    if (/hasn't returned any results/i.test(data.error)) return notShown();
    throw fail('provider_error');
  }
  let overview = data.ai_overview && typeof data.ai_overview === 'object' ? data.ai_overview : null;
  if (!overview) return notShown();
  if (!Array.isArray(overview.text_blocks) && typeof overview.page_token === 'string' && overview.page_token) {
    calls = 2;
    const more = await get({ engine: 'google_ai_overview', page_token: overview.page_token });
    overview = more.ai_overview && typeof more.ai_overview === 'object' && Array.isArray(more.ai_overview.text_blocks) ? more.ai_overview : null;
    // Google offered an overview but it could not be read: a failure, not "not shown" (the token expires in minutes).
    if (!overview) throw fail('followup_empty');
  }
  const text = overviewText(overview.text_blocks);
  if (!text) throw fail('overview_unreadable');
  return { shown: true, text, references: references(overview.references), costMicros: cost(), model: PROVIDER, calls };
}
