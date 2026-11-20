// The customer dashboard (dashboard.html): the account header, the overview, the team's findings and
// recommendations, the prompt by engine table with its drill-down to one day's answers, the monthly reports
// emailed to the account, and the read-only "Your prompts". Data comes from GET /api/dashboard/overview,
// GET /api/dashboard/prompts and GET /api/dashboard/reports (worker/lib/dashboard.js); a 401 sends the browser
// to /login (api.js).
//
// Rules this file keeps (tests/test_site.py Dashboard):
// - All text goes in through textContent or new Option(); nothing is inserted as HTML. Answers are plain text.
// - Engines are always shown in plan order (the order the API sends, Claude first) with the D1a labels: the long
//   label ("ChatGPT (via API)") where there is room, the short one ("ChatGPT") in the table's column headers,
//   with the footnote under the table.
// - Counts, never rates.
// - The view lives in the query string so a reload keeps it: `brand` (an id), `range` (7d, 30d, 90d, 12m) and
//   `view` (the prompt table's search, plain or all), read once through URLSearchParams and written only with
//   history.replaceState. Nothing else goes there.
// - Two kinds of result, labelled the same way everywhere (Phase 7b): "With live web search" (the SEARCH_DAYS
//   checks) and "From built-in knowledge" (the other days). Sources a search answer listed are shown as text
//   (domain and title), never as links: they come from model output.
// - Each section renders inside its own try: one that throws shows its own error and the others still load.
//
// The pure helpers are exported for the Node tests (worker/test/app-chart-views.test.mjs); initDashboard and the
// render functions need a browser DOM.
import { api } from './api.js';
import { chartPoints, formatDay, historyChart, joinList, searchDayList } from './chart.js';

