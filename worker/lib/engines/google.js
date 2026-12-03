// Google AI Overviews (Phase 12D): the engine id 'aioverview'. Google has no API for its AI Overviews, so the question
// is searched on Google through a search-data provider, chosen by GOOGLE_AI_PROVIDER: "serpapi" (the default, the
// SerpApi free plan, secret SERPAPI_API_KEY) or "dataforseo" (written and off until a paid provider is on; secrets
// DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD). Empty or anything else switches the engine off (unconfigured). Both
// adapters share one contract (serp/serpapi.js), so swapping the provider is a var change.
//
// It always searches (a Google search is the only way to see an overview), whatever `search` says. The overview's
// text is the answer and its references are the citations (every reference is one the overview cites, so they are
// also citedSources). One provider call per check, or two with SerpApi's follow-up (`calls`). When Google shows no
// AI Overview for the question the result is { notShown: true, ... } with the call's cost: the pipeline stores it
// skipped (not_shown), never as an answer and never as "Not named".
import { finishAnswer, cleanCitations, stripMarkdownLinks, configuredValue } from './http.js';
import * as serpapi from './serp/serpapi.js';
import * as dataforseo from './serp/dataforseo.js';

export const ENGINE = 'aioverview';
// GOOGLE_MONTHLY_CALL_LIMIT (serp/serpapi.js callLimit): the month's provider calls allowed, Infinity for "unlimited", 0
// for none (also a setting that cannot be read). Applies whatever the provider.
export const googleCallLimit = serpapi.callLimit;
export const PROVIDERS = Object.freeze({ serpapi, dataforseo });
// What each provider needs configured: its secrets.
export const PROVIDER_SECRETS = Object.freeze({ serpapi: ['SERPAPI_API_KEY'], dataforseo: ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD'] });

// The provider id GOOGLE_AI_PROVIDER names, or null when it is empty or not one of PROVIDERS.
export function providerOf(env) {
  const id = configuredValue(env && env.GOOGLE_AI_PROVIDER).toLowerCase();
  return Object.hasOwn(PROVIDERS, id) ? id : null;
}

// The most provider calls one ask can make (SerpApi's follow-up is a second one): what the pipeline reserves before asking.
export const maxCallsPerAsk = env => (providerOf(env) === 'dataforseo' ? 1 : 2);

// The registry's `configured` rule: a known provider and every one of its secrets set.
export function googleConfigured(env) {
  const id = providerOf(env);
  return Boolean(id && PROVIDER_SECRETS[id].every(name => configuredValue(env[name])));
}

// Returns, like the other engine clients, { answer, usage, model, pricedAs, citations, citedSources, searches, searched }
// plus `calls` (provider calls made); or { notShown: true, usage, model, pricedAs, calls, searched: true } when Google
// showed no AI Overview; or null when the engine is not configured. usage.costMicros is the provider's cost (0 on the
// SerpApi free plan). Throws engineError('aioverview', ...) as the adapters do, with the provider `calls` made (and their
// `costMicros` where the adapter knows it).
export async function ask(env, prompt, fetchFn = fetch, { timeoutMs } = {}) {
  const id = providerOf(env);
  if (!id || !googleConfigured(env)) return null;
  const got = await PROVIDERS[id].fetchAiOverview(env, prompt, fetchFn, { country: 'US', language: 'en', timeoutMs });
  if (!got) return null;
  const usage = { inputTokens: 0, outputTokens: 0, costMicros: Math.max(0, Number(got.costMicros) || 0) };
  const calls = Number.isInteger(got.calls) && got.calls > 0 ? got.calls : 1;
  const base = { usage, model: got.model || id, pricedAs: id, calls };
  if (!got.shown) return { notShown: true, ...base, searched: true };
  const citations = cleanCitations(got.references);
  let answer;
  try {
    answer = finishAnswer(ENGINE, stripMarkdownLinks(got.text));
  } catch (e) {
    throw Object.assign(e, { calls, costMicros: usage.costMicros });
  }
  return {
    answer,
    ...base,
    citations,
    citedSources: citations,
    searches: 0,
    searched: true,
  };
}
