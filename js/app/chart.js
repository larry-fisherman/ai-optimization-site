// The dashboard's history chart: one hand-written SVG, no library (plan D9). Per day, a stacked bar of the
// category checks where the brand was named (bottom) and not named (top). Built with createElementNS and
// textContent, sized by viewBox, coloured by class (css/dashboard.css .chart__*): no style attributes, no
// HTML strings, no animation. The same numbers go in a table beside it (views.js), so the chart itself is one
// image with a summary label. Every check is a web search check (Phase 12A-2): the daily rows hold web search
// counts only, so there is one kind of bar and no day marker. A plan checked on some weekdays only (Phase 12A-3,
// Starter: the overview's checkDays) leaves its other days off the x-axis, so they never look like missed checks;
// the table lists them as "Not a check day". A day with stored results always shows, whatever its weekday.
// Phase 12C: the bars count answers (a check asks each question several times, RUNS_PER_CHECK), from the daily rows'
// categoryAnswers and namedAnswers; a row without them (an older Worker) counts its checks. Each bar is drawn as the
// day's rate: its named share of the full plot height, with the y-axis labelled 0%, 50% and 100% (percentages are
// rendered here, never written into a page). The first day with several answers per question (the overview's
// multiRunFrom) gets a labelled marker, and the table a row for it (views.js).
//
// The data preparation (chartPoints, chartSummary, chartGeometry) is pure and exported for the Node tests in
// worker/test/app-chart-views.test.mjs; historyChart needs a browser DOM.