export { formatDay };
export const PLANS = Object.freeze({ starter: 'Starter', growth: 'Growth', pro: 'Pro', enterprise: 'Enterprise' });
export const RANGES = Object.freeze(['7d', '30d', '90d', '12m']);
export const DEFAULT_RANGE = '30d';
export const OPTION_MAX = 60;
// The prompt table's views: live web search answers (the default), built-in knowledge answers, or all checks.
export const VIEWS = Object.freeze(['search', 'plain', 'all']);
export const DEFAULT_VIEW = 'search';
export const SEARCH_LABEL = 'With live web search';
export const PLAIN_LABEL = 'From built-in knowledge';
export const VIEW_LABELS = Object.freeze({ search: SEARCH_LABEL, plain: PLAIN_LABEL, all: 'All checks' });
const WEEKDAYS = Object.freeze(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']);
const RANGE_DAYS = Object.freeze({ '7d': 7, '30d': 30, '90d': 90 });
const BRAND_ID = /^[1-9][0-9]{0,15}$/;
const DAY_MS = 86400000;
const CONTACT = 'contact@legibletechnologies.com';
const SECTION_FAILED = 'Sorry, this part of the dashboard didn’t load. Refresh the page to try again.';
const GRID_FAILED = 'Sorry, the prompt table didn’t load. Refresh the page to try again.';
const DRILL_FAILED = 'Sorry, the answers didn’t load. Try again, or refresh the page.';

// ---------- pure helpers ----------

// { brand, range, view } from the page's query string. Only these three keys are read; anything not a
// well-formed id, a known range or a known view is dropped.
export function stateFromParams(params) {
  const brand = params.get('brand');
  const range = params.get('range');
  const view = params.get('view');
  return {
    brand: brand !== null && BRAND_ID.test(brand) ? brand : null,
    range: RANGES.includes(range) ? range : DEFAULT_RANGE,
    view: VIEWS.includes(view) ? view : DEFAULT_VIEW,
  };
}

// The query string for a state ('' for the default view). Only `brand`, `range` and `view`.
export function stateQuery(state) {
  const query = new URLSearchParams();
  if (state.brand !== null && BRAND_ID.test(String(state.brand))) query.set('brand', String(state.brand));
  if (RANGES.includes(state.range) && state.range !== DEFAULT_RANGE) query.set('range', state.range);
  if (VIEWS.includes(state.view) && state.view !== DEFAULT_VIEW) query.set('view', state.view);
  return query.toString();
}

// The URL handed to replaceState: the current path with any run of leading slashes made one (so a '//x' path can
// never be read as another origin), plus the query string. Always same-origin and relative to it.
export function stateUrl(pathname, query) {
  const path = '/' + String(pathname || '').replace(/^\/+/, '');
  return path + (query ? '?' + query : '');
}

export const todayUtc = now => new Date(now).toISOString().slice(0, 10);

// The dates a range asks the API for, both inclusive, ending today (UTC): 7, 30 or 90 days, or the last 12
// months (from the day after the same date a year earlier).
export function rangeDates(range, today) {
  const t = Date.parse(today + 'T00:00:00Z');
  let from;
  if (range === '12m') {
    const d = new Date(t);
    from = Date.UTC(d.getUTCFullYear() - 1, d.getUTCMonth(), d.getUTCDate() + 1);
  } else {
    from = t - ((RANGE_DAYS[range] || RANGE_DAYS[DEFAULT_RANGE]) - 1) * DAY_MS;
  }
  return { from: new Date(from).toISOString().slice(0, 10), to: today };
}

// An ISO time -> '17 Nov 2026, 06:12 UTC'.
export function formatTime(iso) {
  const t = Date.parse(iso);
  if (typeof iso !== 'string' || !Number.isFinite(t)) return '';
  const s = new Date(t).toISOString();
  return `${formatDay(s.slice(0, 10))}, ${s.slice(11, 16)} UTC`;
}

export const planLabel = tier => PLANS[tier] || (typeof tier === 'string' ? tier : '');

// D1a: the long label where there is room, the short one in narrow table columns.
export function engineLabel(engine, narrow = false) {
  if (!engine) return '';
  return (narrow ? engine.shortLabel : engine.label) || engine.label || engine.id || '';
}

// Rows (each with an `engine` id) in the plan's engine order; rows for engines not in the plan are left out.
export function inPlanOrder(rows, engines) {
  const order = engines.map(e => e.id);
  return (rows || []).filter(r => order.includes(r.engine)).sort((a, b) => order.indexOf(a.engine) - order.indexOf(b.engine));
}

// "1 failed check and 2 skipped checks" as "Not counted: …", or '' when there are none.
export function notCountedLine(t) {
  const problems = [];
  if (t.failed) problems.push(t.failed === 1 ? '1 failed check' : `${t.failed} failed checks`);
  if (t.skipped) problems.push(t.skipped === 1 ? '1 skipped check' : `${t.skipped} skipped checks`);
  return problems.length ? 'Not counted: ' + joinList(problems) : '';
}

const num = v => Number(v) || 0;

// A totals (or daily) row split by mode: the search share is counted in its own columns, the plain share is the
// rest (rows from before web search days were all plain). Counts only.
export function modeCounts(t) {
  const s = {
    categoryChecks: num(t.searchCategoryChecks), named: num(t.searchNamed),
    brandChecks: num(t.searchBrandChecks), recognised: num(t.searchRecognised),
  };
  return {
    search: s,
    plain: {
      categoryChecks: Math.max(0, num(t.categoryChecks) - s.categoryChecks), named: Math.max(0, num(t.named) - s.named),
      brandChecks: Math.max(0, num(t.brandChecks) - s.brandChecks), recognised: Math.max(0, num(t.recognised) - s.recognised),
    },
    cited: num(t.cited),
    searchAnswers: s.categoryChecks + s.brandChecks,
  };
}

const ofChecks = (n, m, verb) => (m ? `${verb} in ${n} of ${m} ${m === 1 ? 'check' : 'checks'}` : 'no checks in this period');

// An engine card's lines: for each kind of question, one line with live web search and one from built-in
// knowledge; then how many search answers listed the customer's own site among their sources.
// { groups: [{ heading, lines: [text] }], cited: text, notCounted: text }.
export function cardLines(t) {
  const m = modeCounts(t);
  return {
    groups: [
      { heading: 'Questions about your field', lines: [
        `${SEARCH_LABEL}: ${ofChecks(m.search.named, m.search.categoryChecks, 'named')}`,
        `${PLAIN_LABEL}: ${ofChecks(m.plain.named, m.plain.categoryChecks, 'named')}`,
      ] },
      { heading: 'Questions about your brand', lines: [
        `${SEARCH_LABEL}: ${ofChecks(m.search.recognised, m.search.brandChecks, 'recognised')}`,
        `${PLAIN_LABEL}: ${ofChecks(m.plain.recognised, m.plain.brandChecks, 'recognised')}`,
      ] },
    ],
    cited: m.searchAnswers
      ? `Your site cited as a source in ${m.cited} of ${m.searchAnswers} search ${m.searchAnswers === 1 ? 'answer' : 'answers'}`
      : 'Your site cited as a source: no search answers in this period',
    notCounted: notCountedLine(t),
  };
}

// The configured search weekdays (getUTCDay numbers) as words: [1, 5] -> 'Mondays and Fridays'; '' for none.
export function searchDaysText(days) {
  const names = (Array.isArray(days) ? days : []).filter(d => Number.isInteger(d) && d >= 0 && d <= 6).map(d => `${WEEKDAYS[d]}s`);
  return joinList(names);
}

// The line above the engine cards that says when each kind of check runs.
export function searchDaysLine(days) {
  const when = searchDaysText(days);
  return when
    ? `${SEARCH_LABEL}: the checks on ${when} (UTC), when each assistant looks things up online. ${PLAIN_LABEL}: the checks on the other days.`
    : `${PLAIN_LABEL}: no live web search checks are scheduled at the moment.`;
}

// "Named in 12 of 30 checks" / "Recognised in 4 of 5 checks", from a totals row.
export function countLines(t) {
  const lines = [];
  lines.push(t.categoryChecks
    ? `Named in ${t.named} of ${t.categoryChecks} checks of questions about your field`
    : 'No checks of questions about your field in this period');
  lines.push(t.brandChecks
    ? `Recognised in ${t.recognised} of ${t.brandChecks} checks of questions about your brand`
    : 'No checks of questions about your brand in this period');
  const missed = notCountedLine(t);
  if (missed) lines.push(missed);
  return lines;
}

// One cell of the prompt by engine table. kind is the prompt's: 'category' (named) or 'brand' (recognised).
// { result, days, tone, open }:
// - with at least one ok check: the latest result and "N of M days named" (positive days of the days checked);
// - with no ok check but failed or skipped ones: "Check failed" or "Not checked: paused" and on how many of the
//   days with a row that happened;
// - with no rows at all: "No data".
// `open` says whether the cell can open a day's answers (only when there is a latest ok day to open).
export function cellText(row, kind) {
  const checked = (row && Number(row.checked)) || 0;
  const failed = (row && Number(row.failed)) || 0;
  const skipped = (row && Number(row.skipped)) || 0;
  const total = checked + failed + skipped;
  if (!total) return { result: 'No data', days: '', tone: 'none', open: false };
  if (!checked || !row.latest) {
    if (failed) return { result: 'Check failed', days: `failed on ${failed} of ${total} days`, tone: 'problem', open: false };
    return { result: 'Not checked: paused', days: `paused on ${skipped} of ${total} days`, tone: 'problem', open: false };
  }
  const brand = kind === 'brand';
  const positive = row.latest.positive === true;
  return {
    result: brand ? (positive ? 'Recognised' : 'Not recognised') : (positive ? 'Named' : 'Not named'),
    days: `${row.positive} of ${checked} days ${brand ? 'recognised' : 'named'}`,
    tone: positive ? 'positive' : 'negative',
    open: true,
  };
}

// One cell for the table's view: 'all' is cellText as before; 'search' and 'plain' read that mode's share of the
// row (failed and skipped checks are not split by mode, so a cell with no answer at all still says why). Adds
// `day`, the day the cell opens (that view's latest answer), and `cited`, for the search view: on how many days the
// answer listed the customer's own site as a source ('' when none).
export function viewCell(row, kind, view) {
  if (view !== 'search' && view !== 'plain') {
    const c = cellText(row, kind);
    return { ...c, day: c.open ? row.latest.day : null, cited: '' };
  }
  const part = row && row[view];
  if (part && num(part.checked) && part.latest) {
    const c = cellText({ checked: num(part.checked), positive: num(part.positive), failed: 0, skipped: 0, latest: part.latest }, kind);
    const cited = view === 'search' && num(part.cited) ? `your site cited on ${num(part.cited) === 1 ? '1 day' : `${num(part.cited)} days`}` : '';
    return { ...c, day: part.latest.day, cited };
  }
  if (!row || !num(row.checked)) {
    const c = cellText(row, kind);
    return { ...c, day: null, cited: '' };
  }
  return { result: view === 'search' ? 'No web search answer' : 'No built-in answer', days: 'in this period', tone: 'none', open: false, day: null, cited: '' };
}

// The note above the table for the chosen view.
export function viewNote(view) {
  if (view === 'search') return `${SEARCH_LABEL}: the answers from the days each assistant looked things up online. Closest to what the apps show people today, and where changes to your website show up.`;
  if (view === 'plain') return `${PLAIN_LABEL}: the answers from the other days, when each assistant answered without looking anything up. These change slowly, mainly when a new model version is released.`;
  return 'All checks: both kinds of answer counted together.';
}

// How one answer was made: its mode as the label customers see. Rows from before web search days have no mode
// and were all answered from built-in knowledge. '' when there is no check.
export function answerMode(answer) {
  if (!answer || answer.status === null || answer.status === undefined) return '';
  return answer.mode === 'search' ? SEARCH_LABEL : PLAIN_LABEL;
}

const bareDomain = d => String(d ?? '').trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');

// Is a source's domain the customer's own: the brand's domain or a subdomain of it (as the pipeline's cited check).
export function isOwnDomain(domain, brandDomain) {
  const own = bareDomain(brandDomain);
  const d = bareDomain(domain);
  return !!own && !!d && (d === own || d.endsWith(`.${own}`));
}

// The sources a search answer listed, as text lines: "domain: title" (the title left out when empty or the same
// as the domain), "(your site)" after the customer's own. At most 20, as the API sends. Never a link.
export function sourceItems(citations, brandDomain) {
  return (Array.isArray(citations) ? citations : []).slice(0, 20).filter(c => c && (c.domain || c.title)).map(c => {
    const domain = typeof c.domain === 'string' ? c.domain : '';
    const title = typeof c.title === 'string' ? c.title : '';
    const own = isOwnDomain(domain, brandDomain);
    const base = domain && title && title !== domain ? `${domain}: ${title}` : domain || title;
    return { text: own ? `${base} (your site)` : base, own };
  });
}

// The result line for one engine's answer on one day.
export function answerResult(answer, kind) {
  if (!answer || answer.status === null || answer.status === undefined) return 'No check was recorded for this engine on this day.';
  if (answer.status === 'failed') return 'The check failed on this day, so there is no answer.';
  if (answer.status === 'skipped') return 'This engine was not checked on this day.';
  if (kind === 'brand') return answer.recognised ? 'Recognised' : 'Not recognised';
  return answer.named ? 'Named' : 'Not named';
}

export const kindLabel = kind => (kind === 'brand' ? 'Question about your brand' : 'Question about your field');

const MONTHS = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);
// 'YYYY-MM' -> 'November 2026' ('' for anything else).
export function monthLabel(month) {
  const m = typeof month === 'string' ? month.match(/^(\d{4})-(0[1-9]|1[0-2])$/) : null;
  return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : '';
}

