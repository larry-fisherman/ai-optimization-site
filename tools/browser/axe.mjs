// axe-core on home (video playing at 1440 and 375 touch, reduced motion, no JS), contact, and the app pages
// (login.html, dashboard.html). On a plain static server the dashboard has no Worker behind it, so axe sees its
// error state there. Then (Phase 11B) every dashboard section signed in, and the other states, served with fixture
// data and the real CSP by app-fixtures.mjs (no server needed for that part), at 375 and 1440, with the account
// menu, the answers sheet and the phone drawer open too. `--app` runs only the dashboard part. `--11a2` runs only the
// Phase 11A-2 self-serve screens (app-shots-11a2.mjs: the guided setup, the editor, the help request), at 375 and 1440.
// `--11c` runs only the Phase 11C owner area (owner-shots.mjs: signing in, every section and state), at 375 and 1440.
import { launch, page, sleep, check, done, require } from './_lib.mjs';
import { openApp, openOwner, SECTIONS } from './app-fixtures.mjs';
import { SHOTS_11A2 } from './app-shots-11a2.mjs';
import { SHOTS_11C } from './owner-shots.mjs';
import fs from 'fs';
const axeSrc = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const b = await launch();
const runAxe = async (p, name) => {
  await p.evaluate(axeSrc);
  const v = await p.evaluate(async () => (await axe.run(document)).violations.map(v => `${v.id} ×${v.nodes.length}: ${v.nodes.slice(0, 2).map(n => n.target.join(' ')).join(' | ')}`));
  check(`axe ${name}: 0 violations`, v.length === 0, v.join(', '));
};
const owner = process.argv.includes('--11c');
const selfServe = process.argv.includes('--11a2');
const appOnly = process.argv.includes('--app') || selfServe || owner;
for (const [name, o] of appOnly ? [] : [['home, video playing, 1440', { w: 1440, h: 900, play: true }], ['home, video playing, 375 touch', { w: 375, h: 812, touch: true, play: true }],
  ['home, reduced motion', { w: 1440, h: 900, rm: true }], ['home, no JS', { w: 1440, h: 900, nojs: true }],
  ['contact, 1440', { w: 1440, h: 900, path: 'contact.html' }], ['contact, 375 touch', { w: 375, h: 812, touch: true, path: 'contact.html' }],
  ['login, 1440', { w: 1440, h: 900, path: 'login.html' }], ['login, 375 touch', { w: 375, h: 812, touch: true, path: 'login.html' }],
  ['dashboard, 1440', { w: 1440, h: 900, path: 'dashboard.html' }], ['dashboard, 375 touch', { w: 375, h: 812, touch: true, path: 'dashboard.html' }]]) {
  const p = await page(b, o.w, o.h, { ...o, wait: 'networkidle0' });
  if (o.play) await p.waitForSelector('.hero__video.is-playing', { timeout: 20000 }).catch(() => {});
  await sleep(800);
  if (o.nojs) await p.setJavaScriptEnabled(true); // only so axe can be injected; the page's own scripts never ran
  await runAxe(p, name);
  await p.close();
}

// the dashboard, signed in, through the fixtures
const appPages = owner ? SHOTS_11C.map(s => ({ owner: true, ...s })) : selfServe ? SHOTS_11A2.map(s => ({ section: 'overview', ...s })) : [...SECTIONS.map(section => ({ state: 'growth', section })),
  ...['loading', 'empty', 'setup', 'readonly', 'capped', 'error', 'owner', 'starter'].map(state => ({ state, section: 'overview' })),
  { state: 'growth', section: 'overview', act: 'menu' }, { state: 'growth', section: 'results', act: 'answers' }, { state: 'growth', section: 'overview', act: 'drawer', widths: [375] }];
for (const pg of appPages) for (const [w, h] of [[375, 812], [1440, 900]]) {
  if (pg.widths && !pg.widths.includes(w)) continue;
  const p = pg.owner ? await openOwner(b, { state: pg.state, width: w, height: h }) : await openApp(b, { state: pg.state, section: pg.section, width: w, height: h });
  if (typeof pg.act === 'function') await pg.act(p).catch(err => check(`${pg.name} at ${w}: act ran`, false, err.message));
  if (pg.act === 'menu') await p.click('[data-account-button]');
  if (pg.act === 'answers') { await p.click('.dash__cell-button'); await p.waitForFunction(() => !document.querySelector('[data-app-drill-state]').textContent, { timeout: 5000 }).catch(() => {}); }
  if (pg.act === 'drawer') await p.click('[data-nav-more]');
  await sleep(200);
  await runAxe(p, pg.owner ? `${pg.name}, ${w}` : pg.name ? `dashboard ${pg.name}, ${w}` : `dashboard ${pg.state} ${pg.section}${pg.act ? ' + ' + pg.act : ''}, ${w}`);
  await p.close();
}
await b.close();
done();
