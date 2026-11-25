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
import { chartPoints, chartSummary, chartGeometry, daysBetween, joinList, VIEW, chartKindRows, chartKindTotals, SEGMENT_GAP, cleanCheckDays } from '../../js/app/chart.js';
import {
  stateFromParams, stateQuery, rangeDates, todayUtc, formatDay, formatTime, planLabel, engineLabel, inPlanOrder,
  countLines, cellText, answerResult, kindLabel, usageLines, namesNote, mentionCount, gridWindowNote, lastCheckLine,
  brandOptionText, RANGES, DEFAULT_RANGE, stateUrl, truncate, OPTION_MAX, isOverview, overviewOutcome, requestGate,
  returnFocusOnClose, monthLabel, descriptionReview, notesNote, reportTitle, reportList, reportText,
  cardLines, notCountedLine, resultCell, namesList, SCHEDULE_LINE,
  isOwnDomain, sourceItems, cardSummary, tabIndexFor, pageTitle,
  SECTIONS, DEFAULT_SECTION, SECTION_LABELS, controlsFor, documentTitle, kpiCards, citedFigure, citedCell,
  isPaused, questionGroups, RECOGNISED_RULE_FROM, recognisedRuleNote,
  scheduleLine, questionsTitle, checkedLabel, howChecksText, firstResultsLine, emptyPeriodLine, NOT_A_CHECK_DAY, readOnlyBannerText,
} from '../../js/app/views.js';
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
  assert.ok(!('rule' in before.named) && !('rule' in before.cited), 'only on the Recognised figure');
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
