// The owner area's pure helpers (owner.html, Phase 10D): sorting and filtering the accounts table, the setup form's
// model, its client-side checks and the body it sends, the server's error codes in words, and the text of the
// figures; since Phase 11A-1 also the help requests' words and who set an account up. No request and no page access: each function takes values and returns values, so the Node tests in
// worker/test/owner-app.test.mjs can run them. The one exception is el(), the small element builder the owner
// pages share; it uses the document only when called.
//
// The client checks mirror worker/lib/validate.js and plans.js for quick feedback only: the Worker checks
// everything again, and its answer is the one that counts.

export const PLAN_LABELS = Object.freeze({ starter: 'Starter', growth: 'Growth', pro: 'Pro', enterprise: 'Enterprise' });
export const planName = tier => PLAN_LABELS[tier] || String(tier ?? '');
export const PROMPT_KINDS = Object.freeze(['category', 'brand']);
export const KIND_LABELS = Object.freeze({ category: 'About the field (category)', brand: 'About the brand (brand)' });
export const NOTE_STATUSES = Object.freeze(['correct', 'outdated', 'incorrect']);
export const MAX_NAME = 80;
export const MAX_PROMPT = 200;
export const MIN_ALIAS = 3;
export const MAX_ALIASES = 10;
export const MAX_NOTE = 500;
export const MAX_NOTES = 10;

// An element with an optional class and text. Text always goes in through textContent.
export function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// --- Figures as text ---

// US dollars from a number of dollars: "$0.25", "$12.30"; under a cent but above zero, "<$0.01".
export function formatUsd(n) {
  const v = Number(n) || 0;
  if (v > 0 && v < 0.005) return '<$0.01';
  return '$' + v.toFixed(2);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// "19 Nov 2026, 06:00 UTC" from an ISO time; "Never" for none.
export function formatWhen(iso) {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Never';
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} UTC`;
}
// "November 2026" from "2026-11".
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function monthName(month) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month ?? ''));
  return m && Number(m[2]) >= 1 && Number(m[2]) <= 12 ? `${MONTH_NAMES[Number(m[2]) - 1]} ${m[1]}` : String(month ?? '');
}

// The words for an account's Stripe status, and whether it is one that runs checks.
const STATUS_WORDS = Object.freeze({
  active: 'Active', trialing: 'Trial', past_due: 'Past due', canceled: 'Cancelled', unpaid: 'Unpaid', paused: 'Paused',
  incomplete: 'Incomplete', incomplete_expired: 'Expired',
});
export const statusLabel = s => STATUS_WORDS[s] || String(s ?? '');
export const isRunning = s => s === 'active' || s === 'trialing' || s === 'past_due';
const REPORT_WORDS = Object.freeze({ draft: 'Draft', sending: 'Sending', sent: 'Sent', failed: 'Failed' });
export const reportStatusLabel = s => REPORT_WORDS[s] || String(s ?? '');
// "Draft, November 2026" or "None".
export const latestReportText = r => (r && r.month ? `${reportStatusLabel(r.status)}, ${monthName(r.month)}` : 'None');
// "12 of 50", or "12" when the plan has no limit on record.
export const usedOf = (used, allowed) => (Number.isInteger(allowed) ? `${used} of ${allowed}` : String(used));

// --- The accounts table ---

// The columns that sort, and what each compares. Text columns sort A to Z; time and money low to high first.
export const SORT_KEYS = Object.freeze(['email', 'plan', 'status', 'lastCheck', 'spend']);
const PLAN_ORDER = ['starter', 'growth', 'pro', 'enterprise'];
const STATUS_ORDER = ['active', 'trialing', 'past_due', 'paused', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired'];
const rank = (list, v) => { const i = list.indexOf(v); return i < 0 ? list.length : i; };
function sortValue(a, key) {
  if (key === 'plan') return rank(PLAN_ORDER, a.tier);
  if (key === 'status') return rank(STATUS_ORDER, a.status);
  if (key === 'lastCheck') return a.lastCheckAt ? Date.parse(a.lastCheckAt) : -Infinity;
  if (key === 'spend') return Number(a.spendUsd) || 0;
  return String(a.email || '').toLowerCase();
}
// A sorted copy. `dir` is 'ascending' or 'descending'; ties keep the newest account (highest id) first.
export function sortAccounts(accounts, key, dir = 'ascending') {
  const k = SORT_KEYS.includes(key) ? key : 'email';
  const sign = dir === 'descending' ? -1 : 1;
  return [...(accounts || [])].sort((x, y) => {
    const a = sortValue(x, k);
    const b = sortValue(y, k);
    if (a < b) return -sign;
    if (a > b) return sign;
    return (y.id || 0) - (x.id || 0);
  });
}
// The sort after a header click: the same column flips its direction, a new column starts ascending.
export function nextSort(current, key) {
  if (current && current.key === key) return { key, dir: current.dir === 'ascending' ? 'descending' : 'ascending' };
  return { key, dir: 'ascending' };
}
// The accounts with at least one open help request (the "Help requested" filter).
export const withOpenHelp = accounts => (accounts || []).filter(a => Number(a.helpOpen) > 0);
// The accounts table's flag: "Help requested", with the count when there is more than one; '' for none.
export function helpFlag(n) {
  const count = Number(n) || 0;
  if (count <= 0) return '';
  return count === 1 ? 'Help requested' : `Help requested (${count})`;
}

// The accounts whose address, plan, status or id contain every word typed (any case).
export function filterAccounts(accounts, text) {
  const words = String(text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...(accounts || [])];
  return (accounts || []).filter(a => {
    const hay = [a.email, a.tier, planName(a.tier), a.status, statusLabel(a.status), `#${a.id}`, a.customerId].filter(Boolean).join(' ').toLowerCase();
    return words.every(w => hay.includes(w));
  });
}

