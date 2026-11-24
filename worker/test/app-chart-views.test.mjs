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
import { chartPoints, chartSummary, chartGeometry, daysBetween, joinList, VIEW, searchDayList, searchMarker, chartKindRows, chartKindTotals, SEGMENT_GAP } from '../../js/app/chart.js';
import {
  stateFromParams, stateQuery, rangeDates, todayUtc, formatDay, formatTime, planLabel, engineLabel, inPlanOrder,
  countLines, cellText, answerResult, kindLabel, usageLines, namesNote, mentionCount, gridWindowNote, lastCheckLine,
  brandOptionText, RANGES, DEFAULT_RANGE, stateUrl, truncate, OPTION_MAX, isOverview, overviewOutcome, requestGate,
  returnFocusOnClose, monthLabel, descriptionReview, notesNote, reportTitle, reportList, reportText,
  VIEWS, DEFAULT_VIEW, modeCounts, cardLines, notCountedLine, notCountedLines, searchDaysText, searchDaysLine, viewCell, viewNote, answerMode,
  kindOfCheck, namesLists,
  isOwnDomain, sourceItems, cardSummary, tabIndexFor, pageTitle,
  SECTIONS, DEFAULT_SECTION, SECTION_LABELS, controlsFor, documentTitle, kpiCards, citedFigure, citedCell,
  isPaused, questionGroups, searchesEveryDay,
} from '../../js/app/views.js';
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

