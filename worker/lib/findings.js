// Programmatic checks on Claude's blind answers. No model calls. Heuristics only; never presented as verified facts.

const NOT_KNOWN = [
  /i (?:do not|don't|dont) have/i, /not familiar/i, /no (?:specific |reliable )?information/i,
  /(?:can't|cannot|can not|unable to) find/i, /i (?:do not|don't) (?:know|recognize|recognise)/i,
  /i(?:'m| am) not aware/i, /no record/i,
  // How a web search answer says it found nothing (Phase 12A-2).
  /(?:couldn't|could not|did not|didn't|was unable to|wasn't able to) find/i, /no (?:search )?results/i,
  /(?:the )?(?:search results|sources) (?:do not|don't|did not|didn't) (?:mention|include|contain)/i,
  /no (?:specific |reliable |verifiable )?(?:information|details)/i,
];

const norm = s => String(s ?? '').replace(/[‘’]/g, "'");

// Recognised = a non-empty answer containing none of the "I don't know them" phrases above.
export function isRecognised(answer) {
  const a = norm(answer).trim();
  return a.length > 0 && !NOT_KNOWN.some(re => re.test(a));
}

const bareDomain = d => String(d ?? '').trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');

// Is one of the citations ([{ domain }]) on the domain or a subdomain of it? The daily checks' cited rule.
export function citesDomain(citations, domain) {
  const own = bareDomain(domain);
  return !!own && (Array.isArray(citations) ? citations : []).some(c => {
    const d = bareDomain(c && c.domain);
    return d === own || d.endsWith(`.${own}`);
  });
}

// Recognised, for a web search answer about the brand (Phase 12A-2; rule as revised 2026-11-24): none of the "not
// known" phrases, and one of the sources the answer actually cited (the engine's citedSources, not every search
// result) is on the brand's domain or a subdomain. The name, an alias or the domain in the answer text does not
// count: questions often contain "name (domain)", which answers echo, and namesakes share names.
// ("Named" on category questions is unchanged: isMentionedAny.)
export function isRecognisedSearch(answer, brand, citedSources = []) {
  return isRecognised(answer) && citesDomain(citedSources, brand && brand.domain);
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

// Is the brand named under its name, any of its aliases, or its domain? Used by the daily checks; the free
// preview keeps isMentioned above. The answer is NFC-normalised, like the names entered at setup.
// - The domain counts unless a letter, digit, dot or hyphen comes straight before it ("apple.com" is not named
//   by "pineapple.com" or "shop.apple.com"); a leading "www." is allowed.
// - The name and each alias are matched as whole words, ignoring case and any punctuation they end in
//   ("Sample Ledger Co." is named by "Sample Ledger Co is ...").
// - An alias of 3 characters or fewer must match in the same case ("SLC" is not named by "slc").
const SHORT_ALIAS = 3;
const wholeWord = (text, word, flags) => new RegExp(`(?<![\\p{L}\\p{N}])${esc(word)}(?![\\p{L}\\p{N}])`, flags).test(text);
const bare = s => norm(s).normalize('NFC').trim().replace(/[.,;:!?]+$/, '').trim();

export function isMentionedAny(answer, { name = '', aliases = [], domain = '' } = {}) {
  const a = norm(answer).normalize('NFC');
  const dom = registrableDomain(domain);
  if (dom && new RegExp(`(?<![\\p{L}\\p{N}.-])(?:www\\.)?${esc(dom)}`, 'iu').test(a)) return true;
  const n = bare(name);
  if (n.length >= 2 && wholeWord(a, n, 'iu')) return true;
  for (const alias of Array.isArray(aliases) ? aliases : []) {
    const w = bare(alias);
    if (w.length >= 2 && wholeWord(a, w, w.length <= SHORT_ALIAS ? 'u' : 'iu')) return true;
  }
  return false;
}

// Where the brand is first named in the answer (Phase 12B): the smallest index, in the normalised answer, of a
// match by the rules of isMentionedAny (domain, name, aliases), or -1 when it is not named. isMentionedAny is true
// exactly when this is not -1. Indexes from different calls on the same answer can be compared: each call normalises
// the answer the same way.
const firstMatch = (text, re) => { const m = re.exec(text); return m ? m.index : -1; };
export function firstMentionIndex(answer, { name = '', aliases = [], domain = '' } = {}) {
  const a = norm(answer).normalize('NFC');
  const found = [];
  const dom = registrableDomain(domain);
  if (dom) found.push(firstMatch(a, new RegExp(`(?<![\\p{L}\\p{N}.-])(?:www\\.)?${esc(dom)}`, 'iu')));
  const word = (w, flags) => firstMatch(a, new RegExp(`(?<![\\p{L}\\p{N}])${esc(w)}(?![\\p{L}\\p{N}])`, flags));
  const n = bare(name);
  if (n.length >= 2) found.push(word(n, 'iu'));
  for (const alias of Array.isArray(aliases) ? aliases : []) {
    const w = bare(alias);
    if (w.length >= 2) found.push(word(w, w.length <= SHORT_ALIAS ? 'u' : 'iu'));
  }
  const hits = found.filter(i => i >= 0);
  return hits.length ? Math.min(...hits) : -1;
}

// Other businesses named in numbered or bulleted lines: first **bold** name, else the text before a dash or colon.
// At most `max` names: 5 when max is missing, null or not a number; none when it is 0 or less.
export function extractNames(answer, { name = '', hostname = '', max } = {}) {
  const limit = typeof max === 'number' && !Number.isNaN(max) ? max : 5;
  const out = [];
  if (limit <= 0) return out;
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
    if (out.length >= limit) break;
  }
  return out;
}
