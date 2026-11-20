// The dashboard front end's pure helpers (js/app/chart.js, js/app/views.js), run under Node with no DOM.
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
import { chartPoints, chartSummary, chartGeometry, daysBetween, joinList, VIEW, searchDayList, searchMarker } from '../../js/app/chart.js';
import {
  stateFromParams, stateQuery, rangeDates, todayUtc, formatDay, formatTime, planLabel, engineLabel, inPlanOrder,
  countLines, cellText, answerResult, kindLabel, usageLines, namesNote, mentionCount, gridWindowNote, lastCheckLine,
  brandOptionText, RANGES, DEFAULT_RANGE, stateUrl, truncate, OPTION_MAX, isOverview, overviewOutcome, requestGate,
  returnFocusOnClose, monthLabel, descriptionReview, notesNote, reportTitle, reportList, reportText,
  VIEWS, DEFAULT_VIEW, modeCounts, cardLines, notCountedLine, searchDaysText, searchDaysLine, viewCell, viewNote, answerMode,
  isOwnDomain, sourceItems,
} from '../../js/app/views.js';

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

test('chart: summary is counts only, names the engines and the dates', () => {
  const points = [{ day: '2026-11-15', named: 4, notNamed: 4, checks: 8 }, { day: '2026-11-16', named: 1, notNamed: 1, checks: 2 }];
  const s = chartSummary(points, ['Claude', 'ChatGPT (via API)', 'Gemini']);
  assert.match(s, /15 Nov 2026 to 16 Nov 2026, Claude, ChatGPT \(via API\) and Gemini: named in 5 of 10 category checks\./);
  assert.doesNotMatch(s, /\d\s?(%|percent)/);
  assert.match(chartSummary([{ day: '2026-11-15', named: 0, notNamed: 0, checks: 0 }], ['Claude']), /no category checks in this period/);
  assert.equal(joinList(['A']), 'A');
  assert.equal(joinList(['A', 'B']), 'A and B');
});

test('chart: geometry stacks named under not named inside the plot and scales to the largest day', () => {
  const points = [{ day: 'a', named: 2, notNamed: 2, checks: 4 }, { day: 'b', named: 0, notNamed: 0, checks: 0 }];
  const g = chartGeometry(points);
  assert.equal(g.max, 4);
  const plotH = VIEW.height - VIEW.top - VIEW.bottom;
  const [first, second] = g.bars;
  assert.equal(first.named.height + first.notNamed.height, plotH);
  assert.equal(first.named.y + first.named.height, g.baseline);
  assert.equal(first.notNamed.y + first.notNamed.height, first.named.y);
  assert.equal(second.named.height, 0);
  assert.ok(second.named.x > first.named.x);
  for (const bar of g.bars) assert.ok(bar.named.x + bar.named.width <= VIEW.width - VIEW.right + 0.01);
  assert.equal(chartGeometry([{ day: 'a', named: 0, notNamed: 0, checks: 0 }]).max, 1); // never divides by zero
});

