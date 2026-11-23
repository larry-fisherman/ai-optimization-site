// Contrast of the dashboard as rendered (Phase 11B, D22), for every section and state at 375, 768 and 1440 px,
// served by app-fixtures.mjs. The band-contrast.mjs method, generalised to a light page: hide the text, take a
// screenshot, and measure against the pixels that are really there.
//  - text: every visible text run (each text node's line boxes, and the chart's SVG labels): its colour composited
//    over the pixel under it that gives the lowest contrast. 4.5:1, or 3:1 for large text (≥ 24px, or ≥ 18.66px
//    at weight 700 or more).
//  - boundaries (WCAG 1.4.11, and the project rule for cards and tables): for each element listed in BOUNDARY, its
//    border colour (or, with no visible border, its fill) against the pixels 2 to 3 px outside its border box, along
//    the middle half of each side, worst pixel. 3:1. The current nav item's bar, against the nav beside it.
//  - chart: each bar segment's fill against the clearest pixel in the 2 rows above it (the gap the surface shows
//    through, or the card above the bar), and the axis against the card. 3:1.
//  - focus: after a key press (keyboard modality), each control in the open view, the nav and the top row is focused
//    in turn; the outline colour against the pixels in its offset gap and the 1.5 px just outside it, at the 10th
//    percentile (so another control's 1px edge touching the band does not count as the surface; the worst single
//    pixel is printed beside it). 3:1.
// Prints the worst case for each check and every failure, and exits non-zero on any failure.
// Usage: NODE_MODULES=… node tools/browser/app-contrast.mjs [--quick] [--11a2] [--11c]   (--quick: 1440 and 375
// only, no focus; --11a2: the Phase 11A-2 self-serve screens of app-shots-11a2.mjs instead of the 11B set; --11c: the
// Phase 11C owner area of owner-shots.mjs)
import { launch, check, done } from './_lib.mjs';
import { openApp, openOwner, addToolStyle, SECTIONS, WIDTHS } from './app-fixtures.mjs';
import { SHOTS_11A2 } from './app-shots-11a2.mjs';
import { SHOTS_11C } from './owner-shots.mjs';

const quick = process.argv.includes('--quick');
const owner = process.argv.includes('--11c');
const selfServe = process.argv.includes('--11a2') || owner;
const HIDE_TEXT = `*, *::before, *::after { color: transparent !important; text-decoration-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }
  svg text { fill: transparent !important; } .chart__search-key { color: transparent !important; }`;
const BOUNDARY = ['.card', '.kpi', '.dash__card', '.table-scroll', '.dash__control select', '.segmented', '.segmented__button[aria-pressed="true"]',
  '.btn', '.account__button', '.account__menu', '.dash__banner', '.dash__alert', '.facts__item', '.dash__brand', '.dash__answer', '.dash__chip',
  '.sheet__close', '.tabbar', '.nav__help-button', '.dash__state--empty', '.dash__empty',
  // Phase 11A-2: fields, the alert summary, the step check, the save bar, the suggestions, the locked fields, the sent state
  '.field__input', '.form-alert', '.review__group', '.savebar', '.suggest', '.help-sent', '.field--locked .locked', '.own', '.tag--ai', '.meter--over',
  // Phase 11C: the owner area's fields, buttons, groups, help requests, report text and count badges
  '.audit-form__field input', '.owner__filter input', '.owner__field input', '.owner__field select', '.owner__field textarea', '.owner__back',
  '.owner__link-button', '.owner__add', '.owner__remove', '.owner__brand', '.owner__fieldset', '.owner__help', '.owner__pre', '.owner__problems',
  '.owner__limits', '.nav__count', '.tabbar__count'];
const FOCUSABLE = 'a[href], button:not([disabled]), select, summary, input, textarea, [tabindex="0"]';

