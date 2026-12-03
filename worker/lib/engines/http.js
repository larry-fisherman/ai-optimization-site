// Shared by the four engine clients: one JSON POST with a timeout, and errors that never carry a key or a prompt.
export const ENGINE_TIMEOUT_MS = 20000;
// Web search mode (Phase 7b): a search and the longer answer take more time.
export const SEARCH_TIMEOUT_MS = 45000;
export const MAX_CITATIONS = 20;
export const MAX_CITATION_URL = 2000;
export const MAX_CITATION_TITLE = 300;
export const MAX_ANSWER = 4000;
// About 150 words (BLIND_SYSTEM asks for that) with room to spare.
export const MAX_OUTPUT_TOKENS = 500;

// Error('<engine>_<code>'), e.g. openai_429. retryable: worth another attempt later (429, 5xx, timeout, network).
export function engineError(engine, code, retryable = false) {
  const err = new Error(`${engine}_${code}`);
  err.retryable = retryable;
  return err;
}

const isEngineError = (e, engine) => e instanceof Error && typeof e.retryable === 'boolean' && e.message.startsWith(`${engine}_`);

// A 429's Retry-After in whole seconds as { retryAfterMs }, or {} (no header, or a date, which no provider here sends).
const retryAfter = res => {
  const s = res.status === 429 && res.headers ? String(res.headers.get('retry-after') ?? '').trim() : '';
  return /^\d{1,5}$/.test(s) ? { retryAfterMs: Number(s) * 1000 } : {};
};

// POSTs `body` as JSON and returns the parsed response. The timeout covers reading the body too.
// Throws engineError only: <engine>_<status>, <engine>_timeout, <engine>_network or <engine>_bad_response.
export async function postJson(engine, url, headers, body, fetchFn = fetch, timeoutMs = ENGINE_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Object.assign(engineError(engine, res.status, res.status === 429 || res.status >= 500), retryAfter(res));
    let data;
    try { data = await res.json(); } catch (e) {
      if (ctrl.signal.aborted) throw e;
      throw engineError(engine, 'bad_response');
    }
    if (!data || typeof data !== 'object') throw engineError(engine, 'bad_response');
    return data;
  } catch (e) {
    if (isEngineError(e, engine)) throw e;
    // The original error is dropped on purpose: its message can hold a URL or request detail.
    throw engineError(engine, ctrl.signal.aborted ? 'timeout' : 'network', true);
  } finally {
    clearTimeout(timer);
  }
}

// GETs `url` and returns the parsed JSON, with postJson's timeout and errors (Phase 12D: the SerpApi adapter). The URL
// may carry a key in its query string: like postJson, no error ever carries the URL or the original error.
export async function getJson(engine, url, headers = {}, fetchFn = fetch, timeoutMs = ENGINE_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { method: 'GET', signal: ctrl.signal, headers: { accept: 'application/json', ...headers } });
    if (!res.ok) throw engineError(engine, res.status, res.status === 429 || res.status >= 500);
    let data;
    try { data = await res.json(); } catch (e) {
      if (ctrl.signal.aborted) throw e;
      throw engineError(engine, 'bad_response');
    }
    if (!data || typeof data !== 'object') throw engineError(engine, 'bad_response');
    return data;
  } catch (e) {
    if (isEngineError(e, engine)) throw e;
    throw engineError(engine, ctrl.signal.aborted ? 'timeout' : 'network', true);
  } finally {
    clearTimeout(timer);
  }
}

// The stored answer: trimmed and cut to 4,000 characters. Throws <engine>_empty when there is no text.
export function finishAnswer(engine, text) {
  const answer = String(text ?? '').trim().slice(0, MAX_ANSWER);
  if (!answer) throw engineError(engine, 'empty');
  return answer;
}

const count = v => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
export const tokenUsage = (input, output) => ({ inputTokens: count(input), outputTokens: count(output) });

// Text of a Responses-style reply (OpenAI and Perplexity): every output_text part of every output item,
// in order. Reasoning items, citations and search results are skipped.
export function responsesText(data) {
  const parts = [];
  for (const item of Array.isArray(data.output) ? data.output : []) {
    for (const part of Array.isArray(item && item.content) ? item.content : []) {
      if (part && part.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
    }
  }
  return parts.join('\n');
}

export const configuredValue = v => String(v ?? '').trim();

// The id a call is priced by. Providers answer with a dated id for the model that was asked for; when the
// returned id is the configured one plus only a date ("-2026-03-17" or "-20260317"), the configured id is used.
// Any other returned id is priced as itself (pricing.js then tries the exact id and the longest matching prefix).
export function pricedModel(configuredModel, returned) {
  const id = typeof returned === 'string' && returned ? returned : configuredModel;
  if (id.startsWith(configuredModel) && /^(?:-\d{4}-\d{2}-\d{2}|-\d{8})?$/.test(id.slice(configuredModel.length))) return configuredModel;
  return id;
}

// The timeout for a call: the caller's, else 45 s in search mode and 20 s in plain mode.
export const timeoutFor = (timeoutMs, search) => timeoutMs ?? (search ? SEARCH_TIMEOUT_MS : ENGINE_TIMEOUT_MS);

// A hostname as stored: lowercased, without a trailing dot or a leading "www.".
export const hostDomain = host => String(host ?? '').trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');

// A search answer's sources, as stored: [{ url, domain, title }], at most MAX_CITATIONS, in the order given,
// without repeats of a URL. A URL must be http(s), at most MAX_CITATION_URL characters and carry no credentials;
// anything else is dropped. domain is the URL's hostname (hostDomain), or, with `domainFromTitle` (Gemini, whose
// URLs are opaque Google redirects and whose titles are the source's domain), the title the same way. title is
// trimmed to MAX_CITATION_TITLE characters ('' when there is none). `raw` items: { url, title }.
export function cleanCitations(raw, { domainFromTitle = false } = {}) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (out.length >= MAX_CITATIONS) break;
    const given = item && typeof item.url === 'string' ? item.url.trim() : '';
    if (!given || given.length > MAX_CITATION_URL) continue;
    let u;
    try { u = new URL(given); } catch { continue; }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !u.hostname) continue;
    const url = u.href;
    if (url.length > MAX_CITATION_URL || seen.has(url)) continue;
    const title = typeof item.title === 'string' ? item.title.replace(/\s+/g, ' ').trim().slice(0, MAX_CITATION_TITLE) : '';
    seen.add(url);
    out.push({ url, domain: domainFromTitle ? hostDomain(title).slice(0, 253) : hostDomain(u.hostname), title });
  }
  return out;
}

// A search answer that cites inline as markdown links (ChatGPT, Perplexity), e.g. "Sample Ledger Co.
// ([sampleledger.example](https://...))": the stored answer keeps each link's text only; the URLs are kept as citations.
export const stripMarkdownLinks = text => String(text ?? '').replace(/\[([^\]\n]*)\]\((?:https?:\/\/)[^)\s]*\)/g, '$1');

// A number of searches as billed: a whole number of at least 0 (anything else is 0).
export const searchCount = v => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