// --- The setup form ---

const joinAliases = list => (Array.isArray(list) ? list.join(', ') : '');
export const splitAliases = text => String(text ?? '').split(',').map(s => s.trim()).filter(Boolean);

// The form's model from GET /api/owner/account: brands with their prompts and competitors, aliases as typed text,
// and the brand's category and location ('' when none).
export function setupModel(data) {
  return (data && Array.isArray(data.brands) ? data.brands : []).map(b => ({
    name: b.name || '',
    domain: b.domain || '',
    aliases: joinAliases(b.aliases),
    category: b.category || '',
    location: b.location || '',
    prompts: (b.prompts || []).map(p => ({ kind: PROMPT_KINDS.includes(p.kind) ? p.kind : 'category', text: p.text || '' })),
    competitors: (b.competitors || []).map(c => ({ name: c.name || '', aliases: joinAliases(c.aliases) })),
  }));
}
export const emptyBrand = () => ({ name: '', domain: '', aliases: '', category: '', location: '', prompts: [], competitors: [] });
export const emptyPrompt = () => ({ kind: 'category', text: '' });
export const emptyCompetitor = () => ({ name: '', aliases: '' });

// Prompts counted across every brand, as the plan limit counts them.
export const promptCount = model => (model || []).reduce((n, b) => n + (b.prompts || []).length, 0);

// The body for POST /api/owner/account/setup. Category and location are always sent: '' clears one. `version` is the
// account's setupAt as loaded (null before its first setup); when given, the Worker refuses the save with 409
// setup_changed if the setup has changed since.
export function setupBody(accountId, model, confirmEmpty = false, version = undefined) {
  const body = {
    accountId,
    brands: (model || []).map(b => ({
      name: b.name.trim(),
      domain: b.domain.trim(),
      aliases: splitAliases(b.aliases),
      category: String(b.category ?? '').trim(),
      location: String(b.location ?? '').trim(),
      prompts: b.prompts.map(p => ({ kind: p.kind, text: p.text.trim() })),
      competitors: b.competitors.map(c => ({ name: c.name.trim(), aliases: splitAliases(c.aliases) })),
    })),
  };
  if (confirmEmpty) body.confirmEmpty = true;
  if (version !== undefined) body.version = version;
  return body;
}

