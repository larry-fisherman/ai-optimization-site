// The customer dashboard (dashboard.html), laid out as an app shell (Phase 11B, D20 to D22): a left sidebar of
// sections (an icon rail on tablets; a bar of the main sections plus a "More" drawer on phones; js/app/shell.js), a
// top row with the section's name as the page's one <h1>, the brand and period pickers, and one view per section:
// - Overview: a row of figures (named, recognised and your site cited), the history
//   chart with the most frequent other names beside it, and a card per AI assistant;
// - Results by question: the question by assistant table and the answers sheet;
// - Sources and citations: "Your site cited as a source", per assistant and per question; "Why them, not me?"
//   (Phase 12E); "Can AI crawlers read your site?" (Phase 12G, GET /api/dashboard/crawlers, loaded when the section is
//   first shown for a brand);
// - Competitors and other names: the competitors listed and the other names;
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
// - Counts, and since Phase 12C rates beside them: "46 of 90 answers · 51%". Percentages are rendered by script only
//   (never written into a page), always next to the counts they come from. Since Phase 12B a question is asked
//   several times per check (RUNS_PER_CHECK); the API's answer fields count every answer, and a row from before
//   that is one answer. Rows without those fields (an older Worker) are shown as counts of checks, as before.
// - The view lives in the query string so a reload keeps it: `brand` (an id), `range` (7d, 30d, 90d, 12m) and
//   `section` (D20), read through URLSearchParams in one place
//   (readState). Filters write it with history.replaceState; a section change adds a history entry with
//   history.pushState, and Back (popstate) reads the address again through the same readState. Nothing else goes
//   there.
// - One kind of result (Phase 12A-2): every check asks with live web search, and the API counts web search answers
//   only, so checks from before the switch without web search never show. Sources an answer listed are shown as
//   text (domain and title), never as links: they come from model output.
// - Each section renders inside its own try: one that throws shows its own error and the others still load.
//
// The pure helpers are exported for the Node tests (worker/test/app-chart-views.test.mjs); initDashboard and the
// render functions need a browser DOM.
import { api } from './api.js';
import { mountAccountMenu } from './account.js';
import { initShell } from './shell.js';
import { initSetup } from './setup.js';
import { PAUSED_TEXT } from './setup-data.js';
import { chartKindRows, chartKindTotals, chartPoints, formatDay, historyChart, joinList, cleanCheckDays, checkDaysWords, checkDayOr,
  ratePercent, answersPerQuestion, multiRunLabel } from './chart.js';

export { formatDay };
export const PLANS = Object.freeze({ starter: 'Starter', growth: 'Growth', pro: 'Pro', enterprise: 'Enterprise' });
export const RANGES = Object.freeze(['7d', '30d', '90d', '12m']);
export const DEFAULT_RANGE = '30d';
export const OPTION_MAX = 60;
// Web search only (Phase 12A-2): every check asks with live web search, so the page shows one kind of result, with
// no view toggle and no "From built-in knowledge" label. The one line saying how checks run (wording item 12A2-01):
export const SCHEDULE_LINE = 'Every check asks each assistant with live web search, every day.';
// Phase 12A-3: a plan checked on some weekdays only (Starter; the overview's checkDays, UTC weekdays) is worded with
// those days (wording items 12A3-01 and 12A3-05 to 12A3-09). checkDays null (every day) keeps each approved line.
export const scheduleLine = checkDays => {
  const days = cleanCheckDays(checkDays);
  return days ? `Every check asks each assistant with live web search, on ${checkDaysWords(days)}.` : SCHEDULE_LINE;
};
export const questionsTitle = checkDays => {
  const days = cleanCheckDays(checkDays);
  return days ? `The questions we check on ${checkDaysWords(days)}` : 'The questions we check every day';
};
export const checkedLabel = checkDays => {
  const days = cleanCheckDays(checkDays);
  return days ? `Questions checked on ${checkDaysWords(days)}` : 'Questions checked every day';
};
// Help's "how checks work" paragraph opens with "Every day, " (dashboard.html); a plan with check days names them.
export const howChecksText = (text, checkDays) => {
  const days = cleanCheckDays(checkDays);
  return days && text.startsWith('Every day, ') ? `On ${checkDaysWords(days)}, ${text.slice('Every day, '.length)}` : text;
};
export const firstResultsLine = checkDays => {
  const days = cleanCheckDays(checkDays);
  return days ? `Your first results will appear after the next check, at 06:00 UTC on the next ${checkDayOr(days)}.` : FIRST_RESULTS;
};
export const emptyPeriodLine = checkDays => {
  const days = cleanCheckDays(checkDays);
  return days
    ? `No checks in this period yet. Results appear after the first checks have run (on ${checkDaysWords(days)}); try a longer period if you expected some.`
    : EMPTY_PERIOD;
};
// The read-only banner (dashboard.html) opens with "Daily checks are paused"; a plan with check days says "Checks are
// paused" (wording item 12A3-18), the rest unchanged.
export const readOnlyBannerText = (text, checkDays) => (cleanCheckDays(checkDays) && text.startsWith('Daily checks are paused')
  ? `Checks are paused${text.slice('Daily checks are paused'.length)}` : text);
// The "Checks are paused for this account." banner (dashboard.html, wording item 30-08): shown when the owner has paused
// the account's checks (overview checksPaused), and not when the account is read-only, whose banner already says checks
// are paused.
export const checksPausedBannerShown = data => !!data && data.checksPaused === true && data.readOnly !== true;
// The chart table's cell for a day that is not one of the plan's check days (wording item 12A3-02).
export const NOT_A_CHECK_DAY = 'Not a check day';
// The day the Recognised rule changed (Phase 12A-2, 2026-11-24): from then an answer about the brand counts only when
// one of the sources it cited is the brand's website. OWNER: set this to the day the change reached production.
export const RECOGNISED_RULE_FROM = '2026-11-24';
// The note on the Recognised figure when the period starts before that day (wording item 12A2-24).
export const recognisedRuleNote = day => `From ${formatDay(day)}, an answer counts only if it cited your website.`;
// The day "Your site cited as a source" began to count only the sources an answer cited (worker/lib/runs.js
// CITED_RULE_FROM). OWNER: set this to the day the change reached production in all three places: here, worker/lib/runs.js
// and the date in methodology.html's Sources item (tests keep the three equal).
export const CITED_RULE_FROM = '2026-12-06';
// The note under the cited figures when the period starts before that day ('' otherwise; wording item 12R-01).
export const citedRuleNote = window => (window && typeof window.from === 'string' && window.from < CITED_RULE_FROM
  ? `From ${formatDay(CITED_RULE_FROM)}, this counts only sources the answer cited. Before that it counted every source returned with the answer.` : '');
// The dashboard's sections (D20), in the sidebar's order; the default is the overview. `section` in the address is
// one of these or reads as the default.
export const SECTIONS = Object.freeze(['overview', 'results', 'sources', 'competitors', 'questions', 'reports', 'account', 'help']);
export const DEFAULT_SECTION = 'overview';
export const SECTION_LABELS = Object.freeze({
  overview: 'Overview', results: 'Results by question', sources: 'Sources and citations', competitors: 'Competitors and other names',
  questions: 'Your questions', reports: 'Findings and reports', account: 'Account', help: 'Help',
});
const RANGE_DAYS = Object.freeze({ '7d': 7, '30d': 30, '90d': 90 });
const BRAND_ID = /^[1-9][0-9]{0,15}$/;
const DAY_MS = 86400000;
const SECTION_FAILED = 'Sorry, this part of the dashboard didn’t load. Refresh the page to try again.';
const GRID_FAILED = 'Sorry, the results table didn’t load. Refresh the page to try again.';
const DRILL_FAILED = 'Sorry, the answers didn’t load. Try again, or refresh the page.';
const SETUP_TITLE = 'Set up your dashboard';
const FIRST_RESULTS = 'Your first results will appear after the next daily check.';
const EMPTY_PERIOD = 'No checks in this period yet. Results appear after the first daily checks have run; try a longer period if you expected some.';

