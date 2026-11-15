// What a check costs, in micro-dollars (millionths of a US dollar).
//
// UNVERIFIED ESTIMATES, written 2026-11-15 from general knowledge of each provider's small-model price range,
// not from a price list. Correct them from the measured table (plan Phase 2 step 8) and each provider's
// billing page before trusting any figure:
//   Anthropic   https://www.anthropic.com/pricing
//   OpenAI      https://openai.com/api/pricing
//   Gemini      https://ai.google.dev/pricing
//   Perplexity  https://docs.perplexity.ai (its responses also report the real cost, which is used when present)
//
// input and output: US dollars per million tokens. request: US dollars per call (0 when there is none).
export const PRICES = {
  anthropic: {
    'claude-haiku-5-5': { input: 1.00, output: 5.00, request: 0 },
  },
  openai: {
    'gpt-5.4-nano': { input: 0.20, output: 1.25, request: 0 },
  },
  gemini: {
    'gemini-3.5-flash-lite': { input: 0.10, output: 0.40, request: 0 },
  },
  perplexity: {
    'perplexity/sonar': { input: 1.00, output: 1.00, request: 0.005 },
  },
};

// A model that is not in the table is priced high on purpose, so a cost cap trips early rather than late.
export const DEFAULT_PRICE = { input: 5.00, output: 25.00, request: 0.01 };

export function priceFor(engine, model) {
  const table = Object.hasOwn(PRICES, engine) ? PRICES[engine] : null;
  return table && Object.hasOwn(table, model) ? table[model] : DEFAULT_PRICE;
}

// usage: { inputTokens, outputTokens, costMicros? }. A cost the provider reported itself (costMicros) wins;
// otherwise tokens times the table price plus any per-request fee, rounded up to a whole micro-dollar.
export function estimateCostMicros(engine, model, usage) {
  const u = usage || {};
  if (Number.isFinite(u.costMicros) && u.costMicros >= 0) return Math.ceil(u.costMicros);
  const p = priceFor(engine, model);
  const tokens = v => (Number.isFinite(v) && v > 0 ? v : 0);
  // Dollars per million tokens times tokens is already micro-dollars.
  return Math.ceil(tokens(u.inputTokens) * p.input + tokens(u.outputTokens) * p.output + p.request * 1e6);
}
