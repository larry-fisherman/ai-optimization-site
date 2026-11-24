// The customer dashboard (dashboard.html), laid out as an app shell (Phase 11B, D20 to D22): a left sidebar of
// sections (an icon rail on tablets; a bar of the main sections plus a "More" drawer on phones; js/app/shell.js), a
// top row with the section's name as the page's one <h1>, the brand and period pickers, and one view per section:
// - Overview: a row of figures (named and recognised, each kind of answer apart, and your site cited), the history
//   chart with the most frequent other names beside it, and a card per AI assistant;
// - Results by question: the question by assistant table, its view (search or plain), the answers sheet;
// - Sources and citations: "Your site cited as a source", per assistant and per question;
// - Competitors and other names: the competitors listed and the two other-names lists;
// - Your questions: the question editor (js/app/setup.js, Phase 11A-2), or the read-only list in an owner view or
//   while the subscription is not active;
// - Findings and reports: the team's notes and the monthly reports;
// - Account: the plan, the address, questions and brands used, Manage subscription and Sign out;
// - Help: how the checks work and "Get help from Legible".
// Until the account is set up, the guided setup (setup.js) is shown in place of every section (Phase 11A-2, D14).
// The account menu stays in the site header (account.js). Data comes from GET /api/dashboard/overview (loaded for
// every section, for the banners and the pickers), GET /api/dashboard/prompts (when Results or Sources is first
// shown for a brand and period) and GET /api/dashboard/reports (when Findings and reports is first shown); a 401
// sends the browser to /login (api.js). Sections show skeletons while loading.
//
// Rules this file keeps (tests/test_site.py Dashboard):
// - All text goes in through textContent or new Option(); nothing is inserted as HTML. Answers are plain text.
// - AI assistants are always shown in plan order (the order the API sends, Claude first) with the D1a labels: the
//   long label ("ChatGPT (via API)") where there is room, the short one ("ChatGPT") in the table's column headers,
//   with the footnote under the table.
// - Counts, never rates.
// - The view lives in the query string so a reload keeps it: `brand` (an id), `range` (7d, 30d, 90d, 12m), `view`
//   (the question table's search or plain) and `section` (D20), read through URLSearchParams in one place
//   (readState). Filters write it with history.replaceState; a section change adds a history entry with
//   history.pushState, and Back (popstate) reads the address again through the same readState. Nothing else goes
//   there.
// - Two kinds of result, labelled the same way everywhere (Phase 7b): "With live web search" (the SEARCH_DAYS
//   checks) and "From built-in knowledge" (the other days), always apart: no figure on the page adds the two
//   kinds together. Sources a search answer listed are shown as text (domain and title), never as links: they
//   come from model output.
// - Each section renders inside its own try: one that throws shows its own error and the others still load.
//
// The pure helpers are exported for the Node tests (worker/test/app-chart-views.test.mjs); initDashboard and the
// render functions need a browser DOM.
import { api } from './api.js';
import { mountAccountMenu } from './account.js';
import { initShell } from './shell.js';
import { initSetup } from './setup.js';
import { PAUSED_TEXT } from './setup-data.js';
import { chartKindRows, chartKindTotals, chartPoints, formatDay, historyChart, joinList, searchDayList } from './chart.js';

export { formatDay };
export const PLANS = Object.freeze({ starter: 'Starter', growth: 'Growth', pro: 'Pro', enterprise: 'Enterprise' });
export const RANGES = Object.freeze(['7d', '30d', '90d', '12m']);
export const DEFAULT_RANGE = '30d';
export const OPTION_MAX = 60;
// The prompt table's views: live web search answers (the default) or built-in knowledge answers. There is no
// combined view: an old address with view=all, or any other value, reads as the default.
export const VIEWS = Object.freeze(['search', 'plain']);
export const DEFAULT_VIEW = 'search';
export const SEARCH_LABEL = 'With live web search';
export const PLAIN_LABEL = 'From built-in knowledge';
export const VIEW_LABELS = Object.freeze({ search: SEARCH_LABEL, plain: PLAIN_LABEL });
// The dashboard's sections (D20), in the sidebar's order; the default is the overview. `section` in the address is
// one of these or reads as the default.
export const SECTIONS = Object.freeze(['overview', 'results', 'sources', 'competitors', 'questions', 'reports', 'account', 'help']);
export const DEFAULT_SECTION = 'overview';
export const SECTION_LABELS = Object.freeze({
  overview: 'Overview', results: 'Results by question', sources: 'Sources and citations', competitors: 'Competitors and other names',
  questions: 'Your questions', reports: 'Findings and reports', account: 'Account', help: 'Help',
});
const WEEKDAYS = Object.freeze(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']);
const RANGE_DAYS = Object.freeze({ '7d': 7, '30d': 30, '90d': 90 });
const BRAND_ID = /^[1-9][0-9]{0,15}$/;
const DAY_MS = 86400000;
const SECTION_FAILED = 'Sorry, this part of the dashboard didn’t load. Refresh the page to try again.';
const GRID_FAILED = 'Sorry, the results table didn’t load. Refresh the page to try again.';
const DRILL_FAILED = 'Sorry, the answers didn’t load. Try again, or refresh the page.';
const SETUP_TITLE = 'Set up your dashboard';
const FIRST_RESULTS = 'Your first results will appear after the next daily check.';

// ---------- pure helpers ----------

// { brand, range, view, section } from the page's query string. Only these four keys are read; anything not a
// well-formed id, a known range, a known view or a known section is dropped.
export function stateFromParams(params) {
  const brand = params.get('brand');
  const range = params.get('range');
  const view = params.get('view');
  const section = params.get('section');
  return {
    brand: brand !== null && BRAND_ID.test(brand) ? brand : null,
    range: RANGES.includes(range) ? range : DEFAULT_RANGE,
    view: VIEWS.includes(view) ? view : DEFAULT_VIEW,
    section: SECTIONS.includes(section) ? section : DEFAULT_SECTION,
  };
}

// The query string for a state ('' for the default view). Only `brand`, `range`, `view` and `section`.
export function stateQuery(state) {
  const query = new URLSearchParams();
  if (state.brand !== null && BRAND_ID.test(String(state.brand))) query.set('brand', String(state.brand));
  if (RANGES.includes(state.range) && state.range !== DEFAULT_RANGE) query.set('range', state.range);
  if (VIEWS.includes(state.view) && state.view !== DEFAULT_VIEW) query.set('view', state.view);
  if (SECTIONS.includes(state.section) && state.section !== DEFAULT_SECTION) query.set('section', state.section);
  return query.toString();
}

// Which pickers a section shows (D20): the brand picker (also hidden with one brand) and the period picker are
// hidden on Account and Help; the period picker on Your questions too (the list does not depend on it).
export function controlsFor(section) {
  return {
    brand: section !== 'account' && section !== 'help',
    range: !['questions', 'account', 'help'].includes(section),
  };
}

// The document title for a section: 'Results by question — Your dashboard — Legible'.
export const documentTitle = section => `${SECTION_LABELS[SECTIONS.includes(section) ? section : DEFAULT_SECTION]} — Your dashboard — Legible`;

// The URL handed to replaceState and pushState: the current path with any run of leading slashes made one (so a '//x' path can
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
  s.failed = Math.min(num(t.searchFailed), num(t.failed));
  s.skipped = Math.min(num(t.searchSkipped), num(t.skipped));
  return {
    search: s,
    plain: {
      categoryChecks: Math.max(0, num(t.categoryChecks) - s.categoryChecks), named: Math.max(0, num(t.named) - s.named),
      brandChecks: Math.max(0, num(t.brandChecks) - s.brandChecks), recognised: Math.max(0, num(t.recognised) - s.recognised),
      failed: num(t.failed) - s.failed, skipped: num(t.skipped) - s.skipped,
    },
    cited: num(t.cited),
    searchAnswers: s.categoryChecks + s.brandChecks,
  };
}

