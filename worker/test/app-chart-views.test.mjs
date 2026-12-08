// The dashboard front end's pure helpers (js/app/chart.js, js/app/views.js, js/app/account.js), run under Node with no DOM.
// What this covers: the chart's data preparation, geometry and summary label; the views' state parsing, range
// dates, cell and count text, label choice, ordering and date formatting; the team's notes and monthly reports
// text (monthLabel, descriptionReview, notesNote, reportTitle, reportList, reportText); and the decisions initDashboard takes
// through pure helpers: which overview answers fall back to the default brand (overviewOutcome), which answers
// are stale (requestGate), whether closing the answers panel moves focus (returnFocusOnClose), and the URL handed
// to replaceState (stateUrl). What it does not cover: building the SVG and the page, and wiring those decisions
// to the DOM (historyChart, initDashboard and the render functions need a browser; see README, Customer
// dashboard, for the browser checks).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chartPoints, chartSummary, chartGeometry, daysBetween, joinList, VIEW, chartKindRows, chartKindTotals, SEGMENT_GAP, cleanCheckDays,
  ratePercent, ratePoints, answersPerQuestion, multiRunLabel, markerX } from '../../js/app/chart.js';
import {
  stateFromParams, stateQuery, rangeDates, todayUtc, formatDay, formatTime, planLabel, engineLabel, inPlanOrder,
  countLines, cellText, answerResult, kindLabel, usageLines, namesNote, mentionCount, gridWindowNote, lastCheckLine,
  brandOptionText, RANGES, DEFAULT_RANGE, stateUrl, truncate, OPTION_MAX, isOverview, overviewOutcome, requestGate,
  returnFocusOnClose, monthLabel, descriptionReview, notesNote, reportTitle, reportList, reportText,
  cardLines, notCountedLine, resultCell, namesList, SCHEDULE_LINE,
  isOwnDomain, sourceItems, cardSummary, tabIndexFor, pageTitle,
  SECTIONS, DEFAULT_SECTION, SECTION_LABELS, controlsFor, documentTitle, kpiCards, citedFigure, citedCell,
  isPaused, questionGroups, RECOGNISED_RULE_FROM, recognisedRuleNote,
  scheduleLine, questionsTitle, checkedLabel, howChecksText, firstResultsLine, emptyPeriodLine, NOT_A_CHECK_DAY, readOnlyBannerText, checksPausedBannerShown,
  hasAnswers, positionText, ofAnswers, positionLine, runResult, runsSummary, POSITION_NOTE,
  ATTRIBUTION_NOTE, GAPS_EMPTY, WHY_NAMES_EMPTY, isSources, sourcesWindowNote, citedFromLine, gapLine, gapsSummary, whySummary, whyLine, whyEmpty,
  whyOptionText, ownSiteLine, exampleText, answerSources,
  CITED_RULE_FROM, citedRuleNote, CRAWLERS_LOADING, CRAWLERS_FAILED, CRAWLER_ACCESS, CRAWLER_FROM, isCrawlers, crawlersStatusLine, crawlerAccessCell, crawlersSummary,
} from '../../js/app/views.js';
import { CRAWLERS as CRAWLER_TOKENS } from '../lib/crawlers.js';
import { CITED_RULE_FROM as WORKER_CITED_RULE_FROM } from '../lib/runs.js';
import { setupScheduleText } from '../../js/app/setup-data.js';
import { isPlainClick, drawerNext } from '../../js/app/shell.js';
import { shortEmail, accountInitial, menuNext, EMAIL_MAX } from '../../js/app/account.js';

const ENGINES = [
  { id: 'anthropic', label: 'Claude', shortLabel: 'Claude' },
  { id: 'openai', label: 'ChatGPT (via API)', shortLabel: 'ChatGPT' },
  { id: 'gemini', label: 'Gemini', shortLabel: 'Gemini' },
];

test('chart: daysBetween is inclusive and crosses months and leap days', () => {
  assert.deepEqual(daysBetween('2028-02-27', '2028-03-01'), ['2028-02-27', '2028-02-28', '2028-02-29', '2028-03-01']);
  assert.deepEqual(daysBetween('2026-11-17', '2026-11-17'), ['2026-11-17']);
  assert.deepEqual(daysBetween('2026-11-18', '2026-11-17'), []);
  assert.deepEqual(daysBetween('nope', '2026-11-17'), []);
});

test('chart: chartPoints fills every day, sums the chosen engines and splits named from not named', () => {
  const daily = [
    { day: '2026-11-15', engine: 'anthropic', categoryChecks: 4, named: 1, brandChecks: 1, recognised: 1, failed: 0, skipped: 0 },
    { day: '2026-11-15', engine: 'openai', categoryChecks: 4, named: 3, brandChecks: 1, recognised: 0, failed: 0, skipped: 0 },
    { day: '2026-11-17', engine: 'anthropic', categoryChecks: 2, named: 2, brandChecks: 0, recognised: 0, failed: 1, skipped: 0 },
    { day: '2026-10-01', engine: 'anthropic', categoryChecks: 9, named: 9 }, // outside the window: ignored
  ];
  const window = { from: '2026-11-15', to: '2026-11-17' };
  assert.deepEqual(chartPoints(daily, window), [
    { day: '2026-11-15', named: 4, notNamed: 4, checks: 8 },
    { day: '2026-11-16', named: 0, notNamed: 0, checks: 0 },
    { day: '2026-11-17', named: 2, notNamed: 0, checks: 2 },
  ]);
  assert.deepEqual(chartPoints(daily, window, ['openai']).map(p => p.named), [3, 0, 0]);
  // a malformed row never makes a negative bar
  assert.deepEqual(chartPoints([{ day: '2026-11-15', engine: 'anthropic', categoryChecks: 1, named: 5 }], window)[0],
    { day: '2026-11-15', named: 1, notNamed: 0, checks: 1 });
});

test('chart: summary is counts only, one kind of check (web search), and names the engines and the dates', () => {
  const points = [{ day: '2026-11-15', named: 4, notNamed: 4, checks: 8 }, { day: '2026-11-16', named: 1, notNamed: 1, checks: 2 }];
  const kinds = { search: { named: 5, checks: 10, days: 2 } };
  const s = chartSummary(points, ['Claude', 'ChatGPT (via API)', 'Gemini'], kinds);
  assert.match(s, /15 Nov 2026 to 16 Nov 2026, Claude, ChatGPT \(via API\) and Gemini\. Named in 5 of 10 checks on 2 days\. The same numbers are in the table below the chart\.$/);
  assert.doesNotMatch(s, /built-in|triangle|With live web search/);
  assert.doesNotMatch(s, /\d\s?(%|percent)/);
  const none = chartSummary([{ day: '2026-11-15', named: 0, notNamed: 0, checks: 0 }], ['Claude']);
  assert.match(none, /Claude\. No checks in this period\./);
  assert.equal(joinList(['A']), 'A');
  assert.equal(joinList(['A', 'B']), 'A and B');
});

test('chart: geometry stacks named under not named inside the plot and scales to the largest day', () => {
  const points = [{ day: 'a', named: 2, notNamed: 2, checks: 4 }, { day: 'b', named: 0, notNamed: 0, checks: 0 }];
  const g = chartGeometry(points);
  assert.equal(g.max, 4);
  const plotH = VIEW.height - VIEW.top - VIEW.bottom;
  const [first, second] = g.bars;
  // Phase 11B: a SEGMENT_GAP between the two segments, so the tallest day is its two segments plus the gap
  assert.equal(first.named.height + SEGMENT_GAP + first.notNamed.height, plotH);
  assert.equal(first.named.y + first.named.height, g.baseline);
  assert.equal(first.notNamed.y + first.notNamed.height + SEGMENT_GAP, first.named.y);
  assert.equal(second.named.height, 0);
  assert.ok(second.named.x > first.named.x);
  for (const bar of g.bars) assert.ok(bar.named.x + bar.named.width <= VIEW.width - VIEW.right + 0.01);
  assert.equal(chartGeometry([{ day: 'a', named: 0, notNamed: 0, checks: 0 }]).max, 1); // never divides by zero
});

test('views: the address state holds only a well-formed brand id, a known range and a known section; an old view is ignored', () => {
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=12&range=90d')), { brand: '12', range: '90d', section: 'overview' });
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=x1&range=5y&t=abc&view=raw')), { brand: null, range: DEFAULT_RANGE, section: DEFAULT_SECTION });
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=0')), { brand: null, range: DEFAULT_RANGE, section: DEFAULT_SECTION });
  // Phase 12A-2: the view toggle is gone; an old view= in an address is ignored and never written back.
  for (const view of ['plain', 'search', 'all']) {
    const state = stateFromParams(new URLSearchParams(`view=${view}&range=7d`));
    assert.deepEqual(state, { brand: null, range: '7d', section: 'overview' });
    assert.equal(stateQuery(state), 'range=7d');
  }
  assert.equal(stateQuery({ brand: null, range: DEFAULT_RANGE }), '');
  assert.equal(stateQuery({ brand: '7', range: '12m' }), 'brand=7&range=12m');
  assert.equal(stateQuery({ brand: '7', range: '12m', view: 'plain' }), 'brand=7&range=12m');
  assert.equal(stateQuery({ brand: '7;x', range: 'bad' }), '');
  assert.deepEqual(RANGES, ['7d', '30d', '90d', '12m']);
});

test('views: range to dates, inclusive, ending today in UTC', () => {
  assert.equal(todayUtc(Date.UTC(2026, 10, 17, 23, 59)), '2026-11-17');
  assert.deepEqual(rangeDates('7d', '2026-11-17'), { from: '2026-11-11', to: '2026-11-17' });
  assert.deepEqual(rangeDates('30d', '2026-11-17'), { from: '2026-10-19', to: '2026-11-17' });
  assert.deepEqual(rangeDates('90d', '2026-11-17'), { from: '2026-08-20', to: '2026-11-17' });
  assert.deepEqual(rangeDates('12m', '2026-11-17'), { from: '2025-11-18', to: '2026-11-17' });
  assert.deepEqual(rangeDates('12m', '2028-02-29'), { from: '2027-03-02', to: '2028-02-29' });
  assert.deepEqual(rangeDates('bogus', '2026-11-17'), rangeDates('30d', '2026-11-17'));
});