// ---------- pure helpers ----------

// { brand, range, section } from the page's query string. Only these three keys are read; anything not a
// well-formed id, a known range or a known section is dropped. An old `view=` (Phase 7b's toggle) is ignored.
export function stateFromParams(params) {
  const brand = params.get('brand');
  const range = params.get('range');
  const section = params.get('section');
  return {
    brand: brand !== null && BRAND_ID.test(brand) ? brand : null,
    range: RANGES.includes(range) ? range : DEFAULT_RANGE,
    section: SECTIONS.includes(section) ? section : DEFAULT_SECTION,
  };
}

// The query string for a state ('' for the defaults). Only `brand`, `range` and `section`.
export function stateQuery(state) {
  const query = new URLSearchParams();
  if (state.brand !== null && BRAND_ID.test(String(state.brand))) query.set('brand', String(state.brand));
  if (RANGES.includes(state.range) && state.range !== DEFAULT_RANGE) query.set('range', state.range);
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

// "1 failed check and 2 skipped checks" as "Not counted: …", or '' when there are none. Google AI Overviews' skips
// (Phase 12D: notShown, Google showed no AI Overview; quota, the monthly Google limit) are counted apart (googleLines),
// so they are left out here.
export function notCountedLine(t) {
  const problems = [];
  const skipped = Math.max(0, (Number(t.skipped) || 0) - (Number(t.notShown) || 0) - (Number(t.quota) || 0));
  if (t.failed) problems.push(t.failed === 1 ? '1 failed check' : `${t.failed} failed checks`);
  if (skipped) problems.push(skipped === 1 ? '1 skipped check' : `${skipped} skipped checks`);
  return problems.length ? 'Not counted: ' + joinList(problems) : '';
}

const num = v => Number(v) || 0;

// Google AI Overviews (Phase 12D): the lines its card adds, counted apart from the results and never as "Not named"
// (wording items 12D-01 to 12D-03): "Google showed an AI Overview for 12 of 15 checks" (checks with an overview out of
// those Google was searched for; left out when there were none), "No AI Overview shown: 3" and "Not checked (monthly
// Google limit): 0". [] for every other engine, unless its row somehow carries such skips.
export const GOOGLE_ENGINE = 'aioverview';
export function googleLines(t) {
  if (!t || (t.engine !== GOOGLE_ENGINE && !num(t.notShown) && !num(t.quota))) return [];
  const shown = num(t.categoryChecks) + num(t.brandChecks);
  const searched = shown + num(t.notShown);
  const lines = [];
  if (searched) lines.push(`Google showed an AI Overview for ${shown} of ${searched} ${searched === 1 ? 'check' : 'checks'}`);
  lines.push(`No AI Overview shown: ${num(t.notShown)}`, `Not checked (monthly Google limit): ${num(t.quota)}`);
  return lines;
}

// The overview's totals rows are web search counts (Phase 12A-2): categoryChecks, named, brandChecks, recognised,
// cited, failed, skipped. How many search answers a row holds: its category and brand checks.
const searchAnswers = t => num(t.categoryChecks) + num(t.brandChecks);
const citedLineOf = (cited, answers) => (answers
  ? `Your site cited as a source in ${cited} of ${answers} search ${answers === 1 ? 'answer' : 'answers'}`
  : 'Your site cited as a source: no search answers in this period');

const ofChecks = (n, m, verb) => (m ? `${verb} in ${n} of ${m} ${m === 1 ? 'check' : 'checks'}` : 'no checks in this period');

// An engine card's lines: one per kind of question, then how many search answers listed the customer's own site
// among their sources, then the checks that were not counted.
// { groups: [{ heading, lines: [text] }], cited: text, notCounted: [text] }.
export function cardLines(t) {
  const missed = notCountedLine(t);
  return {
    groups: [
      { heading: 'Questions about your field', lines: [ofChecks(num(t.named), num(t.categoryChecks), 'Named')] },
      { heading: 'Questions about your brand', lines: [ofChecks(num(t.recognised), num(t.brandChecks), 'Recognised')] },
    ],
    cited: citedLineOf(num(t.cited), searchAnswers(t)),
    notCounted: missed ? [missed] : [],
  };
}

// An engine card: a row per kind of question (its label and "Named in N of M checks"), its "Not counted" line and
// the cited line. { rows: [{ label, value }], notCounted, cited }. Phase 12C: with answer counts, "Named in 46 of 90
// answers · 51%" and the cited line over answers, plus `position` ("Average position 2.1 when named", '' for none).
export function cardSummary(t) {
  if (hasAnswers(t)) {
    const value = (n, total, verb) => (total ? `${verb} in ${n} of ${total} ${total === 1 ? 'answer' : 'answers'} · ${ratePercent(n, total)}%` : 'No answers in this period');
    return {
      rows: [
        { label: 'Questions about your field', value: value(num(t.namedAnswers), num(t.categoryAnswers), 'Named') },
        { label: 'Questions about your brand', value: value(num(t.recognisedAnswers), num(t.brandAnswers), 'Recognised') },
      ],
      position: positionLine(t.positionSum, t.positionN),
      notCounted: notCountedLine(t),
      google: googleLines(t),
      cited: citedLineOf(num(t.citedAnswers), num(t.answers)),
    };
  }
  const value = (n, total, verb) => (total ? `${verb} in ${n} of ${total} ${total === 1 ? 'check' : 'checks'}` : 'No checks in this period');
  return {
    rows: [
      { label: 'Questions about your field', value: value(num(t.named), num(t.categoryChecks), 'Named') },
      { label: 'Questions about your brand', value: value(num(t.recognised), num(t.brandChecks), 'Recognised') },
    ],
    notCounted: notCountedLine(t),
    google: googleLines(t),
    cited: citedLineOf(num(t.cited), searchAnswers(t)),
  };
}

// Phase 12C: whether a totals or daily row carries the answer counts (GET /api/dashboard/overview since 12C).
export const hasAnswers = t => !!t && typeof t.answers === 'number';
// An average position as text, one decimal at most: 2 -> '2', 2.25 -> '2.3'; '' for none.
export const positionText = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? String(Math.round(v * 10) / 10) : '');
const avgOf = (sum, n) => (num(n) > 0 ? num(sum) / num(n) : null);
// "of 90 answers · 51%" (wording item 12C-01), or "no answers in this period".
export function ofAnswers(n, total, unit = 'answer') {
  return total ? `of ${total} ${total === 1 ? unit : `${unit}s`} · ${ratePercent(n, total)}%` : `no ${unit}s in this period`;
}
// "Average position 2.1 when named" (wording item 12C-02), or '' when no answer named the brand.
export const positionLine = (sum, n) => (avgOf(sum, n) === null ? '' : `Average position ${positionText(avgOf(sum, n))} when named`);

