// Shared by the four engine clients: one JSON POST with a timeout, and errors that never carry a key or a prompt.
export const ENGINE_TIMEOUT_MS = 20000;
export const MAX_ANSWER = 4000;
// About 150 words (BLIND_SYSTEM asks for that) with room to spare.
export const MAX_OUTPUT_TOKENS = 500;

// Error('<engine>_<code>'), e.g. openai_429. retryable: worth another attempt later (429, 5xx, timeout, network).
export function engineError(engine, code, retryable = false) {
  const err = new Error(`${engine}_${code}`);
  err.retryable = retryable;
  return err;
}

const isEngineError = (e, engine) => e instanceof Error && typeof e.retryable === 'boolean' && e.message.startsWith(`${engine}_`);

// POSTs `body` as JSON and returns the parsed response. The timeout covers reading the body too.
// Throws engineError only: <engine>_<status>, <engine>_timeout, <engine>_network or <engine>_bad_response.
export async function postJson(engine, url, headers, body, fetchFn = fetch, timeoutMs = ENGINE_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw engineError(engine, res.status, res.status === 429 || res.status >= 500);
    let data;
    try { data = await res.json(); } catch (e) {
      if (ctrl.signal.aborted) throw e;
      throw engineError(engine, 'bad_response');
    }
    if (!data || typeof data !== 'object') throw engineError(engine, 'bad_response');
    return data;
  } catch (e) {
    if (isEngineError(e, engine)) throw e;
    // The original error is dropped on purpose: its message can hold a URL or request detail.
    throw engineError(engine, ctrl.signal.aborted ? 'timeout' : 'network', true);
  } finally {
    clearTimeout(timer);
  }
}

// The stored answer: trimmed and cut to 4,000 characters. Throws <engine>_empty when there is no text.
export function finishAnswer(engine, text) {
  const answer = String(text ?? '').trim().slice(0, MAX_ANSWER);
  if (!answer) throw engineError(engine, 'empty');
  return answer;
}

const count = v => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
export const tokenUsage = (input, output) => ({ inputTokens: count(input), outputTokens: count(output) });

// Text of a Responses-style reply (OpenAI and Perplexity): every output_text part of every output item,
// in order. Reasoning items, citations and search results are skipped.
export function responsesText(data) {
  const parts = [];
  for (const item of Array.isArray(data.output) ? data.output : []) {
    for (const part of Array.isArray(item && item.content) ? item.content : []) {
      if (part && part.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
    }
  }
  return parts.join('\n');
}

export const configuredValue = v => String(v ?? '').trim();

// The id a call is priced by. Providers answer with a dated id for the model that was asked for; when the
// returned id is the configured one plus only a date ("-2026-03-17" or "-20260317"), the configured id is used.
// Any other returned id is priced as itself (pricing.js then tries the exact id and the longest matching prefix).
export function pricedModel(configuredModel, returned) {
  const id = typeof returned === 'string' && returned ? returned : configuredModel;
  if (id.startsWith(configuredModel) && /^(?:-\d{4}-\d{2}-\d{2}|-\d{8})?$/.test(id.slice(configuredModel.length))) return configuredModel;
  return id;
}
