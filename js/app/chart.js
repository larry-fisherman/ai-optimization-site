// The dashboard's history chart: one hand-written SVG, no library (plan D9). Per day, a stacked bar of the
// category checks where the brand was named (bottom) and not named (top). Built with createElementNS and
// textContent, sized by viewBox, coloured by class (css/dashboard.css .chart__*): no style attributes, no
// HTML strings, no animation. The same numbers go in a table beside it (views.js), so the chart itself is one
// image with a summary label. Days with live web search checks (Phase 7b) are marked by a small triangle under
// their bar: a shape, not a colour, with its own entry in the key (dashboard.html) and a column in the table.
//
// The data preparation (chartPoints, chartSummary, chartGeometry) is pure and exported for the Node tests in
// worker/test/app-chart-views.test.mjs; historyChart needs a browser DOM.

const SVG_NS = 'http://www.w3.org/2000/svg';
// Room around the plot for the axis labels. The labels' font size is in viewBox units and is set per screen
// width in css/dashboard.css (.chart__label), so they stay readable when the chart is scaled down on a phone.
export const VIEW = Object.freeze({ width: 720, height: 260, left: 64, right: 8, top: 16, bottom: 44 });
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

// One point per day of the window: { day, named, notNamed, checks } summed over the chosen engines (all the
// rows' engines when `engineIds` is empty). Days with no rows are zeros, so the bars keep their dates.
export function chartPoints(daily, window, engineIds = []) {
  const keep = engineIds.length ? new Set(engineIds) : null;
  const byDay = new Map(daysBetween(window.from, window.to).map(day => [day, { day, named: 0, notNamed: 0, checks: 0 }]));
  for (const row of daily || []) {
    if (keep && !keep.has(row.engine)) continue;
    const point = byDay.get(row.day);
    if (!point) continue;
    const checks = Number(row.categoryChecks) || 0;
    const named = Math.min(Number(row.named) || 0, checks);
    point.checks += checks;
    point.named += named;
    point.notNamed += checks - named;
  }
  return [...byDay.values()];
}

// The days of the window with at least one answered live web search check (search_category_checks or
// search_brand_checks above 0) for the chosen engines (all the rows' engines when `engineIds` is empty), in order.
// Taken from the counts, not from SEARCH_DAYS, so a day is marked only when its bar holds search answers.
export function searchDayList(daily, window, engineIds = []) {
  const keep = engineIds.length ? new Set(engineIds) : null;
  const inWindow = new Set(daysBetween(window.from, window.to));
  const found = new Set();
  for (const row of daily || []) {
    if (keep && !keep.has(row.engine)) continue;
    if (!inWindow.has(row.day)) continue;
    if ((Number(row.searchCategoryChecks) || 0) + (Number(row.searchBrandChecks) || 0) > 0) found.add(row.day);
  }
  return [...inWindow].filter(day => found.has(day));
}

// The triangle under a bar that marks a search day, as the three points of an SVG polygon, in viewBox units:
// centred on the bar, between the axis and the date labels, at least 3 units wide so it shows on a 12-month chart.
export function searchMarker(bar, baseline) {
  const width = Math.max(3, Math.min(10, bar.named.width));
  const mid = bar.named.x + bar.named.width / 2;
  const top = baseline + 4;
  const bottom = top + 8;
  return [[round(mid), top], [round(mid - width / 2), bottom], [round(mid + width / 2), bottom]];
}

// The chart's numbers split by kind of check, one row per day and kind that has category checks (live web search
// first), and one empty row for a day with none: { day, kind: 'search' | 'plain' | null, named, notNamed, checks }.
// The search share is a row's searchCategoryChecks and searchNamed; the built-in knowledge share is the rest. The
// two kinds are never added together (a day holds one kind, as the run date sets the mode, but a row is kept for
// each if both ever appear).
export function chartKindRows(daily, window, engineIds = []) {
  const keep = engineIds.length ? new Set(engineIds) : null;
  const zero = () => ({ named: 0, checks: 0 });
  const byDay = new Map(daysBetween(window.from, window.to).map(day => [day, { search: zero(), plain: zero() }]));
  for (const row of daily || []) {
    if (keep && !keep.has(row.engine)) continue;
    const d = byDay.get(row.day);
    if (!d) continue;
    const checks = Number(row.categoryChecks) || 0;
    const named = Math.min(Number(row.named) || 0, checks);
    const sChecks = Math.min(Number(row.searchCategoryChecks) || 0, checks);
    const sNamed = Math.min(Number(row.searchNamed) || 0, sChecks, named);
    d.search.checks += sChecks;
    d.search.named += sNamed;
    d.plain.checks += checks - sChecks;
    d.plain.named += named - sNamed;
  }
  const out = [];
  for (const [day, d] of byDay) {
    const kinds = ['search', 'plain'].filter(k => d[k].checks > 0);
    if (!kinds.length) out.push({ day, kind: null, named: 0, notNamed: 0, checks: 0 });
    for (const kind of kinds) out.push({ day, kind, named: d[kind].named, notNamed: d[kind].checks - d[kind].named, checks: d[kind].checks });
  }
  return out;
}

