// The owner area's pure helpers (owner.html, Phase 10D): sorting and filtering the accounts table, the setup form's
// model, its client-side checks and the body it sends, the server's error codes in words, and the text of the
// figures; since Phase 11A-1 also the help requests' words and who set an account up. No request and no page access: each function takes values and returns values, so the Node tests in
// worker/test/owner-app.test.mjs can run them. The one exception is el(), the small element builder the owner
// pages share; it uses the document only when called.
//
// The client checks mirror worker/lib/validate.js and plans.js for quick feedback only: the Worker checks
// everything again, and its answer is the one that counts. Since Phase 11A-2 the setup model, its limits and checks
// live in js/app/setup-data.js, shared with the customer's setup, and are re-exported here.

import {
  PROMPT_KINDS, MAX_NAME, MAX_PROMPT, MIN_ALIAS, MAX_ALIASES, splitAliases, setupModel, emptyBrand, emptyPrompt, emptyCompetitor,
  promptCount, brandNameOf, domainOf, setupProblems, brandBody,
} from './setup-data.js';

export {
  PROMPT_KINDS, MAX_NAME, MAX_PROMPT, MIN_ALIAS, MAX_ALIASES, splitAliases, setupModel, emptyBrand, emptyPrompt, emptyCompetitor,
  promptCount, brandNameOf, domainOf, setupProblems,
};

export const PLAN_LABELS = Object.freeze({ starter: 'Starter', growth: 'Growth', pro: 'Pro', enterprise: 'Enterprise' });
export const planName = tier => PLAN_LABELS[tier] || String(tier ?? '');
export const KIND_LABELS = Object.freeze({ category: 'About the field (category)', brand: 'About the brand (brand)' });
export const NOTE_STATUSES = Object.freeze(['correct', 'outdated', 'incorrect']);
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

