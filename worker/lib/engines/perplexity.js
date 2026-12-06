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
// Search mode adds this to the instructions. It asks about form only (how to show the pages it used), never what to
// answer or which businesses to name. Live (2026-12-03, 10 requests each way on four generic or fictional questions):
// without it 1 of 10 answers cited any source, with it 9 of 10 (3.1 cited sources an answer against 0.5); about 117
// words an answer against 121, and the same kind of answer. The links are reduced to their text in the stored answer.
export const PERPLEXITY_LINK_INSTRUCTION = 'Link the web pages you used as markdown links.';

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

// A URL's host, lowercased and without a leading "www.", or '' when it is not an http(s) URL.
function hostOf(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname.toLowerCase().replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}

// The sources the answer actually cites: the text's url annotations, those top-level `citations` entries that a [n]
// marker in the answer points at (1-based), and the markdown links written inline in the answer (the stored answer
// keeps only their text) whose host is the host of one of the response's own sources (sources(): annotations,
// citations, search results; "www." and the scheme ignored, so a matching URL always passes). A link whose host the
// response never returned is not cited: a brand question names the business's domain, and an answer can write that
// domain as a link without the search having found it (review 2026-12-03). With no marker, no entry of the top-level
// list counts. Never the search_results themselves, which are everything the search returned.
// Returns { cited, unmatched }: unmatched are the links left out, which ask() keeps among the returned sources.
function citedOnly(data, known) {
  const out = [];
  const unmatched = [];
  const markers = new Set();
  for (const item of Array.isArray(data.output) ? data.output : []) {
    for (const part of Array.isArray(item && item.content) ? item.content : []) {
      for (const a of Array.isArray(part && part.annotations) ? part.annotations : []) out.push(asSource(a));
      if (part && part.type === 'output_text' && typeof part.text === 'string') {
        for (const m of part.text.matchAll(/\[([^\]\n]*)\]\((https?:\/\/[^)\s]*)\)/g)) {
          const link = { url: m[2], title: m[1] };
          (known.has(hostOf(link.url)) ? out : unmatched).push(link);
        }
        for (const m of part.text.matchAll(/\[(\d{1,3})\](?!\()/g)) markers.add(Number(m[1]));
      }
    }
  }
  const list = Array.isArray(data.citations) ? data.citations : [];
  list.forEach((c, i) => { if (markers.has(i + 1)) out.push(asSource(c)); });
  return { cited: out.filter(Boolean), unmatched };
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
    instructions: search ? `${BLIND_SYSTEM} ${PERPLEXITY_LINK_INSTRUCTION}` : BLIND_SYSTEM,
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
  // Every link the answer wrote is stored: a matched one among the cited sources, an unmatched one among the returned.
  const returned = sources(data);
  const known = new Set(returned.map(r => hostOf(r.url)).filter(Boolean));
  const { cited, unmatched } = citedOnly(data, known);
  return { ...out, citations: cleanCitations([...returned, ...unmatched]), citedSources: cleanCitations(cited), searches: queryCount(data), searched: null };
}
