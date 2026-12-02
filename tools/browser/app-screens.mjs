// Screenshots of the dashboard (Phase 11B) for review: every section in the signed-in Growth state, and the other
// states (loading, empty, setup in progress, read-only, cost-capped, error, owner view, Starter, Pro), plus the
// account menu open, the answers sheet open, the rail's label tip and the phone drawer open, at 375, 768 and
// 1440 px, full page. Served by app-fixtures.mjs (no server; the real CSP header). Saved to OUT (default
// .agent/dashboard-previews/11b/, gitignored). Prints any script error or CSP violation and exits non-zero on one.
// With SET=11a2 (Phase 11A-2), the self-serve screens instead, to .agent/dashboard-previews/11a2/: each step of
// the guided setup, the suggestions loading, loaded and failed, the errors, the question editor (locked name and
// website, unsaved changes, "Suggest more", errors, the plan's limit, the day's save limit, a stale version), "Add a
// brand", the help request (open, prefilled, sent, refused), read-only and owner views, removed questions in Results,
// and the full-height sidebar with no site footer. Each is driven by `act` (a function of the page).
// With SET=11c (Phase 11C), the owner area on the same shell instead, to .agent/owner-previews/11c/: signing in,
// Accounts (sorted and filtered, help requested only), one account (its setup form with problems, "Change website"
// asking first, not set up yet, the "View as customer" notice), Help requests (open, one resolved), Reports (the
// preview, the send confirmation, sent, a failed report), Today, the empty, loading and error states, the account
// menu and the rail's label tip (tools/browser/owner-shots.mjs).
// Usage: NODE_MODULES=… [SET=11a2|11c] node tools/browser/app-screens.mjs [only-this-substring]
import fs from 'fs';
import path from 'path';
import { launch, check, done } from './_lib.mjs';
import { openApp, openOwner, SECTIONS, WIDTHS } from './app-fixtures.mjs';
import { SHOTS_11A2 } from './app-shots-11a2.mjs';
import { SHOTS_11C } from './owner-shots.mjs';

const SET = process.env.SET || '11b';
const OUT = process.env.OUT || path.join(process.cwd(), '.agent', SET === '11c' ? 'owner-previews' : 'dashboard-previews', SET);
fs.mkdirSync(OUT, { recursive: true });
const only = process.argv[2] || '';

const shots = [];
if (SET === '11a2') {
  shots.push(...SHOTS_11A2.map(s => ({ section: 'overview', ...s })));
} else if (SET === '11c') {
  shots.push(...SHOTS_11C.map(s => ({ owner: true, ...s })));
} else {
  for (const section of SECTIONS) shots.push({ name: `growth-${section}`, state: 'growth', section });
  for (const state of ['loading', 'empty', 'setup', 'readonly', 'capped', 'error', 'owner', 'starter', 'pro']) shots.push({ name: `${state}-overview`, state, section: 'overview' });
  shots.push({ name: 'readonly-results', state: 'readonly', section: 'results' });
  shots.push({ name: 'setup-questions', state: 'setup', section: 'questions' });
  shots.push({ name: 'empty-reports', state: 'empty', section: 'reports' });
  shots.push({ name: 'growth-account-menu', state: 'growth', section: 'overview', act: 'menu', viewport: true });
  shots.push({ name: 'growth-answers', state: 'growth', section: 'results', act: 'answers', viewport: true });
  shots.push({ name: 'growth-drawer', state: 'growth', section: 'competitors', act: 'drawer', viewport: true, widths: [375] });
  shots.push({ name: 'growth-rail-tip', state: 'growth', section: 'overview', act: 'tip', viewport: true, widths: [768] });
  // Phase 12E: "Why them, not me?" opened from a name in Competitors and other names (Ledgerly, which the sources
  // answer's top names do not include, so the page asks for it on its own), and the empty period.
  shots.push({ name: 'growth-why-from-names', state: 'growth', section: 'competitors', act: 'why' });
  shots.push({ name: 'empty-sources', state: 'empty', section: 'sources' });
  // Phase 12G: "Can AI crawlers read your site?" in Sources and citations: not checked yet (Starter), a file that could
  // not be read (Pro), no robots.txt (read-only); the Growth file is in growth-sources.
  shots.push({ name: 'starter-sources', state: 'starter', section: 'sources' });
  shots.push({ name: 'pro-sources', state: 'pro', section: 'sources' });
  shots.push({ name: 'readonly-sources', state: 'readonly', section: 'sources' });
}

const b = await launch();
for (const s of shots) {
  if (only && !s.name.includes(only)) continue;
  for (const [w, h] of WIDTHS) {
    if (s.widths && !s.widths.includes(w)) continue;
    const p = s.owner ? await openOwner(b, { state: s.state, width: w, height: h }) : await openApp(b, { state: s.state, section: s.section, width: w, height: h });
    if (typeof s.act === 'function') {
      try {
        await s.act(p);
      } catch (err) {
        p.errors.push(`act failed: ${err.message}`);
      }
    } else if (s.act === 'menu') {
      await p.click('[data-account-button]');
    } else if (s.act === 'answers') {
      await p.click('.dash__cell-button');
      await p.waitForFunction(() => !document.querySelector('[data-app-drill-state]').textContent, { timeout: 5000 }).catch(() => {});
    } else if (s.act === 'why') {
      // the fifth name (Ledgerly) is not among the sources answer's names, so the page asks for it on its own
      const buttons = await p.$$('.dash__why-button');
      await buttons[4].click();
      await p.waitForFunction(() => {
        const select = document.querySelector('[data-app-why-name]');
        return select && select.value === 'Ledgerly';
      }, { timeout: 5000 }).catch(() => {});
    } else if (s.act === 'drawer') {
      await p.click('[data-nav-more]');
    } else if (s.act === 'tip') {
      await p.keyboard.press('Tab');
      await p.focus('.shell__nav a[data-nav-section="sources"]');
    }
    await new Promise(r => setTimeout(r, 200));
    // a full-page shot starts from the top, so the sticky top bar sits where it belongs
    if (!s.viewport) await p.evaluate(() => window.scrollTo(0, 0));
    const file = path.join(OUT, `${s.name}-${w}.png`);
    // full page; on phones the viewport is made as tall as the page first, so the fixed tab bar sits at the foot
    // where a person scrolled to the end would see it, not stamped over the middle of the picture
    if (!s.viewport && w < 720) {
      const full = await p.evaluate(() => document.documentElement.scrollHeight);
      await p.setViewport({ width: w, height: Math.max(h, full), deviceScaleFactor: 1, isMobile: w < 500, hasTouch: w < 500 });
      await new Promise(r => setTimeout(r, 150));
    }
    await p.screenshot({ path: file, fullPage: !s.viewport });
    const errs = p.errors.filter(e => !(s.state === 'error' && /500/.test(e)) && !(s.expectError && /^Failed to load resource: the server responded with a status of [45]\d\d/.test(e)));
    check(`${s.name} at ${w}: no script errors or CSP violations`, errs.length === 0, errs.join(' | '));
    await p.close();
  }
}
await b.close();
console.log(`saved to ${OUT}`);
done();