// The month's projected API spend and its share of the plan's price (Phase 12A): "Projected $81.10, 54% of the
// $149 price"; without a price (Enterprise) the projection only. The Worker gives no projection (null) on the 1st
// and 2nd of the month: "Projection from day 3".
export function projectedText(projected, price) {
  if (projected === null || projected === undefined) return 'Projection from day 3';
  const p = Number(projected) || 0;
  if (!(Number(price) > 0)) return `Projected ${formatUsd(p)}`;
  return `Projected ${formatUsd(p)}, ${Math.round((p / price) * 100)}% of the $${price} price`;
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

// The model, its limits and its checks are shared with the customer's setup (js/app/setup-data.js, Phase 11A-2),
// so both screens check the same rules.

// The body for POST /api/owner/account/setup. Category and location are always sent: '' clears one. `version` is the
// account's setupAt as loaded (null before its first setup); when given, the Worker refuses the save with 409
// setup_changed if the setup has changed since.
export function setupBody(accountId, model, confirmEmpty = false, version = undefined) {
  const body = {
    accountId,
    brands: (model || []).map(brandBody),
  };
  if (confirmEmpty) body.confirmEmpty = true;
  if (version !== undefined) body.version = version;
  return body;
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
  invalid_prompt_kind: 'a question has no type (about the field or about the business)',
  invalid_prompt_text: 'a question is empty or longer than 200 characters',
  invalid_prompt: 'a question is not valid',
  duplicate_prompt: 'a question is listed twice',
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
  duplicate_engine: 'an AI assistant has two description reviews',
  invalid_status: 'a description review has no verdict',
  too_large: 'the form is too large to save',
  setup_failed: 'the database refused the change; nothing was saved',
  notes_failed: 'the database refused the change; nothing was saved',
});
export function saveErrorText(body) {
  const b = body || {};
  if (b.error === 'over_limit') return `Not saved: ${b.got} ${b.limit === 'prompts' ? 'questions' : b.limit} is over the plan’s ${b.allowed}.`;
  const where = [];
  if (Number.isInteger(b.brand)) where.push(`brand ${b.brand + 1}`);
  if (Number.isInteger(b.prompt)) where.push(`question ${b.prompt + 1}`);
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

export const HELP_TOPIC_LABELS = Object.freeze({ setup: 'Setting up', questions: 'Questions', website: 'Name or website change', other: 'Something else' });
export const helpTopicLabel = t => HELP_TOPIC_LABELS[t] || String(t ?? '');
// One help request's heading line: "Name or website change · 20 Nov 2026, 09:30 UTC", with the address when given.
export function helpLine(r, withEmail = false) {
  const parts = [helpTopicLabel(r.topic), formatWhen(r.createdAt)];
  if (withEmail) parts.unshift(`${r.email} (#${r.accountId})`);
  return parts.join(' · ');
}
// "Resolved on …" or "Open".
export const helpState = r => (r && r.resolvedAt ? `Resolved on ${formatWhen(r.resolvedAt)}` : 'Open');

// --- Recent checks ---

// GET /api/owner/account's checks.rows as a table: one row per engine (in `engines` order, then any other), with
// the ok, failed and skipped counts of its web search checks (Phase 12A-2: a row of any other mode is not counted).
// [{ engine, label, search: { ok, failed, skipped }, answers: { ok, failed, skipped } }]: Phase 12C adds the answers
// those checks asked (a row without `answers`, from an older Worker, counts one per check).
export function checkTable(rows, engines, labels) {
  const label = id => ((labels || []).find(l => l.id === id) || {}).label || id;
  const searchRows = (rows || []).filter(r => r.mode === 'search');
  const ids = [...(engines || [])];
  for (const r of searchRows) if (!ids.includes(r.engine)) ids.push(r.engine);
  return ids.map(id => {
    const row = { engine: id, label: label(id), search: { ok: 0, failed: 0, skipped: 0 }, answers: { ok: 0, failed: 0, skipped: 0 } };
    for (const r of searchRows) {
      if (r.engine === id && Object.hasOwn(row.search, r.status)) {
        row.search[r.status] += r.n;
        row.answers[r.status] += typeof r.answers === 'number' ? r.answers : r.n;
      }
    }
    return row;
  });
}
// The owner-only line under the table: the window's earlier checks without web search, which nothing shows. '' for none.
export const earlierPlainText = n => (n > 0 ? `${n} earlier ${n === 1 ? 'check' : 'checks'} without web search, not shown.` : '');
// "12 ok · 1 failed · 0 skipped".
export const checkCountText = c => `${c.ok} ok · ${c.failed} failed · ${c.skipped} skipped`;
// Phase 12C (wording item 12C-17, owner-only): the answers beside the checks, "Answers: 36 · 3 · 0" in the same order.
export const answerCountText = a => `Answers: ${a.ok} · ${a.failed} · ${a.skipped}`;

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

// --- Plan and checks (owner decision, 2026-12-07; wording section 30, pending) ---

// An account with a Stripe customer is billed by Stripe: pausing its checks does not stop its billing.
export const billedByStripe = account => !!(account && account.customerId);
export const planSourceText = account => (billedByStripe(account) ? 'Billed by Stripe' : 'Set by Legible');
// The accounts table's flag for an account whose checks the owner has paused; '' otherwise.
export const pausedFlag = account => (account && account.paused === true ? 'Checks paused' : '');
export const checksStateText = paused => (paused
  ? 'Checks are paused: none run and nothing is spent until you resume them.'
  : 'Checks are running.');
export const checksButtonText = paused => (paused ? 'Resume checks' : 'Pause checks');
// The confirm step's question; `paused` is the state now, so the action is the other one.
export const checksConfirmText = paused => (paused
  ? 'Resume this account’s checks? They start again from its next check day. Press Confirm to resume them.'
  : 'Pause this account’s checks? No checks run and nothing is spent until you resume them; the customer can still sign in and read the results. Press Confirm to pause them.');
// `paused` is the state after the change.
export const checksDoneText = paused => (paused ? 'Checks paused.' : 'Checks resumed: they start again from the next check day.');
export const STRIPE_PAUSE_NOTE = 'Pausing stops checks here; Stripe keeps billing. To stop billing, cancel or pause the subscription in Stripe.';