test('views: the address state holds only a well-formed brand id, a known range and a known view', () => {
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=12&range=90d')), { brand: '12', range: '90d', view: 'search' });
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=x1&range=5y&t=abc&view=raw')), { brand: null, range: DEFAULT_RANGE, view: DEFAULT_VIEW });
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=0')), { brand: null, range: DEFAULT_RANGE, view: DEFAULT_VIEW });
  assert.deepEqual(stateFromParams(new URLSearchParams('view=plain')), { brand: null, range: DEFAULT_RANGE, view: 'plain' });
  assert.equal(stateQuery({ brand: null, range: DEFAULT_RANGE, view: DEFAULT_VIEW }), '');
  assert.equal(stateQuery({ brand: '7', range: '12m', view: 'search' }), 'brand=7&range=12m');
  assert.equal(stateQuery({ brand: '7', range: '12m', view: 'all' }), 'brand=7&range=12m&view=all');
  assert.equal(stateQuery({ brand: '7;x', range: 'bad', view: 'x' }), '');
  assert.deepEqual(RANGES, ['7d', '30d', '90d', '12m']);
  assert.deepEqual(VIEWS, ['search', 'plain', 'all']);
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
  assert.deepEqual(usageLines({ promptsUsed: 40, promptsAllowed: 125, brandsUsed: 2, brandsAllowed: 3 }),
    ['Prompts used: 40 of 125 across all brands.', 'Brands: 2 of 3.']);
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

const OVERVIEW = {
  account: { email: 'a@b.test', tier: 'starter', status: 'active' }, setup: true, readOnly: false, costCapped: false, lastCheckAt: null,
  window: { from: '2026-11-01', to: '2026-11-17' }, namesWindow: { from: '2026-11-01', to: '2026-11-17', clipped: false }, brand: 1,
  engines: ENGINES, limits: { promptsUsed: 1, promptsAllowed: 50, brandsUsed: 1, brandsAllowed: 1 },
  brands: [{ id: 1, name: 'B', domain: 'b.test', prompts: [], competitors: [] }], daily: [], totals: [], otherNames: [],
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
  // the summary says how many days are marked, as a count
  const points = chartPoints(daily, window);
  assert.match(chartSummary(points, ['Claude'], 2), /2 days with live web search checks are marked with a triangle under the bar\./);
  assert.match(chartSummary(points, ['Claude'], 1), /1 day with live web search checks is marked/);
  assert.doesNotMatch(chartSummary(points, ['Claude']), /triangle/);
});

const TOTAL = { categoryChecks: 30, named: 12, brandChecks: 6, recognised: 5, failed: 1, skipped: 0,
  searchCategoryChecks: 8, searchNamed: 5, searchBrandChecks: 2, searchRecognised: 2, cited: 3 };

test('views: engine cards split live web search from built-in knowledge, with the cited count; counts only', () => {
  assert.deepEqual(modeCounts(TOTAL), {
    search: { categoryChecks: 8, named: 5, brandChecks: 2, recognised: 2 },
    plain: { categoryChecks: 22, named: 7, brandChecks: 4, recognised: 3 },
    cited: 3, searchAnswers: 10,
  });
  assert.deepEqual(cardLines(TOTAL), {
    groups: [
      { heading: 'Questions about your field', lines: ['With live web search: named in 5 of 8 checks', 'From built-in knowledge: named in 7 of 22 checks'] },
      { heading: 'Questions about your brand', lines: ['With live web search: recognised in 2 of 2 checks', 'From built-in knowledge: recognised in 3 of 4 checks'] },
    ],
    cited: 'Your site cited as a source in 3 of 10 search answers',
    notCounted: 'Not counted: 1 failed check',
  });
  // a totals row from before web search days (no search fields): all built-in knowledge
  const old = cardLines({ categoryChecks: 3, named: 1, brandChecks: 1, recognised: 1, failed: 0, skipped: 0 });
  assert.deepEqual(old.groups[0].lines, ['With live web search: no checks in this period', 'From built-in knowledge: named in 1 of 3 checks']);
  assert.equal(old.groups[1].lines[1], 'From built-in knowledge: recognised in 1 of 1 check');
  assert.equal(old.cited, 'Your site cited as a source: no search answers in this period');
  assert.equal(old.notCounted, '');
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
});

test('views: the table’s view picks each mode’s share of a cell, and the day it opens', () => {
  const row = {
    checked: 30, positive: 12, failed: 1, skipped: 0, latest: { day: '2026-11-17', positive: false },
    search: { checked: 8, positive: 6, cited: 2, latest: { day: '2026-11-16', positive: true } },
    plain: { checked: 22, positive: 6, latest: { day: '2026-11-17', positive: false } },
  };
  assert.deepEqual(viewCell(row, 'category', 'search'),
    { result: 'Named', days: '6 of 8 days named', tone: 'positive', open: true, day: '2026-11-16', cited: 'your site cited on 2 days' });
  assert.deepEqual(viewCell(row, 'category', 'plain'),
    { result: 'Not named', days: '6 of 22 days named', tone: 'negative', open: true, day: '2026-11-17', cited: '' });
  assert.deepEqual(viewCell(row, 'category', 'all'),
    { result: 'Not named', days: '12 of 30 days named', tone: 'negative', open: true, day: '2026-11-17', cited: '' });
  assert.equal(viewCell({ ...row, search: { ...row.search, cited: 1 } }, 'brand', 'search').cited, 'your site cited on 1 day');
  assert.equal(viewCell(row, 'brand', 'search').result, 'Recognised');
  // answers of the other mode only: said so, nothing to open
  const plainOnly = { ...row, search: { checked: 0, positive: 0, cited: 0, latest: null } };
  assert.deepEqual(viewCell(plainOnly, 'category', 'search'),
    { result: 'No web search answer', days: 'in this period', tone: 'none', open: false, day: null, cited: '' });
  assert.equal(viewCell({ ...row, plain: { checked: 0, positive: 0, latest: null } }, 'category', 'plain').result, 'No built-in answer');
  // no answer at all: as before (failed, paused, No data), whatever the view
  const failed = { checked: 0, positive: 0, failed: 3, skipped: 0, latest: null, search: { checked: 0, positive: 0, cited: 0, latest: null }, plain: { checked: 0, positive: 0, latest: null } };
  assert.equal(viewCell(failed, 'category', 'search').result, 'Check failed');
  assert.equal(viewCell(undefined, 'category', 'plain').result, 'No data');
  assert.equal(viewCell(undefined, 'category', 'all').result, 'No data');
  // a grid row from an older API answer without the mode shares
  assert.equal(viewCell({ checked: 2, positive: 1, failed: 0, skipped: 0, latest: { day: 'd', positive: true } }, 'category', 'search').result, 'No web search answer');
  assert.match(viewNote('search'), /^With live web search: /);
  assert.match(viewNote('plain'), /^From built-in knowledge: /);
  assert.match(viewNote('all'), /^All checks/);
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