export const REVIEW_LABELS = Object.freeze({ correct: 'described correctly', outdated: 'described with outdated details', incorrect: 'described incorrectly' });

// The team's review of how one engine describes the brand, for its card beside the Recognised result.
export function descriptionReview(d, month) {
  const verdict = REVIEW_LABELS[d && d.status] || '';
  const when = monthLabel(month);
  return {
    heading: `Legible team review${when ? ` (${when})` : ''}: ${verdict}`,
    text: d && typeof d.text === 'string' ? d.text : '',
  };
}

// One sent report's summary line: 'November 2026: Sample Ledger Co., sent 2 Dec 2026'.
export function reportTitle(r) {
  const parts = [monthLabel(r && r.month), r && r.brand && typeof r.brand.name === 'string' ? r.brand.name : ''].filter(Boolean);
  const sent = r && typeof r.sentAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(r.sentAt) ? `, sent ${formatDay(r.sentAt.slice(0, 10))}` : '';
  return parts.join(': ') + sent;
}

const REPORT_ID = /^[1-9][0-9]{0,15}$/;

// The list from GET /api/dashboard/reports: the entries that are well formed (an id, a month and a brand name), or
// null when the answer is not a list at all.
export function reportList(data) {
  if (!data || !Array.isArray(data.reports)) return null;
  return data.reports.filter(r => r && REPORT_ID.test(String(r.id)) && monthLabel(r.month) && r.brand && typeof r.brand.name === 'string');
}

