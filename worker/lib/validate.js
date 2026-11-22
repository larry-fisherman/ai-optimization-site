// Pure validation helpers for /api/audit and for account setup (/api/admin/accounts).

export const MAX_BODY_BYTES = 4096;
const MAX_EMAIL = 254;
const MAX_URL = 300;

// Returns { ok, email, normalised, domain } or { ok: false }.
export function parseEmail(input) {
  if (typeof input !== 'string') return { ok: false };
  const email = input.trim();
  if (email.length < 6 || email.length > MAX_EMAIL) return { ok: false };
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(email)) {
    return { ok: false };
  }
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at);
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return { ok: false };
  const domain = email.slice(at + 1).toLowerCase();
  return { ok: true, email, domain, normalised: normaliseEmail(email) };
}

// Limit key: lowercase, strip "+tag", and for Gmail also strip dots and unify googlemail.com.
export function normaliseEmail(email) {
  const at = email.lastIndexOf('@');
  let local = email.slice(0, at).toLowerCase();
  let domain = email.slice(at + 1).toLowerCase();
  local = local.split('+')[0];
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

// Account identity: the exact address, trimmed and lowercased only. Unlike normaliseEmail (a rate-limit key),
// "+tag" and Gmail dots are kept, so me+clienta@ and me+clientb@ are two accounts.
export function accountEmailKey(email) {
  return String(email ?? '').trim().toLowerCase();
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.intranet', '.lan', '.home', '.corp', '.private', '.test', '.invalid', '.example', '.arpa'];

// Returns { ok: true, url: URL } or { ok: false, reason }.
// Accepts http(s) only; rejects credentials, IP literals, localhost/private names, odd ports.
export function validateUrl(input) {
  if (typeof input !== 'string') return { ok: false, reason: 'invalid_url' };
  const raw = input.trim();
  if (!raw || raw.length > MAX_URL) return { ok: false, reason: 'invalid_url' };
  // The page adds https:// too; accept a bare domain here as well.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let u;
  try { u = new URL(withScheme); } catch { return { ok: false, reason: 'invalid_url' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: 'invalid_url' };
  if (u.username || u.password) return { ok: false, reason: 'invalid_url' };
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host.includes(':') || host.startsWith('[') || IPV4.test(host)) return { ok: false, reason: 'invalid_url' };
  if (host === 'localhost' || PRIVATE_SUFFIXES.some(s => host.endsWith(s))) return { ok: false, reason: 'invalid_url' };
  if (!host.includes('.') || !/^[a-z0-9.-]+$/.test(host)) return { ok: false, reason: 'invalid_url' };
  // The last label must be a real-looking TLD (letters, or punycode), never all digits (e.g. 0x7f.1).
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if (!/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(tld)) return { ok: false, reason: 'invalid_url' };
  if (u.port && u.port !== '80' && u.port !== '443') return { ok: false, reason: 'invalid_url' };
  return { ok: true, url: u };
}

// --- Account setup: brands, prompts and competitors (entered by the owner, sent to third-party engines) ---

export const MAX_PROMPT = 200;
export const MAX_NAME = 80;
export const MIN_ALIAS = 3;
export const MAX_ALIASES = 10;
export const PROMPT_KINDS = Object.freeze(['category', 'brand']);

// NFC-normalised (so the same text pasted in another normal form still matches), then every run of control,
// bidirectional and invisible characters replaced by one space: the set sanitizeField strips
// (worker/lib/anthropic.js) plus the soft hyphen, U+061C, U+2060 to U+2064 and the tag block U+E0000 to U+E007F.
// Then whitespace collapsed and trimmed. Returns '' for anything that is not a string.
export function cleanText(v) {
  if (typeof v !== 'string') return '';
  return v.normalize('NFC')
    .replace(/[\x00-\x1f\x7f-\x9f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]+/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}

// A display name: 1 to 80 characters after cleaning. Returns the name or null. Exported for the owner's
// "Rename brand" (worker/lib/owner.js), which takes a brand name on its own.
export function parseName(v) {
  const name = cleanText(v);
  return name.length >= 1 && name.length <= MAX_NAME ? name : null;
}

// Optional list of other spellings: at most 10 names of at least 3 characters (a one- or two-letter alias would
// match almost any answer), repeats (ignoring case) dropped. Returns the list or null.
function parseAliases(v) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_ALIASES) return null;
  const out = [];
  for (const item of v) {
    const name = parseName(item);
    if (!name || name.length < MIN_ALIAS) return null;
    if (!out.some(o => o.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out;
}

// A bare hostname such as "brand.com": a scheme, path and leading "www." are dropped. It is only compared
// with answer text, never fetched, so reserved names such as .example are allowed. Returns it or null.
export function parseDomain(v) {
  if (typeof v !== 'string') return null;
  const host = v.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '').replace(/^www\./, '');
  if (host.length < 4 || host.length > 253) return null;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(host)) return null;
  return host;
}

// { kind: 'category' | 'brand', text } with 1 to 200 characters of text after cleaning.
// Returns { ok: true, kind, text } or { ok: false, reason }.
export function parsePrompt(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, reason: 'invalid_prompt' };
  if (!PROMPT_KINDS.includes(input.kind)) return { ok: false, reason: 'invalid_prompt_kind' };
  if (typeof input.text !== 'string') return { ok: false, reason: 'invalid_prompt_text' };
  const text = cleanText(input.text);
  if (text.length < 1 || text.length > MAX_PROMPT) return { ok: false, reason: 'invalid_prompt_text' };
  return { ok: true, kind: input.kind, text };
}

// { name, aliases? }. Returns { ok: true, name, aliases } or { ok: false, reason }.
export function parseCompetitor(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, reason: 'invalid_competitor' };
  const name = parseName(input.name);
  if (!name) return { ok: false, reason: 'invalid_competitor_name' };
  const aliases = parseAliases(input.aliases);
  if (!aliases) return { ok: false, reason: 'invalid_competitor_aliases' };
  return { ok: true, name, aliases };
}

