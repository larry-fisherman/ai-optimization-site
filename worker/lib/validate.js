// Pure validation helpers for /api/audit.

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