const pages = [];
// (the shots that only scroll the page to show behaviour, `contrast: false`, are left out: what they show is measured
// in the full-page shots)
if (owner) pages.push(...SHOTS_11C.filter(s => s.contrast !== false).map(s => ({ owner: true, ...s })));
else if (selfServe) pages.push(...SHOTS_11A2.filter(s => s.contrast !== false).map(s => ({ section: 'overview', ...s })));
else for (const section of SECTIONS) pages.push({ state: 'growth', section });
if (!selfServe) {
  for (const state of ['loading', 'empty', 'setup', 'readonly', 'capped', 'error', 'owner', 'starter', 'pro']) pages.push({ state, section: 'overview' });
  pages.push({ state: 'readonly', section: 'results' }, { state: 'setup', section: 'account' }, { state: 'empty', section: 'reports' });
  pages.push({ state: 'growth', section: 'overview', act: 'menu' }, { state: 'growth', section: 'results', act: 'answers' },
    { state: 'growth', section: 'help', act: 'drawer', widths: [375] }, { state: 'growth', section: 'overview', act: 'tip', widths: [768] });
}

const worst = {};
const fails = [];
const note = (key, cr, need, at) => {
  if (!worst[key] || cr < worst[key].cr) worst[key] = { cr, need, at };
  if (cr < need) fails.push(`${key} ${cr.toFixed(2)} < ${need}: ${at}`);
};

// in-page helpers, installed once per page
const HELPERS = () => {
  const lin = v => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; };
  const lum = c => .2126 * lin(c[0]) + .7152 * lin(c[1]) + .0722 * lin(c[2]);
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
  const parse = s => { const m = String(s).match(/[\d.]+/g); if (!m) return null; const n = m.map(Number); return [n.slice(0, 3), n[3] ?? 1]; };
  const over = ([c, a], bg) => c.map((v, i) => v * a + bg[i] * (1 - a));
  const hex = c => '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
  window.__c = { lum, ratio, parse, over, hex };
  window.__decode = async (b64, ox = 0, oy = 0) => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
    window.__shot = { x, w: img.width, h: img.height, ox, oy };
  };
  // the pixel in a rect (page coordinates) giving the lowest contrast against `fg` (an [rgb, alpha] colour)
  window.__worstIn = (rects, fg, mode = 'min') => {
    const s = window.__shot; let best = null; let bc = mode === 'min' ? Infinity : -1;
    for (let [l, t, w, h] of rects) {
      l = Math.max(0, Math.round(l - s.ox)); t = Math.max(0, Math.round(t - s.oy)); w = Math.min(Math.round(w), s.w - l); h = Math.min(Math.round(h), s.h - t);
      if (w < 1 || h < 1) continue;
      const d = s.x.getImageData(l, t, w, h).data;
      for (let i = 0; i < d.length; i += 4) {
        const bg = [d[i], d[i + 1], d[i + 2]]; const col = __c.over(fg, bg); const r = __c.ratio(col, bg);
        if (mode === 'min' ? r < bc : r > bc) { bc = r; best = bg; }
      }
    }
    return best ? { cr: bc, bg: __c.hex(best) } : null;
  };
};

const visible = `(e => { if (e.closest('details:not([open])') && !e.closest('summary')) return false; for (let n = e; n && n.nodeType === 1; n = n.parentElement) { const cs = getComputedStyle(n); if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0 || cs.clip === 'rect(0px, 0px, 0px, 0px)') return false; if (n.hidden) return false; } const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && r.bottom + scrollY > 0 && r.right > 0; })`;