// The text from GET /api/dashboard/reports?id=, when the answer is that report's; otherwise null.
export function reportText(data, id) {
  return data && String(data.id) === String(id) && typeof data.text === 'string' && data.text ? data.text : null;
}

// The line above the team's findings and recommendations.
export function notesNote(month) {
  const when = monthLabel(month);
  return when ? `From the Legible team’s review for ${when}.` : 'From the Legible team’s review.';
}

export function usageLines(limits) {
  const l = limits || {};
  const prompts = l.promptsAllowed
    ? `Prompts used: ${l.promptsUsed} of ${l.promptsAllowed} across all brands.`
    : `Prompts used: ${l.promptsUsed || 0}.`;
  const brands = l.brandsAllowed ? `Brands: ${l.brandsUsed} of ${l.brandsAllowed}.` : `Brands: ${l.brandsUsed || 0}.`;
  return [prompts, brands];
}

export function periodLine(window) {
  return `Showing ${formatDay(window.from)} to ${formatDay(window.to)}.`;
}

export function namesNote(namesWindow, count) {
  let text = `The names the assistants gave in their answers from ${formatDay(namesWindow.from)} to ${formatDay(namesWindow.to)}, with how many answers gave each. The assistants chose these names; Legible does not.`;
  if (namesWindow.clipped) text += ' Only the latest 31 days of the period you chose are counted here.';
  if (!count) text += ' No other names were given in this period.';
  return text;
}

export const mentionCount = n => (n === 1 ? 'in 1 answer' : `in ${n} answers`);

export function gridWindowNote(window) {
  const span = `${formatDay(window.from)} to ${formatDay(window.to)}`;
  return window.clipped
    ? `This table covers the latest 31 days of the period you chose: ${span}.`
    : `This table covers ${span}.`;
}

// The time of the latest check run for the brand, whatever its outcome (failed and skipped runs count too), so
// the label says "run", not "answer".
export function lastCheckLine(iso) {
  return iso ? `Last check run: ${formatTime(iso)}.` : 'No checks have run for this brand yet.';
}

