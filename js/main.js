// Entry: each feature starts in isolation; one that throws falls back to no-JS.
// token.js is imported first: on the sign-in page it removes a #t= sign-in token from the address at once.
import { captureLinkToken } from './app/token.js';
import { initLens } from './lens.js';
import { initReveal, revealAll } from './reveal.js';
import { initNav } from './nav.js';
import { initYear } from './year.js';
import { initContact } from './contact.js';
import { initAudit } from './audit.js';
import { initHeroMedia } from './hero-media.js';
import { initCheckout } from './checkout.js';

// Before anything else runs (analytics and every dynamic import come later): no sign-in token in the address.
captureLinkToken();

const html = document.documentElement;
const mq = matchMedia('(prefers-reduced-motion: reduce)');
const lens = document.querySelector('.lens');
const heroMedia = document.querySelector('.hero__media');
const run = (init, fallback) => { try { init(); } catch (e) { fallback(); console.error(e); } };

html.classList.add('js', 'js-ready');
if (heroMedia) run(() => initHeroMedia(heroMedia, mq), () => heroMedia.classList.add('is-static'));
if (lens) run(() => initLens(lens, mq), () => lens.classList.add('is-static'));
run(() => initReveal(mq), revealAll);
run(initNav, () => html.classList.add('nav-off'));
run(initYear, () => {});
run(initContact, () => {});
run(initAudit, () => document.querySelector('.audit-form')?.classList.add('is-off'));
run(initCheckout, () => {}); // the Start buttons stay links to the contact page
// Analytics is loaded on its own: if it is blocked or missing, nothing else is affected.
run(() => { import('./analytics.js').then(m => m.initAnalytics()).catch(console.error); }, () => {});
// The sign-in and dashboard pages (<main data-app>) load their own code the same way. If it cannot load,
// the page says so instead of sitting empty.
const appFailed = () => {
  html.classList.remove('login-link'); // the sign-in page leaves "Signing you in…" (js/app/token.js) so the message below shows
  const status = document.querySelector('[data-app] [data-app-status], [data-app] [data-form-status]');
  if (status) status.textContent = 'Sorry, this page didn’t load. Please refresh, or email contact@legibletechnologies.com.';
};
run(() => {
  if (document.querySelector('[data-app]')) import('./app/boot.js').then(m => m.initApp()).catch(e => { appFailed(); console.error(e); });
}, appFailed);
