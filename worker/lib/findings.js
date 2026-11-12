// Programmatic checks on Claude's blind answers. No model calls. Heuristics only; never presented as verified facts.

const NOT_KNOWN = [
  /i (?:do not|don't|dont) have/i, /not familiar/i, /no (?:specific |reliable )?information/i,
  /(?:can't|cannot|can not|unable to) find/i, /i (?:do not|don't) (?:know|recognize|recognise)/i,
  /i(?:'m| am) not aware/i, /no record/i,
];

const norm = s => String(s ?? '').replace(/[‘’]/g, "'");

// Recognised = a non-empty answer containing none of the "I don't know them" phrases above.
export function isRecognised(answer) {
  const a = norm(answer).trim();
  return a.length > 0 && !NOT_KNOWN.some(re => re.test(a));
}

const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'ac', 'edu']);
export function registrableDomain(hostname) {
  const parts = String(hostname || '').toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const n = parts[parts.length - 1].length === 2 && SECOND_LEVEL.has(parts[parts.length - 2]) ? 3 : 2;
  return parts.slice(-n).join('.');
}

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Is the business named (name or registrable domain, case-insensitive) in the answer?
export function isMentioned(answer, name, hostname) {
  const a = norm(answer).toLowerCase();
  const dom = registrableDomain(hostname);
  if (dom && a.includes(dom)) return true;
  const n = norm(name).trim().toLowerCase();
  if (n.length < 2) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${esc(n)}(?![\\p{L}\\p{N}])`, 'u').test(a);
}

// Other businesses named in numbered or bulleted lines: first **bold** name, else the text before a dash or colon. Max 5.
export function extractNames(answer, { name = '', hostname = '' } = {}) {
  const out = [];
  for (const raw of norm(answer).replace(/\r/g, '').split('\n')) {
    const m = raw.match(/^\s*(?:\d{1,2}[.)]|[-*•])\s+(.+)$/);
    if (!m) continue;
    const rest = m[1];
    const bold = rest.match(/\*\*([^*]+)\*\*/);
    let cand = bold ? bold[1] : rest.split(/\s[-–—]\s|:/)[0];
    cand = cand.replace(/\*+/g, '').replace(/[.,;:]+$/, '').replace(/\s+/g, ' ').trim();
    if (!cand || cand.length > 60 || cand.split(' ').length > 6 || !/^[\p{Lu}\p{N}]/u.test(cand)) continue;
    if (name && isMentioned(cand, name, hostname)) continue; // that is the business itself
    if (out.some(x => x.toLowerCase() === cand.toLowerCase())) continue;
    out.push(cand);
    if (out.length === 5) break;
  }
  return out;
}