// An optional brand detail (category or location, Phase 11A): left out (undefined) keeps the stored value; null or a
// string that cleans to '' clears it; otherwise 1 to 80 characters after cleaning. Returns { value } (undefined:
// keep, null: clear, string: set) or null when it is not valid.
function parseDetail(v) {
  if (v === undefined) return { value: undefined };
  if (v === null) return { value: null };
  if (typeof v !== 'string') return null;
  const text = cleanText(v);
  if (!text) return { value: null };
  return text.length <= MAX_NAME ? { value: text } : null;
}

// { name, domain, aliases?, category?, location?, prompts?, competitors? }. Repeated prompts (same kind and text)
// and repeated competitor names are refused. Returns { ok: true, name, domain, aliases, prompts, competitors } (plus
// `category` and `location` when they were given: a string to set, null to clear; left out, the stored value stays)
// or { ok: false, reason }, with the item's index as `prompt` or `competitor` when one of those is at fault.
export function parseBrand(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, reason: 'invalid_brand' };
  const name = parseName(input.name);
  if (!name) return { ok: false, reason: 'invalid_brand_name' };
  const domain = parseDomain(input.domain);
  if (!domain) return { ok: false, reason: 'invalid_brand_domain' };
  const aliases = parseAliases(input.aliases);
  if (!aliases) return { ok: false, reason: 'invalid_brand_aliases' };
  const category = parseDetail(input.category);
  if (!category) return { ok: false, reason: 'invalid_brand_category' };
  const location = parseDetail(input.location);
  if (!location) return { ok: false, reason: 'invalid_brand_location' };
  const details = {};
  if (category.value !== undefined) details.category = category.value;
  if (location.value !== undefined) details.location = location.value;
  const rawPrompts = input.prompts === undefined ? [] : input.prompts;
  const rawCompetitors = input.competitors === undefined ? [] : input.competitors;
  if (!Array.isArray(rawPrompts)) return { ok: false, reason: 'invalid_prompt' };
  if (!Array.isArray(rawCompetitors)) return { ok: false, reason: 'invalid_competitor' };
  // Repeats are found with Sets (one pass), so a long list costs no more than its length.
  const prompts = [];
  const seenPrompts = new Set();
  for (let i = 0; i < rawPrompts.length; i++) {
    const p = parsePrompt(rawPrompts[i]);
    if (!p.ok) return { ...p, prompt: i };
    const key = `${p.kind}\n${p.text}`;
    if (seenPrompts.has(key)) return { ok: false, reason: 'duplicate_prompt', prompt: i };
    seenPrompts.add(key);
    prompts.push({ kind: p.kind, text: p.text });
  }
  const competitors = [];
  const seenCompetitors = new Set();
  for (let i = 0; i < rawCompetitors.length; i++) {
    const c = parseCompetitor(rawCompetitors[i]);
    if (!c.ok) return { ...c, competitor: i };
    const key = c.name.toLowerCase();
    if (seenCompetitors.has(key)) return { ok: false, reason: 'duplicate_competitor', competitor: i };
    seenCompetitors.add(key);
    competitors.push({ name: c.name, aliases: c.aliases });
  }
  return { ok: true, name, domain, aliases, ...details, prompts, competitors };
}