const clean = v => String(v ?? '').replace(/\s+/g, ' ').trim();
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
// A brand name as the Worker stores it (whitespace collapsed and trimmed), or null when it is not 1 to 80 characters.
export function brandNameOf(v) {
  const name = clean(v);
  return name.length >= 1 && name.length <= MAX_NAME ? name : null;
}
// The domain as the Worker stores it: no scheme, path or leading "www.", lowercased. null when it is not one.
export function domainOf(v) {
  const host = String(v ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '').replace(/^www\./, '');
  return host.length >= 4 && host.length <= 253 && DOMAIN.test(host) ? host : null;
}
function aliasProblem(text) {
  const list = splitAliases(text);
  if (list.length > MAX_ALIASES) return `at most ${MAX_ALIASES} other spellings`;
  const short = list.find(a => clean(a).length < MIN_ALIAS || clean(a).length > MAX_NAME);
  return short ? `“${short}” must be ${MIN_ALIAS} to ${MAX_NAME} characters` : null;
}

// Problems the form can see before it saves, in the order of the form: [{ where, message }], [] when none.
// `limits` is the account's { prompts, brands, competitors }.
export function setupProblems(model, limits) {
  const out = [];
  const add = (where, message) => out.push({ where, message });
  const list = model || [];
  if (limits && list.length > limits.brands) add('Brands', `${list.length} brands; the plan allows ${limits.brands}.`);
  const total = promptCount(list);
  if (limits && total > limits.prompts) add('Prompts', `${total} prompts; the plan allows ${limits.prompts} across all brands.`);
  const domains = new Set();
  list.forEach((b, i) => {
    const where = `Brand ${i + 1}${clean(b.name) ? ` (${clean(b.name)})` : ''}`;
    const name = clean(b.name);
    if (name.length < 1 || name.length > MAX_NAME) add(where, `The name must be 1 to ${MAX_NAME} characters.`);
    const domain = domainOf(b.domain);
    if (!domain) add(where, 'The domain must be a site address such as brand.com.');
    else if (domains.has(domain)) add(where, `Another brand already has the domain ${domain}.`);
    else domains.add(domain);
    const aliases = aliasProblem(b.aliases);
    if (aliases) add(where, `Other spellings: ${aliases}.`);
    if (clean(b.category).length > MAX_NAME) add(where, `What the business does must be at most ${MAX_NAME} characters.`);
    if (clean(b.location).length > MAX_NAME) add(where, `Where its customers are must be at most ${MAX_NAME} characters.`);
    const seen = new Set();
    b.prompts.forEach((p, j) => {
      const text = clean(p.text);
      if (!PROMPT_KINDS.includes(p.kind)) add(`${where}, prompt ${j + 1}`, 'Choose what the prompt is about.');
      if (text.length < 1 || text.length > MAX_PROMPT) add(`${where}, prompt ${j + 1}`, `The prompt must be 1 to ${MAX_PROMPT} characters.`);
      else if (seen.has(`${p.kind}\n${text}`)) add(`${where}, prompt ${j + 1}`, 'The same prompt is listed twice.');
      seen.add(`${p.kind}\n${text}`);
    });
    if (limits && b.competitors.length > limits.competitors) add(where, `${b.competitors.length} competitors; the plan allows ${limits.competitors} per brand.`);
    const names = new Set();
    b.competitors.forEach((c, j) => {
      const cname = clean(c.name);
      if (cname.length < 1 || cname.length > MAX_NAME) add(`${where}, competitor ${j + 1}`, `The name must be 1 to ${MAX_NAME} characters.`);
      else if (names.has(cname.toLowerCase())) add(`${where}, competitor ${j + 1}`, 'The same competitor is listed twice.');
      names.add(cname.toLowerCase());
      const ca = aliasProblem(c.aliases);
      if (ca) add(`${where}, competitor ${j + 1}`, `Other spellings: ${ca}.`);
    });
  });
  return out;
}

