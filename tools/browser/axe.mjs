// axe-core on home (video playing at 1440 and 375 touch, reduced motion, no JS), contact, and the app pages
// (login.html, dashboard.html). On a plain static server the dashboard has no Worker behind it, so axe sees its
// error state; to check the signed-in views, point BASE at `npx wrangler dev --env staging` with a session cookie
// in the browser (see README, Customer dashboard).
import { launch, page, sleep, check, done, require } from './_lib.mjs';
import fs from 'fs';
const axeSrc = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const b = await launch();
for (const [name, o] of [['home, video playing, 1440', { w: 1440, h: 900, play: true }], ['home, video playing, 375 touch', { w: 375, h: 812, touch: true, play: true }],
  ['home, reduced motion', { w: 1440, h: 900, rm: true }], ['home, no JS', { w: 1440, h: 900, nojs: true }],
  ['contact, 1440', { w: 1440, h: 900, path: 'contact.html' }], ['contact, 375 touch', { w: 375, h: 812, touch: true, path: 'contact.html' }],
  ['login, 1440', { w: 1440, h: 900, path: 'login.html' }], ['login, 375 touch', { w: 375, h: 812, touch: true, path: 'login.html' }],
  ['dashboard, 1440', { w: 1440, h: 900, path: 'dashboard.html' }], ['dashboard, 375 touch', { w: 375, h: 812, touch: true, path: 'dashboard.html' }]]) {
  const p = await page(b, o.w, o.h, { ...o, wait: 'networkidle0' });
  if (o.play) await p.waitForSelector('.hero__video.is-playing', { timeout: 20000 }).catch(() => {});
  await sleep(800);
  if (o.nojs) await p.setJavaScriptEnabled(true); // only so axe can be injected; the page's own scripts never ran
  await p.evaluate(axeSrc);
  const v = await p.evaluate(async () => (await axe.run(document)).violations.map(v => `${v.id} ×${v.nodes.length}`));
  check(`axe ${name}: 0 violations`, v.length === 0, v.join(', '));
  await p.close();
}
await b.close();
done();
