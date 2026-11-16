// Perplexity: its Agent API (POST /v1/responses). The old /chat/completions endpoint is retired. This API
// always searches the web; its citations and search results are ignored and only the answer text is kept.
// The model id needs its prefix ("perplexity/sonar"): the bare "sonar" is refused with 400.
import { BLIND_SYSTEM } from '../anthropic.js';
import { postJson, finishAnswer, tokenUsage, responsesText, configuredValue, pricedModel, MAX_OUTPUT_TOKENS } from './http.js';

const ENGINE = 'perplexity';
export const PERPLEXITY_URL = 'https://api.perplexity.ai/v1/responses';

// Returns { answer, usage, model, pricedAs } (model: the id the provider answered with; pricedAs: the id to cost it by), or null when the key or PERPLEXITY_MODEL is empty.
// usage.costMicros is the cost Perplexity reports for the call (usage.cost.total_cost, US dollars), when it does.
export async function ask(env, prompt, fetchFn = fetch, { timeoutMs } = {}) {
  const key = configuredValue(env.PERPLEXITY_API_KEY);
  const model = configuredValue(env.PERPLEXITY_MODEL);
  if (!key || !model) return null;
  const data = await postJson(ENGINE, PERPLEXITY_URL, { Authorization: `Bearer ${key}` }, {
    model,
    instructions: BLIND_SYSTEM,
    input: prompt,
    max_output_tokens: MAX_OUTPUT_TOKENS,
  }, fetchFn, timeoutMs);
  const raw = data.usage || {};
  const usage = tokenUsage(raw.input_tokens, raw.output_tokens);
  const cost = raw.cost || {};
  const dollars = cost.total_cost;
  if (Number.isFinite(dollars) && dollars >= 0 && (cost.currency === undefined || cost.currency === 'USD')) {
    usage.costMicros = Math.round(dollars * 1e6);
  }
  return {
    answer: finishAnswer(ENGINE, responsesText(data)),
    usage,
    model: typeof data.model === 'string' && data.model ? data.model : model,
    pricedAs: pricedModel(model, data.model),
  };
}
