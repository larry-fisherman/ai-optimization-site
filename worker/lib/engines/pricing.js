// What a check costs, in micro-dollars (millionths of a US dollar).
//
// Figures as of 2026-11-15, Anthropic's as of 2026-11-03:
//   OpenAI      from the model's page on platform.openai.com
//   Gemini      gemini-3.5-flash-lite from third-party price trackers (rows stored before 2026-12-03 used it);
//               gemini-3.6-flash from Google's own page (https://ai.google.dev/gemini-api/docs/pricing, read
//               2026-12-03): $0.75 input and $3.75 output (thinking included) through 2026-12-31, then $1.50 and
//               $7.50 from 2027-01-01. The table holds the 2027 price, so this month's spend reads about double.
//   Anthropic   list price from Anthropic's model pricing table (2026-11-03), for prompts up to 100K tokens:
//               claude-haiku-5-5 $0.10 input, $0.50 output per million tokens
//   Perplexity  its responses report each call's real cost, which is used when present (about 400 micro-dollars
//               for a 150-word answer); the table figure is only the fallback. https://docs.perplexity.ai
//
// input and output: US dollars per million tokens. request: US dollars per call (0 when there is none).
export const PRICES = {
  anthropic: {
    'claude-haiku-5-5': { input: 0.10, output: 0.50, request: 0 },
  },
  openai: {
    'gpt-5.4-nano': { input: 0.20, output: 1.25, request: 0 },
  },
  gemini: {
    'gemini-3.5-flash-lite': { input: 0.30, output: 2.50, request: 0 },
    'gemini-3.6-flash': { input: 1.50, output: 7.50, request: 0 },
  },
  perplexity: {
    'perplexity/sonar': { input: 1.00, output: 1.00, request: 0.005 },
  },
  // Google AI Overviews (Phase 12D): priced per provider call, keyed by the provider (the adapters' `model`). These are
  // fallbacks only: the SerpApi adapter uses SERPAPI_COST_USD_PER_CALL ("0" on the free plan) and DataForSEO
  // reports each task's cost. ESTIMATES as of 2026-11-23: SerpApi paid plans about $0.009 to $0.015 a search ($0.01
  // here, which keeps DEFAULT_PRICE dearer than every listed price), DataForSEO about $0.004 a live advanced call.
  aioverview: {
    serpapi: { input: 0, output: 0, request: 0.01 },
    dataforseo: { input: 0, output: 0, request: 0.004 },
  },
};

// A model that is not in the table is priced high on purpose, so a cost cap trips early rather than late.
export const DEFAULT_PRICE = { input: 5.00, output: 25.00, request: 0.01 };

// Web search mode (Phase 7b): US dollars per search, on top of the tokens (a search's results are billed as
// input tokens at the model's rate). ESTIMATES, best-known list prices as of 2026-11-19, to be confirmed against
// each provider's billing page before go-live:
//   anthropic   web search tool, $10 per 1,000 searches (usage.server_tool_use.web_search_requests)
//   openai      web search tool calls, $10 per 1,000 calls (each web_search_call output item)
//   gemini      grounding with Google Search, $14 per 1,000 search queries (groundingMetadata.webSearchQueries;
//               Google's page, 2026-12-03: each query is charged, after 5,000 free a month shared across Gemini 3
//               models, which the table ignores; at most 1,500 grounded requests a day)
//   perplexity  0 here: its API reports each call's real cost (usage.cost.total_cost), which wins. Live on
//               2026-11-19: about $0.005 a search check (tool_calls_cost $0.0025 of a $0.00489 total) and about
//               $0.0004 a plain one. Its table fallback above ($0.005 a request) covers either.
//   aioverview  0 here: a Google AI Overviews call is the search, priced per call above (Phase 12D).
// An engine not listed gets the dearest fee.
export const SEARCH_FEES = { anthropic: 0.010, openai: 0.010, gemini: 0.014, perplexity: 0, aioverview: 0 };
export const DEFAULT_SEARCH_FEE = 0.014;
export const searchFeeFor = engine => (Object.hasOwn(SEARCH_FEES, engine) ? SEARCH_FEES[engine] : DEFAULT_SEARCH_FEE);

// Providers answer with dated ids (for example "gpt-5.4-nano-2026-03-17" for "gpt-5.4-nano"), so the exact id
// is tried first and then the longest table key the id is a dated form of: the key plus "-YYYY-MM-DD" or
// "-YYYYMMDD" and nothing else. A sibling model ("perplexity/sonar-pro") is not a dated form and gets the default.
const DATE_SUFFIX = /^-(?:\d{4}-\d{2}-\d{2}|\d{8})$/;

export function priceFor(engine, model) {
  const table = Object.hasOwn(PRICES, engine) ? PRICES[engine] : null;
  if (!table) return DEFAULT_PRICE;
  const id = String(model ?? '');
  if (Object.hasOwn(table, id)) return table[id];
  let best = '';
  for (const key of Object.keys(table)) {
    if (id.startsWith(key) && key.length > best.length && DATE_SUFFIX.test(id.slice(key.length))) best = key;
  }
  return best ? table[best] : DEFAULT_PRICE;
}

// usage: { inputTokens, outputTokens, costMicros? }. A cost the provider reported itself (costMicros) wins;
// otherwise tokens times the table price plus any per-request fee, plus `searches` (searches or queries billed
// in web search mode) times the engine's search fee, rounded up to a whole micro-dollar.
export function estimateCostMicros(engine, model, usage, searches = 0) {
  const u = usage || {};
  if (Number.isFinite(u.costMicros) && u.costMicros >= 0) return Math.ceil(u.costMicros);
  const p = priceFor(engine, model);
  const tokens = v => (Number.isFinite(v) && v > 0 ? v : 0);
  // Dollars per million tokens times tokens is already micro-dollars.
  return Math.ceil(tokens(u.inputTokens) * p.input + tokens(u.outputTokens) * p.output + p.request * 1e6
    + tokens(searches) * searchFeeFor(engine) * 1e6);
}