// Option text for the brand picker, cut to `max` characters with an ellipsis so a long name or domain cannot
// widen the select past a phone screen.
export function truncate(text, max = OPTION_MAX) {
  const s = String(text ?? '');
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

export const brandOptionText = b => truncate(b.domain ? `${b.name} (${b.domain})` : b.name);

export function isOverview(d) {
  return !!d && typeof d === 'object' && !!d.account && typeof d.account.email === 'string' && Array.isArray(d.engines)
    && Array.isArray(d.brands) && Array.isArray(d.daily) && Array.isArray(d.totals) && Array.isArray(d.otherNames)
    && !!d.window && !!d.namesWindow && !!d.limits;
}

// What the page does with an overview answer. `brand` is the brand id the request asked for (null for the default).
// - 'retry-default': 404 or 400 for an asked-for brand (an old link to a brand that is no longer the account's):
//   drop the brand and load the default one. Only when a brand was asked for, so this can happen once in a row.
// - 'fail': any other error, or a body that is not an overview.
// - 'setup': the account is not set up yet. - 'no-brands': set up, but no active brand. - 'ready'.
export function overviewOutcome(res, brand) {
  if (!res) return 'fail';
  if ((res.status === 404 || res.status === 400) && brand !== null) return 'retry-default';
  if (!res.ok || !isOverview(res.data)) return 'fail';
  if (!res.data.setup) return 'setup';
  if (!res.data.brands.length || res.data.brand === null) return 'no-brands';
  return 'ready';
}

// Only the newest request of a kind may change the page: begin() hands out a ticket, and an answer whose ticket
// is no longer current (a newer request began, or the request was cancelled) is dropped.
export function requestGate() {
  let current = 0;
  return {
    begin: () => ++current,
    cancel: () => { current++; },
    isCurrent: ticket => ticket === current,
  };
}

// Whether closing the answers panel gives focus back to the cell that opened it: only when the person closed it
// (the Close button). When the page closes it because the view is reloading, focus stays where it is (on the
// Period or Brand select), because the cell is about to be replaced.
export function returnFocusOnClose(byUser, openerConnected) {
  return byUser === true && openerConnected === true;
}

// ---------- the page ----------

function make(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function initDashboard(root) {
  const $ = sel => root.querySelector(sel);
  const status = $('[data-app-status]');
  const error = $('[data-app-error]');
  const dash = $('[data-app-dash]');
  const signout = $('[data-app-signout]');
  const brandControl = $('[data-app-brand-control]');
  const brandSelect = $('[data-app-brand]');
  const rangeSelect = $('[data-app-range]');
  const sections = {
    overview: $('[data-app-overview]'),
    grid: $('[data-app-grid]'),
    prompts: $('[data-app-prompts]'),
  };
  const team = {
    readability: $('[data-app-readability-section]'),
    recommendations: $('[data-app-recommendations-section]'),
  };
  const drill = $('[data-app-drill]');
  const state = readState();
  const pageGate = requestGate();
  const drillGate = requestGate();
  let drillOpener = null;
  let shownGrid = null; // { overview, data } of the table on screen, so the view toggle redraws it without a request

  signout.addEventListener('click', async () => {
    signout.disabled = true;
    status.textContent = 'Signing you out…';
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch (err) {
      console.error(err);
    }
    window.location.assign('/login');
  });

  rangeSelect.value = state.range;
  rangeSelect.addEventListener('change', () => {
    state.range = RANGES.includes(rangeSelect.value) ? rangeSelect.value : DEFAULT_RANGE;
    writeState(state);
    load();
  });
  brandSelect.addEventListener('change', () => {
    state.brand = BRAND_ID.test(brandSelect.value) ? brandSelect.value : null;
    writeState(state);
    load();
  });
  $('[data-app-drill-close]').addEventListener('click', () => closeDrill(true));

  load();
  loadReports();

  // A section shows a message (loading, empty, error, setup in progress, read-only) in its polite live region
  // and, when showBody, its content.
  function section(sec, message, showBody) {
    const msg = sec.querySelector('[data-section-state]');
    msg.classList.toggle('dash__state--error', false);
    msg.textContent = message || '';
    sec.querySelector('[data-section-body]').hidden = !showBody;
  }
  function sectionError(sec, message, err) {
    if (err) console.error(err);
    section(sec, message, false);
    sec.querySelector('[data-section-state]').classList.toggle('dash__state--error', true);
  }
  // Runs one section's render; a throw becomes that section's error and the other sections carry on.
  function guarded(sec, render) {
    try {
      render();
    } catch (err) {
      sectionError(sec, SECTION_FAILED, err);
    }
  }

  // The whole page failed: the status line (polite) says so and the error paragraph (role="alert") explains.
  function failPage(err) {
    status.textContent = 'Sorry, your dashboard didn’t load.';
    dash.hidden = true;
    error.hidden = false;
    if (err) console.error(err);
  }

  async function load() {
    const ticket = pageGate.begin();
    closeDrill(false);
    hideNotes();
    status.textContent = 'Loading your dashboard…';
    for (const sec of Object.values(sections)) section(sec, 'Loading…', false);
    const { from, to } = rangeDates(state.range, todayUtc(Date.now()));
    let res;
    try {
      res = await api('/api/dashboard/overview', { query: { brand: state.brand, from, to } });
    } catch (err) {
      if (pageGate.isCurrent(ticket)) failPage(err);
      return;
    }
    if (!pageGate.isCurrent(ticket)) return;
    const outcome = overviewOutcome(res, state.brand);
    if (outcome === 'retry-default') {
      state.brand = null;
      writeState(state);
      load();
      return;
    }
    if (outcome === 'fail') { failPage(); return; }
    const data = res.data;
    try {
      error.hidden = true;
      dash.hidden = false;
      renderAccount(data);
    } catch (err) {
      failPage(err);
      return;
    }
    if (outcome === 'setup') {
      $('[data-app-controls]').hidden = true;
      const wait = 'Your account is being set up. This section fills in after the first daily checks have run.';
      for (const sec of Object.values(sections)) section(sec, wait, false);
      status.textContent = 'Your account is being set up.';
      return;
    }
    try {
      renderControls(data);
    } catch (err) {
      console.error(err);
      $('[data-app-controls]').hidden = true;
    }
    if (outcome === 'no-brands') {
      const none = `No brands are set up on your account yet. Email ${CONTACT} if you expected to see one.`;
      for (const sec of Object.values(sections)) section(sec, none, false);
      status.textContent = 'No brands are set up on your account yet.';
      return;
    }
    guarded(sections.overview, () => renderOverview(data));
    try {
      renderNotes(data.notes);
    } catch (err) {
      console.error(err);
      hideNotes();
    }
    guarded(sections.prompts, () => renderPrompts(data));
    status.textContent = '';
    loadGrid(ticket, data, from, to);
  }

  function renderAccount(data) {
    $('[data-app-email]').textContent = data.account.email;
    $('[data-app-plan]').textContent = planLabel(data.account.tier);
    $('[data-app-setup]').hidden = data.setup === true;
    $('[data-app-readonly]').hidden = data.readOnly !== true;
    $('[data-app-capped]').hidden = !(data.setup === true && data.costCapped === true);
  }

  function renderControls(data) {
    $('[data-app-controls]').hidden = false;
    rangeSelect.value = state.range;
    brandControl.hidden = data.brands.length < 2;
    brandSelect.replaceChildren(...data.brands.map(b => new Option(brandOptionText(b), String(b.id))));
    if (data.brand !== null) brandSelect.value = String(data.brand);
  }

  const readOnlyNote = data => (data.readOnly ? 'Checks are paused while your subscription is not active: these are the results collected before.' : '');

  function renderOverview(data) {
    const sec = sections.overview;
    const empty = !data.daily.length && data.totals.every(t => !t.categoryChecks && !t.brandChecks && !t.failed && !t.skipped);
    const note = empty
      ? 'No checks in this period yet. Results appear the day after the first daily checks run; try a longer period if you expected some.'
      : readOnlyNote(data);
    section(sec, note, !empty);
    if (empty) return;
    $('[data-app-period]').textContent = periodLine(data.window);
    $('[data-app-last-check]').textContent = lastCheckLine(data.lastCheckAt);

    $('[data-app-search-days]').textContent = searchDaysLine(data.searchDays);
    const totals = inPlanOrder(data.totals, data.engines);
    $('[data-app-cards]').replaceChildren(...data.engines.map(engine => {
      const card = make('div', 'dash__card');
      card.appendChild(make('h3', 'dash__card-title', engineLabel(engine)));
      const t = totals.find(r => r.engine === engine.id) || { categoryChecks: 0, named: 0, brandChecks: 0, recognised: 0, failed: 0, skipped: 0 };
      const lines = cardLines(t);
      for (const group of lines.groups) {
        card.appendChild(make('p', 'dash__card-kind', group.heading));
        for (const line of group.lines) card.appendChild(make('p', 'dash__card-line', line));
      }
      card.appendChild(make('p', 'dash__card-line dash__card-cited', lines.cited));
      if (lines.notCounted) card.appendChild(make('p', 'dash__card-line', lines.notCounted));
      // The team's review of how this engine describes the brand, beside the Recognised result.
      const review = data.notes && Array.isArray(data.notes.descriptions) ? data.notes.descriptions.find(d => d.engine === engine.id) : null;
      if (review) {
        const r = descriptionReview(review, data.notes.month);
        card.appendChild(make('p', 'dash__card-line', r.heading));
        if (r.text) card.appendChild(make('p', 'dash__card-line', r.text));
      }
      return card;
    }));

    // The engine filter: All, or one engine. The chart and its table follow it.
    const filter = $('[data-app-filter]');
    const legend = filter.querySelector('legend');
    const choices = [{ ids: [], text: 'All engines' }, ...data.engines.map(e => ({ ids: [e.id], text: engineLabel(e) }))];
    const buttons = choices.map(choice => {
      const b = make('button', 'button button--pill button--sm', choice.text);
      b.type = 'button';
      b.addEventListener('click', () => {
        for (const other of buttons) other.setAttribute('aria-pressed', other === b ? 'true' : 'false');
        guarded(sec, () => drawChart(data, choice.ids));
      });
      return b;
    });
    filter.replaceChildren(legend, ...buttons);
    buttons[0].setAttribute('aria-pressed', 'true');
    for (const b of buttons.slice(1)) b.setAttribute('aria-pressed', 'false');
    drawChart(data, []);

    const names = $('[data-app-names]');
    $('[data-app-names-note]').textContent = namesNote(data.namesWindow, data.otherNames.length);
    names.replaceChildren(...data.otherNames.map(n => {
      const li = make('li');
      li.appendChild(make('span', '', n.tracked ? `${n.name} (a competitor you listed)` : n.name));
      li.appendChild(make('span', 'dash__names-count', mentionCount(n.count)));
      return li;
    }));
    names.hidden = !data.otherNames.length;
  }

  // The team's site readability findings and prioritised recommendations for the brand's latest month with
  // notes. A list with nothing in it is not shown at all.
  function renderNotes(notes) {
    const lists = [
      [team.readability, '[data-app-readability]', '[data-app-readability-note]', notes && notes.readability],
      [team.recommendations, '[data-app-recommendations]', '[data-app-recommendations-note]', notes && notes.recommendations],
    ];
    for (const [sec, listSel, noteSel, items] of lists) {
      const texts = Array.isArray(items) ? items.filter(t => typeof t === 'string' && t) : [];
      sec.querySelector(listSel).replaceChildren(...texts.map(t => make('li', '', t)));
      sec.querySelector(noteSel).textContent = texts.length ? notesNote(notes.month) : '';
      sec.hidden = !texts.length;
    }
  }

  function hideNotes() {
    for (const sec of Object.values(team)) sec.hidden = true;
  }

  function drawChart(data, ids) {
    const points = chartPoints(data.daily, data.window, ids);
    const searched = searchDayList(data.daily, data.window, ids);
    const shown = data.engines.filter(e => !ids.length || ids.includes(e.id)).map(e => engineLabel(e));
    $('[data-app-chart]').replaceChildren(historyChart(points, shown, searched));
    $('[data-app-chart-rows]').replaceChildren(...points.map(p => {
      const tr = make('tr');
      const th = make('th', '', formatDay(p.day));
      th.scope = 'row';
      tr.appendChild(th);
      for (const v of [p.named, p.notNamed, p.checks]) tr.appendChild(make('td', 'dash__num', String(v)));
      tr.appendChild(make('td', '', searched.includes(p.day) ? 'Yes' : 'No'));
      return tr;
    }));
  }

  async function loadGrid(ticket, overview, from, to) {
    const sec = sections.grid;
    section(sec, 'Loading the prompt table…', false);
    let res;
    try {
      res = await api('/api/dashboard/prompts', { query: { brand: overview.brand, from, to } });
    } catch (err) {
      if (pageGate.isCurrent(ticket)) sectionError(sec, GRID_FAILED, err);
      return;
    }
    if (!pageGate.isCurrent(ticket)) return;
    const data = res.data;
    if (!res.ok || !data || !Array.isArray(data.prompts) || !Array.isArray(data.rows) || !Array.isArray(data.engines) || !data.window) {
      sectionError(sec, GRID_FAILED);
      return;
    }
    if (!data.prompts.length) {
      section(sec, 'No prompts are set up for this brand yet.', false);
      return;
    }
    try {
      renderGrid(sec, overview, data);
    } catch (err) {
      sectionError(sec, GRID_FAILED, err);
    }
  }

  function renderGrid(sec, overview, data) {
    shownGrid = { overview, data };
    section(sec, readOnlyNote(overview), true);
    $('[data-app-grid-window]').textContent = gridWindowNote(data.window);
    renderViewToggle();
    $('[data-app-grid-view-note]').textContent = viewNote(state.view);
    const ownBrand = overview.brands.find(b => b.id === overview.brand);
    const brandDomain = ownBrand ? ownBrand.domain : '';

    const head = $('[data-app-grid-head]');
    const first = make('th', '', 'Prompt');
    first.scope = 'col';
    head.replaceChildren(first, ...data.engines.map(e => {
      const th = make('th', '', engineLabel(e, true));
      th.scope = 'col';
      return th;
    }));
    $('[data-app-grid-footnote]').hidden = !data.engines.some(e => e.id === 'openai');

    const cells = Object.create(null);
    for (const r of data.rows) cells[`${r.promptId}:${r.engine}`] = r;
    $('[data-app-grid-rows]').replaceChildren(...data.prompts.map(prompt => {
      const tr = make('tr');
      const th = make('th');
      th.scope = 'row';
      th.appendChild(make('span', '', prompt.text));
      th.appendChild(make('span', 'dash__cell-days', ' ' + kindLabel(prompt.kind)));
      tr.appendChild(th);
      for (const engine of data.engines) {
        const row = cells[`${prompt.id}:${engine.id}`];
        const c = viewCell(row, prompt.kind, state.view);
        const td = make('td', `dash__cell--${c.tone}`);
        if (!c.open || !c.day) {
          td.appendChild(make('span', 'dash__cell-result', c.result));
          if (c.days) td.appendChild(make('span', 'dash__cell-days', c.days));
        } else {
          const b = make('button', 'dash__cell-button');
          b.type = 'button';
          b.appendChild(make('span', 'visually-hidden', `${engineLabel(engine)}, ${VIEW_LABELS[state.view].toLowerCase()}, latest result: `));
          b.appendChild(make('span', 'dash__cell-result', c.result));
          b.appendChild(make('span', 'dash__cell-days', c.days));
          if (c.cited) b.appendChild(make('span', 'dash__cell-days dash__cell-cited', c.cited));
          b.appendChild(make('span', 'visually-hidden', `. Show the answers from ${formatDay(c.day)}.`));
          const day = c.day;
          b.addEventListener('click', () => openDrill(overview.brand, prompt, day, b, brandDomain));
          td.appendChild(b);
        }
        tr.appendChild(td);
      }
      return tr;
    }));
  }

  // The table's view toggle: three pressed-state buttons, the chosen one kept in the address as `view`. A change
  // redraws the table on screen from the data already loaded.
  function renderViewToggle() {
    const box = $('[data-app-view]');
    const legend = box.querySelector('legend');
    const buttons = VIEWS.map(view => {
      const b = make('button', 'button button--pill button--sm', VIEW_LABELS[view]);
      b.type = 'button';
      b.setAttribute('aria-pressed', view === state.view ? 'true' : 'false');
      b.addEventListener('click', () => {
        if (state.view === view) return;
        state.view = view;
        writeState(state);
        closeDrill(false);
        const grid = shownGrid;
        if (!grid) return;
        try {
          renderGrid(sections.grid, grid.overview, grid.data);
          const pressed = $('[data-app-view]').querySelector('[aria-pressed="true"]');
          if (pressed) pressed.focus();
        } catch (err) {
          sectionError(sections.grid, GRID_FAILED, err);
        }
      });
      return b;
    });
    box.replaceChildren(legend, ...buttons);
  }

  async function openDrill(brand, prompt, day, opener, brandDomain) {
    const ticket = drillGate.begin();
    drillOpener = opener;
    const title = $('[data-app-drill-title]');
    const drillState = $('[data-app-drill-state]');
    const answers = $('[data-app-drill-answers]');
    drill.hidden = false;
    title.textContent = `Answers on ${formatDay(day)}`;
    $('[data-app-drill-prompt]').textContent = `Prompt: ${prompt.text}`;
    drillState.textContent = 'Loading the answers…';
    answers.replaceChildren();
    title.focus();
    let res;
    try {
      res = await api('/api/dashboard/prompts', { query: { prompt: prompt.id, day, brand } });
    } catch (err) {
      console.error(err);
      if (drillGate.isCurrent(ticket)) drillState.textContent = DRILL_FAILED;
      return;
    }
    if (!drillGate.isCurrent(ticket)) return;
    if (res.status === 404) { drillState.textContent = 'This prompt is no longer active, so its answers are not shown.'; return; }
    const data = res.data;
    if (!res.ok || !data || !Array.isArray(data.answers) || !Array.isArray(data.engines) || !data.prompt) {
      drillState.textContent = DRILL_FAILED;
      return;
    }
    try {
      renderAnswers(answers, data, brandDomain);
      drillState.textContent = '';
    } catch (err) {
      console.error(err);
      answers.replaceChildren();
      drillState.textContent = DRILL_FAILED;
    }
  }

  function renderAnswers(answers, data, brandDomain) {
    const kind = data.prompt.kind;
    const ordered = inPlanOrder(data.answers, data.engines);
    answers.replaceChildren(...data.engines.map(engine => {
      const a = ordered.find(x => x.engine === engine.id) || null;
      const item = make('div', 'dash__answer');
      item.appendChild(make('h4', 'dash__answer-title', engineLabel(engine)));
      const mode = answerMode(a);
      if (mode) item.appendChild(make('p', 'dash__answer-mode', mode));
      item.appendChild(make('p', '', answerResult(a, kind)));
      if (a && a.model) item.appendChild(make('p', 'dash__note', `Model: ${a.model}`));
      if (a && typeof a.answer === 'string' && a.answer) {
        const text = make('div', 'dash__answer-text', a.answer);
        text.tabIndex = 0;
        text.setAttribute('role', 'region');
        text.setAttribute('aria-label', `${engineLabel(engine)} answer`);
        item.appendChild(text);
      } else if (a && a.status === 'ok') {
        item.appendChild(make('p', 'dash__note', 'No answer text was stored for this check.'));
      }
      // The sources a search answer listed, as text only (domain and title), the customer's own site marked.
      if (a && a.mode === 'search' && a.status === 'ok') {
        const sources = sourceItems(a.citations, brandDomain);
        item.appendChild(make('p', 'dash__note', sources.length ? 'Sources this answer listed (shown as text, not links):' : 'This answer listed no sources.'));
        if (sources.length) {
          const list = make('ul', 'dash__list dash__sources');
          for (const src of sources) list.appendChild(make('li', src.own ? 'dash__source--own' : '', src.text));
          item.appendChild(list);
        }
      }
      if (a && Array.isArray(a.otherNames) && a.otherNames.length) {
        item.appendChild(make('p', 'dash__note', 'Other names in this answer:'));
        const list = make('ul', 'dash__list');
        for (const n of a.otherNames) list.appendChild(make('li', '', n.tracked ? `${n.name} (a competitor you listed)` : n.name));
        item.appendChild(list);
      }
      return item;
    }));
  }

  // byUser: the Close button. The page itself closes the panel (byUser false) when the view reloads, and then
  // leaves focus where it is.
  function closeDrill(byUser) {
    drillGate.cancel();
    if (drill.hidden) return;
    drill.hidden = true;
    const opener = drillOpener;
    drillOpener = null;
    if (opener && returnFocusOnClose(byUser, opener.isConnected)) opener.focus();
  }

  // The monthly reports emailed to the account: account-wide, so the list is loaded once with the page, not per
  // brand or period. A report's text is loaded when it is first opened. Hidden when there are none; its own error
  // when the list does not load.
  async function loadReports() {
    const sec = $('[data-app-reports]');
    const msg = $('[data-app-reports-state]');
    const body = $('[data-app-reports-body]');
    const failed = err => {
      if (err) console.error(err);
      body.hidden = true;
      msg.classList.toggle('dash__state--error', true);
      msg.textContent = 'Sorry, your monthly reports didn’t load. Refresh the page to try again.';
      sec.hidden = false;
    };
    let res;
    try {
      res = await api('/api/dashboard/reports');
    } catch (err) {
      failed(err);
      return;
    }
    const list = res && res.ok ? reportList(res.data) : null;
    if (!list) { failed(); return; }
    try {
      $('[data-app-reports-list]').replaceChildren(...list.map(reportItem));
      msg.textContent = '';
      body.hidden = false;
      sec.hidden = !list.length;
    } catch (err) {
      failed(err);
    }
  }

  // One report: a disclosure whose text is fetched the first time it is opened (and again after a failure).
  function reportItem(r) {
    const box = make('details', 'dash__report');
    box.appendChild(make('summary', '', reportTitle(r)));
    const state = make('p', 'dash__state');
    state.setAttribute('role', 'status');
    state.setAttribute('aria-live', 'polite');
    box.appendChild(state);
    let loaded = false;
    let loading = false;
    box.addEventListener('toggle', async () => {
      if (!box.open || loaded || loading) return;
      loading = true;
      state.classList.toggle('dash__state--error', false);
      state.textContent = 'Loading the report…';
      let text = null;
      try {
        const res = await api('/api/dashboard/reports', { query: { id: r.id } });
        text = res && res.ok ? reportText(res.data, r.id) : null;
      } catch (err) {
        console.error(err);
      }
      loading = false;
      if (text === null) {
        state.classList.toggle('dash__state--error', true);
        state.textContent = 'Sorry, this report didn’t load. Close it and open it again to try again.';
        return;
      }
      loaded = true;
      state.textContent = '';
      const block = make('div', 'dash__answer-text', text);
      block.tabIndex = 0;
      block.setAttribute('role', 'region');
      block.setAttribute('aria-label', `Monthly report: ${reportTitle(r)}`);
      box.appendChild(block);
    });
    return box;
  }

  function renderPrompts(data) {
    const sec = sections.prompts;
    section(sec, '', true);
    const [prompts, brands] = usageLines(data.limits);
    $('[data-app-usage]').textContent = `${prompts} ${brands}`;
    $('[data-app-brands]').replaceChildren(...data.brands.map(b => {
      const box = make('div', 'dash__brand');
      box.appendChild(make('h3', 'dash__brand-name', b.name));
      if (b.domain) box.appendChild(make('p', 'dash__note', b.domain));
      const brandPrompts = Array.isArray(b.prompts) ? b.prompts : [];
      const competitors = Array.isArray(b.competitors) ? b.competitors : [];
      box.appendChild(make('p', 'dash__note', brandPrompts.length ? 'Prompts checked every day:' : 'No prompts for this brand yet.'));
      if (brandPrompts.length) {
        const list = make('ul', 'dash__list');
        for (const p of brandPrompts) list.appendChild(make('li', '', `${p.text} (${kindLabel(p.kind).toLowerCase()})`));
        box.appendChild(list);
      }
      box.appendChild(make('p', 'dash__note', competitors.length ? 'Competitors you listed:' : 'No competitors listed.'));
      if (competitors.length) {
        const list = make('ul', 'dash__list');
        for (const c of competitors) list.appendChild(make('li', '', c));
        box.appendChild(list);
      }
      return box;
    }));
  }
}

// The address: read once on load, written with replaceState (no new history entry) when the view changes. A
// failed write (a browser refusing it) is logged and the controls keep working; only the reload memory is lost.
function readState() {
  return stateFromParams(new URLSearchParams(window.location.search));
}

function writeState(state) {
  try {
    history.replaceState(null, '', stateUrl(window.location.pathname, stateQuery(state)));
  } catch (err) {
    console.error(err);
  }
}
