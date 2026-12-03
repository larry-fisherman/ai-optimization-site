// Claude, the default and first engine: one Messages call. Plain mode has no tools; search mode (Phase 7b) adds
// Anthropic's basic web search tool, limited to one search. The newer web_search_20260209 runs its search through a
// code-execution sandbox, which with max_uses 1 sometimes left no search for the answer and gave no citations
// (live, 2026-11-19), so the basic web_search_20250305 is used. Separate from callClaude (worker/lib/anthropic.js), which the
// free preview uses and which does not return usage.
import { ANTHROPIC_URL, BLIND_SYSTEM } from '../anthropic.js';
import {
  postJson, finishAnswer, tokenUsage, configuredValue, pricedModel, MAX_OUTPUT_TOKENS, timeoutFor, cleanCitations, searchCount,
} from './http.js';

const ENGINE = 'anthropic';
// Search mode: the tool, one search at most (each search is billed), and room for the longer answer. Thinking is
// left at the model's default.
export const ANTHROPIC_SEARCH_TOOL = Object.freeze({ type: 'web_search_20250305', name: 'web_search', max_uses: 1 });
export const ANTHROPIC_SEARCH_MAX_TOKENS = 1500;
// The tool is forced: offered only, Claude answered about a quarter of category answers without searching (staging, a
// week of checks to 2026-12-02). Forced, it searches once and then writes its cited answer (live, 2026-12-02).
export const ANTHROPIC_SEARCH_CHOICE = Object.freeze({ type: 'tool', name: 'web_search' });

// Returns { answer, usage, model, pricedAs } (model: the id the provider answered with; pricedAs: the id to cost it by), or null when the key or ANTHROPIC_RUN_MODEL is empty (unconfigured means off).
// With { search: true } it also returns citations ([{ url, domain, title }]: the text blocks' inline citations
// first, then every result of the web_search_tool_result blocks, so a search with no inline citation still records
// its sources) and searches (usage.server_tool_use.web_search_requests). A search answer comes as several text blocks between tool
// blocks; they are concatenated as they are.
// Throws Error('anthropic_<status>') and friends, with retryable set; see http.js.
export async function ask(env, prompt, fetchFn = fetch, { timeoutMs, search = false } = {}) {
  const key = configuredValue(env.ANTHROPIC_API_KEY);
  const model = configuredValue(env.ANTHROPIC_RUN_MODEL);
  if (!key || !model) return null;
  const body = {
    model,
    max_tokens: search ? ANTHROPIC_SEARCH_MAX_TOKENS : MAX_OUTPUT_TOKENS,
    system: BLIND_SYSTEM,
    messages: [{ role: 'user', content: prompt }],
  };
  if (search) Object.assign(body, { tools: [{ ...ANTHROPIC_SEARCH_TOOL }], tool_choice: { ...ANTHROPIC_SEARCH_CHOICE } });
  const data = await postJson(ENGINE, ANTHROPIC_URL, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body, fetchFn, timeoutFor(timeoutMs, search));
  const blocks = (Array.isArray(data.content) ? data.content : []).filter(b => b && b.type === 'text' && typeof b.text === 'string');
  const text = blocks.map(b => b.text).join(search ? '' : '\n');
  const usage = data.usage || {};
  const out = {
    answer: finishAnswer(ENGINE, text),
    usage: tokenUsage(usage.input_tokens, usage.output_tokens),
    model: typeof data.model === 'string' && data.model ? data.model : model,
    pricedAs: pricedModel(model, data.model),
  };
  if (!search) return out;
  const inline = blocks.flatMap(b => (Array.isArray(b.citations) ? b.citations : []));
  const results = (Array.isArray(data.content) ? data.content : [])
    .filter(b => b && b.type === 'web_search_tool_result' && Array.isArray(b.content)).flatMap(b => b.content);
  const raw = [...inline, ...results].map(c => ({ url: c && c.url, title: c && c.title }));
  const server = usage.server_tool_use || {};
  // citedSources: the sources the answer actually cites, its text blocks' inline citations only (not every search
  // result), for the Recognised rule. searched: from usage.server_tool_use.web_search_requests when usage gives it
  // (above 0), else from the content: a server_tool_use or web_search_tool_result block means it searched, none
  // means it did not.
  const reported = usage.server_tool_use && Number.isFinite(server.web_search_requests);
  const searchBlocks = (Array.isArray(data.content) ? data.content : [])
    .some(b => b && (b.type === 'server_tool_use' || b.type === 'web_search_tool_result'));
  return {
    ...out,
    citations: cleanCitations(raw),
    citedSources: cleanCitations(inline.map(c => ({ url: c && c.url, title: c && c.title }))),
    searches: searchCount(server.web_search_requests),
    searched: reported ? server.web_search_requests > 0 : searchBlocks,
  };
}
