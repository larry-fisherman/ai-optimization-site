// Screenshots of the dashboard (Phase 11B) for review: every section in the signed-in Growth state, and the other
// states (loading, empty, setup in progress, read-only, cost-capped, error, owner view, Starter, Pro), plus the
// account menu open, the answers sheet open, the rail's label tip and the phone drawer open, at 375, 768 and
// 1440 px, full page. Served by app-fixtures.mjs (no server; the real CSP header). Saved to OUT (default
// .agent/dashboard-previews/11b/, gitignored). Prints any script error or CSP violation and exits non-zero on one.
// Usage: NODE_MODULES=… node tools/browser/app-screens.mjs [only-this-substring]
import fs from 'fs';
import path from 'path';
import { launch, check, done } from './_lib.mjs';
import { openApp, SECTIONS, WIDTHS } from './app-fixtures.mjs';

const OUT = process.env.OUT || path.join(process.cwd(), '.agent', 'dashboard-previews', '11b');
fs.mkdirSync(OUT, { recursive: true });
const only = process.argv[2] || '';

const shots = [];
for (const section of SECTIONS) shots.push({ name: `growth-${section}`, state: 'growth', section });
for (const state of ['loading', 'empty', 'setup', 'readonly', 'capped', 'error', 'owner', 'starter', 'pro']) shots.push({ name: `${state}-overview`, state, section: 'overview' });
shots.push({ name: 'readonly-results', state: 'readonly', section: 'results' });
shots.push({ name: 'setup-questions', state: 'setup', section: 'questions' });
shots.push({ name: 'empty-reports', state: 'empty', section: 'reports' });
shots.push({ name: 'growth-account-menu', state: 'growth', section: 'overview', act: 'menu', viewport: true });
shots.push({ name: 'growth-answers', state: 'growth', section: 'results', act: 'answers', viewport: true });
shots.push({ name: 'growth-drawer', state: 'growth', section: 'competitors', act: 'drawer', viewport: true, widths: [375] });
shots.push({ name: 'growth-rail-tip', state: 'growth', section: 'overview', act: 'tip', viewport: true, widths: [768] });

const b = await launch();
for (const s of shots) {
  if (only && !s.name.includes(only)) continue;
  for (const [w, h] of WIDTHS) {
    if (s.widths && !s.widths.includes(w)) continue;
    const p = await openApp(b, { state: s.state, section: s.section, width: w, height: h });
    if (s.act === 'menu') {
      await p.click('[data-account-button]');
    } else if (s.act === 'answers') {
      await p.click('.dash__cell-button');
      await p.waitForFunction(() => !document.querySelector('[data-app-drill-state]').textContent, { timeout: 5000 }).catch(() => {});
    } else if (s.act === 'drawer') {
      await p.click('[data-nav-more]');
    } else if (s.act === 'tip') {
      await p.keyboard.press('Tab');
      await p.focus('.shell__nav a[data-nav-section="sources"]');
    }
    await new Promise(r => setTimeout(r, 200));
    const file = path.join(OUT, `${s.name}-${w}.png`);
    // full page; on phones the viewport is made as tall as the page first, so the fixed tab bar sits at the foot
    // where a person scrolled to the end would see it, not stamped over the middle of the picture
    if (!s.viewport && w < 720) {
      const full = await p.evaluate(() => document.documentElement.scrollHeight);
      await p.setViewport({ width: w, height: Math.max(h, full), deviceScaleFactor: 1, isMobile: w < 500, hasTouch: w < 500 });
      await new Promise(r => setTimeout(r, 150));
    }
    await p.screenshot({ path: file, fullPage: !s.viewport });
    const errs = p.errors.filter(e => !(s.state === 'error' && /500/.test(e)));
    check(`${s.name} at ${w}: no script errors or CSP violations`, errs.length === 0, errs.join(' | '));
    await p.close();
  }
}
await b.close();
console.log(`saved to ${OUT}`);
done();