test('chart: summary is counts only, for each kind of check apart, and names the engines and the dates', () => {
  const points = [{ day: '2026-11-15', named: 4, notNamed: 4, checks: 8 }, { day: '2026-11-16', named: 1, notNamed: 1, checks: 2 }];
  const kinds = { search: { named: 1, checks: 2, days: 1 }, plain: { named: 4, checks: 8, days: 1 } };
  const s = chartSummary(points, ['Claude', 'ChatGPT (via API)', 'Gemini'], kinds);
  assert.match(s, /15 Nov 2026 to 16 Nov 2026, Claude, ChatGPT \(via API\) and Gemini\. With live web search: named in 1 of 2 checks on 1 day, each marked with a triangle under its bar\. From built-in knowledge: named in 4 of 8 checks on 1 day\./);
  assert.doesNotMatch(s, /named in 5 of 10/, 'never the two kinds added together');
  assert.doesNotMatch(s, /\d\s?(%|percent)/);
  const none = chartSummary([{ day: '2026-11-15', named: 0, notNamed: 0, checks: 0 }], ['Claude']);
  assert.match(none, /With live web search: no checks in this period\. From built-in knowledge: no checks in this period\./);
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

test('views: the address state holds only a well-formed brand id, a known range and a known view', () => {
  // Phase 11B: `section` is the fourth key, the overview by default
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=12&range=90d')), { brand: '12', range: '90d', view: 'search', section: 'overview' });
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=x1&range=5y&t=abc&view=raw')), { brand: null, range: DEFAULT_RANGE, view: DEFAULT_VIEW, section: DEFAULT_SECTION });
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=0')), { brand: null, range: DEFAULT_RANGE, view: DEFAULT_VIEW, section: DEFAULT_SECTION });
  assert.deepEqual(stateFromParams(new URLSearchParams('view=plain')), { brand: null, range: DEFAULT_RANGE, view: 'plain', section: DEFAULT_SECTION });
  assert.equal(stateQuery({ brand: null, range: DEFAULT_RANGE, view: DEFAULT_VIEW }), '');
  assert.equal(stateQuery({ brand: '7', range: '12m', view: 'search' }), 'brand=7&range=12m');
  assert.equal(stateQuery({ brand: '7', range: '12m', view: 'plain' }), 'brand=7&range=12m&view=plain');
  assert.equal(stateQuery({ brand: '7;x', range: 'bad', view: 'x' }), '');
  assert.deepEqual(RANGES, ['7d', '30d', '90d', '12m']);
  assert.deepEqual(VIEWS, ['search', 'plain']);
  // there is no combined view: an old address with view=all reads as the default, and is not written back
  assert.deepEqual(stateFromParams(new URLSearchParams('view=all&range=7d')), { brand: null, range: '7d', view: 'search', section: 'overview' });
  assert.equal(stateQuery({ brand: null, range: '7d', view: 'all' }), 'range=7d');
  assert.equal(DEFAULT_VIEW, 'search');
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
  assert.match(answerResult({ status: null }, 'category'), /No check was recorded/);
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

const OVERVIEW_NAMES = { search: [], plain: [] };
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
  assert.equal(isOverview({ ...OVERVIEW, otherNames: [] }), false, 'a flat list (an older answer) is not this overview');
  assert.equal(isOverview({ ...OVERVIEW, otherNames: { search: [] } }), false);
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

// --- Phase 7b Part B: web search days ---

test('chart: searchDayList marks the days with answered search checks, for the chosen engines, in order', () => {
  const daily = [
    { day: '2026-11-17', engine: 'openai', categoryChecks: 2, searchCategoryChecks: 0, searchBrandChecks: 1 },
    { day: '2026-11-16', engine: 'anthropic', categoryChecks: 2, searchCategoryChecks: 2, searchBrandChecks: 1 },
    { day: '2026-11-15', engine: 'anthropic', categoryChecks: 2, searchCategoryChecks: 0, searchBrandChecks: 0 },
    { day: '2026-10-01', engine: 'anthropic', searchCategoryChecks: 5 }, // outside the window
    { day: '2026-11-18', engine: 'anthropic', categoryChecks: 1 }, // a row without the search fields
  ];
  const window = { from: '2026-11-15', to: '2026-11-18' };
  assert.deepEqual(searchDayList(daily, window), ['2026-11-16', '2026-11-17']);
  assert.deepEqual(searchDayList(daily, window, ['anthropic']), ['2026-11-16']);
  assert.deepEqual(searchDayList([], window), []);
  // the marker: a triangle under the bar, between the axis and the date labels, never too thin to see
  const g = chartGeometry(chartPoints(daily, window));
  const pts = searchMarker(g.bars[1], g.baseline);
  assert.equal(pts.length, 3);
  assert.ok(pts.every(([, y]) => y > g.baseline && y < VIEW.height - 20));
  assert.ok(pts[2][0] - pts[1][0] >= 3);
  // the summary says how many search days are marked, as a count
  const points = chartPoints(daily, window);
  const kinds = { search: { named: 2, checks: 4, days: 2 }, plain: { named: 0, checks: 0, days: 0 } };
  assert.match(chartSummary(points, ['Claude'], kinds), /named in 2 of 4 checks on 2 days, each marked with a triangle under its bar\./);
  assert.doesNotMatch(chartSummary(points, ['Claude']), /triangle/);
});

const TOTAL = { categoryChecks: 30, named: 12, brandChecks: 6, recognised: 5, failed: 1, skipped: 0,
  searchCategoryChecks: 8, searchNamed: 5, searchBrandChecks: 2, searchRecognised: 2, cited: 3 };

test('views: engine cards split live web search from built-in knowledge, with the cited count; counts only', () => {
  assert.deepEqual(modeCounts(TOTAL), {
    search: { categoryChecks: 8, named: 5, brandChecks: 2, recognised: 2, failed: 0, skipped: 0 },
    plain: { categoryChecks: 22, named: 7, brandChecks: 4, recognised: 3, failed: 1, skipped: 0 },
    cited: 3, searchAnswers: 10,
  });
  assert.deepEqual(cardLines(TOTAL), {
    groups: [
      { heading: 'Questions about your field', lines: ['With live web search: named in 5 of 8 checks', 'From built-in knowledge: named in 7 of 22 checks'] },
      { heading: 'Questions about your brand', lines: ['With live web search: recognised in 2 of 2 checks', 'From built-in knowledge: recognised in 3 of 4 checks'] },
    ],
    cited: 'Your site cited as a source in 3 of 10 search answers',
    notCounted: ['Not counted, from built-in knowledge: 1 failed check'],
  });
  // a totals row from before web search days (no search fields): all built-in knowledge
  const old = cardLines({ categoryChecks: 3, named: 1, brandChecks: 1, recognised: 1, failed: 0, skipped: 0 });
  assert.deepEqual(old.groups[0].lines, ['With live web search: no checks in this period', 'From built-in knowledge: named in 1 of 3 checks']);
  assert.equal(old.groups[1].lines[1], 'From built-in knowledge: recognised in 1 of 1 check');
  assert.equal(old.cited, 'Your site cited as a source: no search answers in this period');
  assert.deepEqual(old.notCounted, []);
  assert.equal(cardLines({ ...TOTAL, searchCategoryChecks: 1, searchBrandChecks: 0, cited: 1 }).cited, 'Your site cited as a source in 1 of 1 search answer');
  assert.equal(notCountedLine({ failed: 2, skipped: 1 }), 'Not counted: 2 failed checks and 1 skipped check');
  for (const l of [...cardLines(TOTAL).groups.flatMap(g => g.lines), cardLines(TOTAL).cited]) assert.doesNotMatch(l, /%|percent/);
  // the configured weekdays in words
  assert.equal(searchDaysText([1, 5]), 'Mondays and Fridays');
  assert.equal(searchDaysText([0, 3, 6]), 'Sundays, Wednesdays and Saturdays');
  assert.equal(searchDaysText([]), '');
  assert.equal(searchDaysText([9, 'x']), '');
  assert.match(searchDaysLine([1, 5]), /^With live web search: the checks on Mondays and Fridays \(UTC\)/);
  assert.match(searchDaysLine([1, 5]), /From built-in knowledge: the checks on the other days\.$/);
  assert.match(searchDaysLine(undefined), /no live web search checks are scheduled/);
  // Every day a search day (Growth, Pro and Enterprise from Phase 12A): "every day", no "other days" line, and a
  // note that earlier built-in results stay under their label.
  assert.equal(searchDaysText([0, 1, 2, 3, 4, 5, 6]), 'every day');
  assert.equal(searchDaysText([6, 5, 4, 3, 2, 1, 0]), 'every day');
  assert.equal(searchDaysText([0, 1, 3, 5]), 'Sundays, Mondays, Wednesdays and Fridays');
  const every = searchDaysLine([0, 1, 2, 3, 4, 5, 6]);
  assert.equal(every, 'With live web search: every day’s checks, when each assistant looks things up online. Results from earlier checks without web search stay under “From built-in knowledge”.');
  assert.doesNotMatch(every, /the other days|\(UTC\)/);
  assert.match(searchDaysLine([0, 1, 3, 5]), /^With live web search: the checks on Sundays, Mondays, Wednesdays and Fridays \(UTC\).*From built-in knowledge: the checks on the other days\.$/);
});

test('views: the table’s view picks one kind’s share of a cell, and the day it opens; never both kinds together', () => {
  const row = {
    checked: 30, positive: 12, failed: 1, skipped: 0, latest: { day: '2026-11-17', positive: false },
    search: { checked: 8, positive: 6, cited: 2, failed: 0, skipped: 0, latest: { day: '2026-11-16', positive: true } },
    plain: { checked: 22, positive: 6, failed: 1, skipped: 0, latest: { day: '2026-11-17', positive: false } },
  };
  assert.deepEqual(viewCell(row, 'category', 'search'),
    { result: 'Named', days: '6 of 8 days named', tone: 'positive', open: true, day: '2026-11-16', cited: 'your site cited on 2 days' });
  assert.deepEqual(viewCell(row, 'category', 'plain'),
    { result: 'Not named', days: '6 of 22 days named', tone: 'negative', open: true, day: '2026-11-17', cited: '' });
  // an unknown view (an old view=all) reads as the search view, never the all-mode counts
  assert.deepEqual(viewCell(row, 'category', 'all'), viewCell(row, 'category', 'search'));
  for (const v of ['search', 'plain', 'all', undefined]) assert.doesNotMatch(viewCell(row, 'category', v).days, /of 30 days/);
  assert.equal(viewCell({ ...row, search: { ...row.search, cited: 1 } }, 'brand', 'search').cited, 'your site cited on 1 day');
  assert.equal(viewCell(row, 'brand', 'search').result, 'Recognised');
  // answers of the other mode only: said so, nothing to open
  const plainOnly = { ...row, search: { checked: 0, positive: 0, cited: 0, latest: null } };
  assert.deepEqual(viewCell(plainOnly, 'category', 'search'),
    { result: 'No web search answer', days: 'in this period', tone: 'none', open: false, day: null, cited: '' });
  assert.equal(viewCell({ ...row, plain: { checked: 0, positive: 0, latest: null } }, 'category', 'plain').result, 'No built-in answer');
  // no answer of that kind: its own failures and skips, counted for that kind only
  const failed = { checked: 0, positive: 0, failed: 3, skipped: 1, latest: null,
    search: { checked: 0, positive: 0, cited: 0, failed: 1, skipped: 0, latest: null }, plain: { checked: 0, positive: 0, failed: 2, skipped: 1, latest: null } };
  assert.deepEqual(viewCell(failed, 'category', 'search'), { result: 'Check failed', days: 'failed on 1 of 1 days', tone: 'problem', open: false, day: null, cited: '' });
  assert.deepEqual(viewCell(failed, 'category', 'plain'), { result: 'Check failed', days: 'failed on 2 of 3 days', tone: 'problem', open: false, day: null, cited: '' });
  const paused = { ...failed, search: { checked: 0, positive: 0, cited: 0, failed: 0, skipped: 2, latest: null } };
  assert.equal(viewCell(paused, 'brand', 'search').result, 'Not checked: paused');
  assert.equal(viewCell(undefined, 'category', 'plain').result, 'No built-in answer');
  assert.equal(viewCell(undefined, 'category', 'search').result, 'No web search answer');
  // a grid row from an older API answer without the mode shares
  assert.equal(viewCell({ checked: 2, positive: 1, failed: 0, skipped: 0, latest: { day: 'd', positive: true } }, 'category', 'search').result, 'No web search answer');
  assert.match(viewNote('search'), /^With live web search: /);
  assert.match(viewNote('plain'), /^From built-in knowledge: /);
  assert.equal(viewNote('all'), viewNote('search'));
  // Every day a search day (Phase 12A): the built-in view's note drops "the other days".
  assert.match(viewNote('plain', [1, 5]), /the answers from the other days/);
  assert.equal(viewNote('plain', [0, 1, 2, 3, 4, 5, 6]), 'From built-in knowledge: the answers from earlier checks without web search, when each assistant answered without looking anything up. Every check now uses live web search, so no new answers of this kind are added.');
  assert.equal(viewNote('search', [0, 1, 2, 3, 4, 5, 6]), viewNote('search'));
  assert.deepEqual([[0, 1, 2, 3, 4, 5, 6], [0, 1, 3, 5], [], undefined].map(searchesEveryDay), [true, false, false, false]);
});

test('views: each answer’s mode, and its sources as text with the customer’s own site marked', () => {
  assert.equal(answerMode({ status: 'ok', mode: 'search' }), 'With live web search');
  assert.equal(answerMode({ status: 'ok', mode: 'plain' }), 'From built-in knowledge');
  assert.equal(answerMode({ status: 'failed', mode: null }), 'From built-in knowledge'); // rows from before web search days
  assert.equal(answerMode({ status: null, mode: null }), '');
  assert.equal(answerMode(null), '');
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

// --- The two kinds kept apart (owner, 2026-11-19) ---

test('views: the checks not counted are told for each kind apart', () => {
  const t = { categoryChecks: 10, named: 2, brandChecks: 2, recognised: 1, failed: 3, skipped: 2,
    searchCategoryChecks: 4, searchNamed: 1, searchBrandChecks: 1, searchRecognised: 1, cited: 0, searchFailed: 1, searchSkipped: 2 };
  assert.deepEqual(notCountedLines(t), [
    'Not counted, with live web search: 1 failed check and 2 skipped checks',
    'Not counted, from built-in knowledge: 2 failed checks',
  ]);
  assert.deepEqual(modeCounts(t).plain.skipped, 0);
  // a totals row without the search failure fields (before 0009): its failures are the built-in knowledge kind's
  assert.deepEqual(notCountedLines({ failed: 1, skipped: 0 }), ['Not counted, from built-in knowledge: 1 failed check']);
  assert.deepEqual(notCountedLines({ failed: 0, skipped: 0 }), []);
  // never more search failures than failures
  assert.deepEqual(notCountedLines({ failed: 1, searchFailed: 4 }), ['Not counted, with live web search: 1 failed check']);
});

test('chart: the table rows and totals are split by kind of check, one row per day and kind', () => {
  const daily = [
    { day: '2026-11-16', engine: 'anthropic', categoryChecks: 3, named: 2, searchCategoryChecks: 3, searchNamed: 2 },
    { day: '2026-11-16', engine: 'openai', categoryChecks: 3, named: 0, searchCategoryChecks: 3, searchNamed: 0 },
    { day: '2026-11-17', engine: 'anthropic', categoryChecks: 3, named: 1, searchCategoryChecks: 0, searchNamed: 0 },
    { day: '2026-11-18', engine: 'anthropic', categoryChecks: 2, named: 2, searchCategoryChecks: 1, searchNamed: 1 }, // both kinds on one day
    { day: '2026-11-15', engine: 'anthropic', categoryChecks: 1, named: 1 }, // a row from before web search days: built-in knowledge
  ];
  const window = { from: '2026-11-14', to: '2026-11-18' };
  const rows = chartKindRows(daily, window);
  assert.deepEqual(rows, [
    { day: '2026-11-14', kind: null, named: 0, notNamed: 0, checks: 0 },
    { day: '2026-11-15', kind: 'plain', named: 1, notNamed: 0, checks: 1 },
    { day: '2026-11-16', kind: 'search', named: 2, notNamed: 4, checks: 6 },
    { day: '2026-11-17', kind: 'plain', named: 1, notNamed: 2, checks: 3 },
    { day: '2026-11-18', kind: 'search', named: 1, notNamed: 0, checks: 1 },
    { day: '2026-11-18', kind: 'plain', named: 1, notNamed: 0, checks: 1 },
  ]);
  assert.deepEqual(chartKindTotals(rows), { search: { named: 3, checks: 7, days: 2 }, plain: { named: 3, checks: 5, days: 3 } });
  assert.deepEqual(chartKindRows(daily, window, ['openai']).filter(r => r.kind), [{ day: '2026-11-16', kind: 'search', named: 0, notNamed: 3, checks: 3 }]);
  assert.equal(kindOfCheck('search'), 'With live web search');
  assert.equal(kindOfCheck('plain'), 'From built-in knowledge');
  assert.equal(kindOfCheck(null), 'No checks');
});

test('views: the other names come as two labelled lists, live web search first, each with its own empty state', () => {
  const lists = namesLists({ search: [{ name: 'A', count: 2, tracked: false }], plain: [] });
  assert.deepEqual(lists.map(l => [l.mode, l.heading, l.items.length]), [['search', 'With live web search', 1], ['plain', 'From built-in knowledge', 0]]);
  assert.match(lists[1].empty, /^No other names were given in answers from built-in knowledge/);
  assert.match(lists[0].empty, /^No other names were given in answers with live web search/);
  // an older flat list is never shown as one kind
  assert.deepEqual(namesLists([{ name: 'A', count: 1 }]).map(l => l.items.length), [0, 0]);
  assert.match(namesNote({ from: '2026-11-01', to: '2026-11-17', clipped: false }, 1), /for each kind of answer apart\. The assistants chose these names; Legible does not\./);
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

test('views: a summary card keeps live web search and built-in knowledge in separate blocks; counts only', () => {
  const t = { categoryChecks: 30, named: 12, brandChecks: 5, recognised: 4, failed: 3, skipped: 1,
    searchCategoryChecks: 8, searchNamed: 5, searchBrandChecks: 2, searchRecognised: 2, cited: 3, searchFailed: 1, searchSkipped: 0 };
  const c = cardSummary(t);
  assert.deepEqual(c.blocks.map(b => [b.mode, b.label]), [['search', 'With live web search'], ['plain', 'From built-in knowledge']]);
  assert.deepEqual(c.blocks[0].rows, [
    { label: 'Questions about your field', value: 'Named in 5 of 8 checks' },
    { label: 'Questions about your brand', value: 'Recognised in 2 of 2 checks' },
  ]);
  assert.deepEqual(c.blocks[1].rows, [
    { label: 'Questions about your field', value: 'Named in 7 of 22 checks' },
    { label: 'Questions about your brand', value: 'Recognised in 2 of 3 checks' },
  ]);
  assert.equal(c.blocks[0].notCounted, 'Not counted: 1 failed check');
  assert.equal(c.blocks[1].notCounted, 'Not counted: 2 failed checks and 1 skipped check');
  assert.equal(c.cited, 'Your site cited as a source in 3 of 10 search answers');
  const empty = cardSummary({ categoryChecks: 0, named: 0, brandChecks: 1, recognised: 0, failed: 0, skipped: 0 });
  assert.equal(empty.blocks[0].rows[0].value, 'No checks in this period');
  assert.equal(empty.blocks[1].rows[1].value, 'Recognised in 0 of 1 check');
  assert.equal(empty.blocks[0].notCounted, '');
  assert.ok(!/%|percent/i.test(JSON.stringify([c, empty])));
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

test('views: section is a fourth address key; a bad section is dropped; only a non-default section is written', () => {
  assert.deepEqual(SECTIONS, ['overview', 'results', 'sources', 'competitors', 'questions', 'reports', 'account', 'help']);
  assert.equal(DEFAULT_SECTION, 'overview');
  assert.equal(stateFromParams(new URLSearchParams('section=sources')).section, 'sources');
  for (const bad of ['', 'Sources', 'owner', 'overview ', '../x', 'toString', '__proto__']) {
    assert.equal(stateFromParams(new URLSearchParams(`section=${encodeURIComponent(bad)}`)).section, 'overview', bad);
  }
  assert.equal(stateQuery({ brand: null, range: DEFAULT_RANGE, view: DEFAULT_VIEW, section: 'overview' }), '');
  assert.equal(stateQuery({ brand: '7', range: '7d', view: 'plain', section: 'results' }), 'brand=7&range=7d&view=plain&section=results');
  assert.equal(stateQuery({ brand: null, range: DEFAULT_RANGE, view: DEFAULT_VIEW, section: 'nope' }), '');
  assert.equal(stateUrl('/dashboard', stateQuery({ brand: null, range: DEFAULT_RANGE, view: DEFAULT_VIEW, section: 'help' })), '/dashboard?section=help');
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

test('views: the overview figures sum the assistants per kind of answer, never the two kinds together; counts only', () => {
  const totals = [
    { engine: 'anthropic', categoryChecks: 30, named: 12, brandChecks: 6, recognised: 5, failed: 1, skipped: 0,
      searchCategoryChecks: 8, searchNamed: 5, searchBrandChecks: 2, searchRecognised: 2, cited: 3, searchFailed: 1, searchSkipped: 0 },
    { engine: 'openai', categoryChecks: 20, named: 4, brandChecks: 4, recognised: 1, failed: 0, skipped: 2,
      searchCategoryChecks: 6, searchNamed: 1, searchBrandChecks: 1, searchRecognised: 0, cited: 1, searchFailed: 0, searchSkipped: 0 },
  ];
  const k = kpiCards(totals);
  assert.deepEqual(k.map(c => c.id), ['named-search', 'named-plain', 'recognised-search', 'recognised-plain', 'cited']);
  const by = Object.fromEntries(k.map(c => [c.id, c]));
  assert.equal(by['named-search'].value, '6');
  assert.equal(by['named-search'].of, 'of 14 checks');
  assert.equal(by['named-search'].mode, 'With live web search');
  assert.equal(by['named-plain'].value, '10');
  assert.equal(by['named-plain'].of, 'of 36 checks');
  assert.equal(by['named-plain'].mode, 'From built-in knowledge');
  assert.equal(by['recognised-search'].value, '2');
  assert.equal(by['recognised-search'].of, 'of 3 checks');
  assert.equal(by['recognised-plain'].value, '4');
  assert.equal(by['recognised-plain'].of, 'of 7 checks');
  assert.equal(by.cited.value, '4');
  assert.equal(by.cited.of, 'of 17 search answers');
  assert.equal(by['named-search'].notCounted, 'Not counted: 1 failed check');
  assert.equal(by['named-plain'].notCounted, 'Not counted: 2 skipped checks');
  const text = JSON.stringify(k);
  assert.doesNotMatch(text, /of 50 checks|"16"/, 'the two kinds are never added together');
  assert.doesNotMatch(text, /%|percent|rate|score/i);
  // Every day a search day (Phase 12A): the built-in cards hold earlier checks, not "the other days".
  assert.equal(by['named-plain'].note, 'Questions about your field, on the other days.');
  assert.equal(kpiCards(totals, [0, 1, 3, 5]).find(c => c.id === 'named-plain').note, 'Questions about your field, on the other days.');
  const daily = Object.fromEntries(kpiCards(totals, [0, 1, 2, 3, 4, 5, 6]).map(c => [c.id, c]));
  assert.equal(daily['named-plain'].note, 'Questions about your field, from earlier checks without web search.');
  assert.equal(daily['recognised-plain'].note, 'Questions about your brand, from earlier checks without web search.');
  assert.equal(daily['named-plain'].value, '10', 'the counts are unchanged');
  const none = kpiCards([]);
  assert.equal(none[0].value, '0');
  assert.equal(none[0].of, 'no checks in this period');
  assert.equal(none[4].of, 'no search answers in this period');
  assert.deepEqual(citedFigure(totals[0]), { value: '3', of: 'of 10 search answers' });
  assert.deepEqual(citedFigure(undefined), { value: '0', of: 'no search answers in this period' });
  assert.deepEqual(citedCell({ search: { checked: 4, cited: 2 } }), { text: 'Cited on 2 of 4 days', tone: 'positive' });
  assert.deepEqual(citedCell({ search: { checked: 1, cited: 0 } }), { text: 'Cited on 0 of 1 day', tone: 'negative' });
  assert.deepEqual(citedCell({ search: { checked: 0 } }), { text: 'No web search answer', tone: 'none' });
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