async function measure(p, label, { focus }) {
  await p.evaluate(HELPERS);
  // text targets and boundary targets, read before the text is hidden
  const data = await p.evaluate((BOUNDARY, visibleSrc) => {
    const visible = eval(visibleSrc);
    const sx = scrollX, sy = scrollY;
    // an open menu or dialog, or the rail's label tip, over the page
    const tip = document.querySelector('.shell__nav .nav__link:focus-visible .nav__label');
    const layer = document.querySelector('dialog[open], .account__menu:not([hidden])') || (tip && tip.getBoundingClientRect().width > 2 ? tip : null);
    const lr = layer && layer.getBoundingClientRect();
    const texts = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent.trim()) continue;
      const el = n.parentElement;
      if (!el || el.closest('script, style, template, noscript')) continue;
      if (el.closest('svg') && !el.matches('text')) continue;
      if (!visible(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.clip === 'rect(0px, 0px, 0px, 0px)' || el.closest('.visually-hidden')) continue;
      const range = document.createRange(); range.selectNodeContents(n);
      // each line box, cut to what its scrolling ancestors show (a wide table's hidden columns are not on screen),
      // and kept only where nothing covers it (an open menu or dialog over the page)
      const clips = [];
      for (let a = el; a; a = a.parentElement) { const o = getComputedStyle(a); if (/(auto|scroll|hidden|clip)/.test(o.overflowX + o.overflowY) && a !== document.documentElement && a !== document.body) { const c = a.getBoundingClientRect(); clips.push({ left: c.left + a.clientLeft, top: c.top + a.clientTop, right: c.left + a.clientLeft + a.clientWidth, bottom: c.top + a.clientTop + a.clientHeight }); } }
      const rects = [...range.getClientRects()].map(r => {
        let [l, t, rr, bb] = [r.left, r.top, r.right, r.bottom];
        for (const c of clips) { l = Math.max(l, c.left); t = Math.max(t, c.top); rr = Math.min(rr, c.right); bb = Math.min(bb, c.bottom); }
        return [l, t, rr - l, bb - t];
      }).filter(([l, t, w, h]) => {
        if (w <= 1 || h <= 1) return false;
        if (layer && !layer.contains(el) && l < lr.right && l + w > lr.left && t < lr.bottom + 40 && t + h > lr.top) return false; // under the open layer or its shadow
        const ours = (x, y = t + h / 2) => { const hit = document.elementFromPoint(x, y); return !!hit && (hit === el || el.contains(hit) || hit.contains(el) || (el.closest('svg') && hit.closest('svg') === el.closest('svg'))); };
        return ours(l + w / 2) && ours(l + 1) && ours(l + w - 1) && ours(l + w / 2, t + 1) && ours(l + w / 2, t + h - 1);
      }).map(([l, t, w, h]) => [l + sx, t + sy, w, h]);
      if (!rects.length) continue;
      const fs = parseFloat(cs.fontSize), fw = +cs.fontWeight;
      texts.push({ txt: n.textContent.trim().slice(0, 30), color: el.matches('text') ? cs.fill : cs.color, rects, large: fs >= 24 || (fs >= 18.66 && fw >= 700), cls: el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className });
    }
    const bounds = [];
    // with a menu or dialog open over the page, only its own boundaries are measured (the page under it is measured
    // in the runs without it)
    for (const sel of BOUNDARY) for (const e of document.querySelectorAll(sel)) {
      if (!visible(e)) continue;
      if (layer && !layer.contains(e) && !e.contains(layer)) continue;
      const cs = getComputedStyle(e); const r = e.getBoundingClientRect();
      const bw = parseFloat(cs.borderTopWidth) || 0;
      const hasBorder = bw > 0 && cs.borderTopStyle !== 'none' && !/rgba\(0, 0, 0, 0\)|transparent/.test(cs.borderTopColor);
      bounds.push({ sel, color: hasBorder ? cs.borderTopColor : cs.backgroundColor, kind: hasBorder ? 'border' : 'fill', overlay: e === layer, r: [r.left + sx, r.top + sy, r.width, r.height], txt: e.textContent.trim().slice(0, 24) });
    }
    // the current nav item's bar (::before), against the nav just left of the item
    for (const e of document.querySelectorAll('.shell__nav .nav__link[aria-current="page"], .tabbar__link[aria-current="page"], .nav--drawer .nav__link[aria-current="page"]')) {
      if (!visible(e)) continue;
      if (layer && !layer.contains(e)) continue;
      const b = getComputedStyle(e, '::before'); const r = e.getBoundingClientRect();
      bounds.push({ sel: 'current nav bar', color: b.backgroundColor, kind: 'bar', tab: e.matches('.tabbar__link'), barRight: (parseFloat(b.left) || 0) + (parseFloat(b.width) || 0), r: [r.left + sx, r.top + sy, r.width, r.height], txt: e.textContent.trim().slice(0, 24) });
    }
    const segs = [];
    for (const e of document.querySelectorAll('.chart__named, .chart__not-named, .chart__axis')) {
      if (!visible(e.closest('svg'))) continue;
      if (layer && !layer.contains(e)) continue; // under an open dialog: measured in the runs without it
      const r = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      segs.push({ sel: e.getAttribute('class'), color: e.matches('line') ? cs.stroke : cs.fill, r: [r.left + sx, r.top + sy, r.width, r.height] });
    }
    return { texts, bounds, segs };
  }, BOUNDARY, visible);

  const removeStyle = await addToolStyle(p, 'hide-text.css');
  await new Promise(r => setTimeout(r, 120));
  const full = await p.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]);
  // the screenshot is of the viewport; the boxes are in page coordinates, so the scroll offset is passed along
  await p.evaluate(b64 => window.__decode(b64, scrollX, scrollY), await p.screenshot({ encoding: 'base64' }));
  const results = await p.evaluate((data) => {
    const out = [];
    for (const t of data.texts) {
      const fg = __c.parse(t.color); if (!fg) continue;
      const w = __worstIn(t.rects, fg);
      if (w) out.push({ key: 'text' + (t.large ? ' (large)' : ''), cr: w.cr, need: t.large ? 3 : 4.5, at: `"${t.txt}" ${__c.hex(fg[0])} over ${w.bg}` });
    }
    for (const b of data.bounds) {
      const fg = __c.parse(b.color); if (!fg || fg[1] === 0) continue;
      const [l, t, w, h] = b.r;
      let rects;
      // the bar against the nav beside it: left of the item in the sidebar and drawer (the bar sits in the padding),
      // under the bar in the tab bar (the bar is along the item's top edge)
      if (b.kind === 'bar') rects = b.tab ? [[l + w * .4, t + 4, w * .2, 3]] : [[l + b.barRight + 1, t + h * .25, 2, h * .5]];
      else {
        // 2 to 3 px out; a pressed segment 1 px out (it sits 2 to 3 px inside its group's border)
        const o = b.sel.startsWith('.segmented__button') ? 1 : 3;
        rects = [[l + w * .25, t - o, w * .5, 1], [l + w * .25, t + h + o - 1, w * .5, 1], [l - o, t + h * .25, 1, h * .5], [l + w + o - 1, t + h * .25, 1, h * .5]];
      }
      // a menu over the page: each side against the clearest pixel beside it (the page under it has its own lines,
      // which can be any colour), worst side
      const r = b.overlay
        ? rects.map(x => __worstIn([x], [fg[0], 1], 'max')).filter(Boolean).sort((a, c) => a.cr - c.cr)[0]
        : __worstIn(rects, [fg[0], 1]);
      if (r) out.push({ key: `boundary ${b.sel}`, cr: r.cr, need: 3, at: `"${b.txt}" ${b.kind} ${__c.hex(fg[0])} vs ${r.bg}` });
    }
    for (const s of data.segs) {
      const fg = __c.parse(s.color); if (!fg) continue;
      const [l, t, w, h] = s.r;
      // the axis against the card under it (the clearest pixel: the search-day triangles sit there too)
      const r = s.sel === 'chart__axis' ? __worstIn([[l + w * .25, t + h + 1, w * .5, 2]], [fg[0], 1], 'max') : __worstIn([[l + w * .3, t - 2, Math.max(1, w * .4), 2]], [fg[0], 1], 'max');
      if (r) out.push({ key: `chart ${s.sel}`, cr: r.cr, need: 3, at: `${__c.hex(fg[0])} vs ${r.bg}` });
    }
    return out;
  }, data);
  for (const r of results) note(r.key, r.cr, r.need, `${label}: ${r.at}`);
  await removeStyle();

  if (!focus) return;
  await p.keyboard.press('Shift'); // keyboard modality for :focus-visible
  const count = await p.evaluate((FOCUSABLE, visibleSrc) => {
    const visible = eval(visibleSrc);
    // with a modal dialog open, only its controls can take focus (the page under it is inert)
    const open = document.querySelector('dialog[open]');
    const scope = open ? [open] : [...document.querySelectorAll('.shell__nav, .tabbar, .app__head, .view:not([hidden]), [data-wizard]:not([hidden]), [data-owner-signin]:not([hidden]), .app-links, .site-header, dialog[open]')];
    const list = [];
    const seenCls = new Map();
    for (const root of scope) for (const e of root.querySelectorAll(FOCUSABLE)) {
      if (!visible(e)) continue;
      const k = e.tagName + '.' + (e.className && e.className.baseVal === undefined ? e.className : '');
      const n = seenCls.get(k) || 0; if (n >= 4) continue; seenCls.set(k, n + 1);
      list.push(e);
    }
    window.__focusList = list;
    return list.length;
  }, FOCUSABLE, visible);
  for (let i = 0; i < count; i++) {
    await p.evaluate(i => window.__focusList[i].focus({ preventScroll: false }), i);
    // under reduced motion every property still transitions over .01ms (main.css), so read the settled style
    await new Promise(r => setTimeout(r, 60));
    const f = await p.evaluate(i => {
      const e = window.__focusList[i];
      const cs = getComputedStyle(e); const r = e.getBoundingClientRect();
      return { ok: e.matches(':focus-visible'), ring: cs.outlineColor, style: cs.outlineStyle, w: parseFloat(cs.outlineWidth), off: parseFloat(cs.outlineOffset), rad: Math.min(parseFloat(cs.borderTopLeftRadius) || 0, r.width / 2, r.height / 2), r: [r.left, r.top, r.right, r.bottom], txt: (e.textContent.trim() || e.getAttribute('aria-label') || e.tagName).slice(0, 24) };
    }, i);
    if (!f.ok || f.style === 'none' || !f.w) { note('focus ring shown', 0, 3, `${label}: "${f.txt}" has no visible focus ring`); continue; }
    const m = Math.ceil(Math.abs(f.off) + f.w + 5);
    const clip = { x: Math.max(0, f.r[0] - m), y: Math.max(0, f.r[1] - m), width: f.r[2] - f.r[0] + 2 * m, height: f.r[3] - f.r[1] + 2 * m };
    const b64 = await p.screenshot({ encoding: 'base64', clip });
    const res = await p.evaluate(async (b64, f, clip) => {
      await __decode(b64, clip.x, clip.y);
      const s = __shot; const [l, t, r, bo] = f.r; const ring = __c.parse(f.ring)[0];
      const cx = (l + r) / 2 - s.ox, cy = (t + bo) / 2 - s.oy, hw = (r - l) / 2 - f.rad, hh = (bo - t) / 2 - f.rad;
      const d = s.x.getImageData(0, 0, s.w, s.h).data; const all = [];
      // the offset gap inside the ring and the 2 px just outside it, each 1 px clear of the ring's anti-aliased edge
      // (an inset ring, with a negative offset, is measured against the element's own fill on both sides of it)
      const inner = f.off >= 2 ? [.5, f.off - 1] : f.off < 0 ? [f.off - 2.5, f.off - 1] : null;
      const outer = [f.off + f.w + 1, f.off + f.w <= 0 ? Math.min(f.off + f.w + 2.5, -.5) : f.off + f.w + 2.5];
      for (let j = 0; j < s.h; j++) for (let i = 0; i < s.w; i++) {
        const dx = Math.max(Math.abs(i + .5 - cx) - hw, 0), dy = Math.max(Math.abs(j + .5 - cy) - hh, 0), dist = Math.hypot(dx, dy) - f.rad;
        if (!((inner && dist >= inner[0] && dist <= inner[1]) || (dist >= outer[0] && dist <= outer[1]))) continue;
        const k = (j * s.w + i) * 4; const bg = [d[k], d[k + 1], d[k + 2]]; all.push([__c.ratio(ring, bg), bg]);
      }
      if (!all.length) return null;
      // the ring against what surrounds it: the 10th-percentile pixel, so another control's 1px edge or a letter that
      // happens to touch the band does not stand for the surface the ring sits on; the worst pixel is reported too
      all.sort((a, b) => a[0] - b[0]);
      const p10 = all[Math.floor(all.length * .1)];
      return { cr: p10[0], at: `ring ${__c.hex(ring)} vs ${__c.hex(p10[1])} (worst single pixel ${all[0][0].toFixed(2)} vs ${__c.hex(all[0][1])})` };
    }, b64, f, clip);
    if (res) note('focus ring', res.cr, 3, `${label}: "${f.txt}" ${res.at}`);
  }
}

