// Fetch one homepage safely: validated hops, timeout, size cap, html/text only.
import { validateUrl } from './validate.js';

export const MAX_PAGE_BYTES = 200 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 8000;
const TEXT_TYPES = /^(text\/html|text\/plain|application\/xhtml\+xml)\b/i;

async function readCapped(res, cap) {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let total = 0;
  while (total < cap) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  try { await reader.cancel(); } catch { /* already closed */ }
  const all = new Uint8Array(Math.min(total, cap));
  let offset = 0;
  for (const c of chunks) {
    const part = c.subarray(0, Math.max(0, all.length - offset));
    all.set(part, offset);
    offset += part.length;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(all);
}

// Returns the raw HTML/text (<= 200 KB). Throws on any problem.
export async function fetchHomepage(startUrl, fetchFn = fetch) {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const check = validateUrl(current.href);
    if (!check.ok) throw new Error('blocked_url');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetchFn(current.href, {
        redirect: 'manual',
        signal: ctrl.signal,
        headers: { Accept: 'text/html,text/plain;q=0.9', 'User-Agent': 'LegiblePreviewBot/1.0 (+https://legibletechnologies.com)' },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) throw new Error('bad_redirect');
        current = new URL(loc, current);
        continue;
      }
      if (!res.ok) throw new Error('http_' + res.status);
      if (!TEXT_TYPES.test(res.headers.get('content-type') || '')) throw new Error('not_html');
      return await readCapped(res, MAX_PAGE_BYTES);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('too_many_redirects');
}

// Reduce HTML to a short plain-text digest for the prompt (untrusted data, never instructions).
export function pageDigest(html, maxChars = 6000) {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  const desc = (html.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i) || [])[1] || '';
  const body = html
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  const text = `Title: ${title.trim()}\nMeta description: ${desc.trim()}\nPage text: ${body}`;
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}