test('views: cell text per prompt kind, with N of M days and No data', () => {
  const row = { checked: 30, positive: 12, failed: 0, skipped: 0, latest: { day: '2026-11-17', positive: true } };
  assert.deepEqual(cellText(row, 'category'), { result: 'Named', days: '12 of 30 days named', tone: 'positive', open: true });
  assert.deepEqual(cellText({ ...row, latest: { day: '2026-11-17', positive: false } }, 'category'),
    { result: 'Not named', days: '12 of 30 days named', tone: 'negative', open: true });
  assert.equal(cellText(row, 'brand').result, 'Recognised');
  assert.equal(cellText({ ...row, latest: { day: 'd', positive: false } }, 'brand').result, 'Not recognised');
  assert.equal(cellText(row, 'category').open, true);
  // no ok check, but rows that failed or were skipped: said so, not "No data", and nothing to open
  assert.deepEqual(cellText({ checked: 0, positive: 0, failed: 3, skipped: 1, latest: null }, 'category'),
    { result: 'Check failed', days: 'failed on 3 of 4 days', tone: 'problem', open: false });
  assert.deepEqual(cellText({ checked: 0, positive: 0, failed: 0, skipped: 5, latest: null }, 'brand'),
    { result: 'Not checked: paused', days: 'paused on 5 of 5 days', tone: 'problem', open: false });
  // "No data" only when there are no rows at all
  assert.deepEqual(cellText({ checked: 0, positive: 0, failed: 0, skipped: 0, latest: null }, 'category'),
    { result: 'No data', days: '', tone: 'none', open: false });
  assert.equal(cellText(undefined, 'brand').result, 'No data');
});

test('views: engine cards count, never rate', () => {
  const lines = countLines({ categoryChecks: 30, named: 12, brandChecks: 5, recognised: 4, failed: 2, skipped: 1 });
  assert.deepEqual(lines, [
    'Named in 12 of 30 checks of questions about your field',
    'Recognised in 4 of 5 checks of questions about your brand',
    'Not counted: 2 failed checks and 1 skipped check',
  ]);
  assert.match(countLines({ categoryChecks: 0, named: 0, brandChecks: 0, recognised: 0 })[0], /^No checks/);
  for (const l of lines) assert.doesNotMatch(l, /%|percent/);
});

test('views: D1a labels, long where there is room and short in table columns; plan order kept', () => {
  assert.equal(engineLabel(ENGINES[1]), 'ChatGPT (via API)');
  assert.equal(engineLabel(ENGINES[1], true), 'ChatGPT');
  assert.equal(engineLabel({ id: 'x' }), 'x');
  const rows = [{ engine: 'gemini' }, { engine: 'perplexity' }, { engine: 'anthropic' }, { engine: 'openai' }];
  assert.deepEqual(inPlanOrder(rows, ENGINES).map(r => r.engine), ['anthropic', 'openai', 'gemini']);
});

test('views: answer results, dates, notes and labels', () => {
  assert.equal(answerResult({ status: 'ok', named: true }, 'category'), 'Named');
  assert.equal(answerResult({ status: 'ok', recognised: false }, 'brand'), 'Not recognised');
  assert.match(answerResult({ status: 'failed' }, 'category'), /failed/);
  assert.match(answerResult({ status: 'skipped' }, 'category'), /not checked/);
  assert.equal(answerResult({ status: null }, 'category'), 'No check with live web search was recorded for this AI assistant on this day.');
  assert.equal(formatDay('2026-11-07'), '7 Nov 2026');
  assert.equal(formatDay('bad'), '');
  assert.equal(formatTime('2026-11-17T06:12:44.000Z'), '17 Nov 2026, 06:12 UTC');
  assert.equal(formatTime(null), '');
  assert.equal(lastCheckLine(null), 'No checks have run for this brand yet.');
  assert.equal(lastCheckLine('2026-11-17T06:12:44.000Z'), 'Last check run: 17 Nov 2026, 06:12 UTC.');
  assert.equal(planLabel('growth'), 'Growth');
  assert.equal(kindLabel('brand'), 'Question about your brand');
  assert.deepEqual(usageLines({ promptsUsed: 18, promptsAllowed: 20, brandsUsed: 2, brandsAllowed: 3 }),
    ['Questions used: 18 of 20 across all brands.', 'Brands: 2 of 3.']); // D19: "questions" in customer copy
  assert.equal(mentionCount(1), 'in 1 answer');
  assert.equal(mentionCount(4), 'in 4 answers');
  assert.match(namesNote({ from: '2026-10-18', to: '2026-11-17', clipped: true }, 3), /18 Oct 2026 to 17 Nov 2026.*latest 31 days/);
  assert.doesNotMatch(namesNote({ from: '2026-11-01', to: '2026-11-17', clipped: false }, 3), /31 days/);
  assert.match(gridWindowNote({ from: '2026-10-18', to: '2026-11-17', clipped: true }), /^This table covers the latest 31 days/);
  assert.equal(brandOptionText({ name: 'Acme', domain: 'acme.test' }), 'Acme (acme.test)');
});

test('views: brand picker text is cut to a phone-safe length', () => {
  const long = 'A'.repeat(80);
  const t = brandOptionText({ name: long, domain: 'b'.repeat(200) + '.test' });
  assert.equal(t.length, OPTION_MAX);
  assert.ok(t.endsWith('…'));
  assert.equal(truncate('short'), 'short');
  assert.equal(truncate('x'.repeat(OPTION_MAX)), 'x'.repeat(OPTION_MAX));
});

test('views: the replaceState URL stays on this origin and carries only the query given', () => {
  assert.equal(stateUrl('/dashboard', ''), '/dashboard');
  assert.equal(stateUrl('/dashboard', 'range=7d'), '/dashboard?range=7d');
  assert.equal(stateUrl('//evil.test/x', 'brand=2'), '/evil.test/x?brand=2'); // a path, never a protocol-relative URL
  assert.equal(stateUrl('///dashboard', ''), '/dashboard');
  assert.equal(stateUrl('', ''), '/');
  for (const path of ['//a', '///b', '/c']) assert.ok(!new URL(stateUrl(path, ''), 'https://site.test').href.startsWith('https://a'));
});

const OVERVIEW_NAMES = [];
const OVERVIEW = {
  account: { email: 'a@b.test', tier: 'starter', status: 'active' }, setup: true, readOnly: false, costCapped: false, lastCheckAt: null,
  window: { from: '2026-11-01', to: '2026-11-17' }, namesWindow: { from: '2026-11-01', to: '2026-11-17', clipped: false }, brand: 1,
  engines: ENGINES, limits: { promptsUsed: 1, promptsAllowed: 15, brandsUsed: 1, brandsAllowed: 1 },
  brands: [{ id: 1, name: 'B', domain: 'b.test', prompts: [], competitors: [] }], daily: [], totals: [], otherNames: OVERVIEW_NAMES,
};

test('views: overviewOutcome falls back to the default brand once, and only for an asked-for brand', () => {
  assert.equal(overviewOutcome({ ok: false, status: 404, data: { error: 'not_found' } }, '99'), 'retry-default');
  assert.equal(overviewOutcome({ ok: false, status: 400, data: { error: 'invalid_brand' } }, '99'), 'retry-default');
  // without a brand there is nothing to drop: a 404 is a failure, so the fallback cannot loop
  assert.equal(overviewOutcome({ ok: false, status: 404, data: {} }, null), 'fail');
  assert.equal(overviewOutcome({ ok: false, status: 500, data: {} }, '1'), 'fail');
  assert.equal(overviewOutcome({ ok: true, status: 200, data: { ...OVERVIEW, daily: null } }, null), 'fail');
  assert.equal(overviewOutcome(undefined, null), 'fail');
  assert.equal(overviewOutcome({ ok: true, status: 200, data: { ...OVERVIEW, setup: false, brand: null, brands: [] } }, null), 'setup');
  assert.equal(overviewOutcome({ ok: true, status: 200, data: { ...OVERVIEW, brands: [], brand: null } }, null), 'no-brands');
  assert.equal(overviewOutcome({ ok: true, status: 200, data: OVERVIEW }, '1'), 'ready');
  assert.equal(isOverview(OVERVIEW), true);
  assert.equal(isOverview({ ...OVERVIEW, account: { email: 5 } }), false);
  // Phase 12A-2: other names are one list; the two-list shape of the Phase 7b API is not this overview.
  assert.equal(isOverview({ ...OVERVIEW, otherNames: { search: [], plain: [] } }), false, 'the two-list shape (an older answer) is not this overview');
  assert.equal(isOverview({ ...OVERVIEW, otherNames: null }), false);
});

test('views: requestGate drops answers to anything but the newest request', () => {
  const gate = requestGate();
  const first = gate.begin();
  const second = gate.begin();
  assert.equal(gate.isCurrent(first), false); // the period changed while the first overview was loading
  assert.equal(gate.isCurrent(second), true);
  gate.cancel(); // the answers panel was closed while its request was in flight
  assert.equal(gate.isCurrent(second), false);
  const other = requestGate(); // the page and the panel each have their own gate
  assert.equal(other.isCurrent(other.begin()), true);
});

test('views: closing the answers panel returns focus only when the person closed it', () => {
  assert.equal(returnFocusOnClose(true, true), true);
  assert.equal(returnFocusOnClose(false, true), false); // the view is reloading: focus stays on the select
  assert.equal(returnFocusOnClose(true, false), false); // the cell is gone
});