// The overview's first row (Phase 11B step 6): one figure for each kind of question, summed over the plan's
// assistants, then how many search answers cited the customer's site. [{ id, title, value, of, note, notCounted,
// rule?, position? }]: `rule` on Recognised and Your site cited, when `window.from` is before that figure's rule changed.
// Phase 12C: with answer counts, each figure counts answers with its rate ("46" "of 90 answers · 51%"), and the Named
// figure has `position` ("Average position 2.1 when named"); the not-counted line stays a count of checks. Without
// them (an older Worker), counts of checks only.
export function kpiCards(totals, window) {
  const citedRule = citedRuleNote(window) ? { rule: citedRuleNote(window) } : {};
  const before = !!window && typeof window.from === 'string' && window.from < RECOGNISED_RULE_FROM;
  if ((totals || []).some(hasAnswers)) {
    const keys = ['categoryAnswers', 'namedAnswers', 'brandAnswers', 'recognisedAnswers', 'citedAnswers', 'answers', 'positionSum', 'positionN', 'failed', 'skipped', 'notShown', 'quota'];
    const a = {};
    for (const k of keys) a[k] = 0;
    for (const t of totals) for (const k of keys) a[k] += num(t[k]);
    const position = positionLine(a.positionSum, a.positionN);
    return [
      { id: 'named', title: 'Named', value: String(a.namedAnswers), of: ofAnswers(a.namedAnswers, a.categoryAnswers), note: 'Questions about your field.', notCounted: notCountedLine(a),
        ...(position ? { position } : {}) },
      { id: 'recognised', title: 'Recognised', value: String(a.recognisedAnswers), of: ofAnswers(a.recognisedAnswers, a.brandAnswers), note: 'Questions about your brand.', notCounted: notCountedLine(a),
        ...(before ? { rule: recognisedRuleNote(RECOGNISED_RULE_FROM) } : {}) },
      { id: 'cited', title: 'Your site cited', value: String(a.citedAnswers), of: ofAnswers(a.citedAnswers, a.answers, 'search answer'),
        note: 'Search answers that cited a page of your website as a source.', notCounted: '', ...citedRule },
    ];
  }
  const sum = { categoryChecks: 0, named: 0, brandChecks: 0, recognised: 0, failed: 0, skipped: 0, cited: 0, notShown: 0, quota: 0 };
  for (const t of totals || []) for (const k of Object.keys(sum)) sum[k] += num(t[k]);
  const answers = sum.categoryChecks + sum.brandChecks;
  const of = (n, unit) => (n ? `of ${n} ${n === 1 ? unit : `${unit}s`}` : `no ${unit}s in this period`);
  return [
    { id: 'named', title: 'Named', value: String(sum.named), of: of(sum.categoryChecks, 'check'), note: 'Questions about your field.', notCounted: notCountedLine(sum) },
    { id: 'recognised', title: 'Recognised', value: String(sum.recognised), of: of(sum.brandChecks, 'check'), note: 'Questions about your brand.', notCounted: notCountedLine(sum),
      ...(before ? { rule: recognisedRuleNote(RECOGNISED_RULE_FROM) } : {}) },
    { id: 'cited', title: 'Your site cited', value: String(sum.cited), of: of(answers, 'search answer'),
      note: 'Search answers that cited a page of your website as a source.', notCounted: '', ...citedRule },
  ];
}

// "Your site cited as a source" for one assistant, from its totals row: { value, of }. Counts only.
export function citedFigure(t) {
  const x = t || {};
  // Phase 12C: over answers, with the rate.
  if (hasAnswers(x)) return { value: String(num(x.citedAnswers)), of: ofAnswers(num(x.citedAnswers), num(x.answers), 'search answer') };
  const answers = searchAnswers(x);
  return { value: String(num(x.cited)), of: answers ? `of ${answers} search ${answers === 1 ? 'answer' : 'answers'}` : 'no search answers in this period' };
}

