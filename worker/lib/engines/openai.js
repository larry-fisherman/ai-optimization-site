// ChatGPT (via API): one plain OpenAI Responses call, no tools, so no web search.
import { BLIND_SYSTEM } from '../anthropic.js';
import { postJson, finishAnswer, tokenUsage, responsesText, configuredValue, pricedModel } from './http.js';

const ENGINE = 'openai';
export const OPENAI_URL = 'https://api.openai.com/v1/responses';
// Small GPT models can spend output tokens on reasoning before they write, so the ceiling is higher than
// the other engines' and the effort is set low. usage.output_tokens includes the reasoning tokens.
export const OPENAI_MAX_OUTPUT_TOKENS = 800;

// Returns { answer, usage, model, pricedAs } (model: the id the provider answered with; pricedAs: the id to cost it by), or null when the key or OPENAI_MODEL is empty.
// A response with status "incomplete" (the ceiling was reached) is used as far as it got; no text at all
// is Error('openai_empty').
export async function ask(env, prompt, fetchFn = fetch, { timeoutMs } = {}) {
  const key = configuredValue(env.OPENAI_API_KEY);
  const model = configuredValue(env.OPENAI_MODEL);
  if (!key || !model) return null;
  const data = await postJson(ENGINE, OPENAI_URL, { Authorization: `Bearer ${key}` }, {
    model,
    instructions: BLIND_SYSTEM,
    input: prompt,
    max_output_tokens: OPENAI_MAX_OUTPUT_TOKENS,
    reasoning: { effort: 'low' },
  }, fetchFn, timeoutMs);
  const usage = data.usage || {};
  return {
    answer: finishAnswer(ENGINE, responsesText(data)),
    usage: tokenUsage(usage.input_tokens, usage.output_tokens),
    model: typeof data.model === 'string' && data.model ? data.model : model,
    pricedAs: pricedModel(model, data.model),
  };
}
