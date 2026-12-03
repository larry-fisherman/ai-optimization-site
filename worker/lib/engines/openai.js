// ChatGPT (via API): one OpenAI Responses call. Plain mode has no tools, so no web search; search mode (Phase 7b)
// adds OpenAI's web search tool.
import { BLIND_SYSTEM } from '../anthropic.js';
import {
  postJson, finishAnswer, tokenUsage, responsesText, configuredValue, pricedModel, timeoutFor, cleanCitations, stripMarkdownLinks,
} from './http.js';

export { stripMarkdownLinks };

const ENGINE = 'openai';
export const OPENAI_URL = 'https://api.openai.com/v1/responses';
// Small GPT models can spend output tokens on reasoning before they write, so the ceiling is higher than
// the other engines' and the effort is set low. usage.output_tokens includes the reasoning tokens.
export const OPENAI_MAX_OUTPUT_TOKENS = 800;
// Search mode: the search results and the longer answer need more room.
export const OPENAI_SEARCH_MAX_OUTPUT_TOKENS = 2000;

// OpenAI tags the links it cites with utm_source=openai; the stored URL is the source's own.
function untagged(url) {
  try {
    const u = new URL(url);
    if (u.searchParams.get('utm_source') !== 'openai') return url;
    u.searchParams.delete('utm_source');
    return u.href;
  } catch {
    return url;
  }
}

// Returns { answer, usage, model, pricedAs } (model: the id the provider answered with; pricedAs: the id to cost it by), or null when the key or OPENAI_MODEL is empty.
// With { search: true } it also returns citations (the message's url annotations, without utm_source=openai) and
// searches (the web_search_call items in the output).
// A response with status "incomplete" (the ceiling was reached) is used as far as it got; no text at all
// is Error('openai_empty').
export async function ask(env, prompt, fetchFn = fetch, { timeoutMs, search = false } = {}) {
  const key = configuredValue(env.OPENAI_API_KEY);
  const model = configuredValue(env.OPENAI_MODEL);
  if (!key || !model) return null;
  const body = {
    model,
    instructions: BLIND_SYSTEM,
    input: prompt,
    max_output_tokens: search ? OPENAI_SEARCH_MAX_OUTPUT_TOKENS : OPENAI_MAX_OUTPUT_TOKENS,
    reasoning: { effort: 'low' },
  };
  // Required, not only offered: offered, most category answers came without a search (staging, a week to 2026-12-02).
  // web_search is the only tool, so requiring a tool requires a search.
  if (search) Object.assign(body, { tools: [{ type: 'web_search' }], tool_choice: 'required' });
  const data = await postJson(ENGINE, OPENAI_URL, { Authorization: `Bearer ${key}` }, body, fetchFn, timeoutFor(timeoutMs, search));
  const usage = data.usage || {};
  const out = {
    answer: finishAnswer(ENGINE, search ? stripMarkdownLinks(responsesText(data)) : responsesText(data)),
    usage: tokenUsage(usage.input_tokens, usage.output_tokens),
    model: typeof data.model === 'string' && data.model ? data.model : model,
    pricedAs: pricedModel(model, data.model),
  };
  if (!search) return out;
  const output = Array.isArray(data.output) ? data.output : [];
  const raw = [];
  // The markdown links written inline in the answer text: cited too (for citedSources only).
  const inline = [];
  for (const item of output) {
    for (const part of Array.isArray(item && item.content) ? item.content : []) {
      if (part && part.type === 'output_text' && typeof part.text === 'string') {
        for (const m of part.text.matchAll(/\[([^\]\n]*)\]\((https?:\/\/[^)\s]*)\)/g)) inline.push({ url: untagged(m[2]), title: m[1] });
      }
    }
  }
  for (const item of output) {
    if (!item || item.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      for (const a of Array.isArray(part && part.annotations) ? part.annotations : []) {
        if (a && typeof a.url === 'string') raw.push({ url: untagged(a.url), title: a.title });
      }
    }
  }
  const searches = output.filter(item => item && item.type === 'web_search_call').length;
  // citedSources: the message's url_citation annotations (the sources the answer cites, the same list as
  // citations) and the markdown links written inline in its text. searched: the output lists every web_search_call,
  // so none means no search (false).
  return {
    ...out, citations: cleanCitations(raw), citedSources: cleanCitations([...raw, ...inline]), searches,
    searched: Array.isArray(data.output) ? searches > 0 : null,
  };
}
