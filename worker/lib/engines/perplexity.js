// Perplexity: its Agent API (POST /v1/responses). The old /chat/completions endpoint is retired. It searches the
// web only when its web_search tool is sent (live, 2026-11-19: with no tools, perplexity/sonar answered from its own
// knowledge with no search_results item and empty annotations). So plain mode (the owner's probe --plain only) sends
// no tools, and search mode (every daily check, Phase 12A-2) sends tools: [{ type: 'web_search' }] and keeps the sources.
// The model id needs its prefix ("perplexity/sonar"): the bare "sonar" is refused with 400.
import { BLIND_SYSTEM } from '../anthropic.js';
import {
  postJson, finishAnswer, tokenUsage, responsesText, configuredValue, pricedModel, MAX_OUTPUT_TOKENS, timeoutFor, cleanCitations,
  stripMarkdownLinks,
} from './http.js';

const ENGINE = 'perplexity';
export const PERPLEXITY_URL = 'https://api.perplexity.ai/v1/responses';

// A source as { url, title }: a URL string, or an object with url (or link, defensively) and title.
const asSource = s => (typeof s === 'string' ? { url: s }
  : s && typeof s === 'object' ? { url: typeof s.url === 'string' ? s.url : s.link, title: s.title } : null);

// Whatever sources the response carries, cited ones first: url annotations on the message text, then the results
// of search_results output items, then top-level `citations` and `search_results`. Results with no http(s) URL are
// dropped by cleanCitations.
function sources(data) {
  const cited = [];
  const found = [];
  for (const item of Array.isArray(data.output) ? data.output : []) {
    if (!item) continue;
    for (const part of Array.isArray(item.content) ? item.content : []) {
      for (const a of Array.isArray(part && part.annotations) ? part.annotations : []) cited.push(asSource(a));
    }
    if (item.type === 'search_results') for (const r of Array.isArray(item.results) ? item.results : []) found.push(asSource(r));
  }
  for (const c of Array.isArray(data.citations) ? data.citations : []) cited.push(asSource(c));
  for (const r of Array.isArray(data.search_results) ? data.search_results : []) found.push(asSource(r));
  return [...cited, ...found].filter(Boolean);
}

// The sources the answer actually cites: the text's url annotations, the markdown links written inline in the
// answer (the stored answer keeps only their text), and those top-level `citations` entries that a [n] marker in
// the answer points at (1-based). With no marker, no entry of the top-level list counts. Never the search_results,
// which are everything the search returned.
function citedOnly(data) {
  const out = [];
  const markers = new Set();
  for (const item of Array.isArray(data.output) ? data.output : []) {
    for (const part of Array.isArray(item && item.content) ? item.content : []) {
      for (const a of Array.isArray(part && part.annotations) ? part.annotations : []) out.push(asSource(a));
      if (part && part.type === 'output_text' && typeof part.text === 'string') {
        for (const m of part.text.matchAll(/\[([^\]\n]*)\]\((https?:\/\/[^)\s]*)\)/g)) out.push({ url: m[2], title: m[1] });
        for (const m of part.text.matchAll(/\[(\d{1,3})\](?!\()/g)) markers.add(Number(m[1]));
      }
    }
  }
  const list = Array.isArray(data.citations) ? data.citations : [];
  list.forEach((c, i) => { if (markers.has(i + 1)) out.push(asSource(c)); });
  return out.filter(Boolean);
}

// The queries the search_results items list; 1 when none are listed (a search request searches at least once).
function queryCount(data) {
  const n = (Array.isArray(data.output) ? data.output : [])
    .filter(item => item && item.type === 'search_results' && Array.isArray(item.queries))
    .reduce((t, item) => t + item.queries.length, 0);
  return n > 0 ? n : 1;
}

// Returns { answer, usage, model, pricedAs } (model: the id the provider answered with; pricedAs: the id to cost it by), or null when the key or PERPLEXITY_MODEL is empty.
// usage.costMicros is the cost Perplexity reports for the call (usage.cost.total_cost, US dollars), when it does;
// with search that includes its tool_calls_cost (about $0.005 a check, against about $0.0004 plain).
// With { search: true } the answer's markdown links are reduced to their text, and it also returns citations and
// searches (the search_results items' queries, or 1).
export async function ask(env, prompt, fetchFn = fetch, { timeoutMs, search = false } = {}) {
  const key = configuredValue(env.PERPLEXITY_API_KEY);
  const model = configuredValue(env.PERPLEXITY_MODEL);
  if (!key || !model) return null;
  const body = {
    model,
    instructions: BLIND_SYSTEM,
    input: prompt,
    max_output_tokens: MAX_OUTPUT_TOKENS,
  };
  if (search) body.tools = [{ type: 'web_search' }];
  const data = await postJson(ENGINE, PERPLEXITY_URL, { Authorization: `Bearer ${key}` }, body, fetchFn, timeoutFor(timeoutMs, search));
  const raw = data.usage || {};
  const usage = tokenUsage(raw.input_tokens, raw.output_tokens);
  const cost = raw.cost || {};
  const dollars = cost.total_cost;
  if (Number.isFinite(dollars) && dollars >= 0 && (cost.currency === undefined || cost.currency === 'USD')) {
    usage.costMicros = Math.round(dollars * 1e6);
  }
  const out = {
    answer: finishAnswer(ENGINE, search ? stripMarkdownLinks(responsesText(data)) : responsesText(data)),
    usage,
    model: typeof data.model === 'string' && data.model ? data.model : model,
    pricedAs: pricedModel(model, data.model),
  };
  if (!search) return out;
  // searched: Perplexity does not report a search count it can be held to (queryCount assumes 1), so null.
  return { ...out, citations: cleanCitations(sources(data)), citedSources: cleanCitations(citedOnly(data)), searches: queryCount(data), searched: null };
}