// The totals of chartKindRows for each kind: { search: { named, checks, days }, plain: { named, checks, days } }.
export function chartKindTotals(rows) {
  const t = { search: { named: 0, checks: 0, days: 0 }, plain: { named: 0, checks: 0, days: 0 } };
  for (const r of rows || []) {
    if (r.kind !== 'search' && r.kind !== 'plain') continue;
    t[r.kind].named += r.named;
    t[r.kind].checks += r.checks;
    t[r.kind].days += 1;
  }
  return t;
}

// The chart's accessible name: what it shows, for which engines and dates, and the totals for each kind of check
// apart (chartKindTotals), as counts, with how many days are marked as live web search days.
export function chartSummary(points, engineLabels, kinds = chartKindTotals([])) {
  const who = engineLabels.length ? joinList(engineLabels) : 'no engines';
  const span = points.length ? `${formatDay(points[0].day)} to ${formatDay(points[points.length - 1].day)}` : 'no dates';
  const days = n => (n === 1 ? '1 day' : `${n} days`);
  const s = kinds.search;
  const p = kinds.plain;
  const search = s.checks
    ? `With live web search: named in ${s.named} of ${s.checks} category checks on ${days(s.days)}, each marked with a triangle under its bar.`
    : 'With live web search: no category checks in this period.';
  const plain = p.checks
    ? `From built-in knowledge: named in ${p.named} of ${p.checks} category checks on ${days(p.days)}.`
    : 'From built-in knowledge: no category checks in this period.';
  return `Bar chart of category checks per day, named and not named, ${span}, ${who}. ${search} ${plain} The same numbers are in the table below the chart.`;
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

// The <svg>. `days` are chartPoints() output; `engines` the labels of the engines included; `searchDays` the
// days to mark as live web search days (searchDayList() output); `kinds` the totals by kind (chartKindTotals()).
// Each bar is one day, and a day's checks are all of one kind, so no bar adds the two kinds together.
export function historyChart(days, engines, searchDays = [], kinds = chartKindTotals([])) {
  const marked = new Set(searchDays);
  const g = chartGeometry(days);
  const svg = el('svg');
  svg.setAttribute('class', 'chart');
  svg.setAttribute('viewBox', `0 0 ${VIEW.width} ${VIEW.height}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', chartSummary(days, engines, kinds));
  svg.setAttribute('focusable', 'false');
  const art = el('g');
  art.setAttribute('aria-hidden', 'true');
  // Grid lines at the top value and half way (decorative), and the axis at zero, with their numbers. The values
  // sit where the scale puts them (the plot height less the segment gap).
  const top = round(g.baseline - (g.plotH - SEGMENT_GAP));
  art.append(line(VIEW.left, top, VIEW.width - VIEW.right, top, 'chart__grid'));
  if (g.max % 2 === 0) {
    const mid = round(g.baseline - (g.plotH - SEGMENT_GAP) / 2);
    art.append(line(VIEW.left, mid, VIEW.width - VIEW.right, mid, 'chart__grid'));
    art.append(label(String(g.max / 2), VIEW.left - 8, mid, 'end', 'middle'));
  }
  art.append(line(VIEW.left, g.baseline, VIEW.width - VIEW.right, g.baseline, 'chart__axis'));
  art.append(label(String(g.max), VIEW.left - 8, top, 'end', 'middle'));
  art.append(label('0', VIEW.left - 8, g.baseline, 'end', 'middle'));
  for (const bar of g.bars) {
    if (bar.named.height > 0) art.append(rect(bar.named, 'chart__named'));
    if (bar.notNamed.height > 0) art.append(rect(bar.notNamed, 'chart__not-named'));
    if (marked.has(bar.day)) {
      const mark = el('polygon');
      mark.setAttribute('class', 'chart__search');
      mark.setAttribute('points', searchMarker(bar, g.baseline).map(pt => pt.join(',')).join(' '));
      art.append(mark);
    }
  }
  if (days.length) {
    // Only the first and last dates, so they never collide, even at the phone font size.
    art.append(label(formatDay(days[0].day), VIEW.left, VIEW.height - 4, 'start', 'auto'));
    if (days.length > 1) art.append(label(formatDay(days[days.length - 1].day), VIEW.width - VIEW.right, VIEW.height - 4, 'end', 'auto'));
  }
  svg.append(art);
  return svg;
}
