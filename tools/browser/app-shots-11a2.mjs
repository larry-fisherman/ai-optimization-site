// The Phase 11A-2 self-serve screens, shared by app-screens.mjs (SET=11a2), app-contrast.mjs (--11a2) and axe.mjs
// (--11a2): each is a fixture state (app-fixtures.mjs), a section, and `act`, the steps a person takes from there
// (typing into the guided setup, editing a question, opening the help request…). `viewport`: a dialog over the page,
// shot at the screen's size; `widths`: only these widths.
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Clicks the first visible element matching `sel` whose text starts with `text`.
const clickText = (p, sel, text) => p.evaluate((sel, text) => {
  const el = [...document.querySelectorAll(sel)].find(e => e.offsetParent !== null && e.textContent.trim().startsWith(text));
  if (!el) throw new Error(`no ${sel} "${text}"`);
  el.click();
}, sel, text);
// A click through the element itself (a fixed tab bar on phones may sit over a button the mouse would aim at).
const press = (p, sel) => p.$eval(sel, e => e.click());
const clear = handle => handle.evaluate(e => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });

const fillBusiness = async p => {
  await p.type('#wz-name', 'Sample Ledger Co.');
  await p.type('#wz-domain', 'www.sampleledger.example');
  await p.type('#wz-category', 'bookkeeper');
  await p.type('#wz-location', 'Anytown');
  await p.type('#wz-aliases', 'Sample Ledger');
};
const next = async p => { await press(p, '[data-wizard-next]'); await sleep(250); };
const suggestions = p => p.waitForFunction(() => !document.querySelector('[data-wizard-step="2"]').classList.contains('is-loading'), { timeout: 6000 }).catch(() => {});
const toStep2 = async p => { await fillBusiness(p); await next(p); await suggestions(p); await sleep(200); };
const toStep3 = async p => {
  await toStep2(p);
  await next(p);
  for (const [name, other] of [['Northside Books', 'Northside'], ['Tally & Co', '']]) {
    await press(p, '[data-wizard-competitor-add]');
    const rows = await p.$$('[data-wizard-competitors] .row');
    const inputs = await rows[rows.length - 1].$$('input');
    await inputs[0].type(name);
    if (other) await inputs[1].type(other);
  }
};
const firstQuestion = p => p.$('.brand-panel .row--question textarea');
const editSomething = async p => { await (await firstQuestion(p)).type(' and payroll'); };
const save = async p => { await press(p, '[data-editor-save]'); await sleep(700); };
const openHelp = async p => { await press(p, '[data-view="help"] [data-help-open]'); await sleep(250); };

export const SHOTS_11A2 = [
  // the guided setup
  { name: 'setup-step1', state: 'setup' },
  { name: 'setup-step1-errors', state: 'setup', act: async p => { await p.type('#wz-domain', 'sample ledger'); await p.type('#wz-aliases', 'SL'); await next(p); } },
  { name: 'setup-step2-loading', state: 'setup-slow', act: async p => { await fillBusiness(p); await next(p); } },
  { name: 'setup-step2', state: 'setup', act: toStep2 },
  { name: 'setup-step2-own', state: 'setup', act: async p => { await toStep2(p); await p.type('#wz-own-text', 'Who does bookkeeping for florists in Anytown?'); await press(p, '[data-wizard-own-add]'); await sleep(150); } },
  { name: 'setup-step2-failed', expectError: true, state: 'setup-fail', act: async p => { await toStep2(p); await sleep(400); } },
  { name: 'setup-step2-errors', state: 'setup', act: async p => {
    await toStep2(p);
    for (const box of await p.$$('[data-wizard-step="2"] .choice__tick')) if (await box.evaluate(e => e.checked)) await box.evaluate(e => e.click());
    await next(p);
  } },
  { name: 'setup-step3', state: 'setup', act: toStep3 },
  { name: 'setup-step4', state: 'setup', act: async p => { await toStep3(p); await next(p); } },
  { name: 'setup-started', state: 'setup', act: async p => { await toStep3(p); await next(p); await next(p); await sleep(1500); } },
  { name: 'setup-owner-view', state: 'owner-setup' },
  // the question editor
  { name: 'editor', state: 'growth', section: 'questions' },
  { name: 'editor-unsaved', state: 'growth', section: 'questions', act: editSomething },
  { name: 'editor-suggest', state: 'growth', section: 'questions', act: async p => { await clickText(p, '.brand-panel .btn', 'Suggest more'); await sleep(1000); } },
  { name: 'editor-errors', state: 'growth', section: 'questions', act: async p => {
    await clear(await firstQuestion(p));
    await clickText(p, '.brand-panel .btn', 'Add a competitor');
    await save(p);
  } },
  { name: 'editor-plan-limit', expectError: true, state: 'limit', section: 'questions', act: async p => {
    await clickText(p, '.brand-panel .btn', 'Add your own question');
    const inputs = await p.$$('.brand-panel .row--question textarea');
    await inputs[inputs.length - 1].type('Who does payroll for florists in Anytown?');
    await save(p);
  } },
  { name: 'editor-save-limit', expectError: true, state: 'editlimit', section: 'questions', act: async p => { await editSomething(p); await save(p); } },
  { name: 'editor-stale', expectError: true, state: 'stale', section: 'questions', act: async p => { await editSomething(p); await save(p); } },
  { name: 'editor-saved', state: 'growth', section: 'questions', act: async p => { await editSomething(p); await save(p); await sleep(700); } },
  { name: 'editor-add-brand', state: 'growth', section: 'questions', act: async p => { await press(p, '[data-editor-add-brand]'); await sleep(300); } },
  // "Get help from Legible"
  { name: 'help-open', state: 'growth', section: 'help', viewport: true, act: openHelp },
  { name: 'help-change-name', state: 'growth', section: 'questions', viewport: true, act: async p => { await clickText(p, '.brand-panel .link-button', 'Ask Legible to change this'); await sleep(250); await p.keyboard.type('Sample Ledger & Payroll Co.'); } },
  { name: 'help-sent', state: 'growth', section: 'help', viewport: true, act: async p => {
    await openHelp(p);
    await p.type('#help-message', 'Can you explain why Gemini did not name us on Monday?');
    await press(p, '[data-help-send]');
    await sleep(800);
  } },
  { name: 'help-refused', expectError: true, state: 'editlimit', section: 'help', viewport: true, act: async p => { await openHelp(p); await press(p, '[data-help-send]'); await sleep(400); } },
  { name: 'help-sidebar', state: 'growth', section: 'overview', viewport: true, widths: [1440], act: async p => { await press(p, '.shell__nav [data-help-open]'); await sleep(250); } },
  // read-only, owner view, removed questions, the sidebar
  { name: 'readonly-questions', state: 'readonly', section: 'questions' },
  { name: 'owner-questions', state: 'owner', section: 'questions' },
  { name: 'results-removed', state: 'growth', section: 'results' },
  { name: 'see-past-results', contrast: false, state: 'growth', section: 'questions', viewport: true, act: async p => { await clickText(p, '[data-editor-removed] .link-button', 'See past results'); await sleep(1000); } },
  { name: 'sidebar-overview', state: 'growth', section: 'overview' },
  { name: 'sidebar-scrolled', contrast: false, state: 'growth', section: 'overview', viewport: true, widths: [1440, 768], act: async p => { await p.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)); await sleep(250); } },
];
