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
import { chartPoints, chartSummary, chartGeometry, daysBetween, joinList, VIEW } from '../../js/app/chart.js';
import {
  stateFromParams, stateQuery, rangeDates, todayUtc, formatDay, formatTime, planLabel, engineLabel, inPlanOrder,
  countLines, cellText, answerResult, kindLabel, usageLines, namesNote, mentionCount, gridWindowNote, lastCheckLine,
  brandOptionText, RANGES, DEFAULT_RANGE, stateUrl, truncate, OPTION_MAX, isOverview, overviewOutcome, requestGate,
  returnFocusOnClose, monthLabel, descriptionReview, notesNote, reportTitle, reportList, reportText,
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

test('views: the address state holds only a well-formed brand id and a known range', () => {
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=12&range=90d')), { brand: '12', range: '90d' });
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=x1&range=5y&t=abc')), { brand: null, range: DEFAULT_RANGE });
  assert.deepEqual(stateFromParams(new URLSearchParams('brand=0')), { brand: null, range: DEFAULT_RANGE });
  assert.equal(stateQuery({ brand: null, range: DEFAULT_RANGE }), '');
  assert.equal(stateQuery({ brand: '7', range: '12m' }), 'brand=7&range=12m');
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