const SVG_NS = 'http://www.w3.org/2000/svg';
// Room around the plot for the axis labels. The labels' font size is in viewBox units and is set per screen
// width in css/dashboard.css (.chart__label), so they stay readable when the chart is scaled down on a phone.
// `top` leaves room above the plot for the multi-answer marker's label (Phase 12C).
export const VIEW = Object.freeze({ width: 720, height: 260, left: 64, right: 8, top: 40, bottom: 44 });
const DAY_MS = 86400000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// '2026-11-17' -> '17 Nov 2026'. Fixed English, so it reads the same in every browser. Used by the chart, its
// label and (re-exported) every date views.js shows, so the chart and the table agree.
export function formatDay(day) {
  if (typeof day !== 'string' || !DAY.test(day)) return '';
  const [y, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[m - 1] || ''} ${y}`;
}

// Every day from `from` to `to` (YYYY-MM-DD, UTC), inclusive.
export function daysBetween(from, to) {
  const out = [];
  const start = Date.parse(from + 'T00:00:00Z');
  const end = Date.parse(to + 'T00:00:00Z');
  if (!Number.isFinite(start) || !Number.isFinite(end)) return out;
  for (let t = start; t <= end && out.length < 800; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

// The overview's checkDays as a clean list of UTC weekdays (0 Sunday to 6 Saturday), or null for every day (also
// for anything that is not a non-empty list of such numbers).
export function cleanCheckDays(checkDays) {
  if (!Array.isArray(checkDays) || !checkDays.length) return null;
  if (!checkDays.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) return null;
  const days = [...new Set(checkDays)].sort((a, b) => a - b);
  return days.length === 7 ? null : days;
}
const weekdayOf = day => new Date(day + 'T00:00:00Z').getUTCDay();

// Weekday names for the wording: "Mondays, Wednesdays and Fridays" (plural) and "Monday, Wednesday or Friday".
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const checkDaysWords = days => joinList(days.map(d => `${WEEKDAYS[d]}s`));
export const checkDayOr = days => (days.length < 2 ? WEEKDAYS[days[0]] || ''
  : `${days.slice(0, -1).map(d => WEEKDAYS[d]).join(', ')} or ${WEEKDAYS[days[days.length - 1]]}`);

// The days the chart and its table cover, each { day, off }: every day of the window, with `off` true for a day
// that is not one of `checkDays` and has no row in `daily` for the chosen engines (Phase 12A-3).
function windowDays(daily, window, engineIds, checkDays) {
  const days = cleanCheckDays(checkDays);
  const keep = engineIds.length ? new Set(engineIds) : null;
  const had = new Set((daily || []).filter(r => !keep || keep.has(r.engine)).map(r => r.day));
  return daysBetween(window.from, window.to).map(day => ({ day, off: !!days && !days.includes(weekdayOf(day)) && !had.has(day) }));
}

// One point per day of the window: { day, named, notNamed, checks } summed over the chosen engines (all the
// rows' engines when `engineIds` is empty). Days with no rows are zeros, so the bars keep their dates. With
// `checkDays` (Phase 12A-3), a day that is not a check day and has no rows is left out. Phase 12C: on rows with
// answer counts (categoryAnswers, namedAnswers) the point counts answers, so `checks` is the day's answers to
// questions about the field; on rows without them, one per check as before.
export function chartPoints(daily, window, engineIds = [], checkDays = null) {
  const keep = engineIds.length ? new Set(engineIds) : null;
  const byDay = new Map(windowDays(daily, window, engineIds, checkDays).filter(d => !d.off)
    .map(({ day }) => [day, { day, named: 0, notNamed: 0, checks: 0 }]));
  for (const row of daily || []) {
    if (keep && !keep.has(row.engine)) continue;
    const point = byDay.get(row.day);
    if (!point) continue;
    const answers = typeof row.categoryAnswers === 'number';
    const checks = Number(answers ? row.categoryAnswers : row.categoryChecks) || 0;
    const named = Math.min(Number(answers ? row.namedAnswers : row.named) || 0, checks);
    point.checks += checks;
    point.named += named;
    point.notNamed += checks - named;
  }
  return [...byDay.values()];
}

// The chart's numbers, one row per day of the window: { day, kind: 'search' | 'off' | null, named, notNamed, checks },
// kind null (and zeros) for a day with no category check, which the table shows as "No checks", and kind 'off' for a
// day that is not a check day of the plan (Phase 12A-3), which the table shows as "Not a check day". The rows are web
// search counts (the overview's daily rows, Phase 12A-2), so a day from before the switch that had only checks
// without web search reads as a day with no checks.
export function chartKindRows(daily, window, engineIds = [], checkDays = null) {
  const points = new Map(chartPoints(daily, window, engineIds, checkDays).map(p => [p.day, p]));
  return windowDays(daily, window, engineIds, checkDays).map(({ day, off }) => {
    if (off) return { day, kind: 'off', named: 0, notNamed: 0, checks: 0 };
    const p = points.get(day);
    return p.checks > 0
      ? { day, kind: 'search', named: p.named, notNamed: p.notNamed, checks: p.checks }
      : { day, kind: null, named: 0, notNamed: 0, checks: 0 };
  });
}

// The totals of chartKindRows: { search: { named, checks, days } }.
export function chartKindTotals(rows) {
  const t = { search: { named: 0, checks: 0, days: 0 } };
  for (const r of rows || []) {
    if (r.kind !== 'search') continue;
    t.search.named += r.named;
    t.search.checks += r.checks;
    t.search.days += 1;
  }
  return t;
}

// The chart's accessible name: what it shows, for which engines and dates, and the totals (chartKindTotals), as
// counts. With `checkDays` (Phase 12A-3), it says which days the chart shows (wording item 12A3-03). The dates are
// the selected `window` when given (so they match the period line even when the first or last day is not drawn),
// else the first and last point. Phase 12C: with `opts.answers` (the points count answers) it describes the rate
// chart (wording item 12C-05), adds the period's rate and, with `opts.marker` (multiRunLabel's text), the marker.
export function chartSummary(points, engineLabels, kinds = chartKindTotals([]), checkDays = null, window = null, opts = {}) {
  const who = engineLabels.length ? joinList(engineLabels) : 'no AI assistants';
  const span = window && formatDay(window.from) && formatDay(window.to) ? `${formatDay(window.from)} to ${formatDay(window.to)}`
    : points.length ? `${formatDay(points[0].day)} to ${formatDay(points[points.length - 1].day)}` : 'no dates';
  const days = n => (n === 1 ? '1 day' : `${n} days`);
  const s = kinds.search;
  const only = cleanCheckDays(checkDays);
  const shown = only ? ` Only check days are shown: ${checkDaysWords(only)}.` : '';
  if (opts.answers) {
    const totals = s.checks ? `Named in ${s.named} of ${s.checks} answers on ${days(s.days)} (${ratePercent(s.named, s.checks)}%).` : 'No answers in this period.';
    const marker = opts.marker ? ` A line marks the change: ${opts.marker}.` : '';
    return `Bar chart of the share of answers to questions about your field that named you, per day, ${span}, ${who}. ${totals}${shown}${marker} The same numbers are in the table below the chart.`;
  }
  const totals = s.checks ? `Named in ${s.named} of ${s.checks} checks on ${days(s.days)}.` : 'No checks in this period.';
  return `Bar chart of checks of questions about your field per day, named and not named, ${span}, ${who}. ${totals}${shown} The same numbers are in the table below the chart.`;
}

// A rate as a whole percent (46 for 41 of 90), or null when there is nothing to divide by. Rendered by script only.
export function ratePercent(n, d) {
  const num = Number(n) || 0;
  const den = Number(d) || 0;
  return den > 0 ? Math.round((100 * num) / den) : null;
}

// The bars as rates (Phase 12C): each day with answers becomes its named and not-named shares of one, so
// chartGeometry draws every such bar at the full plot height with the named share at the bottom; days without
// answers stay empty.
export function ratePoints(points) {
  return points.map(p => (p.checks > 0
    ? { day: p.day, named: p.named / p.checks, notNamed: p.notNamed / p.checks, checks: 1 }
    : { day: p.day, named: 0, notNamed: 0, checks: 0 }));
}

// How many answers per question the daily rows show on `day` (the overview's multiRunFrom): the day's answers over
// its checks, summed over the engines, rounded; null when the day has no checks.
export function answersPerQuestion(daily, day) {
  let answers = 0;
  let checks = 0;
  for (const r of daily || []) {
    if (r.day !== day) continue;
    answers += Number(r.answers) || 0;
    checks += (Number(r.categoryChecks) || 0) + (Number(r.brandChecks) || 0);
  }
  return checks > 0 ? Math.round(answers / checks) : null;
}

// The marker's label (wording items 12C-06 and 12C-07): "3 answers per question from 24 Nov 2026", or, when the day's
// answers per check round to fewer than 2 (many failed answers that day), "More than one answer per question from …".
// `short` is the label drawn in the chart itself, kept short so it fits at a phone's label size.
export function multiRunLabel(n, day) {
  const when = formatDay(day);
  if (!when) return null;
  const many = Number.isInteger(n) && n >= 2;
  return {
    text: many ? `${n} answers per question from ${when}` : `More than one answer per question from ${when}`,
    short: many ? `${n} answers from ${when.replace(/ \d{4}$/, '')}` : `More answers from ${when.replace(/ \d{4}$/, '')}`,
  };
}

// The marker's place: the x of the left edge of `day`'s bar (the line is drawn there), or null when the day is not
// one of the points.
export function markerX(points, day, view = VIEW) {
  const i = points.findIndex(p => p.day === day);
  if (i < 0) return null;
  const plotW = view.width - view.left - view.right;
  return round(view.left + i * (plotW / points.length));
}

// "A", "A and B", "A, B and C".
export function joinList(items) {
  if (items.length < 2) return items.join('');
  return items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1];
}

// The gap between a day's named and not-named segments, in viewBox units (Phase 11B, WCAG 1.4.11): the card's
// surface shows through it, so each segment is bounded by the surface, against which each meets 3:1, rather than
// by the other segment. 5 units is about 2 CSS pixels at the narrowest chart (about 310 px wide for 720 units at
// 375), so at least one whole pixel row of surface shows however the edges are anti-aliased (measured by
// tools/browser/app-contrast.mjs). The bars are scaled over the plot height less this gap, so the tallest day still fits.
export const SEGMENT_GAP = 5;

// Bar positions in viewBox units. The y scale's top is the largest day's total (at least 1). A bar with both
// segments has SEGMENT_GAP between them; the named segment always sits on the baseline.
export function chartGeometry(points, view = VIEW, segmentGap = SEGMENT_GAP) {
  const plotW = view.width - view.left - view.right;
  const plotH = view.height - view.top - view.bottom;
  const max = Math.max(1, ...points.map(p => p.checks));
  const slot = points.length ? plotW / points.length : plotW;
  const gap = slot > 4 ? Math.min(2, slot * 0.2) : 0;
  const baseline = view.top + plotH;
  const scale = v => (v / max) * (plotH - segmentGap);
  const bars = points.map((p, i) => {
    const x = round(view.left + i * slot + gap / 2);
    const width = round(Math.max(slot - gap, 0.5));
    const namedH = round(scale(p.named));
    const notH = round(scale(p.notNamed));
    const split = namedH > 0 && notH > 0 ? segmentGap : 0;
    return {
      day: p.day,
      named: { x, y: round(baseline - namedH), width, height: namedH },
      notNamed: { x, y: round(baseline - namedH - split - notH), width, height: notH },
    };
  });
  return { max, baseline, plotW, plotH, bars };
}

const round = v => Math.round(v * 100) / 100;

function el(name) {
  return document.createElementNS(SVG_NS, name);
}

function rect(box, cls) {
  const r = el('rect');
  r.setAttribute('class', cls);
  r.setAttribute('x', String(box.x));
  r.setAttribute('y', String(box.y));
  r.setAttribute('width', String(box.width));
  r.setAttribute('height', String(box.height));
  return r;
}

function line(x1, y1, x2, y2, cls) {
  const l = el('line');
  l.setAttribute('class', cls);
  l.setAttribute('x1', String(x1));
  l.setAttribute('y1', String(y1));
  l.setAttribute('x2', String(x2));
  l.setAttribute('y2', String(y2));
  return l;
}

function label(text, x, y, anchor, baseline) {
  const t = el('text');
  t.setAttribute('class', 'chart__label');
  t.setAttribute('x', String(x));
  t.setAttribute('y', String(y));
  t.setAttribute('text-anchor', anchor);
  t.setAttribute('dominant-baseline', baseline);
  t.textContent = text;
  return t;
}

// The <svg>. `days` are chartPoints() output; `engines` the labels of the engines included; `kinds` the totals
// (chartKindTotals()); `checkDays` the overview's (Phase 12A-3) and `window` the selected dates, for the label.
// Phase 12C: every bar is the day's rate (ratePoints) on a 0% to 100% axis; `opts.answers` says the points count
// answers (for the label) and `opts.marker` ({ day, text, short }) draws the multi-answer marker at that day.
export function historyChart(days, engines, kinds = chartKindTotals([]), checkDays = null, window = null, opts = {}) {
  const g = chartGeometry(ratePoints(days));
  const marker = opts.marker && markerX(days, opts.marker.day) !== null ? opts.marker : null;
  const svg = el('svg');
  svg.setAttribute('class', 'chart');
  svg.setAttribute('viewBox', `0 0 ${VIEW.width} ${VIEW.height}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', chartSummary(days, engines, kinds, checkDays, window, { answers: opts.answers, marker: marker ? marker.text : null }));
  svg.setAttribute('focusable', 'false');
  const art = el('g');
  art.setAttribute('aria-hidden', 'true');
  // Grid lines at 100% and 50% (decorative), and the axis at 0%, with their labels. The values sit where the scale
  // puts them (the plot height less the segment gap).
  const top = round(g.baseline - (g.plotH - SEGMENT_GAP));
  const mid = round(g.baseline - (g.plotH - SEGMENT_GAP) / 2);
  art.append(line(VIEW.left, top, VIEW.width - VIEW.right, top, 'chart__grid'));
  art.append(line(VIEW.left, mid, VIEW.width - VIEW.right, mid, 'chart__grid'));
  art.append(line(VIEW.left, g.baseline, VIEW.width - VIEW.right, g.baseline, 'chart__axis'));
  art.append(label('100%', VIEW.left - 8, top, 'end', 'middle'));
  art.append(label('50%', VIEW.left - 8, mid, 'end', 'middle'));
  art.append(label('0%', VIEW.left - 8, g.baseline, 'end', 'middle'));
  for (const bar of g.bars) {
    if (bar.named.height > 0) art.append(rect(bar.named, 'chart__named'));
    if (bar.notNamed.height > 0) art.append(rect(bar.notNamed, 'chart__not-named'));
  }
  if (marker) {
    // A line at the left edge of the day's bar, through the plot and the room above it, with the short label at
    // its top: to the right of the line, or to its left when the line is in the right half.
    const x = markerX(days, marker.day);
    art.append(line(x, VIEW.top - 22, x, g.baseline, 'chart__marker'));
    const right = x <= VIEW.left + (VIEW.width - VIEW.left - VIEW.right) / 2;
    art.append(label(marker.short, right ? x + 6 : x - 6, VIEW.top - 14, right ? 'start' : 'end', 'middle'));
  }
  if (days.length) {
    // Only the first and last dates, so they never collide, even at the phone font size.
    art.append(label(formatDay(days[0].day), VIEW.left, VIEW.height - 4, 'start', 'auto'));
    if (days.length > 1) art.append(label(formatDay(days[days.length - 1].day), VIEW.width - VIEW.right, VIEW.height - 4, 'end', 'auto'));
  }
  svg.append(art);
  return svg;
}