// The checks of each kind that were not counted (failed or skipped), each kind on its own line; [] when none.
export function notCountedLines(t) {
  const m = modeCounts(t);
  return [[SEARCH_LABEL, m.search], [PLAIN_LABEL, m.plain]]
    .map(([label, x]) => {
      const missed = notCountedLine(x);
      return missed ? `${missed.replace(/^Not counted: /, `Not counted, ${label.toLowerCase()}: `)}` : '';
    })
    .filter(Boolean);
}

const ofChecks = (n, m, verb) => (m ? `${verb} in ${n} of ${m} ${m === 1 ? 'check' : 'checks'}` : 'no checks in this period');

// An engine card's lines: for each kind of question, one line with live web search and one from built-in
// knowledge; then how many search answers listed the customer's own site among their sources; then the checks of
// each kind that were not counted. { groups: [{ heading, lines: [text] }], cited: text, notCounted: [text] }.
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
    notCounted: notCountedLines(t),
  };
}

// An engine card, one block per kind of result (Phase 10C): live web search first, then built-in knowledge, never
// added together. Each block has a row per kind of question (its label and "Named in N of M checks") and its own
// "Not counted" line; then the cited line for the card. Counts only.
// { blocks: [{ mode, label, rows: [{ label, value }], notCounted }], cited }.
export function cardSummary(t) {
  const m = modeCounts(t);
  const lines = cardLines(t);
  const value = (n, total, verb) => (total ? `${verb} in ${n} of ${total} ${total === 1 ? 'check' : 'checks'}` : 'No checks in this period');
  const block = (mode, label, x) => ({
    mode, label,
    rows: [
      { label: 'Questions about your field', value: value(x.named, x.categoryChecks, 'Named') },
      { label: 'Questions about your brand', value: value(x.recognised, x.brandChecks, 'Recognised') },
    ],
    notCounted: notCountedLine(x),
  });
  return { blocks: [block('search', SEARCH_LABEL, m.search), block('plain', PLAIN_LABEL, m.plain)], cited: lines.cited };
}

// The overview's first row (Phase 11B step 6): one figure for each kind of question and each kind of answer,
// summed over the plan's assistants, live web search and built-in knowledge always apart; then how many search
// answers cited the customer's site. [{ id, title, mode, value, of, note, notCounted }]. Counts only.
export function kpiCards(totals, searchDays) {
  const z = () => ({ categoryChecks: 0, named: 0, brandChecks: 0, recognised: 0, failed: 0, skipped: 0 });
  const sum = { search: z(), plain: z() };
  let cited = 0;
  let searchAnswers = 0;
  for (const t of totals || []) {
    const m = modeCounts(t);
    for (const kind of ['search', 'plain']) for (const k of Object.keys(sum[kind])) sum[kind][k] += m[kind][k];
    cited += m.cited;
    searchAnswers += m.searchAnswers;
  }
  const of = (n, unit) => (n ? `of ${n} ${n === 1 ? unit : `${unit}s`}` : `no ${unit}s in this period`);
  const card = (id, title, kind, n, m, note) => ({
    id, title, mode: kind === 'search' ? SEARCH_LABEL : PLAIN_LABEL, value: String(n), of: of(m, 'check'), note, notCounted: notCountedLine(sum[kind]),
  });
  // With every day a search day (searchDays, the account's), the built-in cards hold earlier checks only.
  const plainWhen = searchesEveryDay(searchDays) ? 'from earlier checks without web search' : 'on the other days';
  return [
    card('named-search', 'Named', 'search', sum.search.named, sum.search.categoryChecks, 'Questions about your field, on live web search days.'),
    card('named-plain', 'Named', 'plain', sum.plain.named, sum.plain.categoryChecks, `Questions about your field, ${plainWhen}.`),
    card('recognised-search', 'Recognised', 'search', sum.search.recognised, sum.search.brandChecks, 'Questions about your brand, on live web search days.'),
    card('recognised-plain', 'Recognised', 'plain', sum.plain.recognised, sum.plain.brandChecks, `Questions about your brand, ${plainWhen}.`),
    { id: 'cited', title: 'Your site cited', mode: SEARCH_LABEL, value: String(cited), of: of(searchAnswers, 'search answer'),
      note: 'Search answers that listed a page of your website as a source.', notCounted: '' },
  ];
}

// "Your site cited as a source" for one assistant, from its totals row: { value, of }. Counts only.
export function citedFigure(t) {
  const m = modeCounts(t || {});
  return { value: String(m.cited), of: m.searchAnswers ? `of ${m.searchAnswers} search ${m.searchAnswers === 1 ? 'answer' : 'answers'}` : 'no search answers in this period' };
}

// One cell of the "cited, by question" table, from a prompts row's `search` part: on how many of the days with a
// search answer that answer cited the customer's site. { text, tone }.
export function citedCell(row) {
  const s = (row && row.search) || {};
  const checked = num(s.checked);
  if (!checked) return { text: 'No web search answer', tone: 'none' };
  const cited = Math.min(num(s.cited), checked);
  return { text: `Cited on ${cited} of ${checked} ${checked === 1 ? 'day' : 'days'}`, tone: cited ? 'positive' : 'negative' };
}

// The questions of a results table in their order: the active ones, then the removed ones (still in the raw window)
// under their own heading. { active: [...], removed: [...] }.
export function promptGroups(prompts) {
  const list = Array.isArray(prompts) ? prompts : [];
  return { active: list.filter(p => p && p.active !== false), removed: list.filter(p => p && p.active === false) };
}