// --- Phase 7: the team's notes and the monthly reports ---

test('monthLabel: YYYY-MM as a month name and year, anything else empty', () => {
  assert.equal(monthLabel('2026-11'), 'November 2026');
  assert.equal(monthLabel('2027-01'), 'January 2027');
  for (const v of ['2026-13', '2026-00', '2026-1', '2026-11-02', null, undefined, 202611]) assert.equal(monthLabel(v), '', String(v));
});

test('descriptionReview and notesNote: the team’s review line and the line above the lists', () => {
  assert.deepEqual(descriptionReview({ engine: 'gemini', status: 'outdated', text: 'Lists payroll.' }, '2026-11'),
    { heading: 'Legible team review (November 2026): described with outdated details', text: 'Lists payroll.' });
  assert.deepEqual(descriptionReview({ status: 'correct', text: 'Fine.' }, 'bad'), { heading: 'Legible team review: described correctly', text: 'Fine.' });
  assert.equal(descriptionReview({ status: 'incorrect' }, '2026-11').text, '');
  assert.equal(descriptionReview({ status: 'incorrect', text: 'x' }, '2026-11').heading, 'Legible team review (November 2026): described incorrectly');
  assert.equal(notesNote('2026-11'), 'From the Legible team’s review for November 2026.');
  assert.equal(notesNote(undefined), 'From the Legible team’s review.');
});

test('reportTitle, reportList and reportText: the monthly reports list and one report’s text', () => {
  const r = { id: 7, month: '2026-11', brand: { id: 1, name: 'Sample Ledger Co.' }, sentAt: '2026-12-02T09:00:00.000Z' };
  assert.equal(reportTitle(r), 'November 2026: Sample Ledger Co., sent 2 Dec 2026');
  assert.equal(reportTitle({ ...r, sentAt: null }), 'November 2026: Sample Ledger Co.');
  assert.deepEqual(reportList({ reports: [r, { ...r, id: 0 }, { ...r, id: 'x' }, { ...r, month: '2026-13' }, { ...r, brand: null }, null] }), [r]);
  assert.deepEqual(reportList({ reports: [] }), []);
  for (const bad of [null, {}, { reports: 'x' }]) assert.equal(reportList(bad), null);
  assert.equal(reportText({ id: 7, text: 'The report.' }, 7), 'The report.');
  assert.equal(reportText({ id: 7, text: 'The report.' }, '7'), 'The report.');
  for (const [data, id] of [[{ id: 8, text: 'Another.' }, 7], [{ id: 7, text: '' }, 7], [{ id: 7 }, 7], [null, 7]]) assert.equal(reportText(data, id), null);
});

// --- Web search only (Phase 12A-2) ---


// A totals row as the overview sends it (Phase 12A-2): web search counts under the unprefixed names.
const TOTAL = { categoryChecks: 8, named: 5, brandChecks: 2, recognised: 2, cited: 3, failed: 1, skipped: 0 };

test('views: engine cards: one line per kind of question, the cited count and the checks not counted; counts only', () => {
  assert.deepEqual(cardLines(TOTAL), {
    groups: [
      { heading: 'Questions about your field', lines: ['Named in 5 of 8 checks'] },
      { heading: 'Questions about your brand', lines: ['Recognised in 2 of 2 checks'] },
    ],
    cited: 'Your site cited as a source in 3 of 10 search answers',
    notCounted: ['Not counted: 1 failed check'],
  });
  const none = cardLines({ categoryChecks: 0, named: 0, brandChecks: 0, recognised: 0, failed: 0, skipped: 0 });
  assert.deepEqual(none.groups.map(g => g.lines[0]), ['no checks in this period', 'no checks in this period']);
  assert.equal(none.cited, 'Your site cited as a source: no search answers in this period');
  assert.deepEqual(none.notCounted, []);
  assert.equal(cardLines({ ...TOTAL, categoryChecks: 1, brandChecks: 0, cited: 1 }).cited, 'Your site cited as a source in 1 of 1 search answer');
  assert.equal(notCountedLine({ failed: 2, skipped: 1 }), 'Not counted: 2 failed checks and 1 skipped check');
  const text = JSON.stringify(cardLines(TOTAL));
  assert.doesNotMatch(text, /%|percent|built-in|With live web search/);
  // the one schedule line (wording item 12A2-01): no weekday, no other days
  assert.equal(SCHEDULE_LINE, 'Every check asks each assistant with live web search, every day.');
});

test('views: a results cell: the latest result, its day counts, the day it opens and the cited days', () => {
  const row = { checked: 8, positive: 6, cited: 2, failed: 0, skipped: 0, latest: { day: '2026-11-16', positive: true } };
  assert.deepEqual(resultCell(row, 'category'),
    { result: 'Named', days: '6 of 8 days named', tone: 'positive', open: true, day: '2026-11-16', cited: 'your site cited on 2 days' });
  assert.equal(resultCell({ ...row, cited: 1 }, 'brand').cited, 'your site cited on 1 day');
  assert.equal(resultCell({ ...row, cited: 0 }, 'brand').cited, '');
  assert.equal(resultCell(row, 'brand').result, 'Recognised');
  // nothing in the period (a day before the switch had only checks without web search, which the API leaves out)
  const none = { result: 'No web search answer', days: 'in this period', tone: 'none', open: false, day: null, cited: '' };
  assert.deepEqual(resultCell({ checked: 0, positive: 0, cited: 0, failed: 0, skipped: 0, latest: null }, 'category'), none);
  assert.deepEqual(resultCell(undefined, 'category'), none);
  // no answer: the failures and skips
  assert.deepEqual(resultCell({ checked: 0, positive: 0, failed: 1, skipped: 0, latest: null }, 'category'),
    { result: 'Check failed', days: 'failed on 1 of 1 days', tone: 'problem', open: false, day: null, cited: '' });
  assert.equal(resultCell({ checked: 0, positive: 0, failed: 0, skipped: 2, latest: null }, 'brand').result, 'Not checked: paused');
});

test('views: each answer’s sources as text with the customer’s own site marked', () => {
  assert.equal(isOwnDomain('www.sampleledger.example', 'sampleledger.example'), true);
  assert.equal(isOwnDomain('blog.sampleledger.example.', 'www.SampleLedger.example'), true);
  assert.equal(isOwnDomain('evilsampleledger.example', 'sampleledger.example'), false);
  assert.equal(isOwnDomain('sampleledger.example', ''), false);
  assert.equal(isOwnDomain('', 'sampleledger.example'), false);
  const many = Array.from({ length: 25 }, (_, i) => ({ url: `https://s${i}.example/`, domain: `s${i}.example`, title: `T${i}` }));
  assert.equal(sourceItems(many, 'x.example').length, 20);
  assert.deepEqual(sourceItems([
    { url: 'https://www.sampleledger.example/a', domain: 'www.sampleledger.example', title: 'Services' },
    { url: 'https://directory.example/b', domain: 'directory.example', title: 'directory.example' },
    { url: 'https://x.example/', domain: '', title: 'Only a title' },
    { url: 'https://y.example/', domain: '', title: '' },
    null,
  ], 'sampleledger.example'), [
    { text: 'www.sampleledger.example: Services (your site)', own: true },
    { text: 'directory.example', own: false },
    { text: 'Only a title', own: false },
  ]);
  assert.deepEqual(sourceItems(undefined, 'a.example'), []);
  // text only: no item carries a URL
  assert.ok(sourceItems(many, 'x.example').every(i => !i.text.includes('https://')));
});


test('chart: the table has one row per day, and a day with no checks says so; no plain kind', () => {
  const daily = [
    { day: '2026-11-16', engine: 'anthropic', categoryChecks: 3, named: 2 },
    { day: '2026-11-16', engine: 'openai', categoryChecks: 3, named: 0 },
    { day: '2026-11-18', engine: 'anthropic', categoryChecks: 2, named: 2 },
    { day: '2026-11-17', engine: 'anthropic', categoryChecks: 0, named: 0, failed: 1 }, // only a failure: no checks to plot
  ];
  const window = { from: '2026-11-15', to: '2026-11-18' };
  const rows = chartKindRows(daily, window);
  // 15 November: a day before the switch with only checks without web search has no daily row: no checks.
  assert.deepEqual(rows, [
    { day: '2026-11-15', kind: null, named: 0, notNamed: 0, checks: 0 },
    { day: '2026-11-16', kind: 'search', named: 2, notNamed: 4, checks: 6 },
    { day: '2026-11-17', kind: null, named: 0, notNamed: 0, checks: 0 },
    { day: '2026-11-18', kind: 'search', named: 2, notNamed: 0, checks: 2 },
  ]);
  assert.ok(rows.every(r => r.kind !== 'plain'));
  assert.deepEqual(chartKindTotals(rows), { search: { named: 4, checks: 8, days: 2 } });
  assert.deepEqual(chartKindRows(daily, window, ['openai']).filter(r => r.kind), [{ day: '2026-11-16', kind: 'search', named: 0, notNamed: 3, checks: 3 }]);
});