// The Worker's answer to a setup or notes save that failed, in words. `body` is its JSON.
const ERROR_WORDS = Object.freeze({
  invalid_brand_name: 'a brand name is missing or too long',
  invalid_brand_domain: 'a brand domain is not a site address',
  invalid_brand_aliases: 'a brand’s other spellings are not valid (each 3 to 80 characters, at most 10)',
  invalid_brand_category: 'what a business does must be at most 80 characters',
  invalid_brand_location: 'where its customers are must be at most 80 characters',
  invalid_brand_id: 'the brand is not valid',
  brand_not_found: 'the brand no longer exists',
  help_not_found: 'that request is already resolved',
  setup_changed: 'the setup was changed after this page loaded it (by the customer, or in another window or tab); reload the account to see the latest version, then make your change again',
  duplicate_brand_name: 'another brand of this account already has that name',
  invalid_prompt_kind: 'a prompt has no kind',
  invalid_prompt_text: 'a prompt is empty or longer than 200 characters',
  invalid_prompt: 'a prompt is not valid',
  duplicate_prompt: 'a prompt is listed twice',
  invalid_competitor_name: 'a competitor name is missing or too long',
  invalid_competitor_aliases: 'a competitor’s other spellings are not valid',
  invalid_competitor: 'a competitor is not valid',
  duplicate_competitor: 'a competitor is listed twice',
  duplicate_brand: 'two brands have the same domain',
  empty_brands: 'saving no brands at all switches the account’s checks off; tick the box to confirm',
  limits_required: 'this plan needs its limits set first (token API)',
  tier_mismatch: 'the plan differs from Stripe’s',
  account_not_found: 'the account no longer exists',
  invalid_month: 'the month must be this month or an earlier one',
  invalid_readability: 'a site readability finding is empty or longer than 500 characters',
  invalid_recommendations: 'a recommendation is empty or longer than 500 characters',
  invalid_description_text: 'a description review is empty or longer than 500 characters',
  duplicate_engine: 'an engine has two description reviews',
  invalid_status: 'a description review has no verdict',
  too_large: 'the form is too large to save',
  setup_failed: 'the database refused the change; nothing was saved',
  notes_failed: 'the database refused the change; nothing was saved',
});
export function saveErrorText(body) {
  const b = body || {};
  if (b.error === 'over_limit') return `Not saved: ${b.got} ${b.limit} is over the plan’s ${b.allowed}.`;
  const where = [];
  if (Number.isInteger(b.brand)) where.push(`brand ${b.brand + 1}`);
  if (Number.isInteger(b.prompt)) where.push(`prompt ${b.prompt + 1}`);
  if (Number.isInteger(b.competitor)) where.push(`competitor ${b.competitor + 1}`);
  if (Number.isInteger(b.index)) where.push(`item ${b.index + 1}`);
  const words = ERROR_WORDS[b.error] || (b.error ? `the Worker said “${b.error}”` : 'the Worker did not answer');
  return `Not saved: ${words}${where.length ? ` (${where.join(', ')})` : ''}.`;
}

// --- Who set the account up, and help requests (Phase 11A-1) ---

const SETUP_BY_WORDS = Object.freeze({ customer: 'the customer', owner: 'Legible', token: 'the admin tool' });
// "Set up by the customer, on 21 Nov 2026, 10:00 UTC"; "Set up on …" when it is not known who (saved before
// migration 0011); "Not yet" before the first save. `setupAt` is an ISO time or milliseconds.
export function setupByText(setupBy, setupAt) {
  if (setupAt === null || setupAt === undefined || setupAt === '') return 'Not yet';
  const when = formatWhen(typeof setupAt === 'number' ? new Date(setupAt).toISOString() : setupAt);
  const who = SETUP_BY_WORDS[setupBy];
  return who ? `Set up by ${who}, on ${when}` : `Set up on ${when}`;
}