// The tab a key press on the tab list moves to (index), or null for any other key: arrows wrap, Home and End go
// to the ends.
export function tabIndexFor(key, current, count) {
  if (!count) return null;
  if (key === 'ArrowRight') return (current + 1) % count;
  if (key === 'ArrowLeft') return (current - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

// An active question that the plan's question limit leaves unchecked (GET /api/dashboard/prompts marks it
// `checked: false`, Phase 12A). A removed question is shown as removed, not paused.
export const isPaused = prompt => !!prompt && prompt.active !== false && prompt.checked === false;

// A brand's questions for the read-only "Your questions" list: { checked, paused }, each in the given order.
export function questionGroups(prompts) {
  const list = Array.isArray(prompts) ? prompts.filter(Boolean) : [];
  return { checked: list.filter(p => !isPaused(p)), paused: list.filter(isPaused) };
}

// True when every weekday is a live web search day (Growth, Pro and Enterprise from Phase 12A): there are no
// "other days", and results from built-in knowledge are from earlier checks.
export const searchesEveryDay = days => searchDaysText(days) === 'every day';

// The page title: the brand's name once a brand is shown, otherwise "Your dashboard".
export function pageTitle(data) {
  const brand = data && Array.isArray(data.brands) ? data.brands.find(b => b && b.id === data.brand) : null;
  return brand && typeof brand.name === 'string' && brand.name ? brand.name : 'Your dashboard';
}

// The configured search weekdays (getUTCDay numbers) as words: [1, 5] -> 'Mondays and Fridays'; all seven days ->
// 'every day'; '' for none.
export function searchDaysText(days) {
  const valid = [...new Set((Array.isArray(days) ? days : []).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))];
  if (valid.length === 7) return 'every day';
  return joinList(valid.map(d => `${WEEKDAYS[d]}s`));
}

// The line above the engine cards that says when each kind of check runs. An account that searches every day has
// no plain days: the line says so, and that results from built-in knowledge are from earlier checks.
export function searchDaysLine(days) {
  const when = searchDaysText(days);
  if (when === 'every day') {
    return `${SEARCH_LABEL}: every day’s checks, when each assistant looks things up online. Results from earlier checks without web search stay under “${PLAIN_LABEL}”.`;
  }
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

// One cell for the table's view, 'search' or 'plain' (anything else reads as 'search'): only that kind's share of the
// row, its answers, failures and skips, never the two kinds together. Adds `day`, the day the cell opens (that
// kind's latest answer), and `cited`, for the search view: on how many days the answer listed the customer's own
// site as a source ('' when none). With no check of that kind at all: "No web search answer" or "No built-in answer".
export function viewCell(row, kind, view) {
  const v = view === 'plain' ? 'plain' : 'search';
  const part = (row && row[v]) || {};
  const c = cellText({ checked: num(part.checked), positive: num(part.positive), failed: num(part.failed), skipped: num(part.skipped), latest: part.latest || null }, kind);
  if (c.result === 'No data') {
    return { result: v === 'search' ? 'No web search answer' : 'No built-in answer', days: 'in this period', tone: 'none', open: false, day: null, cited: '' };
  }
  const cited = v === 'search' && c.open && num(part.cited) ? `your site cited on ${num(part.cited) === 1 ? '1 day' : `${num(part.cited)} days`}` : '';
  return { ...c, day: c.open ? part.latest.day : null, cited };
}

// The note above the table for the chosen view. `searchDays`: the account's; with every day a search day the
// built-in view holds earlier checks only.
export function viewNote(view, searchDays) {
  if (view === 'plain' && searchesEveryDay(searchDays)) return `${PLAIN_LABEL}: the answers from earlier checks without web search, when each assistant answered without looking anything up. Every check now uses live web search, so no new answers of this kind are added.`;
  if (view === 'plain') return `${PLAIN_LABEL}: the answers from the other days, when each assistant answered without looking anything up. These change slowly, mainly when a new model version is released.`;
  return `${SEARCH_LABEL}: the answers from the days each assistant looked things up online. Closest to what the apps show people today, and where changes to your website can show up.`;
}

// The chart table's label for a row's kind of check.
export const kindOfCheck = kind => (kind === 'search' ? SEARCH_LABEL : kind === 'plain' ? PLAIN_LABEL : 'No checks');

// The other names, one list per kind of answer: [{ mode, heading, empty, items }], live web search first. An
// answer from an older API (a flat list) is shown as nothing rather than as one kind.
export function namesLists(otherNames) {
  const list = mode => (otherNames && Array.isArray(otherNames[mode]) ? otherNames[mode] : []);
  return [
    { mode: 'search', heading: SEARCH_LABEL, empty: 'No other names were given in answers with live web search in this period.', items: list('search') },
    { mode: 'plain', heading: PLAIN_LABEL, empty: 'No other names were given in answers from built-in knowledge in this period.', items: list('plain') },
  ];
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
  if (!answer || answer.status === null || answer.status === undefined) return 'No check was recorded for this AI assistant on this day.';
  if (answer.status === 'failed') return 'The check failed on this day, so there is no answer.';
  if (answer.status === 'skipped') return 'This AI assistant was not checked on this day.';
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
    ? `Questions used: ${l.promptsUsed} of ${l.promptsAllowed} across all brands.`
    : `Questions used: ${l.promptsUsed || 0}.`;
  const brands = l.brandsAllowed ? `Brands: ${l.brandsUsed} of ${l.brandsAllowed}.` : `Brands: ${l.brandsUsed || 0}.`;
  return [prompts, brands];
}

export function periodLine(window) {
  return `Showing ${formatDay(window.from)} to ${formatDay(window.to)}.`;
}

export function namesNote(namesWindow, count) {
  let text = `The names the assistants gave in their answers from ${formatDay(namesWindow.from)} to ${formatDay(namesWindow.to)}, with how many answers gave each, for each kind of answer apart. The assistants chose these names; Legible does not.`;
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
    && Array.isArray(d.brands) && Array.isArray(d.daily) && Array.isArray(d.totals)
    && !!d.otherNames && Array.isArray(d.otherNames.search) && Array.isArray(d.otherNames.plain)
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
  const title = $('[data-app-title]');
  const controls = $('[data-app-controls]');
  const brandControl = $('[data-app-brand-control]');
  const rangeControl = $('[data-app-range-control]');
  const brandSelect = $('[data-app-brand]');
  const rangeSelect = $('[data-app-range]');
  const views = Object.create(null);
  for (const s of SECTIONS) views[s] = $(`[data-view="${s}"]`);
  const parts = {
    overview: $('[data-app-overview]'),
    grid: $('[data-app-grid]'),
    sources: $('[data-app-sources]'),
    competitors: $('[data-app-competitors]'),
    prompts: $('[data-app-prompts]'),
  };
  const team = {
    readability: $('[data-app-readability-section]'),
    recommendations: $('[data-app-recommendations-section]'),
  };
  const drill = $('[data-app-drill]');
  const state = readState();
  const pageGate = requestGate();
  const gridGate = requestGate();
  const drillGate = requestGate();
  let drillOpener = null;
  let drillByUser = false;
  let shown = null; // the overview answer on screen, with its outcome and dates: { data, outcome, from, to }
  let grid = { key: null, data: null, loading: false }; // the prompts answer for the brand and dates on screen
  let shownGrid = null; // { overview, data } of the table on screen, so the view toggle redraws it without a request
  let reportsAsked = false;
  let me = null; // GET /api/auth/me's answer
  let ownerView = false; // the owner's "View as customer" session (GET /api/auth/me ownerView, Phase 10D)
  let setupMode = false; // the account is not set up yet: the guided setup is shown in place of the sections
  let pendingPrompt = null; // a question to bring into view when the results table is drawn ("See past results")

  const shell = initShell(root, section => {
    if (!SECTIONS.includes(section)) return;
    if (section === state.section) { title.focus(); return; }
    state.section = section;
    pushSection(state);
    show(true);
  });

  // Sign out, from any Sign out button (the account menu in the header or the phone menu, or the Account section).
  async function signOut(button) {
    button.disabled = true;
    status.textContent = 'Signing you out…';
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch (err) {
      console.error(err);
    }
    // Signing out of an owner view ends the view and goes back to the owner area.
    if (ownerView) window.location.assign('/owner');
    else window.location.assign('/login');
  }

  // The guided setup, the question editor and "Get help from Legible" (Phase 11A-2).
  const setupCtl = initSetup(root, {
    isOwnerView: () => ownerView,
    announce: text => { status.textContent = text; },
    // The first setup is saved: the dashboard opens on Overview, waiting for the first daily check.
    onSetupDone: () => {
      setupMode = false;
      state.section = DEFAULT_SECTION;
      writeState(state);
      load().then(() => {
        title.focus();
        status.textContent = 'Your setup is saved. ' + FIRST_RESULTS;
      });
    },
    // A save in the editor: the overview's lists (brands, questions, competitors) are read again.
    onSaved: () => { load(); },
    // "See past results" for a removed question: Results by question, at that question.
    openResults: (brandId, promptId) => {
      const brand = BRAND_ID.test(String(brandId)) ? String(brandId) : null;
      const reload = brand !== null && (!shown || String(shown.data.brand) !== brand);
      pendingPrompt = promptId;
      state.brand = brand ?? state.brand;
      state.section = 'results';
      pushSection(state);
      if (reload) load();
      else show(true);
    },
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
  // Back and Forward between sections (and filters set before them): the address is read again in readState.
  window.addEventListener('popstate', () => {
    const next = readState();
    const reload = next.brand !== state.brand || next.range !== state.range;
    const redraw = next.view !== state.view;
    state.brand = next.brand;
    state.range = next.range;
    state.view = next.view;
    state.section = next.section;
    rangeSelect.value = state.range;
    show(true);
    if (reload) load();
    else if (redraw && shownGrid) guardedGrid(() => renderGrid(parts.grid, shownGrid.overview, shownGrid.data));
  });
  $('[data-app-drill-close]').addEventListener('click', () => closeDrill(true));
  // Escape (the dialog's cancel) is the person closing it too; a click on the backdrop (outside the sheet) as well.
  drill.addEventListener('cancel', () => { drillByUser = true; });
  drill.addEventListener('click', e => { if (e.target === drill) closeDrill(true); });
  drill.addEventListener('close', afterDrillClosed);

  show(false);
  const meReady = loadAccount();
  load();

  // The section on screen: its view shown and the others hidden, its links marked current, its name as the page's
  // <h1> and in the tab title, its pickers, and its data loaded when it is first shown. `moved`: the person chose
  // it, so focus goes to the heading and the change is announced.
  function show(moved) {
    const section = state.section;
    closeDrill(false);
    // Not set up yet: the guided setup stands in for every section, so no section is marked current.
    shell.setCurrent(setupMode ? null : section);
    if (setupMode) {
      for (const view of Object.values(views)) view.hidden = true;
      title.textContent = SETUP_TITLE;
      document.title = `${SETUP_TITLE} — Legible`;
      controls.hidden = true;
      $('[data-app-brand-name]').parentElement.hidden = true;
      if (moved) {
        window.scrollTo(0, 0);
        title.focus();
        status.textContent = 'Finish setting up to see this section.';
      }
      return;
    }
    if (moved) setupCtl.leave();
    const adding = setupCtl.addingBrand();
    for (const [s, view] of Object.entries(views)) view.hidden = s !== section || (adding && s === 'questions');
    title.textContent = adding ? 'Add a brand' : SECTION_LABELS[section];
    document.title = documentTitle(section);
    const editing = section === 'questions' && showQuestions();
    const c = controlsFor(section);
    rangeControl.hidden = !c.range;
    brandControl.hidden = !c.brand || editing || adding || !shown || !shown.data.brands || shown.data.brands.length < 2;
    controls.classList.toggle('is-empty', brandControl.hidden && rangeControl.hidden);
    // the brand and period line belongs to the sections with results, not to Account, Help or the editor
    $('[data-app-brand-name]').parentElement.hidden = section === 'account' || section === 'help' || editing || adding;
    if (moved) {
      window.scrollTo(0, 0);
      title.focus();
      status.textContent = `${SECTION_LABELS[section]} shown.`;
    }
    if ((section === 'results' || section === 'sources') && shown && shown.outcome === 'ready') ensureGrid();
    if (section === 'reports' && !reportsAsked) loadReports();
  }

  // Your questions: the editor for an account that can change them; otherwise (an owner view, a subscription that
  // is not active, nothing loaded yet) the read-only list with a line saying why. True when the editor is shown.
  function showQuestions() {
    const ready = !!shown && shown.outcome === 'ready';
    const canEdit = ready && shown.data.readOnly !== true && !ownerView;
    parts.prompts.hidden = canEdit;
    $('[data-app-prompts-owner]').hidden = !(ready && ownerView);
    $('[data-app-prompts-paused]').hidden = !(ready && !ownerView && shown.data.readOnly === true);
    if (canEdit) setupCtl.showEditor();
    else setupCtl.hideEditor();
    return canEdit;
  }

  // The account menu in the header, once GET /api/auth/me answers (a 401 has already sent the browser to /login).
  async function loadAccount() {
    const msg = $('[data-app-account-state]');
    msg.textContent = 'Loading your account…';
    try {
      const res = await api('/api/auth/me');
      if (res.ok && res.data && typeof res.data.email === 'string') {
        me = res.data;
        mountAccountMenu(document, res.data, planLabel(res.data.tier), signOut);
      }
      // The owner's "View as customer": a banner with the account's address and the way back.
      if (res.ok && res.data && res.data.ownerView === true) {
        ownerView = true;
        $('[data-app-owner-view-email]').textContent = res.data.email;
        $('[data-app-owner-view]').hidden = false;
      }
    } catch (err) {
      console.error(err);
    }
    try {
      renderAccount();
    } catch (err) {
      console.error(err);
      msg.textContent = 'Sorry, your account details didn’t load. Refresh the page to try again.';
    }
  }

  // The Account section: the static template (with the Stripe portal link as markup) cloned once, its text filled
  // from GET /api/auth/me and the overview's limits.
  function renderAccount() {
    const msg = $('[data-app-account-state]');
    const body = $('[data-app-account-body]');
    if (!me) {
      msg.textContent = 'Sorry, your account details didn’t load. Refresh the page to try again.';
      return;
    }
    if (!body.firstElementChild) {
      const frag = $('template[data-app-billing-template]').content.cloneNode(true);
      for (const b of frag.querySelectorAll('[data-app-signout]')) b.addEventListener('click', () => signOut(b));
      body.replaceChildren(frag);
    }
    msg.textContent = '';
    body.querySelector('[data-account-email]').textContent = me.email;
    body.querySelector('[data-account-plan]').textContent = planLabel(me.tier);
    const limits = shown && shown.data && shown.data.limits;
    const [questions, brands] = limits ? usageLines(limits) : ['', ''];
    body.querySelector('[data-account-questions]').textContent = limits ? questions.replace(/^Questions used: /, '').replace(/\.$/, '') : 'Not set up yet';
    body.querySelector('[data-account-brands]').textContent = limits ? brands.replace(/^Brands: /, '').replace(/\.$/, '') : 'Not set up yet';
  }

  // A part's state. `kind` is 'loading' (skeleton shown; the message is for screen readers only), 'empty' (a
  // tidy empty state in place of the content), 'note' (a line above the content) or 'error'. The message goes in
  // the part's polite live region and, when showBody, the content shows.
  function section(sec, message, showBody, kind = showBody ? 'note' : 'empty') {
    const msg = sec.querySelector('[data-section-state]');
    sec.classList.toggle('is-loading', kind === 'loading');
    msg.classList.toggle('dash__state--error', kind === 'error');
    msg.classList.toggle('dash__state--empty', kind === 'empty' && !!message);
    msg.classList.toggle('visually-hidden', kind === 'loading');
    msg.textContent = message || '';
    sec.querySelector('[data-section-body]').hidden = !showBody;
  }
  function sectionError(sec, message, err) {
    if (err) console.error(err);
    section(sec, message, false, 'error');
  }
  // Runs one part's render; a throw becomes that part's error and the other parts carry on.
  function guarded(sec, render) {
    try {
      render();
    } catch (err) {
      sectionError(sec, SECTION_FAILED, err);
    }
  }
  function guardedGrid(render) {
    try {
      render();
    } catch (err) {
      sectionError(parts.grid, GRID_FAILED, err);
    }
  }

  // The whole page failed: the status line (polite) says so and the error paragraph (role="alert") explains.
  function failPage(err) {
    status.textContent = 'Sorry, your dashboard didn’t load.';
    dash.hidden = true;
    controls.hidden = true;
    error.hidden = false;
    if (err) console.error(err);
  }

  async function load() {
    const ticket = pageGate.begin();
    closeDrill(false);
    hideNotes();
    status.textContent = 'Loading your dashboard…';
    for (const sec of Object.values(parts)) section(sec, 'Loading…', false, 'loading');
    gridGate.cancel();
    grid = { key: null, data: null, loading: false };
    shownGrid = null;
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
    // whether this is the owner's view decides what Your questions and an account not set up show
    await meReady;
    if (!pageGate.isCurrent(ticket)) return;
    const data = res.data;
    shown = { data, outcome, from, to };
    try {
      error.hidden = true;
      dash.hidden = false;
      renderBanners(data);
    } catch (err) {
      failPage(err);
      return;
    }
    try {
      renderAccount();
    } catch (err) {
      console.error(err);
    }
    // Not set up yet, or no brand to show: the banner says so, and each section with results says there is nothing
    // to show yet. Account and Help still work.
    setupMode = outcome === 'setup' && data.readOnly !== true && !ownerView;
    if (setupMode) {
      $('[data-app-no-brands]').hidden = true;
      status.textContent = 'Your account is ready to set up.';
      show(false);
      setupCtl.showWizard();
      return;
    }
    setupCtl.hideWizard();
    if (outcome === 'setup' || outcome === 'no-brands') {
      controls.hidden = true;
      $('[data-app-brand-name]').textContent = '';
      $('[data-app-last-check]').textContent = '';
      $('[data-app-period]').textContent = '';
      const none = $('[data-app-no-brands]');
      none.textContent = outcome === 'setup'
        ? 'This account is not set up yet. Owner view: to change this account, use the owner area.'
        : 'No brands are set up on your account. If you expected to see one, choose Get help from Legible.';
      none.hidden = outcome === 'setup' && !ownerView;
      // A customer reaches the setup branch only when the account is read-only (an active one gets the wizard):
      // nobody is setting it up, and the customer can once the subscription is active again (11D, DJ-12).
      const pausedNotSetUp = outcome === 'setup' && data.readOnly === true && !ownerView;
      const waiting = pausedNotSetUp
        ? 'Nothing to show yet: this account was not set up before the subscription stopped. Once your subscription is active again, you can set it up here.'
        : outcome === 'setup'
          ? 'Nothing to show yet: your results appear here after your account is set up and the first daily checks have run.'
          : 'Nothing to show yet: no brands are set up on your account.';
      for (const sec of Object.values(parts)) section(sec, waiting, false, 'empty');
      status.textContent = pausedNotSetUp ? 'This account is not set up yet.'
        : outcome === 'setup' ? 'Your account is being set up.' : 'No brands are set up on your account yet.';
      show(false);
      return;
    }
    $('[data-app-no-brands]').hidden = true;
    try {
      renderControls(data);
    } catch (err) {
      console.error(err);
      controls.hidden = true;
    }
    $('[data-app-brand-name]').textContent = pageTitle(data) === 'Your dashboard' ? '' : `${pageTitle(data)}.`;
    $('[data-app-last-check]').textContent = lastCheckLine(data.lastCheckAt);
    $('[data-app-period]').textContent = periodLine(data.window);
    guarded(parts.overview, () => renderOverview(data));
    guarded(parts.sources, () => renderSources(data));
    guarded(parts.competitors, () => renderCompetitors(data));
    try {
      renderNotes(data.notes);
    } catch (err) {
      console.error(err);
      hideNotes();
    }
    guarded(parts.prompts, () => renderPrompts(data));
    section(parts.grid, 'Loading the results table…', false, 'loading');
    status.textContent = '';
    show(false);
  }

  function renderBanners(data) {
    $('[data-app-readonly]').hidden = data.readOnly !== true;
    $('[data-app-capped]').hidden = !(data.setup === true && data.costCapped === true);
  }

  function renderControls(data) {
    controls.hidden = false;
    rangeSelect.value = state.range;
    brandSelect.replaceChildren(...data.brands.map(b => new Option(brandOptionText(b), String(b.id))));
    if (data.brand !== null) brandSelect.value = String(data.brand);
  }

  const readOnlyNote = data => (data.readOnly ? 'Checks are paused while your subscription is not active: these are the results collected before.' : '');
  const isEmpty = data => !data.daily.length && data.totals.every(t => !t.categoryChecks && !t.brandChecks && !t.failed && !t.skipped);
  const EMPTY_PERIOD = 'No checks in this period yet. Results appear after the first daily checks have run; try a longer period if you expected some.';

  // A figure card: a title, the kind of answer as a label, the value with its "of M" beside it, a supporting line
  // and, when some checks were not counted, a line saying so. Counts only.
  function figureCard(k, cls = 'kpi') {
    const card = make('article', cls);
    const head = make('div', 'kpi__head');
    head.appendChild(make('h3', 'kpi__title', k.title));
    head.appendChild(make('p', `kpi__mode kpi__mode--${k.mode === SEARCH_LABEL ? 'search' : 'plain'}`, k.mode));
    card.appendChild(head);
    const value = make('p', 'kpi__value');
    value.appendChild(make('span', 'kpi__num', k.value));
    value.appendChild(make('span', 'kpi__of', ` ${k.of}`));
    card.appendChild(value);
    if (k.note) card.appendChild(make('p', 'kpi__note', k.note));
    if (k.notCounted) card.appendChild(make('p', 'kpi__missed', k.notCounted));
    return card;
  }

  function renderOverview(data) {
    const sec = parts.overview;
    if (isEmpty(data)) {
      section(sec, data.lastCheckAt ? EMPTY_PERIOD : FIRST_RESULTS, false, 'empty');
      return;
    }
    section(sec, readOnlyNote(data), true);
    const totals = inPlanOrder(data.totals, data.engines);
    $('[data-app-kpis]').replaceChildren(...kpiCards(totals, data.searchDays).map(k => figureCard(k)));

    $('[data-app-search-days]').textContent = searchDaysLine(data.searchDays);
    $('[data-app-cards]').replaceChildren(...data.engines.map(engine => {
      const card = make('article', 'dash__card');
      card.appendChild(make('h3', 'dash__card-title', engineLabel(engine)));
      const t = totals.find(r => r.engine === engine.id) || { categoryChecks: 0, named: 0, brandChecks: 0, recognised: 0, failed: 0, skipped: 0 };
      const summary = cardSummary(t);
      for (const block of summary.blocks) {
        const box = make('div', `dash__card-mode dash__card-mode--${block.mode}`);
        box.appendChild(make('p', `kpi__mode kpi__mode--${block.mode}`, block.label));
        const list = make('dl', 'dash__card-stats');
        for (const row of block.rows) {
          const item = make('div', 'dash__card-stat');
          item.appendChild(make('dt', '', row.label));
          item.appendChild(make('dd', '', row.value));
          list.appendChild(item);
        }
        box.appendChild(list);
        if (block.notCounted) box.appendChild(make('p', 'dash__card-missed', block.notCounted));
        card.appendChild(box);
      }
      // The team's review of how this assistant describes the brand, beside the Recognised result.
      const review = data.notes && Array.isArray(data.notes.descriptions) ? data.notes.descriptions.find(d => d.engine === engine.id) : null;
      if (review) {
        const r = descriptionReview(review, data.notes.month);
        const box = make('div', 'dash__card-review');
        box.appendChild(make('p', 'dash__card-review-head', r.heading));
        if (r.text) box.appendChild(make('p', '', r.text));
        card.appendChild(box);
      }
      card.appendChild(make('p', 'dash__card-cited', summary.cited));
      return card;
    }));

    // The assistant filter: All, or one assistant. The chart and its table follow it.
    const filter = $('[data-app-filter]');
    const legend = filter.querySelector('legend');
    const choices = [{ ids: [], text: 'All AI assistants' }, ...data.engines.map(e => ({ ids: [e.id], text: engineLabel(e) }))];
    const buttons = choices.map(choice => {
      const b = make('button', 'segmented__button', choice.text);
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

    // Beside the chart: the three names given most often, for each kind of answer apart.
    $('[data-app-names-short]').replaceChildren(...namesLists(data.otherNames).map(l => namesBox(l, 3)));
  }

  // One kind of answer's other names: a heading, then the list (the first `max`), or its empty state.
  function namesBox(l, max = Infinity) {
    const box = make('div', 'dash__names-kind');
    box.appendChild(make('h3', 'dash__names-heading', l.heading));
    if (!l.items.length) {
      box.appendChild(make('p', 'dash__empty dash__empty--small', l.empty));
      return box;
    }
    const ul = make('ul', 'dash__names');
    ul.replaceChildren(...l.items.slice(0, max).map(n => {
      const li = make('li');
      li.appendChild(make('span', '', n.tracked ? `${n.name} (a competitor you listed)` : n.name));
      li.appendChild(make('span', 'dash__names-count', mentionCount(n.count)));
      return li;
    }));
    box.appendChild(ul);
    return box;
  }

  // Sources and citations: "Your site cited as a source" per assistant (from the overview's totals); the per
  // question table follows when the prompts answer arrives (renderCitedTable).
  function renderSources(data) {
    const sec = parts.sources;
    if (isEmpty(data)) {
      section(sec, EMPTY_PERIOD, false, 'empty');
      return;
    }
    section(sec, readOnlyNote(data), true);
    const totals = inPlanOrder(data.totals, data.engines);
    $('[data-app-cited-engines]').replaceChildren(...data.engines.map(engine => {
      const t = totals.find(r => r.engine === engine.id);
      const f = citedFigure(t);
      return figureCard({ title: engineLabel(engine), mode: SEARCH_LABEL, value: f.value, of: f.of, note: '', notCounted: '' }, 'kpi kpi--compact');
    }));
    const citedState = $('[data-app-cited-state]');
    citedState.classList.toggle('dash__state--error', false);
    citedState.textContent = 'Loading the table by question…';
    $('[data-app-cited-table]').hidden = true;
    $('[data-app-cited-note]').textContent = '';
  }

  function renderCitedTable(overview, data) {
    const citedState = $('[data-app-cited-state]');
    $('[data-app-cited-note]').textContent = `On how many of the days with a live web search answer that answer listed a page of your website. ${gridWindowNote(data.window)}`;
    if (!data.prompts.length) {
      citedState.textContent = 'No questions are set up for this brand yet.';
      return;
    }
    const head = $('[data-app-cited-head]');
    const first = make('th', '', 'Question');
    first.scope = 'col';
    head.replaceChildren(first, ...data.engines.map(e => {
      const th = make('th', '', engineLabel(e, true));
      th.scope = 'col';
      return th;
    }));
    const cells = Object.create(null);
    for (const r of data.rows) cells[`${r.promptId}:${r.engine}`] = r;
    $('[data-app-cited-rows]').replaceChildren(...groupedRows(data.prompts, data.engines.length + 1, prompt => {
      const tr = make('tr');
      const th = make('th');
      th.scope = 'row';
      th.appendChild(make('span', 'dash__prompt-text', prompt.text));
      th.appendChild(make('span', 'dash__cell-days', ' ' + kindLabel(prompt.kind) + (prompt.active === false ? ' (removed)' : '')));
      tr.appendChild(th);
      for (const engine of data.engines) {
        const c = citedCell(cells[`${prompt.id}:${engine.id}`]);
        const td = make('td', `dash__cell--${c.tone === 'positive' ? 'cited' : 'none'}`);
        td.appendChild(make('span', 'dash__cell-result', c.text));
        tr.appendChild(td);
      }
      return tr;
    }));
    citedState.textContent = '';
    $('[data-app-cited-table]').hidden = false;
  }

  // Competitors and other names: the competitors listed for the brand on screen, then the two other-names lists.
  function renderCompetitors(data) {
    const sec = parts.competitors;
    section(sec, readOnlyNote(data), true);
    const brand = data.brands.find(b => b.id === data.brand);
    const competitors = brand && Array.isArray(brand.competitors) ? brand.competitors : [];
    const tracked = $('[data-app-tracked]');
    if (competitors.length) {
      const list = make('ul', 'dash__chips');
      for (const c of competitors) list.appendChild(make('li', 'dash__chip', c));
      tracked.replaceChildren(list);
    } else {
      tracked.replaceChildren(make('p', 'dash__empty dash__empty--small', 'No competitors listed for this brand.'));
    }
    const lists = namesLists(data.otherNames);
    $('[data-app-names-note]').textContent = namesNote(data.namesWindow, lists.reduce((n, l) => n + l.items.length, 0));
    $('[data-app-names]').replaceChildren(...lists.map(l => namesBox(l)));
  }

  // The team's site readability findings and prioritised recommendations for the brand's latest month with
  // notes, in Findings and reports. A list with nothing in it is not shown; with neither, the card shows its empty state.
  function renderNotes(notes) {
    const lists = [
      [team.readability, '[data-app-readability]', '[data-app-readability-note]', notes && notes.readability],
      [team.recommendations, '[data-app-recommendations]', '[data-app-recommendations-note]', notes && notes.recommendations],
    ];
    let any = false;
    for (const [sec, listSel, noteSel, items] of lists) {
      const texts = Array.isArray(items) ? items.filter(t => typeof t === 'string' && t) : [];
      sec.querySelector(listSel).replaceChildren(...texts.map(t => make('li', '', t)));
      sec.querySelector(noteSel).textContent = texts.length ? notesNote(notes.month) : '';
      sec.hidden = !texts.length;
      any = any || texts.length > 0;
    }
    $('[data-app-findings-empty]').hidden = any;
  }

  function hideNotes() {
    for (const sec of Object.values(team)) sec.hidden = true;
    $('[data-app-findings-empty]').hidden = false;
  }

  function drawChart(data, ids) {
    const points = chartPoints(data.daily, data.window, ids);
    const searched = searchDayList(data.daily, data.window, ids);
    const kindRows = chartKindRows(data.daily, data.window, ids);
    const shownEngines = data.engines.filter(e => !ids.length || ids.includes(e.id)).map(e => engineLabel(e));
    $('[data-app-chart]').replaceChildren(historyChart(points, shownEngines, searched, chartKindTotals(kindRows)));
    // The table: one row per day and kind of check, so no row adds the two kinds together.
    $('[data-app-chart-rows]').replaceChildren(...kindRows.map(r => {
      const tr = make('tr');
      const th = make('th', '', formatDay(r.day));
      th.scope = 'row';
      tr.appendChild(th);
      tr.appendChild(make('td', '', kindOfCheck(r.kind)));
      for (const v of [r.named, r.notNamed, r.checks]) tr.appendChild(make('td', 'dash__num', String(v)));
      return tr;
    }));
  }

  // The prompts answer for the brand and dates on screen, asked for once when Results or Sources is first shown,
  // and again only after a filter changes.
  async function ensureGrid() {
    const overview = shown.data;
    const key = `${overview.brand}|${shown.from}|${shown.to}`;
    if (grid.key === key) return;
    grid = { key, data: null, loading: true };
    const ticket = gridGate.begin();
    const sec = parts.grid;
    const citedState = $('[data-app-cited-state]');
    const failed = err => {
      sectionError(sec, GRID_FAILED, err);
      citedState.classList.toggle('dash__state--error', true);
      citedState.textContent = 'Sorry, the table by question didn’t load. Refresh the page to try again.';
      grid.key = null;
    };
    section(sec, 'Loading the results table…', false, 'loading');
    let res;
    try {
      res = await api('/api/dashboard/prompts', { query: { brand: overview.brand, from: shown.from, to: shown.to } });
    } catch (err) {
      if (gridGate.isCurrent(ticket)) failed(err);
      return;
    }
    if (!gridGate.isCurrent(ticket)) return;
    grid.loading = false;
    const data = res.data;
    if (!res.ok || !data || !Array.isArray(data.prompts) || !Array.isArray(data.rows) || !Array.isArray(data.engines) || !data.window) {
      failed();
      return;
    }
    grid.data = data;
    try {
      renderCitedTable(overview, data);
    } catch (err) {
      console.error(err);
      citedState.textContent = 'Sorry, the table by question didn’t load. Refresh the page to try again.';
    }
    if (!data.prompts.length) {
      section(sec, 'No questions are set up for this brand yet.', false, 'empty');
      return;
    }
    guardedGrid(() => renderGrid(sec, overview, data));
  }

  function renderGrid(sec, overview, data) {
    shownGrid = { overview, data };
    section(sec, readOnlyNote(overview), true);
    $('[data-app-grid-window]').textContent = gridWindowNote(data.window);
    renderViewToggle();
    $('[data-app-grid-view-note]').textContent = viewNote(state.view, overview.searchDays);
    const ownBrand = overview.brands.find(b => b.id === overview.brand);
    const brandDomain = ownBrand ? ownBrand.domain : '';

    const head = $('[data-app-grid-head]');
    const first = make('th', '', 'Question');
    first.scope = 'col';
    head.replaceChildren(first, ...data.engines.map(e => {
      const th = make('th', '', engineLabel(e, true));
      th.scope = 'col';
      return th;
    }));
    $('[data-app-grid-footnote]').hidden = !data.engines.some(e => e.id === 'openai');

    const cells = Object.create(null);
    for (const r of data.rows) cells[`${r.promptId}:${r.engine}`] = r;
    const rowHeads = Object.create(null);
    $('[data-app-grid-rows]').replaceChildren(...groupedRows(data.prompts, data.engines.length + 1, prompt => {
      const tr = make('tr');
      const th = make('th');
      th.scope = 'row';
      th.appendChild(make('span', 'dash__prompt-text', prompt.text));
      th.appendChild(make('span', 'dash__cell-days', ' ' + kindLabel(prompt.kind) + (prompt.active === false ? ' (removed)' : '')));
      if (isPaused(prompt)) th.appendChild(make('span', 'dash__cell-days', ' ' + PAUSED_TEXT));
      tr.appendChild(th);
      rowHeads[prompt.id] = th;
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
    // "See past results" asked for a question: bring its row into view and give it focus.
    if (pendingPrompt !== null) {
      const th = rowHeads[pendingPrompt];
      pendingPrompt = null;
      if (th) {
        th.tabIndex = -1;
        th.parentElement.classList.add('is-target');
        th.scrollIntoView({ block: 'center' });
        th.focus();
      } else {
        status.textContent = 'That question has no results in the period shown. Try a longer period.';
      }
    }
  }

  // A table's rows: the active questions, then the removed ones under a "Removed questions" heading row.
  function groupedRows(prompts, columns, rowFor) {
    const { active, removed } = promptGroups(prompts);
    const rows = active.map(rowFor);
    if (removed.length) {
      const tr = make('tr', 'dash__group-row');
      const th = make('th', '', 'Removed questions');
      th.colSpan = columns;
      th.appendChild(make('span', 'dash__cell-days', 'No longer checked. Their results stay here until they are 90 days old.'));
      tr.appendChild(th);
      rows.push(tr, ...removed.map(rowFor));
    }
    return rows;
  }

  // The table's view toggle, a segmented control of pressed-state buttons, the chosen one kept in the address as
  // `view`. A change redraws the table on screen from the data already loaded.
  function renderViewToggle() {
    const box = $('[data-app-view]');
    const legend = box.querySelector('legend');
    const buttons = VIEWS.map(view => {
      const b = make('button', 'segmented__button', VIEW_LABELS[view]);
      b.type = 'button';
      b.setAttribute('aria-pressed', view === state.view ? 'true' : 'false');
      b.addEventListener('click', () => {
        if (state.view === view) return;
        state.view = view;
        writeState(state);
        closeDrill(false);
        const shownTable = shownGrid;
        if (!shownTable) return;
        guardedGrid(() => {
          renderGrid(parts.grid, shownTable.overview, shownTable.data);
          const pressed = $('[data-app-view]').querySelector('[aria-pressed="true"]');
          if (pressed) pressed.focus();
        });
      });
      return b;
    });
    box.replaceChildren(legend, ...buttons);
  }

  // One day's answers in a side sheet (a modal <dialog>: focus stays inside it while open, Escape closes it).
  async function openDrill(brand, prompt, day, opener, brandDomain) {
    const ticket = drillGate.begin();
    drillOpener = opener;
    drillByUser = false;
    const drillTitle = $('[data-app-drill-title]');
    const drillState = $('[data-app-drill-state]');
    const answers = $('[data-app-drill-answers]');
    drillTitle.textContent = `Answers on ${formatDay(day)}`;
    $('[data-app-drill-prompt]').textContent = `Question: ${prompt.text}`;
    drillState.textContent = 'Loading the answers…';
    drillState.classList.toggle('is-loading', true);
    answers.replaceChildren();
    if (!drill.open) drill.showModal();
    drillTitle.focus();
    let res;
    try {
      res = await api('/api/dashboard/prompts', { query: { prompt: prompt.id, day, brand } });
    } catch (err) {
      console.error(err);
      if (drillGate.isCurrent(ticket)) drillFailed(drillState, DRILL_FAILED);
      return;
    }
    if (!drillGate.isCurrent(ticket)) return;
    if (res.status === 404) { drillFailed(drillState, 'This question’s answers are no longer available.'); return; }
    const data = res.data;
    if (!res.ok || !data || !Array.isArray(data.answers) || !Array.isArray(data.engines) || !data.prompt) {
      drillFailed(drillState, DRILL_FAILED);
      return;
    }
    try {
      renderAnswers(answers, data, brandDomain);
      drillState.classList.toggle('is-loading', false);
      drillState.textContent = '';
    } catch (err) {
      console.error(err);
      answers.replaceChildren();
      drillFailed(drillState, DRILL_FAILED);
    }
  }

  function drillFailed(drillState, message) {
    drillState.classList.toggle('is-loading', false);
    drillState.textContent = message;
  }

  function renderAnswers(answers, data, brandDomain) {
    const kind = data.prompt.kind;
    const ordered = inPlanOrder(data.answers, data.engines);
    answers.replaceChildren(...data.engines.map(engine => {
      const a = ordered.find(x => x.engine === engine.id) || null;
      const item = make('article', 'dash__answer');
      const head = make('div', 'dash__answer-head');
      head.appendChild(make('h3', 'dash__answer-title', engineLabel(engine)));
      const mode = answerMode(a);
      if (mode) head.appendChild(make('p', `kpi__mode kpi__mode--${a.mode === 'search' ? 'search' : 'plain'}`, mode));
      item.appendChild(head);
      const result = answerResult(a, kind);
      const tone = a && a.status === 'ok' ? ((kind === 'brand' ? a.recognised : a.named) ? 'positive' : 'negative') : 'none';
      item.appendChild(make('p', `dash__answer-result dash__cell--${tone}`, '')).appendChild(make('span', 'dash__cell-result', result));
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

  // byUser: the Close button, Escape or a click on the backdrop. The page itself closes the sheet (byUser false)
  // when the view reloads or the section changes, and then leaves focus where it is.
  function closeDrill(byUser) {
    drillGate.cancel();
    if (!drill.open) return;
    drillByUser = byUser;
    drill.close();
  }

  // After the <dialog> closed, whichever way: focus back to the cell that opened it only when the person closed it.
  function afterDrillClosed() {
    drillGate.cancel();
    const opener = drillOpener;
    drillOpener = null;
    if (opener && returnFocusOnClose(drillByUser, opener.isConnected)) opener.focus();
    drillByUser = false;
  }

  // The monthly reports emailed to the account: account-wide, so the list is loaded once, when Findings and
  // reports is first shown, not per brand or period. A report's text is loaded when it is first opened. With none,
  // the card says so; its own error when the list does not load.
  async function loadReports() {
    reportsAsked = true;
    const msg = $('[data-app-reports-state]');
    const reportsBody = $('[data-app-reports-body]');
    const failed = err => {
      if (err) console.error(err);
      reportsBody.hidden = true;
      msg.classList.toggle('dash__state--empty', false);
      msg.classList.toggle('dash__state--error', true);
      msg.textContent = 'Sorry, your monthly reports didn’t load. Refresh the page to try again.';
    };
    msg.textContent = 'Loading your monthly reports…';
    reportsBody.hidden = true;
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
      msg.classList.toggle('dash__state--empty', !list.length);
      msg.textContent = list.length ? '' : 'No monthly reports yet. Each month’s summary appears here once it has been emailed to you.';
      reportsBody.hidden = !list.length;
    } catch (err) {
      failed(err);
    }
  }

  // One report: a disclosure whose text is fetched the first time it is opened (and again after a failure).
  function reportItem(r) {
    const box = make('details', 'dash__report');
    box.appendChild(make('summary', '', reportTitle(r)));
    const reportState = make('p', 'dash__state');
    reportState.setAttribute('role', 'status');
    reportState.setAttribute('aria-live', 'polite');
    box.appendChild(reportState);
    let loaded = false;
    let loading = false;
    box.addEventListener('toggle', async () => {
      if (!box.open || loaded || loading) return;
      loading = true;
      reportState.classList.toggle('dash__state--error', false);
      reportState.textContent = 'Loading the report…';
      let text = null;
      try {
        const res = await api('/api/dashboard/reports', { query: { id: r.id } });
        text = res && res.ok ? reportText(res.data, r.id) : null;
      } catch (err) {
        console.error(err);
      }
      loading = false;
      if (text === null) {
        reportState.classList.toggle('dash__state--error', true);
        reportState.textContent = 'Sorry, this report didn’t load. Close it and open it again to try again.';
        return;
      }
      loaded = true;
      reportState.textContent = '';
      const block = make('div', 'dash__answer-text', text);
      block.tabIndex = 0;
      block.setAttribute('role', 'region');
      block.setAttribute('aria-label', `Monthly report: ${reportTitle(r)}`);
      box.appendChild(block);
    });
    return box;
  }

  function renderPrompts(data) {
    const sec = parts.prompts;
    section(sec, '', true);
    const [prompts, brands] = usageLines(data.limits);
    $('[data-app-usage]').textContent = `${prompts} ${brands}`;
    $('[data-app-brands]').replaceChildren(...data.brands.map(b => {
      const box = make('div', 'dash__brand');
      const head = make('div', 'dash__brand-head');
      head.appendChild(make('h3', 'dash__brand-name', b.name));
      if (b.domain) head.appendChild(make('p', 'dash__brand-domain', b.domain));
      box.appendChild(head);
      const brandPrompts = Array.isArray(b.prompts) ? b.prompts : [];
      const competitors = Array.isArray(b.competitors) ? b.competitors : [];
      // Questions over the plan's limit (Phase 12A) are listed apart, under "Paused: over your plan’s limit".
      const groups = questionGroups(brandPrompts);
      const questionList = items => {
        const list = make('ul', 'dash__prompt-list');
        for (const p of items) {
          const li = make('li');
          li.appendChild(make('span', '', p.text));
          li.appendChild(make('span', 'dash__tag', kindLabel(p.kind)));
          list.appendChild(li);
        }
        return list;
      };
      if (groups.checked.length || !groups.paused.length) {
        box.appendChild(make('p', 'dash__brand-label', groups.checked.length ? 'Questions checked every day' : 'No questions for this brand yet.'));
        if (groups.checked.length) box.appendChild(questionList(groups.checked));
      }
      if (groups.paused.length) {
        box.appendChild(make('p', 'dash__brand-label', PAUSED_TEXT));
        box.appendChild(questionList(groups.paused));
      }
      box.appendChild(make('p', 'dash__brand-label', competitors.length ? 'Competitors you listed' : 'No competitors listed.'));
      if (competitors.length) {
        const list = make('ul', 'dash__chips');
        for (const c of competitors) list.appendChild(make('li', 'dash__chip', c));
        box.appendChild(list);
      }
      return box;
    }));
  }
}

// The address: read here and only here (on load, and again on Back and Forward), written with replaceState (no new
// history entry) when a filter changes and with pushState (a new entry, so Back returns) when the section changes.
// A failed write (a browser refusing it) is logged and the controls keep working; only the reload memory is lost.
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

function pushSection(state) {
  try {
    history.pushState(null, '', stateUrl(window.location.pathname, stateQuery(state)));
  } catch (err) {
    console.error(err);
  }
}
