// Gemini: one plain generateContent call, no tools. The key goes in a header, never in the URL.
import { BLIND_SYSTEM } from '../anthropic.js';
import { postJson, finishAnswer, tokenUsage, engineError, configuredValue, pricedModel, MAX_OUTPUT_TOKENS } from './http.js';

const ENGINE = 'gemini';
export const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
export const geminiUrl = model => `${GEMINI_BASE}${encodeURIComponent(model)}:generateContent`;

// Returns { answer, usage, model, pricedAs } (model: the id the provider answered with; pricedAs: the id to cost it by), or null when the key or GEMINI_MODEL is empty.
// No candidate, or a block reason, is Error('gemini_blocked') and is not retryable.
export async function ask(env, prompt, fetchFn = fetch, { timeoutMs } = {}) {
  const key = configuredValue(env.GEMINI_API_KEY);
  const model = configuredValue(env.GEMINI_MODEL);
  if (!key || !model) return null;
  const data = await postJson(ENGINE, geminiUrl(model), { 'x-goog-api-key': key }, {
    systemInstruction: { parts: [{ text: BLIND_SYSTEM }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
  }, fetchFn, timeoutMs);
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
  return {
    answer: finishAnswer(ENGINE, text),
    usage: tokenUsage(meta.promptTokenCount, output),
    model: typeof data.modelVersion === 'string' && data.modelVersion ? data.modelVersion : model,
    pricedAs: pricedModel(model, data.modelVersion),
  };
}
