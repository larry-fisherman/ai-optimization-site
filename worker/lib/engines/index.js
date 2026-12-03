// The engines Legible can ask, in display order (Claude first). Labels are what customers see:
// "ChatGPT (via API)" wherever space allows and "ChatGPT" in narrow table columns, because OpenAI's API
// can answer differently from the ChatGPT app. `search: true`: the engine can answer with live web search, which
// every daily check uses (Phase 12A-2); an engine without it is recorded skipped (no_search) and never asked.
// Phase 12D: Google AI Overviews ('aioverview', worker/lib/engines/google.js) is asked through a search-data provider,
// at most once per check (maxRuns 1: Google gives one overview per search), and is configured by its own rule
// (`configured`: GOOGLE_AI_PROVIDER and that provider's secrets) instead of a key and model var. It is in no plan's
// ENGINES_* var while in pilot: an account gets it only through limits_json.extraEngines (plans.js enginesFor).
import { ask as askAnthropic } from './anthropic.js';
import { ask as askOpenai } from './openai.js';
import { ask as askPerplexity } from './perplexity.js';
import { ask as askGemini } from './gemini.js';
import { ask as askGoogle, googleConfigured } from './google.js';
import { configuredValue } from './http.js';

// Perplexity's account allows one request a second (its 429s answered x-ratelimit-limit 1 and Retry-After 1, live
// 2026-12-02), so its answers are asked one after another (engines/ask.js).
export const PERPLEXITY_PACE = Object.freeze({ gapMs: 1100, retries: 3, jitterMs: 900, maxWaitMs: 5000 });

export const ENGINES = Object.freeze([
  Object.freeze({ id: 'anthropic', label: 'Claude', shortLabel: 'Claude', search: true, keyVar: 'ANTHROPIC_API_KEY', modelVar: 'ANTHROPIC_RUN_MODEL', ask: askAnthropic }),
  Object.freeze({ id: 'openai', label: 'ChatGPT (via API)', shortLabel: 'ChatGPT', search: true, keyVar: 'OPENAI_API_KEY', modelVar: 'OPENAI_MODEL', ask: askOpenai }),
  Object.freeze({ id: 'perplexity', label: 'Perplexity', shortLabel: 'Perplexity', search: true, keyVar: 'PERPLEXITY_API_KEY', modelVar: 'PERPLEXITY_MODEL', ask: askPerplexity, pace: PERPLEXITY_PACE }),
  Object.freeze({ id: 'gemini', label: 'Gemini', shortLabel: 'Gemini', search: true, keyVar: 'GEMINI_API_KEY', modelVar: 'GEMINI_MODEL', ask: askGemini }),
  Object.freeze({ id: 'aioverview', label: 'Google AI Overviews', shortLabel: 'Google AIO', search: true, maxRuns: 1, configured: googleConfigured, ask: askGoogle }),
]);
export const ENGINE_IDS = Object.freeze(ENGINES.map(e => e.id));

export const engineById = id => ENGINES.find(e => e.id === id) || null;

// True when the engine exists and both its key and its model var are set, or (an engine with its own `configured`
// rule, Phase 12D) when that rule says so. Unconfigured means off, not broken.
export function configured(env, id) {
  const engine = engineById(id);
  if (!engine || !env) return false;
  if (typeof engine.configured === 'function') return engine.configured(env);
  return Boolean(configuredValue(env[engine.keyVar]) && configuredValue(env[engine.modelVar]));
}
