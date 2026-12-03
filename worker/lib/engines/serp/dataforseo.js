// Google AI Overviews through DataForSEO (Phase 12D): the second adapter, written and off. It is switched on with
// GOOGLE_AI_PROVIDER "dataforseo" and the secrets DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD (the API credentials, not
// the website login). One POST to the live Google organic SERP, advanced, for the United States (location_code 2840)
// in English, asking for the AI Overview to be loaded (load_async_ai_overview). The overview is the result item of
// type 'ai_overview'; no such item means Google showed none. The cost is the one DataForSEO reports for the task
// (US dollars), else the pricing.js fallback. One call per check.
// NOT VERIFIED LIVE: no DataForSEO account exists yet (2026-12-01); the request and response shapes follow its
// documentation. Probe it (tools/admin.mjs probe aioverview "<question>") before switching it on.
import { postJson, engineError, configuredValue, hostDomain, SEARCH_TIMEOUT_MS } from '../http.js';
import { priceFor } from '../pricing.js';

const ENGINE = 'aioverview';
export const DATAFORSEO_URL = 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced';
export const PROVIDER = 'dataforseo';
// DataForSEO's location code for the United States.
export const LOCATION_US = 2840;

const str = v => (typeof v === 'string' ? v.replace(/[ \t]+/g, ' ').trim() : '');
const domainOf = url => { try { return hostDomain(new URL(url).hostname); } catch { return ''; } };

// The overview's text from its elements, in order: each element's title, then its text; a table element's rows with
// " | " between cells. Falls back to the item's own markdown or text.
export function overviewText(item) {
  const lines = [];
  for (const el of Array.isArray(item.items) ? item.items : []) {
    if (!el || typeof el !== 'object') continue;
    if (str(el.title)) lines.push(str(el.title));
    if (typeof el.text === 'string' && el.text.trim()) lines.push(el.text.trim());
    const rows = el.table && Array.isArray(el.table.table_content) ? el.table.table_content : [];
    for (const row of rows) if (Array.isArray(row)) lines.push(row.map(str).filter(Boolean).join(' | '));
  }
  const text = lines.filter(Boolean).join('\n');
  if (text) return text;
  return typeof item.markdown === 'string' ? item.markdown.trim() : typeof item.text === 'string' ? item.text.trim() : '';
}

const references = item => {
  const all = [...(Array.isArray(item.references) ? item.references : []),
    ...(Array.isArray(item.items) ? item.items : []).flatMap(el => (el && Array.isArray(el.references) ? el.references : []))];
  return all.filter(r => r && typeof r.url === 'string')
    .map(r => ({ url: r.url, domain: str(r.domain) ? hostDomain(r.domain) : domainOf(r.url), title: str(r.title) }));
};

// DataForSEO's own status codes: 20000 is ok. Throttling (40202) and its server errors (50000 and up) are worth another
// attempt; anything else (no balance 40200, bad credentials 401xx, a bad task 40501 ...) is not.
const statusError = code => engineError(ENGINE, `status_${Number(code) || 0}`, Number(code) === 40202 || Number(code) >= 50000);

// The adapter contract: see serpapi.js. Returns null when DATAFORSEO_LOGIN or DATAFORSEO_PASSWORD is empty.
export async function fetchAiOverview(env, query, fetchFn = fetch, { country = 'US', language = 'en', timeoutMs } = {}) {
  const login = configuredValue(env && env.DATAFORSEO_LOGIN);
  const password = configuredValue(env && env.DATAFORSEO_PASSWORD);
  if (!login || !password) return null;
  if (String(country).toUpperCase() !== 'US') throw engineError(ENGINE, 'unsupported_country');
  const body = [{ keyword: query, location_code: LOCATION_US, language_code: language, device: 'desktop', load_async_ai_overview: true }];
  const data = await postJson(ENGINE, DATAFORSEO_URL, { Authorization: `Basic ${btoa(`${login}:${password}`)}` }, body, fetchFn, timeoutMs ?? SEARCH_TIMEOUT_MS);
  if (data.status_code !== undefined && data.status_code !== 20000) throw statusError(data.status_code);
  const task = Array.isArray(data.tasks) ? data.tasks[0] : null;
  if (!task || typeof task !== 'object') throw engineError(ENGINE, 'bad_response');
  if (task.status_code !== 20000) throw statusError(task.status_code);
  const dollars = Number.isFinite(task.cost) ? task.cost : Number.isFinite(data.cost) ? data.cost : null;
  const costMicros = dollars !== null && dollars >= 0 ? Math.ceil(dollars * 1e6) : Math.ceil(priceFor(ENGINE, PROVIDER).request * 1e6);
  const result = Array.isArray(task.result) ? task.result[0] : null;
  const item = result && Array.isArray(result.items) ? result.items.find(i => i && i.type === 'ai_overview') : null;
  const notShown = { shown: false, text: '', references: [], costMicros, model: PROVIDER, calls: 1 };
  if (!item) return notShown;
  const text = overviewText(item);
  // Google offered an overview that could not be read: a failure, never "not shown" (as serpapi.js).
  if (!text) throw Object.assign(engineError(ENGINE, 'overview_unreadable'), { calls: 1, costMicros });
  return { shown: true, text, references: references(item), costMicros, model: PROVIDER, calls: 1 };
}
