// The engines Legible can ask, in display order (Claude first). Labels are what customers see:
// "ChatGPT (via API)" wherever space allows and "ChatGPT" in narrow table columns, because OpenAI's API
// can answer differently from the ChatGPT app.
import { ask as askAnthropic } from './anthropic.js';
import { ask as askOpenai } from './openai.js';
import { ask as askPerplexity } from './perplexity.js';
import { ask as askGemini } from './gemini.js';
import { configuredValue } from './http.js';

export const ENGINES = Object.freeze([
  Object.freeze({ id: 'anthropic', label: 'Claude', shortLabel: 'Claude', keyVar: 'ANTHROPIC_API_KEY', modelVar: 'ANTHROPIC_RUN_MODEL', ask: askAnthropic }),
  Object.freeze({ id: 'openai', label: 'ChatGPT (via API)', shortLabel: 'ChatGPT', keyVar: 'OPENAI_API_KEY', modelVar: 'OPENAI_MODEL', ask: askOpenai }),
  Object.freeze({ id: 'perplexity', label: 'Perplexity', shortLabel: 'Perplexity', keyVar: 'PERPLEXITY_API_KEY', modelVar: 'PERPLEXITY_MODEL', ask: askPerplexity }),
  Object.freeze({ id: 'gemini', label: 'Gemini', shortLabel: 'Gemini', keyVar: 'GEMINI_API_KEY', modelVar: 'GEMINI_MODEL', ask: askGemini }),
]);
export const ENGINE_IDS = Object.freeze(ENGINES.map(e => e.id));

export const engineById = id => ENGINES.find(e => e.id === id) || null;

// True when the engine exists and both its key and its model var are set. Unconfigured means off, not broken.
export function configured(env, id) {
  const engine = engineById(id);
  return Boolean(engine && env && configuredValue(env[engine.keyVar]) && configuredValue(env[engine.modelVar]));
}
