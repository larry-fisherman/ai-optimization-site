// The Phase 11C owner-area screens, shared by app-screens.mjs (SET=11c), app-contrast.mjs (--11c) and axe.mjs
// (--11c): each is an owner fixture state (app-fixtures.mjs OWNER_STATES) and `act`, the steps the owner takes from
// the page as it opens (choosing a section, opening an account, previewing a report…). `viewport`: a dialog or menu
// over the page, shot at the screen's size; `widths`: only these widths; `contrast: false`: a step shown for its
// behaviour whose look is measured in another shot.
import { settleOwner } from './app-fixtures.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Chooses a section with its visible nav link (the sidebar or rail, or the tab bar on phones).
const go = async (p, section) => {
  await p.evaluate(section => {
    const link = [...document.querySelectorAll(`a[data-nav-section="${section}"]`)].find(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
    if (!link) throw new Error(`no visible link to ${section}`);
    link.click();
  }, section);
  await settleOwner(p, 'signed');
};
// Clicks the first visible element matching `sel` whose text includes `text`.
const clickText = (p, sel, text) => p.evaluate((sel, text) => {
  const el = [...document.querySelectorAll(sel)].find(e => e.getClientRects().length && e.textContent.includes(text));
  if (!el) throw new Error(`no ${sel} "${text}"`);
  el.click();
}, sel, text);
const openAccount = async (p, email) => { await clickText(p, '.owner__open', email); await settleOwner(p, 'signed'); await sleep(300); };
const preview = async (p, label) => { await go(p, 'reports'); await clickText(p, '.owner__open', label); await sleep(500); };

export const SHOTS_11C = [
  // signing in
  { name: 'owner-signin', state: 'signin', expectError: true },
  { name: 'owner-signing', state: 'signing' },
  // Accounts
  { name: 'owner-accounts', state: 'signed' },
  { name: 'owner-accounts-sorted-filtered', state: 'signed', act: async p => {
    await p.click('[data-owner-sort="spend"]');
    await p.click('[data-owner-sort="spend"]');
    await p.type('[data-owner-filter]', 'active');
    await sleep(150);
  } },
  { name: 'owner-accounts-help-only', state: 'signed', act: async p => { await p.click('[data-owner-help-only]'); await sleep(150); } },
  { name: 'owner-account', state: 'signed', act: p => openAccount(p, 'jordan.lee@sampleledger.example') },
  { name: 'owner-account-pro-help', state: 'signed', act: p => openAccount(p, 'team@harbourview-lettings.example') },
  { name: 'owner-account-not-set-up', state: 'signed', act: p => openAccount(p, 'hello@northfield-dental.example') },
  { name: 'owner-account-change-website', state: 'signed', act: async p => {
    await openAccount(p, 'jordan.lee@sampleledger.example');
    await clickText(p, '[data-oa-sites] .owner__link-button', 'Change website');
    await p.keyboard.type('sampleledgerpayroll.example');
    await clickText(p, '[data-oa-sites] .btn', 'Change');
    await sleep(150);
  } },
  { name: 'owner-account-setup-problems', state: 'signed', act: async p => {
    await openAccount(p, 'jordan.lee@sampleledger.example');
    const name = await p.$('[data-oa-brands] fieldset input');
    await name.evaluate(e => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
    await p.$eval('[data-oa-save]', e => e.click());
    await sleep(200);
  } },
  { name: 'owner-view-as-notice', state: 'viewas', act: async p => {
    await openAccount(p, 'jordan.lee@sampleledger.example');
    await p.$eval('[data-oa-view-as]', e => e.click());
    await sleep(700);
  } },
  { name: 'owner-back-to-accounts', contrast: false, state: 'signed', act: async p => {
    await openAccount(p, 'jordan.lee@sampleledger.example');
    await p.$eval('[data-owner-back]', e => e.click());
    await sleep(200);
  } },
  // Help requests
  { name: 'owner-help', state: 'signed', act: p => go(p, 'help') },
  { name: 'owner-help-resolved', state: 'signed', act: async p => {
    await go(p, 'help');
    await clickText(p, '[data-oh-list] .btn', 'Mark resolved');
    await sleep(700);
  } },
  { name: 'owner-help-open-account', contrast: false, state: 'signed', act: async p => {
    await go(p, 'help');
    await clickText(p, '[data-oh-list] .btn', 'Open account');
    await settleOwner(p, 'signed');
    await sleep(300);
  } },
  // Reports
  { name: 'owner-reports', state: 'signed', act: p => go(p, 'reports') },
  { name: 'owner-report-preview', state: 'signed', viewport: true, act: p => preview(p, 'Preview') },
  { name: 'owner-report-confirm', state: 'signed', viewport: true, act: async p => {
    await preview(p, 'Preview');
    await p.$eval('[data-or-send]', e => e.click());
    await sleep(150);
  } },
  { name: 'owner-report-sent', state: 'signed', viewport: true, act: async p => {
    await preview(p, 'Preview');
    await p.$eval('[data-or-send]', e => e.click());
    await p.$eval('[data-or-send]', e => e.click());
    await sleep(800);
  } },
  { name: 'owner-report-failed', state: 'signed', viewport: true, expectError: true, act: async p => {
    await go(p, 'reports');
    await p.evaluate(() => [...document.querySelectorAll('[data-or-rows] tr')].find(tr => /Failed/.test(tr.textContent)).querySelector('.owner__open').click());
    await sleep(500);
  } },
  // Today
  { name: 'owner-today', state: 'signed', act: p => go(p, 'today') },
  // empty, loading, error
  { name: 'owner-empty-accounts', state: 'empty' },
  { name: 'owner-empty-help', state: 'empty', act: p => go(p, 'help') },
  { name: 'owner-empty-reports', state: 'empty', act: p => go(p, 'reports') },
  { name: 'owner-loading', state: 'loading' },
  { name: 'owner-error-accounts', state: 'error', expectError: true },
  { name: 'owner-error-today', state: 'error', expectError: true, act: async p => { await go(p, 'today'); await sleep(200); } },
  // the account menu, and the rail's label tip
  { name: 'owner-menu', state: 'signed', viewport: true, act: async p => { await p.click('[data-account-button]'); await sleep(150); } },
  { name: 'owner-rail-tip', state: 'signed', viewport: true, widths: [768], act: async p => { await p.keyboard.press('Shift'); await p.focus('.shell__nav a[data-nav-section="help"]'); await sleep(150); } },
];