const b = await launch();
const widths = quick ? WIDTHS.filter(([w]) => w !== 768) : WIDTHS;
for (const pg of pages) for (const [w, h] of widths) {
  if (pg.widths && !pg.widths.includes(w)) continue;
  const p = pg.owner
    ? await openOwner(b, { state: pg.state, width: w, height: h, toolStyles: { 'hide-text.css': HIDE_TEXT } })
    : await openApp(b, { state: pg.state, section: pg.section, width: w, height: h, toolStyles: { 'hide-text.css': HIDE_TEXT } });
  if (typeof pg.act === 'function') {
    try { await pg.act(p); } catch (err) { note('tool ran', 0, 1, `${pg.name}@${w}: act failed: ${err.message}`); }
    // the resting look is measured here: the focus ring left on the last field typed into is measured in the focus pass
    await p.evaluate(() => { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); });
  }
  if (pg.act === 'menu') await p.click('[data-account-button]');
  if (pg.act === 'answers') { await p.click('.dash__cell-button'); await p.waitForFunction(() => !document.querySelector('[data-app-drill-state]').textContent, { timeout: 5000 }).catch(() => {}); }
  if (pg.act === 'drawer') await p.click('[data-nav-more]');
  if (pg.act === 'tip') { await p.keyboard.press('Shift'); await p.focus('.shell__nav a[data-nav-section="sources"]'); }
  await new Promise(r => setTimeout(r, 150));
  // the viewport as tall as the page, so the screenshot and the boxes read from the page agree (fixed and sticky
  // parts included); the open menu, sheet or drawer stays open
  const fullH = await p.evaluate(() => document.documentElement.scrollHeight);
  if (!pg.act || (typeof pg.act === 'function' && !pg.viewport)) {
    await p.evaluate(() => window.scrollTo(0, 0)); await p.setViewport({ width: w, height: Math.max(h, fullH), deviceScaleFactor: 1, isMobile: w < 500, hasTouch: w < 500 }); await new Promise(r => setTimeout(r, 150)); }
  const label = pg.name ? `${pg.name}@${w}` : `${pg.state}/${pg.section}${pg.act ? '+' + pg.act : ''}@${w}`;
  const focus = !quick && (owner
    ? ['owner-signin', 'owner-accounts', 'owner-account', 'owner-account-change-website', 'owner-help', 'owner-reports', 'owner-report-confirm', 'owner-today'].includes(pg.name)
    : selfServe
    ? ['setup-step1', 'setup-step2', 'setup-step3', 'setup-step4', 'editor', 'editor-suggest', 'editor-errors'].includes(pg.name)
    : !pg.act && (pg.state === 'growth' || ['setup', 'error', 'owner'].includes(pg.state)));
  try {
    await measure(p, label, { focus });
  } catch (err) {
    note('tool ran', 0, 1, `${label}: ${err.message}`);
  }
  if (p.errors.filter(e => !(pg.state === 'error' && /500/.test(e)) && !(pg.expectError && /^Failed to load resource: the server responded with a status of [45]\d\d/.test(e))).length) note('no script errors or CSP violations', 0, 1, `${label}: ${p.errors.join(' | ')}`);
  await p.close();
}
await b.close();
for (const [k, v] of Object.entries(worst).sort()) check(`${k}: worst ${v.cr.toFixed(2)} ≥ ${v.need}`, v.cr >= v.need, v.at);
if (fails.length) { console.log(`\n${fails.length} failing measurements (first 60):`); for (const f of fails.slice(0, 60)) console.log('  ' + f); }
done();
