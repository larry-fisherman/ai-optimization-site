// Gemini: one generateContent call. Plain mode has no tools; search mode (Phase 7b) adds grounding with Google
// Search. The key goes in a header, never in the URL.
import { BLIND_SYSTEM } from '../anthropic.js';
import {
  postJson, finishAnswer, tokenUsage, engineError, configuredValue, pricedModel, MAX_OUTPUT_TOKENS, timeoutFor, cleanCitations,
} from './http.js';

const ENGINE = 'gemini';
export const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
// Gemini has no way to force its Google Search tool, so search mode adds this to the system text. It says to search,
// never what to answer. Live (2026-12-02) it made the questions about a field search; on gemini-3.5-flash-lite a
// question about a name Gemini did not know still came back without a search (0 of 4), and so did 3 of 4 with the
// instruction also in the question (2026-12-03). GEMINI_MODEL is therefore gemini-3.6-flash (2026-12-03): with this
// instruction it searched for 8 of 8 made-up names. An answer without a search stays skipped (no_search_used).
export const GEMINI_SEARCH_INSTRUCTION = 'Always use Google Search before you answer, even when you think you already know the answer or that there is nothing to find.';
// Search mode: gemini-3.6-flash thinks before it answers and its thinking counts against maxOutputTokens. At 500 a
// third of the live answers stopped at the limit, one after 5 words and without a search; at 2,000 none did (6 of 6
// finished, 430 to 1,040 tokens with thinking). A lower thinking level searched less (1 of 4 made-up names), so it is
// left at the model's default.
export const GEMINI_SEARCH_MAX_OUTPUT_TOKENS = 2000;
export const geminiUrl = model => `${GEMINI_BASE}${encodeURIComponent(model)}:generateContent`;

// Returns { answer, usage, model, pricedAs } (model: the id the provider answered with; pricedAs: the id to cost it by), or null when the key or GEMINI_MODEL is empty.
// With { search: true } it also returns citations (groundingMetadata.groundingChunks: the URL is an opaque Google
// redirect, so the chunk's title, which is the source's domain, is stored as the domain) and searches (the number
// of groundingMetadata.webSearchQueries, which is what grounding bills).
// No candidate, or a block reason, is Error('gemini_blocked') and is not retryable.
export async function ask(env, prompt, fetchFn = fetch, { timeoutMs, search = false } = {}) {
  const key = configuredValue(env.GEMINI_API_KEY);
  const model = configuredValue(env.GEMINI_MODEL);
  if (!key || !model) return null;
  const body = {
    systemInstruction: { parts: [{ text: search ? `${BLIND_SYSTEM} ${GEMINI_SEARCH_INSTRUCTION}` : BLIND_SYSTEM }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens: search ? GEMINI_SEARCH_MAX_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS },
  };
  if (search) body.tools = [{ google_search: {} }];
  const data = await postJson(ENGINE, geminiUrl(model), { 'x-goog-api-key': key }, body, fetchFn, timeoutFor(timeoutMs, search));
  const candidate = Array.isArray(data.candidates) ? data.candidates[0] : null;
  if (!candidate || (data.promptFeedback && data.promptFeedback.blockReason)) throw engineError(ENGINE, 'blocked');
  const parts = candidate.content && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
  const text = parts.filter(p => p && typeof p.text === 'string' && !p.thought).map(p => p.text).join('\n');
  if (!text.trim() && ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(candidate.finishReason)) {
    throw engineError(ENGINE, 'blocked');
  }
  const meta = data.usageMetadata || {};
  // Thinking tokens, when a model reports them, are billed as output.
  const output = (Number(meta.candidatesTokenCount) || 0) + (Number(meta.thoughtsTokenCount) || 0);
  const out = {
    answer: finishAnswer(ENGINE, text),
    usage: tokenUsage(meta.promptTokenCount, output),
    model: typeof data.modelVersion === 'string' && data.modelVersion ? data.modelVersion : model,
    pricedAs: pricedModel(model, data.modelVersion),
  };
  if (!search) return out;
  const grounding = candidate.groundingMetadata || {};
  const raw = (Array.isArray(grounding.groundingChunks) ? grounding.groundingChunks : [])
    .map(chunk => (chunk && chunk.web ? { url: chunk.web.uri, title: chunk.web.title } : null)).filter(Boolean);
  const queries = Array.isArray(grounding.webSearchQueries) ? grounding.webSearchQueries.length : 0;
  // citedSources: the grounding chunks a groundingSupports entry points at (the sources the text actually rests
  // on), not every chunk retrieved. searched: no grounding metadata or no search query means no search (false).
  const chunks = Array.isArray(grounding.groundingChunks) ? grounding.groundingChunks : [];
  const used = new Set((Array.isArray(grounding.groundingSupports) ? grounding.groundingSupports : [])
    .flatMap(s => (s && Array.isArray(s.groundingChunkIndices) ? s.groundingChunkIndices : [])));
  const usedRaw = chunks.filter((chunk, i) => used.has(i) && chunk && chunk.web).map(chunk => ({ url: chunk.web.uri, title: chunk.web.title }));
  return {
    ...out,
    citations: cleanCitations(raw, { domainFromTitle: true }),
    citedSources: cleanCitations(usedRaw, { domainFromTitle: true }),
    searches: queries,
    searched: queries > 0,
  };
}
