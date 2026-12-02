// Google AI Overviews through SerpApi (Phase 12D, the default provider: GOOGLE_AI_PROVIDER "serpapi", secret
// SERPAPI_API_KEY). One GET of search.json?engine=google for the question. Google's AI Overview comes back in one of
// two ways (live probe, 2026-12-01): inline, as `ai_overview.text_blocks` and `ai_overview.references`; or as only
// `ai_overview.page_token`, which a second GET (engine=google_ai_overview&page_token=...) turns into the same
// `ai_overview` object. No `ai_overview` key means Google showed none. Each GET counts as one search against the
// SerpApi plan, so a follow-up check is 2 calls (GOOGLE_MONTHLY_CALL_LIMIT counts them, worker/lib/pipeline.js).
//
// The key goes in the query string (SerpApi's api_key); getJson's errors never carry the URL, and nothing here logs.
// Cost: 0 on the free plan, which is what a set GOOGLE_MONTHLY_CALL_LIMIT means (the free plan's 250 searches a
// month are why the limit exists); with no limit (a paid plan) each call is priced at the pricing.js fallback.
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

// GOOGLE_MONTHLY_CALL_LIMIT as a whole number: the Google AI Overviews provider calls allowed per UTC month across
// every account. Empty or 0 means no limit; anything else that is not a whole number also means no limit, and is
// logged once per isolate for each setting by the var's name (never its value).
const loggedLimits = new Set();
export function callLimit(env) {
  const value = env ? env.GOOGLE_MONTHLY_CALL_LIMIT : undefined;
  const s = String(value ?? '').trim();
  if (!s) return 0;
  if (/^\d{1,7}$/.test(s)) return Number(s);
  if (!loggedLimits.has(s)) {
    loggedLimits.add(s);
    console.error('google_limit_invalid', 'GOOGLE_MONTHLY_CALL_LIMIT');
  }
  return 0;
}

// The adapter contract (shared with dataforseo.js): fetchAiOverview(env, query, fetchFn, { country, language,
// timeoutMs }) returns { shown, text, references: [{ url, domain, title }], costMicros, model, calls }, or throws
// engineError('aioverview', code, retryable). `calls` (an addition to the plan's contract) is the provider calls made.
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
  const data = await getJson(ENGINE, url({ engine: 'google', q: query, gl: String(country).toLowerCase(), hl: language, google_domain: 'google.com' }), {}, fetchFn, wait);
  const cost = () => (callLimit(env) > 0 ? 0 : Math.ceil(calls * priceFor(ENGINE, PROVIDER).request * 1e6));
  const notShown = () => ({ shown: false, text: '', references: [], costMicros: cost(), model: PROVIDER, calls });
  if (typeof data.error === 'string' && data.error) {
    // "Google hasn't returned any results for this query.": a search with nothing on the page, so no overview either.
    if (/hasn't returned any results/i.test(data.error)) return notShown();
    throw engineError(ENGINE, 'provider_error');
  }
  let overview = data.ai_overview && typeof data.ai_overview === 'object' ? data.ai_overview : null;
  if (!overview) return notShown();
  if (!Array.isArray(overview.text_blocks) && typeof overview.page_token === 'string' && overview.page_token) {
    calls = 2;
    const more = await getJson(ENGINE, url({ engine: 'google_ai_overview', page_token: overview.page_token }), {}, fetchFn, wait);
    overview = more.ai_overview && typeof more.ai_overview === 'object' && Array.isArray(more.ai_overview.text_blocks) ? more.ai_overview : null;
    // Google offered an overview but it could not be read: a failure, not "not shown" (the token expires in minutes).
    if (!overview) throw engineError(ENGINE, 'followup_empty');
  }
  const text = overviewText(overview.text_blocks);
  if (!text) return notShown();
  return { shown: true, text, references: references(overview.references), costMicros: cost(), model: PROVIDER, calls };
}