export const HELP_TOPIC_LABELS = Object.freeze({ setup: 'Setting up', questions: 'Questions', website: 'Website change', other: 'Something else' });
export const helpTopicLabel = t => HELP_TOPIC_LABELS[t] || String(t ?? '');
// One help request's heading line: "Website change · 20 Nov 2026, 09:30 UTC", with the address when given.
export function helpLine(r, withEmail = false) {
  const parts = [helpTopicLabel(r.topic), formatWhen(r.createdAt)];
  if (withEmail) parts.unshift(`${r.email} (#${r.accountId})`);
  return parts.join(' · ');
}
// "Resolved on …" or "Open".
export const helpState = r => (r && r.resolvedAt ? `Resolved on ${formatWhen(r.resolvedAt)}` : 'Open');

// --- Recent checks ---

// GET /api/owner/account's checks.rows as a table: one row per engine (in `engines` order, then any other), with
// ok, failed and skipped counts for each mode. [{ engine, label, search: { ok, failed, skipped }, plain: {...} }].
export function checkTable(rows, engines, labels) {
  const zero = () => ({ ok: 0, failed: 0, skipped: 0 });
  const label = id => ((labels || []).find(l => l.id === id) || {}).label || id;
  const ids = [...(engines || [])];
  for (const r of rows || []) if (!ids.includes(r.engine)) ids.push(r.engine);
  return ids.map(id => {
    const row = { engine: id, label: label(id), search: zero(), plain: zero() };
    for (const r of rows || []) {
      if (r.engine !== id) continue;
      const mode = r.mode === 'search' ? 'search' : 'plain';
      if (Object.hasOwn(row[mode], r.status)) row[mode][r.status] += r.n;
    }
    return row;
  });
}
// "12 ok · 1 failed · 0 skipped".
export const checkCountText = c => `${c.ok} ok · ${c.failed} failed · ${c.skipped} skipped`;

// --- Team notes ---

// The notes form's lists from text areas: one item per line, blank lines dropped.
export const linesOf = text => String(text ?? '').split('\n').map(s => s.trim()).filter(Boolean);
// The body for POST /api/owner/notes. `reviews` is [{ engine, status, text }] with '' status for "no review".
export function notesBody(brandId, month, readability, recommendations, reviews) {
  return {
    brandId,
    month,
    readability: linesOf(readability),
    recommendations: linesOf(recommendations),
    descriptions: (reviews || []).filter(r => r.status && String(r.text ?? '').trim()).map(r => ({ engine: r.engine, status: r.status, text: String(r.text).trim() })),
  };
}
// The current UTC month, and the eleven before it, newest first, for the notes form's month picker.
export function recentMonths(now, count = 12) {
  const d = new Date(now);
  let y = d.getUTCFullYear();
  let m = d.getUTCMonth() + 1;
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m -= 1;
    if (m === 0) { m = 12; y -= 1; }
  }
  return out;
}

// --- Reports and the day's figures ---

// The Send button's next step: the first press asks, the second sends; anything else puts it back.
export function sendStep(step, event) {
  if (event === 'press') return step === 'confirm' ? 'send' : 'confirm';
  return 'idle';
}
// Whether a report may be sent from the owner area (the Worker decides; this only hides a pointless button).
export const canSend = r => !!r && (r.status === 'draft' || r.status === 'sending');

// The digest's lines as rows: the first line is the title; "Label: value" lines split at the first ": ";
// a line without one is a note. [{ label, value }] with label '' for a note.
export function digestRows(lines) {
  return (lines || []).slice(1).map(line => {
    const i = String(line).indexOf(': ');
    return i > 0 ? { label: line.slice(0, i), value: line.slice(i + 2) } : { label: '', value: String(line) };
  });
}
// Today and yesterday (UTC), for the day picker.
export function digestDays(now) {
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  return [day(now), day(now - 24 * 60 * 60 * 1000)];
}
