// Claude, the default and first engine: one plain Messages call, no tools. Separate from callClaude
// (worker/lib/anthropic.js), which the free preview uses and which does not return usage.
import { ANTHROPIC_URL, BLIND_SYSTEM } from '../anthropic.js';
import { postJson, finishAnswer, tokenUsage, configuredValue, pricedModel, MAX_OUTPUT_TOKENS } from './http.js';

const ENGINE = 'anthropic';

// Returns { answer, usage, model, pricedAs } (model: the id the provider answered with; pricedAs: the id to cost it by), or null when the key or ANTHROPIC_RUN_MODEL is empty (unconfigured means off).
// Throws Error('anthropic_<status>') and friends, with retryable set; see http.js.
export async function ask(env, prompt, fetchFn = fetch, { timeoutMs } = {}) {
  const key = configuredValue(env.ANTHROPIC_API_KEY);
  const model = configuredValue(env.ANTHROPIC_RUN_MODEL);
  if (!key || !model) return null;
  const data = await postJson(ENGINE, ANTHROPIC_URL, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, {
    model,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: BLIND_SYSTEM,
    messages: [{ role: 'user', content: prompt }],
  }, fetchFn, timeoutMs);
  const text = (Array.isArray(data.content) ? data.content : [])
    .filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
  const usage = data.usage || {};
  return {
    answer: finishAnswer(ENGINE, text),
    usage: tokenUsage(usage.input_tokens, usage.output_tokens),
    model: typeof data.model === 'string' && data.model ? data.model : model,
    pricedAs: pricedModel(model, data.model),
  };
}