test('chart (Phase 12A-3): a plan checked Mon/Wed/Fri leaves its other days off the chart and the table says "Not a check day"; a day with results always shows', () => {
  // 16 to 22 November 2026: Monday to Sunday. Tuesday the 17th has an old result (from before the schedule).
  const daily = [
    { day: '2026-11-16', engine: 'anthropic', categoryChecks: 3, named: 2 },
    { day: '2026-11-17', engine: 'anthropic', categoryChecks: 1, named: 1 },
    { day: '2026-11-20', engine: 'anthropic', categoryChecks: 2, named: 0 },
  ];
  const window = { from: '2026-11-16', to: '2026-11-22' };
  const days = [1, 3, 5];
  // The chart: check days and days with results only, so no gap reads as a missed check.
  assert.deepEqual(chartPoints(daily, window, [], days).map(p => p.day), ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-20']);
  const rows = chartKindRows(daily, window, [], days);
  assert.deepEqual(rows.map(r => [r.day, r.kind]), [
    ['2026-11-16', 'search'], ['2026-11-17', 'search'], ['2026-11-18', null], ['2026-11-19', 'off'],
    ['2026-11-20', 'search'], ['2026-11-21', 'off'], ['2026-11-22', 'off'],
  ]);
  // Wednesday the 18th was a check day with no result: still "No checks". Rates count check days only.
  assert.deepEqual(chartKindTotals(rows), { search: { named: 3, checks: 6, days: 3 } });
  assert.equal(NOT_A_CHECK_DAY, 'Not a check day');
  const banner = 'Daily checks are paused because your subscription is not active. The results stay.';
  assert.equal(readOnlyBannerText(banner, null), banner);
  assert.equal(readOnlyBannerText(banner, days), 'Checks are paused because your subscription is not active. The results stay.');
  // Every day (Growth, Pro, Enterprise; or no checkDays): every day of the window, as before.
  for (const every of [null, undefined, [], [0, 1, 2, 3, 4, 5, 6], ['1'], [7]]) {
    assert.equal(chartPoints(daily, window, [], every).length, 7, JSON.stringify(every));
    assert.ok(chartKindRows(daily, window, [], every).every(r => r.kind !== 'off'));
    assert.equal(cleanCheckDays(every), null);
  }
  assert.deepEqual(cleanCheckDays([5, 1, 3, 1]), [1, 3, 5]);
  // The label says which days are shown.
  const points = chartPoints(daily, window, [], days);
  // The dates are the selected window (16 to 22 Nov), not the first and last drawn day (16 to 20 Nov).
  assert.equal(chartSummary(points, ['Claude'], chartKindTotals(rows), days, window),
    'Bar chart of checks of questions about your field per day, named and not named, 16 Nov 2026 to 22 Nov 2026, Claude. Named in 3 of 6 checks on 3 days. Only check days are shown: Mondays, Wednesdays and Fridays. The same numbers are in the table below the chart.');
  // A window with no check day and no rows still names its dates.
  const weekend = { from: '2026-11-21', to: '2026-11-22' };
  assert.deepEqual(chartPoints([], weekend, [], days), []);
  assert.ok(chartSummary([], ['Claude'], chartKindTotals([]), days, weekend).includes('21 Nov 2026 to 22 Nov 2026'));
  assert.ok(!chartSummary(points, ['Claude'], chartKindTotals(rows)).includes('check days'));
});

test('views (Phase 12A-3): when checks run, worded with the plan\'s check days; every day keeps the approved lines', () => {
  const days = [1, 3, 5];
  assert.equal(scheduleLine(null), SCHEDULE_LINE);
  assert.equal(scheduleLine(days), 'Every check asks each assistant with live web search, on Mondays, Wednesdays and Fridays.');
  assert.equal(questionsTitle(null), 'The questions we check every day');
  assert.equal(questionsTitle(days), 'The questions we check on Mondays, Wednesdays and Fridays');
  assert.equal(checkedLabel(null), 'Questions checked every day');
  assert.equal(checkedLabel(days), 'Questions checked on Mondays, Wednesdays and Fridays');
  assert.equal(howChecksText('Every day, each question is put.', null), 'Every day, each question is put.');
  assert.equal(howChecksText('Every day, each question is put.', days), 'On Mondays, Wednesdays and Fridays, each question is put.');
  assert.equal(firstResultsLine(null), 'Your first results will appear after the next daily check.');
  assert.equal(firstResultsLine(days), 'Your first results will appear after the next check, at 06:00 UTC on the next Monday, Wednesday or Friday.');
  assert.equal(emptyPeriodLine(null), 'No checks in this period yet. Results appear after the first daily checks have run; try a longer period if you expected some.');
  assert.equal(emptyPeriodLine(days), 'No checks in this period yet. Results appear after the first checks have run (on Mondays, Wednesdays and Fridays); try a longer period if you expected some.');
  const every = setupScheduleText(null);
  assert.equal(every.start, 'Your first checks run at the next daily run (06:00 UTC), and results appear here after it.');
  assert.equal(every.tick('about your field', 2), 'Check this question every day (about your field, question 2)');
  const starter = setupScheduleText(days);
  assert.equal(starter.lede, 'Tell us about your business and choose the questions to put to the AI assistants on Mondays, Wednesdays and Fridays. It takes a few minutes.');
  assert.equal(starter.start, 'Your first checks run at 06:00 UTC on the next Monday, Wednesday or Friday, and results appear here after them.');
  assert.equal(starter.saved, 'Saved. Your changes apply from the next check, on a Monday, Wednesday or Friday.');
  for (const text of [scheduleLine(days), questionsTitle(days), checkedLabel(days), firstResultsLine(days), emptyPeriodLine(days),
    starter.lede, starter.questions, starter.tick('x', 1), starter.start, starter.rule, starter.brandAdded, starter.saved]) {
    assert.ok(!/every day|daily/i.test(text), text);
  }
});

test('views: the other names come as one list with its empty state', () => {
  const list = namesList([{ name: 'A', count: 2, tracked: false }]);
  assert.deepEqual(list.items, [{ name: 'A', count: 2, tracked: false }]);
  assert.equal(list.empty, 'No other names were given in this period.');
  assert.deepEqual(namesList(undefined).items, []);
  assert.deepEqual(namesList({ search: [], plain: [] }).items, [], 'an older two-list answer is shown as nothing');
  const note = namesNote({ from: '2026-11-01', to: '2026-11-17', clipped: false }, 1);
  assert.match(note, /with how many answers gave each\. The assistants chose these names; Legible does not\.$/);
  assert.doesNotMatch(note, /kind of answer/);
});

// --- Phase 10C: the account menu and the app layout's helpers ---

test('account: shortEmail keeps the domain where it fits, else cuts from the end; never longer than the limit', () => {
  assert.equal(EMAIL_MAX, 24);
  assert.equal(shortEmail('owner@brand.test'), 'owner@brand.test');
  assert.equal(shortEmail('averyveryverylongname@brand.test'), 'averyveryver…@brand.test');
  assert.equal(shortEmail('camryn.bookkeeping-owner@sampleledger.example'), 'camryn.bookkeeping-owne…', 'a long domain would leave too little of the name');
  assert.equal(shortEmail('noatsignbutverylongstringindeed'), 'noatsignbutverylongstri…');
  assert.equal(shortEmail('  spaced@brand.test  '), 'spaced@brand.test');
  assert.equal(shortEmail(null), '');
  for (const e of ['averyveryverylongname@brand.test', 'camryn.bookkeeping-owner@sampleledger.example', 'x@' + 'd'.repeat(40) + '.com']) {
    assert.ok(shortEmail(e).length <= EMAIL_MAX, e);
  }
  assert.equal(shortEmail('abcdefghij@brand.test', 16), 'abcdefghij@bran…', 'three letters of the name would be too few');
  assert.equal(shortEmail('abcdefghij@brand.test', 19), 'abcdefg…@brand.test');
});

test('account: the badge letter is the first letter or digit, upper case', () => {
  assert.equal(accountInitial('camryn@brand.test'), 'C');
  assert.equal(accountInitial('_.9lives@brand.test'), '9');
  assert.equal(accountInitial(''), '?');
  assert.equal(accountInitial(undefined), '?');
});

test('account: menu state: the button toggles, Escape closes to the button, outside closes in place', () => {
  assert.deepEqual(menuNext(false, 'toggle'), { open: true, focus: 'first' });
  assert.deepEqual(menuNext(true, 'toggle'), { open: false, focus: null });
  assert.deepEqual(menuNext(true, 'escape'), { open: false, focus: 'button' });
  assert.deepEqual(menuNext(false, 'escape'), { open: false, focus: null }, 'Escape while closed does not steal focus');
  assert.deepEqual(menuNext(true, 'outside'), { open: false, focus: null });
  assert.deepEqual(menuNext(true, 'other'), { open: true, focus: null });
});

test('views: a summary card: a row per kind of question, its not-counted line and the cited line; counts only', () => {
  const t = { categoryChecks: 8, named: 5, brandChecks: 2, recognised: 2, cited: 3, failed: 1, skipped: 0 };
  const c = cardSummary(t);
  assert.deepEqual(c.rows, [
    { label: 'Questions about your field', value: 'Named in 5 of 8 checks' },
    { label: 'Questions about your brand', value: 'Recognised in 2 of 2 checks' },
  ]);
  assert.equal(c.notCounted, 'Not counted: 1 failed check');
  assert.equal(c.cited, 'Your site cited as a source in 3 of 10 search answers');
  assert.ok(!('blocks' in c));
  const empty = cardSummary({ categoryChecks: 0, named: 0, brandChecks: 1, recognised: 0, failed: 0, skipped: 0 });
  assert.equal(empty.rows[0].value, 'No checks in this period');
  assert.equal(empty.rows[1].value, 'Recognised in 0 of 1 check');
  assert.equal(empty.notCounted, '');
  assert.ok(!/%|percent|built-in/i.test(JSON.stringify([c, empty])));
});

test('views: tab keys wrap with the arrows and jump with Home and End; the title is the shown brand', () => {
  assert.equal(tabIndexFor('ArrowRight', 0, 3), 1);
  assert.equal(tabIndexFor('ArrowRight', 2, 3), 0);
  assert.equal(tabIndexFor('ArrowLeft', 0, 3), 2);
  assert.equal(tabIndexFor('Home', 2, 3), 0);
  assert.equal(tabIndexFor('End', 0, 3), 2);
  assert.equal(tabIndexFor('Enter', 0, 3), null);
  assert.equal(tabIndexFor('ArrowRight', 0, 0), null);
  assert.equal(pageTitle({ brand: 2, brands: [{ id: 1, name: 'A' }, { id: 2, name: 'Sample Ledger Co.' }] }), 'Sample Ledger Co.');
  assert.equal(pageTitle({ brand: null, brands: [] }), 'Your dashboard');
  assert.equal(pageTitle({ brand: 3, brands: [{ id: 1, name: 'A' }] }), 'Your dashboard');
  assert.equal(pageTitle(null), 'Your dashboard');
});

test('views: section is an address key; a bad section is dropped; only a non-default section is written', () => {
  assert.deepEqual(SECTIONS, ['overview', 'results', 'sources', 'competitors', 'questions', 'reports', 'account', 'help']);
  assert.equal(DEFAULT_SECTION, 'overview');
  assert.equal(stateFromParams(new URLSearchParams('section=sources')).section, 'sources');
  for (const bad of ['', 'Sources', 'owner', 'overview ', '../x', 'toString', '__proto__']) {
    assert.equal(stateFromParams(new URLSearchParams(`section=${encodeURIComponent(bad)}`)).section, 'overview', bad);
  }
  assert.equal(stateQuery({ brand: null, range: DEFAULT_RANGE, section: 'overview' }), '');
  assert.equal(stateQuery({ brand: '7', range: '7d', section: 'results' }), 'brand=7&range=7d&section=results');
  assert.equal(stateQuery({ brand: null, range: DEFAULT_RANGE, section: 'nope' }), '');
  assert.equal(stateUrl('/dashboard', stateQuery({ brand: null, range: DEFAULT_RANGE, section: 'help' })), '/dashboard?section=help');
  // each section has its label, and the title names it
  for (const s of SECTIONS) assert.ok(SECTION_LABELS[s], s);
  assert.equal(SECTION_LABELS.results, 'Results by question');
  assert.equal(documentTitle('sources'), 'Sources and citations — Your dashboard — Legible');
  assert.equal(documentTitle('bad'), 'Overview — Your dashboard — Legible');
  assert.equal(documentTitle('toString'), 'Overview — Your dashboard — Legible');
  // the period picker is hidden on Your questions, Account and Help; the brand picker on Account and Help
  assert.deepEqual(controlsFor('overview'), { brand: true, range: true });
  assert.deepEqual(controlsFor('questions'), { brand: true, range: false });
  assert.deepEqual(controlsFor('account'), { brand: false, range: false });
  assert.deepEqual(controlsFor('help'), { brand: false, range: false });
});

test('chart: a gap the surface shows through separates the named and not-named segments; a one-segment bar has none', () => {
  assert.ok(SEGMENT_GAP >= 2.5, 'at least 1 CSS px at a 300 px wide chart');
  const g = chartGeometry([{ day: 'a', named: 3, notNamed: 1, checks: 4 }, { day: 'b', named: 0, notNamed: 4, checks: 4 }, { day: 'c', named: 4, notNamed: 0, checks: 4 }]);
  const [both, onlyNot, onlyNamed] = g.bars;
  assert.equal(both.named.y - (both.notNamed.y + both.notNamed.height), SEGMENT_GAP);
  assert.equal(onlyNot.notNamed.y + onlyNot.notNamed.height, g.baseline, 'a not-named-only bar sits on the axis');
  assert.equal(onlyNamed.notNamed.height, 0);
  for (const bar of g.bars) assert.ok(bar.notNamed.y >= VIEW.top - 0.01 && bar.named.y >= VIEW.top - 0.01);
  // the same scale for every bar: 4 checks are the same height whether split or not
  assert.ok(Math.abs((both.named.height + both.notNamed.height) - onlyNot.notNamed.height) < 0.02);
});

test('views: the overview figures sum the assistants: named, recognised and cited, with no built-in card and no label; counts only', () => {
  const totals = [
    { engine: 'anthropic', categoryChecks: 8, named: 5, brandChecks: 2, recognised: 2, cited: 3, failed: 1, skipped: 0 },
    { engine: 'openai', categoryChecks: 6, named: 1, brandChecks: 1, recognised: 0, cited: 1, failed: 0, skipped: 2 },
  ];
  const k = kpiCards(totals);
  assert.deepEqual(k.map(c => c.id), ['named', 'recognised', 'cited']);
  const by = Object.fromEntries(k.map(c => [c.id, c]));
  assert.deepEqual([by.named.value, by.named.of, by.named.note], ['6', 'of 14 checks', 'Questions about your field.']);
  assert.deepEqual([by.recognised.value, by.recognised.of, by.recognised.note], ['2', 'of 3 checks', 'Questions about your brand.']);
  assert.deepEqual([by.cited.value, by.cited.of], ['4', 'of 17 search answers']);
  assert.equal(by.named.notCounted, 'Not counted: 1 failed check and 2 skipped checks');
  assert.equal(by.cited.notCounted, '');
  assert.ok(k.every(c => !('mode' in c)), 'no kind-of-answer label');
  assert.doesNotMatch(JSON.stringify(k), /%|percent|rate|score|built-in|other days/i);
  const none = kpiCards([]);
  assert.equal(none[0].value, '0');
  assert.equal(none[0].of, 'no checks in this period');
  assert.equal(none[2].of, 'no search answers in this period');
  assert.deepEqual(citedFigure(totals[0]), { value: '3', of: 'of 10 search answers' });
  assert.deepEqual(citedFigure(undefined), { value: '0', of: 'no search answers in this period' });
  assert.deepEqual(citedCell({ checked: 4, cited: 2 }), { text: 'Cited on 2 of 4 days', tone: 'positive' });
  assert.deepEqual(citedCell({ checked: 1, cited: 0 }), { text: 'Cited on 0 of 1 day', tone: 'negative' });
  assert.deepEqual(citedCell({ checked: 0 }), { text: 'No web search answer', tone: 'none' });
  assert.deepEqual(citedCell(undefined), { text: 'No web search answer', tone: 'none' });
});

test('shell: plain clicks are handled, modified ones left to the browser; the drawer returns focus to More', () => {
  assert.equal(isPlainClick({ button: 0 }), true);
  for (const mod of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey']) assert.equal(isPlainClick({ button: 0, [mod]: true }), false, mod);
  assert.equal(isPlainClick({ button: 1 }), false);
  assert.equal(isPlainClick(null), false);
  assert.deepEqual(drawerNext(false, 'open'), { open: true, focus: 'first' });
  assert.deepEqual(drawerNext(true, 'close'), { open: false, focus: 'opener' });
  assert.deepEqual(drawerNext(false, 'close'), { open: false, focus: null });
  assert.deepEqual(drawerNext(true, 'chosen'), { open: false, focus: null });
});

test('views (Phase 12A): a question over the plan\'s limit is paused; a removed one is not; the read-only list splits them', () => {
  assert.equal(isPaused({ id: 1, checked: false }), true, 'overview questions carry no active field');
  assert.equal(isPaused({ id: 1, active: true, checked: false }), true);
  assert.equal(isPaused({ id: 1, active: true, checked: true }), false);
  assert.equal(isPaused({ id: 1, active: false, checked: false }), false, 'removed, not paused');
  assert.equal(isPaused({ id: 1 }), false, 'no flag (an older Worker): not paused');
  assert.equal(isPaused(null), false);
  const prompts = [{ id: 1, checked: true }, { id: 2, checked: false }, { id: 3 }, { id: 4, checked: false }];
  assert.deepEqual(questionGroups(prompts), { checked: [{ id: 1, checked: true }, { id: 3 }], paused: [{ id: 2, checked: false }, { id: 4, checked: false }] });
  assert.deepEqual(questionGroups(undefined), { checked: [], paused: [] });
});

test('views (12A-2 review): the Recognised figure says the rule changed when the period starts before the change', () => {
  const totals = [{ engine: 'anthropic', categoryChecks: 4, named: 2, brandChecks: 2, recognised: 1, cited: 1, failed: 0, skipped: 0 }];
  assert.equal(RECOGNISED_RULE_FROM, '2026-11-24');
  assert.equal(recognisedRuleNote(RECOGNISED_RULE_FROM), 'From 24 Nov 2026, an answer counts only if it cited your website.');
  const before = Object.fromEntries(kpiCards(totals, { from: '2026-11-01', to: '2026-11-30' }).map(c => [c.id, c]));
  assert.equal(before.recognised.rule, 'From 24 Nov 2026, an answer counts only if it cited your website.');
  assert.ok(!('rule' in before.named), 'the Named rule did not change');
  assert.equal(before.cited.rule, citedRuleNote({ from: '2026-11-01' }));
  for (const w of [{ from: '2026-11-24', to: '2026-11-30' }, { from: '2026-12-01', to: '2026-12-30' }, undefined]) {
    assert.ok(!('rule' in kpiCards(totals, w).find(c => c.id === 'recognised')), JSON.stringify(w));
  }
});

test('views (12A-2 re-review): a skipped cell shows its reason: answered without searching, cannot search, or paused', () => {
  const base = { checked: 0, positive: 0, failed: 0, latest: null };
  assert.deepEqual(resultCell({ ...base, skipped: 3, skippedNoSearchUsed: 3 }, 'category'),
    { result: 'Not checked: the AI answered without searching', days: 'on 3 of 3 days', tone: 'problem', open: false, day: null, cited: '' });
  assert.equal(resultCell({ ...base, skipped: 2, skippedNoSearch: 2 }, 'brand').result, 'Not checked: this AI can’t search');
  assert.equal(resultCell({ ...base, skipped: 2 }, 'brand').result, 'Not checked: paused');
  // The main reason wins; a failure still reads as a failure.
  assert.equal(resultCell({ ...base, skipped: 3, skippedNoSearchUsed: 1 }, 'category').result, 'Not checked: paused');
  assert.equal(resultCell({ ...base, skipped: 3, skippedNoSearchUsed: 2 }, 'category').result, 'Not checked: the AI answered without searching');
  assert.equal(resultCell({ ...base, failed: 1, skipped: 1, skippedNoSearchUsed: 1 }, 'category').result, 'Check failed');
});


// --- Phase 12C: answers, rates and positions ---

// A totals or daily row with the answer counts GET /api/dashboard/overview sends since 12C.
const withAnswers = (r, a) => ({ categoryChecks: 0, named: 0, brandChecks: 0, recognised: 0, cited: 0, failed: 0, skipped: 0,
  categoryAnswers: 0, namedAnswers: 0, brandAnswers: 0, recognisedAnswers: 0, citedAnswers: 0, positionSum: 0, positionN: 0, ...r, ...a,
  answers: (a.categoryAnswers || 0) + (a.brandAnswers || 0), positiveAnswers: (a.namedAnswers || 0) + (a.recognisedAnswers || 0) });

test('12C: the overview figures count answers with their rate and the average position; checks not counted stay checks', () => {
  const totals = [
    withAnswers({ engine: 'anthropic', categoryChecks: 30, named: 15, brandChecks: 2, failed: 1 }, { categoryAnswers: 60, namedAnswers: 30, brandAnswers: 4, recognisedAnswers: 3, citedAnswers: 5, positionSum: 60, positionN: 28 }),
    withAnswers({ engine: 'openai', categoryChecks: 15, named: 8, skipped: 2 }, { categoryAnswers: 30, namedAnswers: 16, brandAnswers: 0, citedAnswers: 1, positionSum: 40, positionN: 16 }),
  ];
  const by = {};
  for (const c of kpiCards(totals, { from: '2026-11-25', to: '2026-12-01' })) by[c.id] = c;
  assert.deepEqual([by.named.value, by.named.of, by.named.position], ['46', 'of 90 answers · 51%', 'Average position 2.3 when named']);
  assert.deepEqual([by.recognised.value, by.recognised.of], ['3', 'of 4 answers · 75%']);
  assert.deepEqual([by.cited.value, by.cited.of], ['6', 'of 94 search answers · 6%']);
  assert.equal(by.named.notCounted, 'Not counted: 1 failed check and 2 skipped checks');
  assert.ok(!('position' in by.recognised));
  // No answer named the brand: no position line; no answers: no rate.
  const none = kpiCards([withAnswers({ engine: 'anthropic' }, {})]);
  assert.ok(!('position' in none[0]));
  assert.equal(none[0].of, 'no answers in this period');
  assert.equal(ofAnswers(1, 1), 'of 1 answer · 100%');
  assert.equal(positionLine(0, 0), '');
  assert.equal(positionText(2), '2');
  assert.equal(positionText(2.25), '2.3');
  assert.equal(positionText(null), '');
  assert.equal(hasAnswers(totals[0]), true);
  assert.equal(hasAnswers({ categoryChecks: 1 }), false);
  // An engine card and the cited figure.
  const card = cardSummary(totals[0]);
  assert.deepEqual(card.rows.map(r => r.value), ['Named in 30 of 60 answers · 50%', 'Recognised in 3 of 4 answers · 75%']);
  assert.equal(card.position, 'Average position 2.1 when named');
  assert.equal(card.cited, 'Your site cited as a source in 5 of 64 search answers');
  assert.equal(card.notCounted, 'Not counted: 1 failed check');
  assert.equal(cardSummary(totals[1]).rows[1].value, 'No answers in this period');
  assert.deepEqual(citedFigure(totals[1]), { value: '1', of: 'of 30 search answers · 3%' });
});

test('12C: a results cell reads "2 of 3 · #2" for the latest day and "41 of 90 · avg #2.3" for the period, with the same in words', () => {
  const row = { checked: 30, positive: 14, cited: 2, failed: 0, skipped: 0, answers: 90, positiveAnswers: 41, positionAvg: 2.3,
    latest: { day: '2026-11-30', positive: false, answers: 3, positiveAnswers: 2, positionAvg: 2 } };
  const c = resultCell(row, 'category');
  assert.deepEqual(c, {
    result: 'Named', latest: '2 of 3 · #2', days: '41 of 90 · avg #2.3',
    spoken: 'named in 2 of 3 answers on 30 Nov 2026, position 2; in this period named in 41 of 90 answers, average position 2.3',
    tone: 'positive', open: true, day: '2026-11-30', cited: 'your site cited on 2 days',
  });
  // With the count of answers that cited the site, the cells count answers.
  assert.equal(resultCell({ ...row, citedAnswers: 5 }, 'category').cited, 'your site cited in 5 answers');
  assert.equal(resultCell({ ...row, citedAnswers: 1 }, 'category').cited, 'your site cited in 1 answer');
  assert.equal(resultCell({ ...row, citedAnswers: 0 }, 'category').cited, '');
  assert.deepEqual(citedCell({ ...row, citedAnswers: 5 }), { text: 'Cited in 5 of 90 answers', tone: 'positive' });
  assert.deepEqual(citedCell({ ...row, citedAnswers: 0 }), { text: 'Cited in 0 of 90 answers', tone: 'negative' });
  // Named by any answer of the day, though answer 1 did not; none named: Not named, no position.
  const not = resultCell({ ...row, positiveAnswers: 0, positionAvg: null, latest: { ...row.latest, positiveAnswers: 0, positionAvg: null } }, 'category');
  assert.deepEqual([not.result, not.latest, not.days, not.tone], ['Not named', '0 of 3', '0 of 90', 'negative']);
  // Brand questions have no position.
  const brand = resultCell({ ...row, positionAvg: null, latest: { ...row.latest, positionAvg: null } }, 'brand');
  assert.deepEqual([brand.result, brand.latest, brand.days], ['Recognised', '2 of 3', '41 of 90']);
  assert.match(brand.spoken, /^recognised in 2 of 3 answers on 30 Nov 2026; in this period recognised in 41 of 90 answers$/);
  // A row from before 12C reads as before.
  assert.equal(resultCell({ checked: 8, positive: 6, latest: { day: '2026-11-16', positive: true } }, 'category').days, '6 of 8 days named');
});

test('12C: the chart counts answers, draws each day as its rate and marks the first day with several answers per question', () => {
  const daily = [
    withAnswers({ day: '2026-11-22', engine: 'anthropic', categoryChecks: 4, named: 1, brandChecks: 1 }, { categoryAnswers: 4, namedAnswers: 1, brandAnswers: 1 }),
    withAnswers({ day: '2026-11-24', engine: 'anthropic', categoryChecks: 4, named: 2, brandChecks: 1 }, { categoryAnswers: 12, namedAnswers: 6, brandAnswers: 3 }),
    withAnswers({ day: '2026-11-24', engine: 'openai', categoryChecks: 4, named: 0, brandChecks: 1 }, { categoryAnswers: 11, namedAnswers: 0, brandAnswers: 3 }),
  ];
  const window = { from: '2026-11-22', to: '2026-11-24' };
  const points = chartPoints(daily, window);
  assert.deepEqual(points, [
    { day: '2026-11-22', named: 1, notNamed: 3, checks: 4 },
    { day: '2026-11-23', named: 0, notNamed: 0, checks: 0 },
    { day: '2026-11-24', named: 6, notNamed: 17, checks: 23 },
  ]);
  // Rates: every day with answers at full height, the named share at the bottom; an empty day stays empty.
  const g = chartGeometry(ratePoints(points));
  assert.equal(g.max, 1);
  const plotH = VIEW.height - VIEW.top - VIEW.bottom;
  assert.ok(Math.abs(g.bars[0].named.height - (plotH - SEGMENT_GAP) / 4) < 0.02, 'a quarter of the plot');
  assert.ok(Math.abs(g.bars[0].named.height + g.bars[0].notNamed.height - g.bars[2].named.height - g.bars[2].notNamed.height) < 0.02, 'same height whatever the count');
  assert.equal(g.bars[1].named.height + g.bars[1].notNamed.height, 0);
  // The table's rows count answers; the rate is rendered beside them.
  const rows = chartKindRows(daily, window);
  assert.deepEqual(rows[2], { day: '2026-11-24', kind: 'search', named: 6, notNamed: 17, checks: 23 });
  assert.equal(ratePercent(6, 23), 26);
  assert.equal(ratePercent(0, 0), null);
  // The marker: about three answers per check on the 24th.
  assert.equal(answersPerQuestion(daily, '2026-11-24'), 3);
  assert.equal(answersPerQuestion(daily, '2026-11-23'), null);
  assert.deepEqual(multiRunLabel(3, '2026-11-24'), { text: '3 answers per question from 24 Nov 2026', short: '3 answers from 24 Nov' });
  assert.deepEqual(multiRunLabel(1, '2026-11-24'), { text: 'More than one answer per question from 24 Nov 2026', short: 'More answers from 24 Nov' });
  assert.equal(multiRunLabel(3, 'x'), null);
  assert.equal(markerX(points, '2026-11-24'), VIEW.left + 2 * ((VIEW.width - VIEW.left - VIEW.right) / 3));
  assert.equal(markerX(points, '2026-12-01'), null);
  // The label describes rates in answers, with the period's rate and the marker.
  const s = chartSummary(points, ['Claude', 'ChatGPT (via API)'], chartKindTotals(rows), null, window, { answers: true, marker: '3 answers per question from 24 Nov 2026' });
  assert.equal(s, 'Bar chart of the share of answers to questions about your field that named you, per day, 22 Nov 2026 to 24 Nov 2026, Claude and ChatGPT (via API). Named in 7 of 27 answers on 2 days (26%). A line marks the change: 3 answers per question from 24 Nov 2026. The same numbers are in the table below the chart.');
  assert.match(chartSummary([], ['Claude'], chartKindTotals([]), null, window, { answers: true }), /No answers in this period\./);
});

test('12C: the day view: each answer\'s result with its position, and a line summing the day\'s answers', () => {
  const runs = [
    { run: 1, status: 'ok', named: true, position: 1 },
    { run: 2, status: 'ok', named: true, position: 3 },
    { run: 3, status: 'ok', named: false, position: null },
    { run: 4, status: 'failed' },
    { run: 5, status: 'skipped' },
  ];
  assert.deepEqual(runs.map(r => runResult(r, 'category')), ['Named · #1', 'Named · #3', 'Not named', 'This answer failed.', 'Not counted: this answer was given without searching.']);
  assert.equal(runResult({ run: 1, status: 'ok', recognised: true }, 'brand'), 'Recognised');
  assert.equal(runResult({ run: 1, status: 'ok', named: true, position: null }, 'category'), 'Named');
  assert.equal(runsSummary(runs, 'category'), 'Named in 2 of 3 answers');
  assert.equal(runsSummary([{ run: 1, status: 'ok', recognised: false }, { run: 2, status: 'ok', recognised: true }], 'brand'), 'Recognised in 1 of 2 answers');
  assert.equal(runsSummary(runs.slice(0, 1), 'category'), '', 'one answer: the usual line');
  assert.equal(runsSummary([{ run: 1, status: 'failed' }, { run: 2, status: 'failed' }], 'category'), '');
  assert.equal(POSITION_NOTE, '#2 means your brand was the second business the answer named.');
});

// --- Google AI Overviews (Phase 12D) ---

test('Google AI Overviews: the card counts no-overview and monthly-limit checks apart, with the presence line; never in "Not counted" or as Not named', async () => {
  const { cardSummary, notCountedLine, googleLines, kpiCards, cellText, resultCell, answerResult } = await import('../../js/app/views.js');
  const t = { engine: 'aioverview', categoryChecks: 10, named: 4, brandChecks: 2, recognised: 2, cited: 1, failed: 1, skipped: 5, notShown: 3, quota: 1,
    categoryAnswers: 10, namedAnswers: 4, brandAnswers: 2, recognisedAnswers: 2, citedAnswers: 1, answers: 12, positiveAnswers: 6, positionSum: 0, positionN: 0 };
  assert.deepEqual(googleLines(t), [
    'Google showed an AI Overview for 12 of 15 checks',
    'No AI Overview shown: 3',
    'Not checked (monthly Google limit): 1',
  ]);
  assert.equal(notCountedLine(t), 'Not counted: 1 failed check and 1 skipped check', 'the other skip only');
  assert.deepEqual(cardSummary(t).google, googleLines(t));
  // No check at all yet: no presence line; the two counts still show on the Google card.
  assert.deepEqual(googleLines({ engine: 'aioverview' }), ['No AI Overview shown: 0', 'Not checked (monthly Google limit): 0']);
  assert.deepEqual(googleLines({ engine: 'aioverview', categoryChecks: 1, notShown: 0 }), ['Google showed an AI Overview for 1 of 1 check', 'No AI Overview shown: 0', 'Not checked (monthly Google limit): 0']);
  // Other engines: nothing added, and their skips count as before.
  const claude = { engine: 'anthropic', categoryChecks: 3, named: 1, brandChecks: 0, recognised: 0, failed: 0, skipped: 2, notShown: 0, quota: 0 };
  assert.deepEqual(googleLines(claude), []);
  assert.equal(notCountedLine(claude), 'Not counted: 2 skipped checks');
  // The overview figures leave Google's skips out of "Not counted" too.
  const kpis = kpiCards([t, { ...claude, answers: 3, categoryAnswers: 3, namedAnswers: 1 }], { from: '2026-12-01', to: '2026-12-30' });
  assert.equal(kpis[0].notCounted, 'Not counted: 1 failed check and 3 skipped checks');

  // Question cells: a Google question with only no-overview days, or only limit days, says so; never "Not named".
  assert.deepEqual(cellText({ checked: 0, failed: 0, skipped: 3, skippedNotShown: 3, latest: null }, 'category'),
    { result: 'No AI Overview shown', days: 'on 3 of 3 days', tone: 'none', open: false });
  assert.deepEqual(cellText({ checked: 0, failed: 0, skipped: 2, skippedQuota: 2, latest: null }, 'category'),
    { result: 'Not checked (monthly Google limit)', days: 'on 2 of 2 days', tone: 'problem', open: false });
  assert.equal(resultCell({ checked: 0, positive: 0, failed: 0, skipped: 2, skippedNotShown: 1, skippedQuota: 1, answers: 0, latest: null }, 'category').result, 'No AI Overview shown');
  // With an overview on some days, the cell reads the latest overview's result over the days Google showed one.
  const mixed = resultCell({ checked: 2, positive: 1, failed: 0, skipped: 3, skippedNotShown: 3, answers: 2, positiveAnswers: 1, positionAvg: 2,
    latest: { day: '2026-12-03', positive: true, answers: 1, positiveAnswers: 1, positionAvg: 2 } }, 'category');
  assert.deepEqual([mixed.result, mixed.latest, mixed.days], ['Named', '1 of 1 · #2', '1 of 2 · avg #2']);
  // The day view.
  assert.equal(answerResult({ status: 'skipped', error: 'not_shown' }, 'category'), 'Google showed no AI Overview for this question on this day.');
  assert.equal(answerResult({ status: 'skipped', error: 'quota' }, 'brand'), 'Not checked (monthly Google limit).');
  assert.equal(answerResult({ status: 'skipped', error: 'cost_cap' }, 'category'), 'This AI assistant was not checked on this day.');
});

// --- "Why them, not me?" (Phase 12E) ---

test('why them (12E): the count lines, the window and cited-from lines, the own site, examples as text; the attribution note is on the page', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../../dashboard.html', import.meta.url), 'utf8');
  assert.ok(html.includes(ATTRIBUTION_NOTE), 'the attribution note is static copy in Sources and citations');
  assert.equal(ATTRIBUTION_NOTE, 'An answer’s sources are for the whole answer, not for one name. A site here was cited in an answer that named them; it may not be where the name came from.');
  const entry = { name: 'Example Co.', tracked: false, answers: 14, alsoNamedYou: 2 };
  assert.equal(whyLine({ domain: 'yelp.com', answersCiting: 6, alsoNamedYou: 2 }, entry), 'Cited in 6 of 14 answers that named Example Co. · you were also named in 2');
  assert.equal(whyLine({ domain: 'yelp.com', answersCiting: 1, alsoNamedYou: 0 }, { ...entry, answers: 1 }), 'Cited in 1 of 1 answer that named Example Co.');
  assert.equal(whySummary(entry), 'Example Co. was named in 14 answers; you were also named in 2 of them.');
  assert.equal(whySummary({ ...entry, answers: 1, alsoNamedYou: 0 }), 'Example Co. was named in 1 answer.');
  assert.equal(whyEmpty('Example Co.'), 'In this period, no site was cited in the answers that named Example Co.');
  assert.equal(whyEmpty('Harbour Lane'), 'In this period, no site was cited in the answers that named Harbour Lane.');
  assert.equal(whyOptionText({ name: 'Quayside', tracked: true, answers: 3 }), 'Quayside (a competitor you listed), in 3 answers');
  assert.equal(gapLine({ domain: 'yelp.com', answersCiting: 9 }), 'Cited in 9 answers that named others but not you');
  assert.equal(gapLine({ domain: 'yelp.com', answersCiting: 1 }), 'Cited in 1 answer that named others but not you');
  const data = { answers: 40, excluded: 0, citedFrom: '2026-12-02', gapAnswers: 12, window: { from: '2026-11-03', to: '2026-12-02', clipped: false }, names: [], gaps: [],
    ownSite: { domain: 'sample.example', answersCiting: 5 } };
  assert.ok(isSources(data));
  assert.ok(!isSources({ ...data, names: null }));
  assert.equal(gapsSummary(data), '12 of the 40 answers named other businesses but not you.');
  assert.equal(sourcesWindowNote(data), 'From the sources cited in 40 answers from 3 Nov 2026 to 2 Dec 2026.');
  assert.match(sourcesWindowNote({ ...data, window: { ...data.window, clipped: true } }), /Only the latest 31 days of the period you chose are counted here\.$/);
  assert.equal(citedFromLine(data), '');
  assert.equal(citedFromLine({ ...data, excluded: 7 }), 'Answers stored before we recorded which sources each answer cited are left out (7 answers in this period). Cited sources are counted from 2 Dec 2026.');
  assert.equal(citedFromLine({ ...data, answers: 0, excluded: 7, citedFrom: null }), 'The answers in this period were stored before we recorded which sources each answer cited, so none is counted here. Choose a later period, or wait for the next check.');
  assert.equal(ownSiteLine(data), 'Your site (sample.example) was cited in 5 of these 40 answers.');
  assert.equal(ownSiteLine({ ...data, ownSite: { domain: 'sample.example', answersCiting: 0 } }), '');
  assert.equal(exampleText({ title: 'Top 10 accountants', url: 'https://bestof.example/top' }), 'Top 10 accountants (https://bestof.example/top)');
  assert.equal(exampleText({ title: '', url: 'https://bestof.example/top' }), 'https://bestof.example/top');
  assert.equal(exampleText(null), '');
  for (const t of [GAPS_EMPTY, WHY_NAMES_EMPTY]) assert.ok(!/\d\s*%/.test(t));
});

test('Phase 12F: an answer\'s sources in the answers sheet are the ones it cited, or the ones returned with it, labelled so, for older answers', () => {
  const returned = [{ url: 'https://a.example/', domain: 'a.example', title: 'A' }, { url: 'https://www.own.example/', domain: 'www.own.example', title: 'Own' }];
  const cited = [returned[1]];
  assert.deepEqual(answerSources({ citations: returned, citedSources: cited }, 'own.example'),
    { heading: 'Sources this answer cited (shown as text, not links):', items: [{ text: 'www.own.example: Own (your site)', own: true }] });
  assert.deepEqual(answerSources({ citations: returned, citedSources: [] }, 'own.example'), { heading: 'This answer cited no sources.', items: [] });
  for (const older of [{ citations: returned, citedSources: null }, { citations: returned }]) {
    const r = answerSources(older, 'own.example');
    assert.equal(r.heading, 'Sources returned with the answer (shown as text, not links):');
    assert.deepEqual(r.items.map(i => i.text), ['a.example: A', 'www.own.example: Own (your site)']);
  }
  assert.deepEqual(answerSources({ citations: [], citedSources: null }, 'own.example'), { heading: 'No sources were returned with this answer.', items: [] });
  assert.deepEqual(answerSources(null, 'own.example'), { heading: 'No sources were returned with this answer.', items: [] });
});

test('12R: the cited rule note shows only when the period starts before the rule changed; the page and the Worker hold the same day', () => {
  assert.equal(CITED_RULE_FROM, WORKER_CITED_RULE_FROM);
  assert.equal(citedRuleNote({ from: CITED_RULE_FROM }), '');
  assert.equal(citedRuleNote(undefined), '');
  assert.equal(citedRuleNote({ from: '2026-11-01' }), 'From 6 Dec 2026, this counts only sources the answer cited. Before that it counted every source returned with the answer.');
});

// --- "Can AI crawlers read your site?" (Phase 12G) ---

test('crawlers (12G): the status lines, the cells and the summary; the Google-Extended and no-visit notes are on the page', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../../dashboard.html', import.meta.url), 'utf8');
  assert.ok(html.includes('Can AI crawlers read your site?'));
  assert.ok(html.includes('Google-Extended and Applebot-Extended are robots.txt settings, not crawlers: they never visit, so they never appear in your server logs.'));
  assert.ok(html.includes('robots.txt is a request, not a lock: it shows what your file asks, not whether any crawler has visited or followed it.'));
  assert.ok(html.includes('We read that file only, nothing else on your site.'));
  assert.equal(CRAWLERS_LOADING, 'Loading the crawler check…');
  assert.equal(CRAWLERS_FAILED, 'Sorry, the crawler check didn’t load. Refresh the page to try again.');

  const bot = (token, access, from, setting = false) => ({ token, company: 'X', purpose: 'Y', setting, access, from });
  const robotsUrl = 'https://shop.example.com/robots.txt';
  const at = '2026-12-06T03:00:12.000Z';
  assert.equal(isCrawlers({ robotsUrl, latest: null }), true);
  assert.equal(isCrawlers({ robotsUrl, latest: { status: 'ok', bots: [] } }), true);
  assert.equal(isCrawlers({ robotsUrl }), false);
  assert.equal(isCrawlers({ robotsUrl, latest: { status: 'ok' } }), false);
  assert.equal(isCrawlers(null), false);

  assert.equal(crawlersStatusLine({ robotsUrl, latest: null }), `Not checked yet. We read ${robotsUrl} once a week, on Sundays, and the result shows here.`);
  assert.equal(crawlersStatusLine({ robotsUrl, latest: { checkedAt: at, status: 'ok', bots: [] } }), `Checked 6 Dec 2026: what ${robotsUrl} asks of each AI crawler.`);
  assert.equal(crawlersStatusLine({ robotsUrl, latest: { checkedAt: at, status: 'no_robots', bots: [] } }),
    `Checked 6 Dec 2026: we found no robots.txt at ${robotsUrl}, so no crawler is asked to stay away. That doesn’t mean crawlers can reach your site: firewalls, logins and other security controls can still block them.`);
  assert.equal(crawlersSummary({ robotsUrl, latest: { checkedAt: at, status: 'no_robots', bots: [bot('GPTBot', 'allowed', 'none')] } }), '', 'no file, so no line about what it does');
  assert.equal(crawlersStatusLine({ robotsUrl, latest: { checkedAt: at, status: 'error', bots: [] } }),
    `On 6 Dec 2026 we couldn’t read ${robotsUrl}, so we can’t say what it allows. We’ll try again next week.`);
  const failed = error => crawlersStatusLine({ robotsUrl, latest: { checkedAt: at, status: 'error', error, bots: [] } });
  assert.equal(failed('http_503'), failed(undefined));
  assert.equal(failed('http_403'), `On 6 Dec 2026, ${robotsUrl} could not be read: the site refused our request (error 403), which a firewall can do. So we can’t say what it allows. We’ll try again next week.`);
  assert.match(failed('http_401'), /could not be read: the site refused our request \(error 401\)/);
  assert.match(failed('html'), /could not be read: the site answered with a web page instead of the file\./);
  assert.match(failed('too_complex'), /could not be read: the file is too long or complex for our check\./);
  // The two fetchers whose makers say robots.txt may not apply: what the file asks, never "Allowed".
  assert.deepEqual(['blocked', 'partial', 'allowed'].map(a => crawlerAccessCell({ ...bot('ChatGPT-User', a, 'own'), advisory: true }).text),
    ['Asked to stay away', 'Asked to stay away from some pages', 'Not asked to stay away']);
  assert.ok(html.includes('An “Allowed” Googlebot does not mean your site appears in Google’s AI Overviews or AI Mode.'));

  // Lawyer's review (2026-12-06): robots.txt is a request, so no cell says "Blocked" (wording items 29-12 to 29-16).
  assert.deepEqual(crawlerAccessCell(bot('GPTBot', 'blocked', 'own')), { text: 'Asked to stay away', detail: 'A rule for this crawler', tone: 'negative' });
  assert.deepEqual(crawlerAccessCell(bot('Bingbot', 'partial', 'any')), { text: 'Asked to stay away from some pages', detail: 'Your rule for all crawlers', tone: 'negative' });
  assert.deepEqual(crawlerAccessCell(bot('CCBot', 'allowed', 'none')), { text: 'Allowed', detail: 'No rule applies', tone: 'positive' });
  assert.deepEqual(crawlerAccessCell(bot('CCBot', null, null)), { text: 'Not checked yet', detail: '', tone: 'none' });
  // Five separate statuses: with no file, or a file that could not be read, no crawler reads "Allowed", whatever is stored.
  assert.deepEqual(crawlerAccessCell(bot('CCBot', 'allowed', 'none'), 'no_robots'), { text: 'No robots.txt found', detail: '', tone: 'none' });
  assert.deepEqual(crawlerAccessCell({ ...bot('ChatGPT-User', 'allowed', 'none'), advisory: true }, 'no_robots'), { text: 'No robots.txt found', detail: '', tone: 'none' });
  assert.deepEqual(crawlerAccessCell(bot('GPTBot', null, null), 'error'), { text: 'Could not read the file', detail: '', tone: 'none' });
  assert.deepEqual(crawlerAccessCell(bot('GPTBot', 'allowed', 'own'), 'error'), { text: 'Could not read the file', detail: '', tone: 'none' });
  assert.deepEqual(crawlerAccessCell(bot('GPTBot', 'allowed', 'own'), 'ok'), { text: 'Allowed', detail: 'A rule for this crawler', tone: 'positive' });
  const shown = ['ok', 'no_robots', 'error'].flatMap(status => ['allowed', 'partial', 'blocked', null]
    .flatMap(a => [false, true].map(advisory => crawlerAccessCell({ ...bot('X', a, 'own'), advisory }, status).text)));
  assert.ok(!shown.some(t => /blocked/i.test(t)), 'no "Blocked" anywhere');
  assert.deepEqual([...new Set(shown)].sort(), ['Allowed', 'Asked to stay away', 'Asked to stay away from some pages', 'Could not read the file',
    'No robots.txt found', 'Not asked to stay away', 'Not checked yet']);
  assert.deepEqual(Object.keys(CRAWLER_ACCESS), ['allowed', 'partial', 'blocked']);
  assert.deepEqual(Object.keys(CRAWLER_FROM), ['own', 'any', 'none']);

  const all = CRAWLER_TOKENS.map(c => bot(c.token, 'allowed', 'none', c.setting === true));
  const d = bots => ({ robotsUrl, latest: { checkedAt: at, status: 'ok', bots } });
  assert.equal(crawlersSummary(d(all)), 'Your robots.txt asks none of the 11 crawlers to stay away. It opts out of neither AI-use setting.');
  const some = all.map(b => (b.token === 'GPTBot' || b.token === 'Google-Extended' ? { ...b, access: 'blocked' } : b.token === 'Bingbot' ? { ...b, access: 'partial' } : b));
  assert.equal(crawlersSummary(d(some)), 'Your robots.txt asks 1 of the 11 crawlers to stay away and 1 more to stay away from some pages. It opts out of 1 of the 2 AI-use settings.');
  assert.equal(crawlersSummary(d(all.map(b => (b.token === 'Bingbot' ? { ...b, access: 'partial' } : b)))), 'Your robots.txt asks 1 of the 11 crawlers to stay away from some pages. It opts out of neither AI-use setting.');
  assert.equal(crawlersSummary({ robotsUrl, latest: null }), '');
  assert.equal(crawlersSummary({ robotsUrl, latest: { checkedAt: at, status: 'error', bots: all.map(b => ({ ...b, access: null })) } }), '');
  // No line claims a visit.
  for (const line of [crawlersStatusLine(d(all)), crawlersSummary(d(some))]) assert.ok(!/visited/.test(line), line);
});

test('checks paused banner (2026-12-07): shown when the owner has paused the account, not when it is read-only (its own banner says so)', () => {
  assert.equal(checksPausedBannerShown({ checksPaused: true, readOnly: false }), true);
  assert.equal(checksPausedBannerShown({ checksPaused: true, readOnly: true }), false);
  assert.equal(checksPausedBannerShown({ checksPaused: false, readOnly: false }), false);
  assert.equal(checksPausedBannerShown({ readOnly: false }), false);
  assert.equal(checksPausedBannerShown(null), false);
});