// One cell of the "cited, by question" table, from a prompts row: how many of the period's answers cited the customer's
// site (without answer counts: on how many of the days with an answer). { text, tone }.
export function citedCell(row) {
  const r = row || {};
  const checked = num(r.checked);
  if (!checked) return { text: 'No web search answer', tone: 'none' };
  if (typeof r.citedAnswers === 'number' && num(r.answers)) {
    return { text: `Cited in ${r.citedAnswers} of ${num(r.answers)} ${num(r.answers) === 1 ? 'answer' : 'answers'}`, tone: r.citedAnswers ? 'positive' : 'negative' };
  }
  const cited = Math.min(num(r.cited), checked);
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

// The page title: the brand's name once a brand is shown, otherwise "Your dashboard".
export function pageTitle(data) {
  const brand = data && Array.isArray(data.brands) ? data.brands.find(b => b && b.id === data.brand) : null;
  return brand && typeof brand.name === 'string' && brand.name ? brand.name : 'Your dashboard';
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
// - with no ok check but failed or skipped ones: "Check failed", or the main reason it was not checked (wording
//   items 12A2-25, 12A2-26): "Not checked: the AI answered without searching" (no_search_used), "Not checked: this
//   AI can't search" (no_search), else "Not checked: paused" (a spending limit, an engine switched off); and on how
//   many of the days with a row that happened. Google AI Overviews (Phase 12D, wording items 12D-04 and 12D-05): "No
//   AI Overview shown" (not_shown, a neutral cell) and "Not checked (monthly Google limit)" (quota), never "Not named";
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
    const noSearchUsed = Math.min((row && Number(row.skippedNoSearchUsed)) || 0, skipped);
    const noSearch = Math.min((row && Number(row.skippedNoSearch)) || 0, skipped - noSearchUsed);
    const notShown = Math.min((row && Number(row.skippedNotShown)) || 0, skipped - noSearchUsed - noSearch);
    const quota = Math.min((row && Number(row.skippedQuota)) || 0, skipped - noSearchUsed - noSearch - notShown);
    const other = skipped - noSearchUsed - noSearch - notShown - quota;
    if (notShown && notShown >= quota && notShown >= other && notShown >= noSearchUsed && notShown >= noSearch) {
      return { result: 'No AI Overview shown', days: `on ${notShown} of ${total} days`, tone: 'none', open: false };
    }
    if (quota && quota >= other && quota >= noSearchUsed && quota >= noSearch) {
      return { result: 'Not checked (monthly Google limit)', days: `on ${quota} of ${total} days`, tone: 'problem', open: false };
    }
    if (noSearchUsed && noSearchUsed >= noSearch && noSearchUsed >= other) {
      return { result: 'Not checked: the AI answered without searching', days: `on ${noSearchUsed} of ${total} days`, tone: 'problem', open: false };
    }
    if (noSearch && noSearch >= other) return { result: 'Not checked: this AI can’t search', days: `on ${noSearch} of ${total} days`, tone: 'problem', open: false };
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

// One cell of the results table: cellText's result and days, plus `day`, the day the cell opens (the latest
// answer), and `cited`: in how many answers (without answer counts, on how many days) the customer's own site was cited ('' when none).
// With no check at all in the period: "No web search answer".
// Phase 12C: a row with answer counts (GET /api/dashboard/prompts since 12C) reads in answers. `result` is the latest
// day's ("Named" when any of that day's answers named the brand); `latest` that day's answers, "2 of 3 · #2" (#2: the
// average position that day, questions about the field only); `days` the period's, "41 of 90 · avg #2.3" (wording
// items 12C-03 and 12C-04); `spoken` the same in words for screen readers.
export function resultCell(row, kind) {
  const r = row || {};
  if (typeof r.answers === 'number' && num(r.checked) && r.latest && typeof r.latest.answers === 'number') {
    const l = r.latest;
    const brand = kind === 'brand';
    const positive = num(l.positiveAnswers) > 0;
    const pos = v => (!brand && positionText(v) ? positionText(v) : '');
    const word = brand ? (positive ? 'Recognised' : 'Not recognised') : (positive ? 'Named' : 'Not named');
    const verb = brand ? 'recognised' : 'named';
    const dayPos = pos(l.positionAvg);
    const periodPos = pos(r.positionAvg);
    const n = typeof r.citedAnswers === 'number' ? r.citedAnswers : null;
    const cited = n ? `your site cited in ${n === 1 ? '1 answer' : `${n} answers`}`
      : n === null && num(r.cited) ? `your site cited on ${num(r.cited) === 1 ? '1 day' : `${num(r.cited)} days`}` : '';
    return {
      result: word,
      latest: `${num(l.positiveAnswers)} of ${num(l.answers)}${dayPos ? ` · #${dayPos}` : ''}`,
      days: `${num(r.positiveAnswers)} of ${num(r.answers)}${periodPos ? ` · avg #${periodPos}` : ''}`,
      spoken: `${verb} in ${num(l.positiveAnswers)} of ${num(l.answers)} ${num(l.answers) === 1 ? 'answer' : 'answers'} on ${formatDay(l.day)}`
        + `${dayPos ? `, position ${dayPos}` : ''}; in this period ${verb} in ${num(r.positiveAnswers)} of ${num(r.answers)} ${num(r.answers) === 1 ? 'answer' : 'answers'}`
        + `${periodPos ? `, average position ${periodPos}` : ''}`,
      tone: positive ? 'positive' : 'negative',
      open: true,
      day: l.day,
      cited,
    };
  }
  const c = cellText({ checked: num(r.checked), positive: num(r.positive), failed: num(r.failed), skipped: num(r.skipped),
    skippedNoSearchUsed: num(r.skippedNoSearchUsed), skippedNoSearch: num(r.skippedNoSearch),
    skippedNotShown: num(r.skippedNotShown), skippedQuota: num(r.skippedQuota), latest: r.latest || null }, kind);
  if (c.result === 'No data') return { result: 'No web search answer', days: 'in this period', tone: 'none', open: false, day: null, cited: '' };
  const cited = c.open && num(r.cited) ? `your site cited on ${num(r.cited) === 1 ? '1 day' : `${num(r.cited)} days`}` : '';
  return { ...c, day: c.open ? r.latest.day : null, cited };
}

// The other names: one list (Phase 12A-2), with its empty state. { items, empty }.
export function namesList(otherNames) {
  return { items: Array.isArray(otherNames) ? otherNames : [], empty: 'No other names were given in this period.' };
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

// Phase 12F (wording item 12F-09): an answer's sources for the answers sheet, so "every answer, with the sources it
// cited" stays true. The sources the answer cited (`citedSources`) when they were recorded; for an answer stored
// before that (`citedSources` null or missing), the sources returned with it, labelled so. { heading, items }.
export const CITED_HEADING = 'Sources this answer cited (shown as text, not links):';
export const CITED_NONE = 'This answer cited no sources.';
export const RETURNED_HEADING = 'Sources returned with the answer (shown as text, not links):';
export const RETURNED_NONE = 'No sources were returned with this answer.';
export function answerSources(answer, brandDomain) {
  const a = answer || {};
  if (Array.isArray(a.citedSources)) {
    const items = sourceItems(a.citedSources, brandDomain);
    return { heading: items.length ? CITED_HEADING : CITED_NONE, items };
  }
  const items = sourceItems(a.citations, brandDomain);
  return { heading: items.length ? RETURNED_HEADING : RETURNED_NONE, items };
}

// The result line for one engine's answer on one day.
export function answerResult(answer, kind) {
  if (!answer || answer.status === null || answer.status === undefined) return 'No check with live web search was recorded for this AI assistant on this day.';
  if (answer.status === 'failed') return 'The check failed on this day, so there is no answer.';
  // Google AI Overviews (Phase 12D, wording items 12D-06 and 12D-07): never "Not named".
  if (answer.status === 'skipped' && answer.error === 'not_shown') return 'Google showed no AI Overview for this question on this day.';
  if (answer.status === 'skipped' && answer.error === 'quota') return 'Not checked (monthly Google limit).';
  if (answer.status === 'skipped') return 'This AI assistant was not checked on this day.';
  if (kind === 'brand') return answer.recognised ? 'Recognised' : 'Not recognised';
  return answer.named ? 'Named' : 'Not named';
}

// Phase 12C: one answer of a day's check (GET /api/dashboard/prompts?prompt=&day= `runs`), as its heading and result
// line (wording items 12C-08 to 12C-11): "Answer 2" and "Named · #3", "Not named", "Recognised", "This answer
// failed", "Not counted: answered without searching".
export function runResult(run, kind) {
  if (!run || run.status === 'failed') return 'This answer failed.';
  if (run.status !== 'ok') return 'Not counted: this answer was given without searching.';
  if (kind === 'brand') return run.recognised ? 'Recognised' : 'Not recognised';
  return run.named ? `Named${positionText(run.position) ? ` · #${positionText(run.position)}` : ''}` : 'Not named';
}
// A day's answers for one assistant in one line: "Named in 2 of 3 answers" ('' with one answer or none ok).
export function runsSummary(runs, kind) {
  const list = Array.isArray(runs) ? runs : [];
  const ok = list.filter(r => r && r.status === 'ok');
  if (list.length < 2 || !ok.length) return '';
  const n = ok.filter(r => (kind === 'brand' ? r.recognised : r.named)).length;
  return `${kind === 'brand' ? 'Recognised' : 'Named'} in ${n} of ${ok.length} ${ok.length === 1 ? 'answer' : 'answers'}`;
}
// The note that says what #2 means (wording item 12C-12).
export const POSITION_NOTE = '#2 means your brand was the second business the answer named.';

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
  let text = `The names the assistants gave in their answers from ${formatDay(namesWindow.from)} to ${formatDay(namesWindow.to)}, with how many answers gave each. The assistants chose these names; Legible does not.`;
  if (namesWindow.clipped) text += ' Only the latest 31 days of the period you chose are counted here.';
  if (!count) text += ' No other names were given in this period.';
  return text;
}

export const mentionCount = n => (n === 1 ? 'in 1 answer' : `in ${n} answers`);

// ---------- "Why them, not me?" (Phase 12E; GET /api/dashboard/sources; wording items 12E-01 to 12E-18) ----------
// The sites cited in the answers that named other businesses. Only the sources an answer actually cited count, and
// an answer's sources belong to the whole answer: the attribution note says so wherever these counts show. Pages are
// shown as text (title and address), never as links: they come from model output.

export const ATTRIBUTION_NOTE = 'An answer’s sources are for the whole answer, not for one name. A site here was cited in an answer that named them; it may not be where the name came from.';
export const GAPS_EMPTY = 'In this period, no site was cited in an answer that named other businesses but not you.';
export const WHY_NAMES_EMPTY = 'No answer in this period named another business, so there is no name to choose.';
export const SOURCES_LOADING = 'Loading the sources…';
export const SOURCES_FAILED = 'Sorry, the sources didn’t load. Refresh the page to try again.';
const answersText = n => (n === 1 ? '1 answer' : `${n} answers`);

// Whether a body is a sources answer the page can draw.
export function isSources(d) {
  return !!d && typeof d === 'object' && Array.isArray(d.names) && Array.isArray(d.gaps) && !!d.window
    && Number.isFinite(d.answers) && Number.isFinite(d.excluded);
}

// The period the counts cover and how many answers they come from.
export function sourcesWindowNote(d) {
  let text = `From the sources cited in ${answersText(d.answers)} from ${formatDay(d.window.from)} to ${formatDay(d.window.to)}.`;
  if (d.window.clipped) text += ' Only the latest 31 days of the period you chose are counted here.';
  return text;
}

// Answers stored before each answer's cited sources were recorded are left out; this line says so ('' when none is).
export function citedFromLine(d) {
  if (!d || !(d.excluded > 0)) return '';
  return d.citedFrom
    ? `Answers stored before we recorded which sources each answer cited are left out (${answersText(d.excluded)} in this period). Cited sources are counted from ${formatDay(d.citedFrom)}.`
    : 'The answers in this period were stored before we recorded which sources each answer cited, so none is counted here. Choose a later period, or wait for the next check.';
}

// "Sites to get onto": one line per site.
export const gapLine = g => `Cited in ${answersText(g.answersCiting)} that named others but not you`;
export const gapsSummary = d => `${d.gapAnswers} of the ${answersText(d.answers)} named other businesses but not you.`;

// "Why them, not me?": the chosen name's line, then one line per site.
export function whySummary(entry) {
  const base = `${entry.name} was named in ${answersText(entry.answers)}`;
  return entry.alsoNamedYou > 0 ? `${base}; you were also named in ${entry.alsoNamedYou} of them.` : `${base}.`;
}
export function whyLine(site, entry) {
  const base = `Cited in ${site.answersCiting} of ${answersText(entry.answers)} that named ${entry.name}`;
  return site.alsoNamedYou > 0 ? `${base} · you were also named in ${site.alsoNamedYou}` : base;
}
export const whyEmpty = name => `In this period, no site was cited in the answers that named ${name}${/[.!?]$/.test(name) ? '' : '.'}`;
export const whyOptionText = n => truncate(`${n.name}${n.tracked ? ' (a competitor you listed)' : ''}, ${mentionCount(n.answers)}`);

// Your own site among the cited sources ('' when it was not cited).
export function ownSiteLine(d) {
  const own = d && d.ownSite;
  if (!own || !own.domain || !(own.answersCiting > 0)) return '';
  return `Your site (${own.domain}) was cited in ${own.answersCiting} of these ${answersText(d.answers)}.`;
}

// An example page as text: "Title (address)", or the address alone.
export function exampleText(e) {
  const url = e && typeof e.url === 'string' ? e.url : '';
  const title = e && typeof e.title === 'string' ? e.title.trim() : '';
  return title && title !== url ? `${title} (${url})` : url;
}

// ---------- "Can AI crawlers read your site?" (Phase 12G; GET /api/dashboard/crawlers; wording items 12G-01 to 12G-21) ----------
// What the brand's robots.txt asks of each AI crawler, read once a week. It says what the file allows, never that a
// crawler visited (v1 has no visit evidence). Google-Extended and Applebot-Extended are robots.txt settings only: they
// never appear in server logs.

export const CRAWLERS_LOADING = 'Loading the crawler check…';
export const CRAWLERS_FAILED = 'Sorry, the crawler check didn’t load. Refresh the page to try again.';
// Lawyer's review (2026-12-06, wording items 29-12 to 29-16): robots.txt is a request, not access control, so no cell says
// "Blocked"; and a crawler reads "Allowed" only when a file was found and read. Five statuses per crawler and file: "Not
// checked yet", "Could not read the file", "No robots.txt found", "Allowed", "Asked to stay away" (and "Asked to stay
// away from some pages" for a partial rule). The stored access values ('allowed', 'partial', 'blocked') are unchanged.
export const CRAWLER_ACCESS = Object.freeze({ allowed: 'Allowed', partial: 'Asked to stay away from some pages', blocked: 'Asked to stay away' });
// For a fetcher whose maker says robots.txt may not apply to it (`advisory`: ChatGPT-User, Perplexity-User): what the file
// asks, never that it lets the fetcher in.
export const CRAWLER_ACCESS_ADVISORY = Object.freeze({ allowed: 'Not asked to stay away', partial: 'Asked to stay away from some pages', blocked: 'Asked to stay away' });
// The cell for every crawler when there is no rule to read: not checked yet (no result for this crawler), the file could
// not be read, or the site has no robots.txt.
export const CRAWLER_NOT_CHECKED = 'Not checked yet';
export const CRAWLER_UNREADABLE = 'Could not read the file';
export const CRAWLER_NO_FILE = 'No robots.txt found';
export const CRAWLER_FROM = Object.freeze({
  own: 'A rule for this crawler',
  any: 'Your rule for all crawlers',
  none: 'No rule applies',
});

// Whether a body is a crawlers answer the page can draw.
export function isCrawlers(d) {
  return !!d && typeof d === 'object' && typeof d.robotsUrl === 'string'
    && (d.latest === null || (!!d.latest && typeof d.latest === 'object' && typeof d.latest.status === 'string' && Array.isArray(d.latest.bots)));
}

// The line above the table: when the file was read and what came back.
export function crawlersStatusLine(d) {
  const file = d.robotsUrl || 'your site’s robots.txt';
  if (!d.latest) return `Not checked yet. We read ${file} once a week, on Sundays, and the result shows here.`;
  const when = formatDay(String(d.latest.checkedAt).slice(0, 10));
  if (d.latest.status === 'error') {
    const code = /^http_(4\d\d)$/.exec(d.latest.error || '');
    const why = code && code[1] !== '429' ? `the site refused our request (error ${code[1]}), which a firewall can do`
      : d.latest.error === 'html' ? 'the site answered with a web page instead of the file'
        : d.latest.error === 'too_complex' ? 'the file is too long or complex for our check' : '';
    if (why) return `On ${when}, ${file} could not be read: ${why}. So we can’t say what it allows. We’ll try again next week.`;
  }
  if (d.latest.status === 'error') return `On ${when} we couldn’t read ${file}, so we can’t say what it allows. We’ll try again next week.`;
  if (d.latest.status === 'no_robots') return `Checked ${when}: we found no robots.txt at ${file}, so no crawler is asked to stay away. That doesn’t mean crawlers can reach your site: firewalls, logins and other security controls can still block them.`;
  return `Checked ${when}: what ${file} asks of each AI crawler.`;
}

// A table row's result cell: { text, detail, tone }, tone the results table's cell style ('positive' for allowed,
// 'negative' for asked to stay away from all or some pages: a word and an icon, never colour alone; the request is the
// site's choice, not a fault). `status` is the file's ('ok', 'no_robots', 'error'): with no file or an unreadable one,
// every crawler reads so (neutral), never "Allowed". A crawler with no stored result (a token added since) reads "Not
// checked yet".
export function crawlerAccessCell(bot, status = 'ok') {
  if (status === 'error') return { text: CRAWLER_UNREADABLE, detail: '', tone: 'none' };
  if (status === 'no_robots') return { text: CRAWLER_NO_FILE, detail: '', tone: 'none' };
  const access = bot && CRAWLER_ACCESS[bot.access] ? bot.access : null;
  if (!access) return { text: CRAWLER_NOT_CHECKED, detail: '', tone: 'none' };
  return { text: (bot.advisory ? CRAWLER_ACCESS_ADVISORY : CRAWLER_ACCESS)[access], detail: CRAWLER_FROM[bot.from] || '', tone: access === 'allowed' ? 'positive' : 'negative' };
}

// The count line under the table ('' without a result).
export function crawlersSummary(d) {
  if (!d.latest || d.latest.status !== 'ok') return '';
  const crawlers = d.latest.bots.filter(b => !b.setting && b.access);
  const settings = d.latest.bots.filter(b => b.setting && b.access);
  const blocked = crawlers.filter(b => b.access === 'blocked').length;
  const partial = crawlers.filter(b => b.access === 'partial').length;
  const optedOut = settings.filter(b => b.access === 'blocked').length;
  const n = crawlers.length;
  let text;
  if (blocked && partial) text = `Your robots.txt asks ${blocked} of the ${n} crawlers to stay away and ${partial} more to stay away from some pages.`;
  else if (blocked) text = `Your robots.txt asks ${blocked} of the ${n} crawlers to stay away.`;
  else if (partial) text = `Your robots.txt asks ${partial} of the ${n} crawlers to stay away from some pages.`;
  else text = `Your robots.txt asks none of the ${n} crawlers to stay away.`;
  if (settings.length === 2 && !optedOut) text += ' It opts out of neither AI-use setting.';
  else if (settings.length) text += ` It opts out of ${optedOut} of the ${settings.length} AI-use settings.`;
  return text;
}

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
    && Array.isArray(d.otherNames)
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
  // Help's "how checks work" paragraph as the page wrote it (every day), worded again per plan (howChecksText).
  const HOW_CHECKS = $('[data-app-how-checks]').textContent;
  // The read-only banner as the page wrote it, worded again per plan (readOnlyBannerText).
  const READ_ONLY_BANNER = $('[data-app-readonly]').textContent;
  let grid = { key: null, data: null, loading: false }; // the prompts answer for the brand and dates on screen
  let reportsAsked = false;
  let me = null; // GET /api/auth/me's answer
  let ownerView = false; // the owner's "View as customer" session (GET /api/auth/me ownerView, Phase 10D)
  let setupMode = false; // the account is not set up yet: the guided setup is shown in place of the sections
  let pendingPrompt = null; // a question to bring into view when the results table is drawn ("See past results")
  // "Why them, not me?" (Phase 12E): the sources answer for the brand and dates on screen, and the name chosen.
  const sourcesGate = requestGate();
  let why = { key: null, data: null };
  let whyName = null;
  // "Can AI crawlers read your site?" (Phase 12G): the crawlers answer for the brand on screen (it has no period).
  const crawlersGate = requestGate();
  let crawlers = { key: null, data: null };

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
    // The plan's check days (Phase 12A-3), from the overview on screen: null (every day) until it has loaded.
    checkDays: () => (shown && shown.data ? cleanCheckDays(shown.data.checkDays) : null),
    announce: text => { status.textContent = text; },
    // The first setup is saved: the dashboard opens on Overview, waiting for the first daily check.
    onSetupDone: () => {
      setupMode = false;
      state.section = DEFAULT_SECTION;
      writeState(state);
      load().then(() => {
        title.focus();
        status.textContent = 'Your setup is saved. ' + firstResultsLine(shown && shown.data.checkDays);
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
    state.brand = next.brand;
    state.range = next.range;
    state.section = next.section;
    rangeSelect.value = state.range;
    show(true);
    if (reload) load();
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
    if (section === 'sources' && shown && shown.outcome === 'ready') ensureSources();
    if (section === 'sources' && shown && shown.outcome === 'ready') ensureCrawlers();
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
    sourcesGate.cancel();
    why = { key: null, data: null };
    crawlersGate.cancel();
    crawlers = { key: null, data: null };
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
    // A name chosen in "Why them, not me?" for one brand means nothing for another.
    if (shown && shown.data && shown.data.brand !== data.brand) whyName = null;
    shown = { data, outcome, from, to };
    // The words that say when checks run (Phase 12A-3): the plan's check days, or the every-day text as written.
    $('[data-app-prompts-title]').textContent = questionsTitle(data.checkDays);
    $('[data-app-how-checks]').textContent = howChecksText(HOW_CHECKS, data.checkDays);
    $('[data-app-readonly]').textContent = readOnlyBannerText(READ_ONLY_BANNER, data.checkDays);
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
    $('[data-app-checks-paused]').hidden = !checksPausedBannerShown(data);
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

  // A figure card: a title, the value with its "of M" beside it, a supporting line and, when some checks were not
  // counted, a line saying so. Counts only.
  function figureCard(k, cls = 'kpi') {
    const card = make('article', cls);
    const head = make('div', 'kpi__head');
    head.appendChild(make('h3', 'kpi__title', k.title));
    card.appendChild(head);
    const value = make('p', 'kpi__value');
    value.appendChild(make('span', 'kpi__num', k.value));
    value.appendChild(make('span', 'kpi__of', ` ${k.of}`));
    card.appendChild(value);
    if (k.note) card.appendChild(make('p', 'kpi__note', k.note));
    if (k.position) card.appendChild(make('p', 'kpi__note', k.position));
    if (k.rule) card.appendChild(make('p', 'kpi__note', k.rule));
    if (k.notCounted) card.appendChild(make('p', 'kpi__missed', k.notCounted));
    return card;
  }

  function renderOverview(data) {
    const sec = parts.overview;
    if (isEmpty(data)) {
      section(sec, data.lastCheckAt ? emptyPeriodLine(data.checkDays) : firstResultsLine(data.checkDays), false, 'empty');
      return;
    }
    section(sec, readOnlyNote(data), true);
    const totals = inPlanOrder(data.totals, data.engines);
    $('[data-app-kpis]').replaceChildren(...kpiCards(totals, data.window).map(k => figureCard(k)));

    $('[data-app-search-days]').textContent = scheduleLine(data.checkDays);
    $('[data-app-cards]').replaceChildren(...data.engines.map(engine => {
      const card = make('article', 'dash__card');
      card.appendChild(make('h3', 'dash__card-title', engineLabel(engine)));
      const t = totals.find(r => r.engine === engine.id) || { categoryChecks: 0, named: 0, brandChecks: 0, recognised: 0, failed: 0, skipped: 0 };
      const summary = cardSummary(t);
      const box = make('div', 'dash__card-mode');
      const list = make('dl', 'dash__card-stats');
      for (const row of summary.rows) {
        const item = make('div', 'dash__card-stat');
        item.appendChild(make('dt', '', row.label));
        item.appendChild(make('dd', '', row.value));
        list.appendChild(item);
      }
      box.appendChild(list);
      if (summary.position) box.appendChild(make('p', 'dash__note', summary.position));
      if (summary.notCounted) box.appendChild(make('p', 'dash__card-missed', summary.notCounted));
      for (const line of summary.google || []) box.appendChild(make('p', 'dash__note', line));
      card.appendChild(box);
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

    // Beside the chart: the three names given most often.
    $('[data-app-names-short]').replaceChildren(namesBox(namesList(data.otherNames), 3));
  }

  // The other names: the list (the first `max`), or its empty state. With `onWhy` (Competitors and other names), each
  // name has a "Why them, not me?" button that opens Sources and citations at that name (Phase 12E).
  function namesBox(l, max = Infinity, onWhy = null) {
    const box = make('div', 'dash__names-kind');
    if (!l.items.length) {
      box.appendChild(make('p', 'dash__empty dash__empty--small', l.empty));
      return box;
    }
    const ul = make('ul', 'dash__names');
    ul.replaceChildren(...l.items.slice(0, max).map(n => {
      const li = make('li');
      li.appendChild(make('span', '', n.tracked ? `${n.name} (a competitor you listed)` : n.name));
      li.appendChild(make('span', 'dash__names-count', mentionCount(n.count)));
      if (onWhy) {
        const b = make('button', 'dash__why-button', 'Why them, not me?');
        b.type = 'button';
        b.appendChild(make('span', 'visually-hidden', ` ${n.name}: the sites cited in the answers that named them`));
        b.addEventListener('click', () => onWhy(n.name));
        li.appendChild(b);
      }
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
      section(sec, emptyPeriodLine(data.checkDays), false, 'empty');
      return;
    }
    section(sec, readOnlyNote(data), true);
    const totals = inPlanOrder(data.totals, data.engines);
    $('[data-app-cited-engines]').replaceChildren(...data.engines.map(engine => {
      const t = totals.find(r => r.engine === engine.id);
      const f = citedFigure(t);
      return figureCard({ title: engineLabel(engine), value: f.value, of: f.of, note: '', notCounted: '' }, 'kpi kpi--compact');
    }));
    $('[data-app-cited-rule]').textContent = citedRuleNote(data.window);
    $('[data-app-cited-rule]').hidden = !citedRuleNote(data.window);
    const citedState = $('[data-app-cited-state]');
    citedState.classList.toggle('dash__state--error', false);
    citedState.textContent = 'Loading the table by question…';
    $('[data-app-cited-table]').hidden = true;
    $('[data-app-cited-note]').textContent = '';
  }

  function renderCitedTable(overview, data) {
    const citedState = $('[data-app-cited-state]');
    $('[data-app-cited-note]').textContent = [`How many of the live web search answers cited a page of your website. ${gridWindowNote(data.window)}`, citedRuleNote(data.window)].filter(Boolean).join(' ');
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

  // Competitors and other names: the competitors listed for the brand on screen, then the other names.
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
    const names = namesList(data.otherNames);
    $('[data-app-names-note]').textContent = namesNote(data.namesWindow, names.items.length);
    $('[data-app-names]').replaceChildren(namesBox(names, Infinity, name => {
      whyName = name;
      state.section = 'sources';
      pushSection(state);
      show(true);
    }));
  }

  // "Why them, not me?" (Phase 12E): asked for when Sources and citations is first shown for a brand and period.
  async function ensureSources() {
    const overview = shown.data;
    const key = `${overview.brand}|${shown.from}|${shown.to}`;
    if (why.key === key) {
      if (why.data) guardedWhy(() => renderWhy(overview, why.data));
      return;
    }
    why = { key, data: null };
    const ticket = sourcesGate.begin();
    whyState(SOURCES_LOADING, false);
    $('[data-app-why-body]').hidden = true;
    let res;
    try {
      res = await api('/api/dashboard/sources', { query: { brand: overview.brand, from: shown.from, to: shown.to } });
    } catch (err) {
      if (sourcesGate.isCurrent(ticket)) { why.key = null; whyState(SOURCES_FAILED, true, err); }
      return;
    }
    if (!sourcesGate.isCurrent(ticket)) return;
    if (!res.ok || !isSources(res.data)) { why.key = null; whyState(SOURCES_FAILED, true); return; }
    why.data = res.data;
    guardedWhy(() => renderWhy(overview, res.data));
  }

  function whyState(text, isError, err) {
    if (err) console.error(err);
    const msg = $('[data-app-why-state]');
    msg.classList.toggle('dash__state--error', isError === true);
    msg.textContent = text;
  }
  function guardedWhy(render) {
    try {
      render();
    } catch (err) {
      $('[data-app-why-body]').hidden = true;
      whyState(SOURCES_FAILED, true, err);
    }
  }

  // One site: its domain, its count line and up to three example pages, all as text.
  function siteItem(domain, line, examples) {
    const li = make('li', 'dash__site');
    li.appendChild(make('p', 'dash__site-domain', domain));
    li.appendChild(make('p', 'dash__site-count', line));
    const pages = (Array.isArray(examples) ? examples : []).map(exampleText).filter(Boolean);
    if (pages.length) {
      li.appendChild(make('p', 'dash__note', 'Pages cited (shown as text, not links):'));
      const list = make('ul', 'dash__list dash__sources');
      for (const t of pages) list.appendChild(make('li', '', t));
      li.appendChild(list);
    }
    return li;
  }

  function renderWhy(overview, data) {
    whyState('', false);
    $('[data-app-why-body]').hidden = false;
    $('[data-app-why-window]').textContent = sourcesWindowNote(data);
    const from = citedFromLine(data);
    $('[data-app-why-cited-from]').textContent = from;
    $('[data-app-why-cited-from]').hidden = !from;
    const own = ownSiteLine(data);
    $('[data-app-why-own]').textContent = own;
    $('[data-app-why-own]').hidden = !own;
    // Sites to get onto.
    const gaps = $('[data-app-gaps]');
    $('[data-app-gaps-summary]').textContent = data.answers ? gapsSummary(data) : '';
    if (data.gaps.length) {
      gaps.replaceChildren(...data.gaps.map(g => siteItem(g.domain, gapLine(g), g.examples)));
      $('[data-app-gaps-empty]').textContent = '';
    } else {
      gaps.replaceChildren();
      $('[data-app-gaps-empty]').textContent = GAPS_EMPTY;
    }
    // Why them, not me?: the name picker, then the chosen name's sites.
    const select = $('[data-app-why-name]');
    const names = data.names.slice();
    if (whyName !== null && !names.some(n => n.name === whyName)) {
      // A name outside the top ten (chosen in Competitors and other names): asked for on its own.
      loadWhyName(overview, whyName);
    }
    $('[data-app-why-picker]').hidden = !names.length;
    if (!names.length) {
      select.replaceChildren();
      $('[data-app-why-summary]').textContent = WHY_NAMES_EMPTY;
      $('[data-app-why-sites]').replaceChildren();
      return;
    }
    const chosen = names.find(n => n.name === whyName) || names[0];
    select.replaceChildren(...names.map(n => new Option(whyOptionText(n), n.name, false, n === chosen)));
    select.onchange = () => {
      whyName = select.value;
      const entry = why.data && why.data.names.find(n => n.name === whyName);
      if (entry) guardedWhy(() => drawWhyName(entry));
    };
    drawWhyName(chosen);
  }

  function drawWhyName(entry) {
    $('[data-app-why-summary]').textContent = whySummary(entry);
    const list = $('[data-app-why-sites]');
    list.replaceChildren(...entry.domains.map(d => siteItem(d.domain, whyLine(d, entry), d.examples)));
    $('[data-app-why-empty]').textContent = entry.domains.length ? '' : whyEmpty(entry.name);
  }

  // One name's sites, for a name the first answer did not include; added to the picker and chosen.
  async function loadWhyName(overview, name) {
    const ticket = sourcesGate.begin();
    let res;
    try {
      res = await api('/api/dashboard/sources', { query: { brand: overview.brand, from: shown.from, to: shown.to, name } });
    } catch (err) {
      if (sourcesGate.isCurrent(ticket)) whyState(SOURCES_FAILED, true, err);
      return;
    }
    if (!sourcesGate.isCurrent(ticket) || !why.data) return;
    if (!res.ok || !res.data || !Array.isArray(res.data.names) || !res.data.names.length) { whyState(SOURCES_FAILED, true); return; }
    const entry = res.data.names[0];
    if (!why.data.names.some(n => n.name === entry.name)) why.data.names.push(entry);
    whyName = entry.name;
    guardedWhy(() => renderWhy(overview, why.data));
  }

  // "Can AI crawlers read your site?" (Phase 12G): asked for when Sources and citations is first shown for a brand.
  async function ensureCrawlers() {
    const overview = shown.data;
    const key = String(overview.brand);
    if (crawlers.key === key) {
      if (crawlers.data) guardedCrawlers(() => renderCrawlers(crawlers.data));
      return;
    }
    crawlers = { key, data: null };
    const ticket = crawlersGate.begin();
    crawlersState(CRAWLERS_LOADING, false);
    $('[data-app-crawlers-body]').hidden = true;
    let res;
    try {
      res = await api('/api/dashboard/crawlers', { query: { brand: overview.brand } });
    } catch (err) {
      if (crawlersGate.isCurrent(ticket)) { crawlers.key = null; crawlersState(CRAWLERS_FAILED, true, err); }
      return;
    }
    if (!crawlersGate.isCurrent(ticket)) return;
    if (!res.ok || !isCrawlers(res.data)) { crawlers.key = null; crawlersState(CRAWLERS_FAILED, true); return; }
    crawlers.data = res.data;
    guardedCrawlers(() => renderCrawlers(res.data));
  }

  function crawlersState(text, isError, err) {
    if (err) console.error(err);
    const msg = $('[data-app-crawlers-state]');
    msg.classList.toggle('dash__state--error', isError === true);
    msg.textContent = text;
  }
  function guardedCrawlers(render) {
    try {
      render();
    } catch (err) {
      $('[data-app-crawlers-body]').hidden = true;
      crawlersState(CRAWLERS_FAILED, true, err);
    }
  }

  function renderCrawlers(data) {
    crawlersState('', false);
    $('[data-app-crawlers-body]').hidden = false;
    $('[data-app-crawlers-checked]').textContent = crawlersStatusLine(data);
    const summary = crawlersSummary(data);
    $('[data-app-crawlers-summary]').textContent = summary;
    $('[data-app-crawlers-summary]').hidden = !summary;
    const table = $('[data-app-crawlers-table]');
    if (!data.latest) {
      table.hidden = true;
      return;
    }
    table.hidden = false;
    $('[data-app-crawlers-rows]').replaceChildren(...data.latest.bots.map(bot => {
      const tr = make('tr');
      const th = make('th');
      th.scope = 'row';
      th.appendChild(make('span', 'dash__crawler-token', bot.token));
      th.appendChild(make('span', 'dash__cell-days', ` ${bot.company}`));
      tr.appendChild(th);
      tr.appendChild(make('td', 'dash__crawler-purpose', bot.purpose));
      const c = crawlerAccessCell(bot, data.latest.status);
      const td = make('td', `dash__crawler-access dash__cell--${c.tone}`);
      td.appendChild(make('span', 'dash__cell-result', c.text));
      if (c.detail) td.appendChild(make('span', 'dash__cell-days', ` ${c.detail}`));
      tr.appendChild(td);
      return tr;
    }));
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
    // Phase 12A-3: a plan checked on some weekdays only leaves its other days off the chart, and the table says
    // "Not a check day" for them, so they never read as missed checks.
    const points = chartPoints(data.daily, data.window, ids, data.checkDays);
    const kindRows = chartKindRows(data.daily, data.window, ids, data.checkDays);
    const shownEngines = data.engines.filter(e => !ids.length || ids.includes(e.id)).map(e => engineLabel(e));
    // Phase 12C: the bars count answers and are drawn as the day's rate; the first day with several answers per
    // question is marked in the chart, in its key and in the table.
    const answers = data.daily.some(hasAnswers);
    const label = data.multiRunFrom ? multiRunLabel(answersPerQuestion(data.daily, data.multiRunFrom), data.multiRunFrom) : null;
    const marker = label && kindRows.some(r => r.day === data.multiRunFrom && r.kind !== 'off') ? { day: data.multiRunFrom, ...label } : null;
    $('[data-app-chart]').replaceChildren(historyChart(points, shownEngines, chartKindTotals(kindRows), data.checkDays, data.window, { answers, marker }));
    $('[data-app-chart-marker]').hidden = !marker;
    $('[data-app-chart-marker-text]').textContent = marker ? marker.text : '';
    // The table: one row per day; a day with no checks (a day before the switch with only checks without web search
    // included) says so, and so does a day that is not a check day.
    const rows = [];
    for (const r of kindRows) {
      if (marker && r.day === marker.day) {
        const tr = make('tr', 'dash__group-row');
        const th = make('th', '', marker.text);
        th.scope = 'row';
        th.colSpan = 5;
        tr.appendChild(th);
        rows.push(tr);
      }
      const tr = make('tr');
      const th = make('th', '', formatDay(r.day));
      th.scope = 'row';
      tr.appendChild(th);
      if (r.kind !== 'search') {
        const td = make('td', '', r.kind === 'off' ? NOT_A_CHECK_DAY : 'No checks');
        td.colSpan = 4;
        tr.appendChild(td);
        rows.push(tr);
        continue;
      }
      for (const v of [r.named, r.notNamed, r.checks]) tr.appendChild(make('td', 'dash__num', String(v)));
      tr.appendChild(make('td', 'dash__num', `${ratePercent(r.named, r.checks)}%`));
      rows.push(tr);
    }
    $('[data-app-chart-rows]').replaceChildren(...rows);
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
    section(sec, readOnlyNote(overview), true);
    $('[data-app-grid-window]').textContent = gridWindowNote(data.window);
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
        const c = resultCell(row, prompt.kind);
        const td = make('td', `dash__cell--${c.tone}`);
        if (!c.open || !c.day) {
          td.appendChild(make('span', 'dash__cell-result', c.result));
          if (c.days) td.appendChild(make('span', 'dash__cell-days', c.days));
        } else {
          const b = make('button', 'dash__cell-button');
          b.type = 'button';
          b.appendChild(make('span', 'visually-hidden', `${engineLabel(engine)}, latest result: `));
          b.appendChild(make('span', 'dash__cell-result', c.result));
          if (c.latest) {
            // Phase 12C: the latest day's answers and the period's, short on screen and in words for screen readers.
            for (const text of [c.latest, c.days]) b.appendChild(make('span', 'dash__cell-days', text)).setAttribute('aria-hidden', 'true');
            b.appendChild(make('span', 'visually-hidden', `, ${c.spoken}`));
          } else {
            b.appendChild(make('span', 'dash__cell-days', c.days));
          }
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
      item.appendChild(head);
      // Phase 12C: with several answers, the line sums them up ("Named in 2 of 3 answers"), positive when any named.
      const several = !!a && Array.isArray(a.runs) && a.runs.length > 1;
      const summary = several ? runsSummary(a.runs, kind) : '';
      const result = summary || answerResult(a, kind);
      const positive = summary ? a.runs.some(r => r && r.status === 'ok' && (kind === 'brand' ? r.recognised : r.named))
        : !!a && (kind === 'brand' ? a.recognised : a.named);
      const tone = a && a.status === 'ok' ? (positive ? 'positive' : 'negative') : 'none';
      item.appendChild(make('p', `dash__answer-result dash__cell--${tone}`, '')).appendChild(make('span', 'dash__cell-result', result));
      if (a && a.model) item.appendChild(make('p', 'dash__note', `Model: ${a.model}`));
      // Phase 12C: a check with several answers shows each one, Answer 1 first, with its result, position, text,
      // sources and other names.
      if (several) {
        if (kind !== 'brand' && a.runs.some(r => r && r.status === 'ok' && r.named && positionText(r.position))) item.appendChild(make('p', 'dash__note', POSITION_NOTE));
        for (const run of a.runs) item.appendChild(runBlock(run, kind, engine, brandDomain));
        return item;
      }
      if (a && typeof a.answer === 'string' && a.answer) {
        const text = make('div', 'dash__answer-text', a.answer);
        text.tabIndex = 0;
        text.setAttribute('role', 'region');
        text.setAttribute('aria-label', `${engineLabel(engine)} answer`);
        item.appendChild(text);
      } else if (a && a.status === 'ok') {
        item.appendChild(make('p', 'dash__note', 'No answer text was stored for this check.'));
      }
      // The sources the answer cited (or, for an older answer, the ones returned with it), as text only (domain and
      // title), the customer's own site marked.
      if (a && a.status === 'ok') {
        const sources = answerSources(a, brandDomain);
        item.appendChild(make('p', 'dash__note', sources.heading));
        if (sources.items.length) {
          const list = make('ul', 'dash__list dash__sources');
          for (const src of sources.items) list.appendChild(make('li', src.own ? 'dash__source--own' : '', src.text));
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

  // One answer of several (Phase 12C): its heading, result, text, sources and other names, all as text.
  function runBlock(run, kind, engine, brandDomain) {
    const box = make('section', 'dash__run');
    box.appendChild(make('h4', 'dash__run-title', `Answer ${run.run}`));
    const ok = run.status === 'ok';
    const positive = ok && (kind === 'brand' ? run.recognised : run.named);
    box.appendChild(make('p', `dash__answer-result dash__cell--${ok ? (positive ? 'positive' : 'negative') : 'none'}`, '')).appendChild(make('span', 'dash__cell-result', runResult(run, kind)));
    if (ok && typeof run.answer === 'string' && run.answer) {
      const text = make('div', 'dash__answer-text', run.answer);
      text.tabIndex = 0;
      text.setAttribute('role', 'region');
      text.setAttribute('aria-label', `${engineLabel(engine)} answer ${run.run}`);
      box.appendChild(text);
    }
    if (ok) {
      const sources = answerSources(run, brandDomain);
      box.appendChild(make('p', 'dash__note', sources.heading));
      if (sources.items.length) {
        const list = make('ul', 'dash__list dash__sources');
        for (const src of sources.items) list.appendChild(make('li', src.own ? 'dash__source--own' : '', src.text));
        box.appendChild(list);
      }
    }
    if (Array.isArray(run.otherNames) && run.otherNames.length) {
      box.appendChild(make('p', 'dash__note', 'Other names in this answer:'));
      const list = make('ul', 'dash__list');
      for (const n of run.otherNames) list.appendChild(make('li', '', n.tracked ? `${n.name} (a competitor you listed)` : n.name));
      box.appendChild(list);
    }
    return box;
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
        box.appendChild(make('p', 'dash__brand-label', groups.checked.length ? checkedLabel(data.checkDays) : 'No questions for this brand yet.'));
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
