// The owner area's pure helpers (js/app/owner-data.js), run under Node with no DOM: sorting and filtering the
// accounts table, the setup form's model, checks and body, the Worker's errors in words, the recent checks table,
// the notes body, the send confirm step and the digest rows. The DOM wiring (owner.js, owner-accounts.js,
// owner-reports.js) needs a browser; see README, Owner area.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectedText, brandNameOf, withOpenHelp, helpFlag, setupByText, helpTopicLabel, helpLine, helpState, MAX_NAME,
  formatUsd, formatWhen, monthName, statusLabel, isRunning, latestReportText, usedOf, planName,
  sortAccounts, nextSort, filterAccounts, SORT_KEYS,
  setupModel, setupBody, setupProblems, promptCount, domainOf, splitAliases, emptyBrand, saveErrorText,
  checkTable, checkCountText, answerCountText, earlierPlainText, notesBody, linesOf, recentMonths, sendStep, canSend, digestRows, digestDays,
  billedByStripe, planSourceText, pausedFlag, checksStateText, checksButtonText, checksConfirmText, checksDoneText, STRIPE_PAUSE_NOTE,
} from '../../js/app/owner-data.js';

const ACCOUNTS = [
  { id: 1, email: 'b@brand.test', tier: 'pro', status: 'canceled', lastCheckAt: '2026-11-18T06:00:00.000Z', spendUsd: 12.5 },
  { id: 2, email: 'A@brand.test', tier: 'starter', status: 'active', lastCheckAt: null, spendUsd: 0 },
  { id: 3, email: 'c@other.test', tier: 'growth', status: 'past_due', lastCheckAt: '2026-11-19T06:00:00.000Z', spendUsd: 3 },
];

test('owner: money, times, months, statuses and counts as text', () => {
  assert.deepEqual([formatUsd(0), formatUsd(0.004), formatUsd(0.25), formatUsd(12.3), formatUsd('x')], ['$0.00', '<$0.01', '$0.25', '$12.30', '$0.00']);
  assert.equal(formatWhen('2026-11-19T06:05:00.000Z'), '19 Nov 2026, 06:05 UTC');
  assert.equal(formatWhen(null), 'Never');
  assert.equal(formatWhen('nonsense'), 'Never');
  assert.deepEqual([monthName('2026-11'), monthName('2026-13'), monthName(undefined)], ['November 2026', '2026-13', '']);
  assert.deepEqual([statusLabel('past_due'), statusLabel('canceled'), statusLabel('new_one')], ['Past due', 'Cancelled', 'new_one']);
  assert.deepEqual(['active', 'trialing', 'past_due', 'canceled', 'unpaid'].map(isRunning), [true, true, true, false, false]);
  assert.equal(latestReportText({ month: '2026-10', status: 'draft' }), 'Draft, October 2026');
  assert.equal(latestReportText(null), 'None');
  assert.deepEqual([usedOf(12, 15), usedOf(3, null)], ['12 of 15', '3']);
  assert.deepEqual([planName('pro'), planName('enterprise'), planName(undefined)], ['Pro', 'Enterprise', '']);
});

test('owner: the accounts table sorts by plan, status, last check and spend, and a second click reverses', () => {
  const ids = (key, dir) => sortAccounts(ACCOUNTS, key, dir).map(a => a.id);
  assert.deepEqual(ids('plan', 'ascending'), [2, 3, 1]);
  assert.deepEqual(ids('plan', 'descending'), [1, 3, 2]);
  assert.deepEqual(ids('status', 'ascending'), [2, 3, 1], 'running statuses first');
  assert.deepEqual(ids('lastCheck', 'ascending'), [2, 1, 3], 'never checked first');
  assert.deepEqual(ids('lastCheck', 'descending'), [3, 1, 2]);
  assert.deepEqual(ids('spend', 'descending'), [1, 3, 2]);
  assert.deepEqual(ids('email', 'ascending'), [2, 1, 3], 'any case');
  assert.deepEqual(ids('nope'), [2, 1, 3], 'an unknown key sorts by address');
  assert.deepEqual(ACCOUNTS.map(a => a.id), [1, 2, 3], 'a copy: the list itself is not reordered');
  assert.deepEqual(SORT_KEYS, ['email', 'plan', 'status', 'lastCheck', 'spend']);
  let s = nextSort(null, 'spend');
  assert.deepEqual(s, { key: 'spend', dir: 'ascending' });
  s = nextSort(s, 'spend');
  assert.deepEqual(s, { key: 'spend', dir: 'descending' });
  assert.deepEqual(nextSort(s, 'plan'), { key: 'plan', dir: 'ascending' });
});

test('owner: the filter matches every word typed against address, plan, status and id', () => {
  const ids = text => filterAccounts(ACCOUNTS, text).map(a => a.id);
  assert.deepEqual(ids(''), [1, 2, 3]);
  assert.deepEqual(ids('  '), [1, 2, 3]);
  assert.deepEqual(ids('brand.test'), [1, 2]);
  assert.deepEqual(ids('a@BRAND'), [2]);
  assert.deepEqual(ids('pro'), [1]);
  assert.deepEqual(ids('past due'), [3], 'the status in words');
  assert.deepEqual(ids('cancelled brand'), [1]);
  assert.deepEqual(ids('#3'), [3]);
  assert.deepEqual(ids('nothing'), []);
});

const ACCOUNT = {
  brands: [{
    id: 1, name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['Sample Ledger', 'SLC Books'],
    prompts: [{ id: 5, kind: 'category', text: 'Which bookkeepers?' }, { id: 6, kind: 'brand', text: 'What about Sample Ledger?' }],
    competitors: [{ id: 9, name: 'Example Books', aliases: ['Ex Books'] }],
  }],
};
const LIMITS = { prompts: 3, brands: 1, competitors: 1, engines: 3 };

test('owner: the setup form’s model round-trips into the body the token API takes', () => {
  const model = setupModel(ACCOUNT);
  assert.deepEqual(model, [{
    name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: 'Sample Ledger, SLC Books', category: '', location: '',
    prompts: [{ kind: 'category', text: 'Which bookkeepers?' }, { kind: 'brand', text: 'What about Sample Ledger?' }],
    competitors: [{ name: 'Example Books', aliases: 'Ex Books' }],
  }]);
  assert.equal(promptCount(model), 2);
  model[0].aliases = ' Sample Ledger ,, SLC Books ,';
  model[0].prompts[0].text = '  Which bookkeepers?  ';
  assert.deepEqual(setupBody(7, model), {
    accountId: 7,
    brands: [{
      name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['Sample Ledger', 'SLC Books'], category: '', location: '',
      prompts: [{ kind: 'category', text: 'Which bookkeepers?' }, { kind: 'brand', text: 'What about Sample Ledger?' }],
      competitors: [{ name: 'Example Books', aliases: ['Ex Books'] }],
    }],
  });
  assert.deepEqual(setupBody(7, [], true), { accountId: 7, brands: [], confirmEmpty: true });
  assert.deepEqual(setupModel(null), []);
  assert.deepEqual(splitAliases(' a , ,b '), ['a', 'b']);
  assert.deepEqual([domainOf('https://www.Brand.com/about'), domainOf('brand'), domainOf('a.b'), domainOf('x.example')], ['brand.com', null, null, 'x.example']);
});

test('owner: the setup form’s checks mirror the token API’s rules and the plan limits', () => {
  assert.deepEqual(setupProblems(setupModel(ACCOUNT), LIMITS), []);
  const model = setupModel(ACCOUNT);
  model[0].prompts.push({ kind: 'category', text: 'Which bookkeepers?' }, { kind: 'category', text: '' });
  model[0].competitors.push({ name: 'example books', aliases: 'ab' });
  model.push({ ...emptyBrand(), name: 'Second', domain: 'sampleledger.example' });
  const problems = setupProblems(model, LIMITS).map(p => `${p.where}: ${p.message}`);
  assert.deepEqual(problems, [
    'Brands: 2 brands; the plan allows 1.',
    'Questions: 4 questions; the plan allows 3 across all brands.',
    'Brand 1 (Sample Ledger Co.), question 3: The same question is listed twice.',
    'Brand 1 (Sample Ledger Co.), question 4: The question must be 1 to 200 characters.',
    'Brand 1 (Sample Ledger Co.): 2 competitors; the plan allows 1 per brand.',
    'Brand 1 (Sample Ledger Co.), competitor 2: The same competitor is listed twice.',
    'Brand 1 (Sample Ledger Co.), competitor 2: Other spellings: “ab” must be 3 to 80 characters.',
    'Brand 2 (Second): Another brand already has the domain sampleledger.example.',
  ]);
  const bad = [{ ...emptyBrand(), domain: 'not a domain', prompts: [{ kind: 'other', text: 'x' }] }];
  assert.deepEqual(setupProblems(bad, null).map(p => p.message), [
    'The name must be 1 to 80 characters.', 'The domain must be a site address such as brand.com.', 'Choose what the question is about.',
  ]);
});

test('owner: the Worker’s refusals in words, with where they are', () => {
  assert.equal(saveErrorText({ error: 'over_limit', limit: 'prompts', allowed: 15, got: 16 }), 'Not saved: 16 questions is over the plan’s 15.');
  assert.equal(saveErrorText({ error: 'invalid_prompt_text', brand: 0, prompt: 2 }), 'Not saved: a question is empty or longer than 200 characters (brand 1, question 3).');
  assert.equal(saveErrorText({ error: 'invalid_month' }), 'Not saved: the month must be this month or an earlier one.');
  assert.equal(saveErrorText({ error: 'something_new' }), 'Not saved: the Worker said “something_new”.');
  assert.equal(saveErrorText(null), 'Not saved: the Worker did not answer.');
});

test('owner: recent web search checks per engine, the plan’s engines first; plain and NULL-mode rows are not counted', () => {
  const rows = [
    { engine: 'openai', mode: 'plain', status: 'ok', n: 10 },
    { engine: 'anthropic', mode: 'search', status: 'ok', n: 4 },
    { engine: 'anthropic', mode: 'search', status: 'failed', n: 1 },
    { engine: 'anthropic', mode: null, status: 'skipped', n: 2 },
    { engine: 'retired', mode: 'plain', status: 'ok', n: 1 },
  ];
  const labels = [{ id: 'anthropic', label: 'Claude' }, { id: 'openai', label: 'ChatGPT (via API)' }, { id: 'gemini', label: 'Gemini' }];
  const t = checkTable(rows, ['anthropic', 'openai', 'gemini'], labels);
  assert.deepEqual(t.map(r => r.label), ['Claude', 'ChatGPT (via API)', 'Gemini'], 'an engine with only plain rows is not added');
  assert.deepEqual(t[0].search, { ok: 4, failed: 1, skipped: 0 });
  assert.deepEqual(t[1].search, { ok: 0, failed: 0, skipped: 0 });
  assert.ok(t.every(r => !('plain' in r)));
  assert.equal(checkCountText(t[0].search), '4 ok · 1 failed · 0 skipped');
  // Phase 12C: answers beside the checks; a row without `answers` (an older Worker) counts one per check.
  assert.deepEqual(t[0].answers, { ok: 4, failed: 1, skipped: 0 });
  const runs = checkTable([{ engine: 'anthropic', mode: 'search', status: 'ok', n: 4, answers: 12 }, { engine: 'anthropic', mode: 'search', status: 'failed', n: 1, answers: 3 },
    { engine: 'anthropic', mode: 'plain', status: 'ok', n: 2, answers: 2 }], ['anthropic'], labels);
  assert.deepEqual([runs[0].search, runs[0].answers], [{ ok: 4, failed: 1, skipped: 0 }, { ok: 12, failed: 3, skipped: 0 }]);
  assert.equal(answerCountText(runs[0].answers), 'Answers: 12 · 3 · 0');
  assert.equal(earlierPlainText(12), '12 earlier checks without web search, not shown.');
  assert.equal(earlierPlainText(1), '1 earlier check without web search, not shown.');
  assert.equal(earlierPlainText(0), '');
});

test('owner: the notes body: one item per line, a review only with a verdict and text', () => {
  assert.deepEqual(linesOf(' a \n\n b\n'), ['a', 'b']);
  assert.deepEqual(notesBody(3, '2026-11', 'One.\n\nTwo.', 'First.', [
    { engine: 'anthropic', status: 'correct', text: ' Right. ' },
    { engine: 'openai', status: '', text: 'ignored' },
    { engine: 'gemini', status: 'outdated', text: '  ' },
  ]), { brandId: 3, month: '2026-11', readability: ['One.', 'Two.'], recommendations: ['First.'], descriptions: [{ engine: 'anthropic', status: 'correct', text: 'Right.' }] });
  assert.deepEqual(recentMonths(Date.UTC(2026, 1, 10), 4), ['2026-02', '2026-01', '2025-12', '2025-11']);
});

test('owner: Send asks first; cancel or anything else puts it back; only drafts can be sent', () => {
  assert.equal(sendStep('idle', 'press'), 'confirm');
  assert.equal(sendStep('confirm', 'press'), 'send');
  assert.equal(sendStep('confirm', 'cancel'), 'idle');
  assert.equal(sendStep('confirm', 'reset'), 'idle');
  assert.deepEqual(['draft', 'sending', 'sent', 'failed'].map(status => canSend({ status })), [true, true, false, false]);
  assert.equal(canSend(null), false);
});

test('owner: the digest lines as label and value rows, and the two days offered', () => {
  assert.deepEqual(digestRows(['Daily checks for 2026-11-19 (UTC)', 'Checks: 15 (ok 15, failed 0, skipped 0)', 'That is above 7000 operations in a day: it is time to move to Workers Paid.', 'No colon here']), [
    { label: 'Checks', value: '15 (ok 15, failed 0, skipped 0)' },
    { label: 'That is above 7000 operations in a day', value: 'it is time to move to Workers Paid.' },
    { label: '', value: 'No colon here' },
  ]);
  assert.deepEqual(digestRows([]), []);
  assert.deepEqual(digestDays(Date.UTC(2026, 10, 1, 2)), ['2026-11-01', '2026-10-31']);
});

// --- Phase 11A-1: category and location, who set the account up, help requests ---

test('owner: a brand’s category and location round-trip; "" clears; over 80 characters is a problem before saving', () => {
  const model = setupModel({ brands: [{ ...ACCOUNT.brands[0], category: 'bookkeepers', location: 'Anytown' }] });
  assert.deepEqual([model[0].category, model[0].location], ['bookkeepers', 'Anytown']);
  model[0].category = '  small business bookkeepers ';
  model[0].location = '';
  const body = setupBody(7, model);
  assert.deepEqual([body.brands[0].category, body.brands[0].location], ['small business bookkeepers', '']);
  assert.deepEqual(setupBody(7, [{ ...emptyBrand(), name: 'A', domain: 'a.example' }]).brands[0], { name: 'A', domain: 'a.example', aliases: [], category: '', location: '', prompts: [], competitors: [] });
  assert.deepEqual(setupProblems(model, LIMITS), []);
  model[0].category = 'c'.repeat(MAX_NAME + 1);
  model[0].location = 'l'.repeat(MAX_NAME + 1);
  assert.deepEqual(setupProblems(model, LIMITS).map(p => p.message), [
    'What the business does must be at most 80 characters.', 'Where its customers are must be at most 80 characters.',
  ]);
  assert.equal(saveErrorText({ error: 'invalid_brand_location', brand: 0 }), 'Not saved: where its customers are must be at most 80 characters (brand 1).');
  assert.equal(saveErrorText({ error: 'help_not_found' }), 'Not saved: that request is already resolved.');
});

test('owner: who set the account up, in words', () => {
  const at = '2026-11-21T10:00:00.000Z';
  assert.equal(setupByText('customer', at), 'Set up by the customer, on 21 Nov 2026, 10:00 UTC');
  assert.equal(setupByText('owner', Date.parse(at)), 'Set up by Legible, on 21 Nov 2026, 10:00 UTC');
  assert.equal(setupByText('token', at), 'Set up by the admin tool, on 21 Nov 2026, 10:00 UTC');
  assert.equal(setupByText(null, at), 'Set up on 21 Nov 2026, 10:00 UTC', 'saved before 0011: not known who');
  assert.equal(setupByText('customer', null), 'Not yet');
});

test('owner: the help flag and filter, and a request’s lines', () => {
  const accounts = [{ id: 1, helpOpen: 0 }, { id: 2, helpOpen: 2 }, { id: 3, helpOpen: 1 }, { id: 4 }];
  assert.deepEqual(withOpenHelp(accounts).map(a => a.id), [2, 3]);
  assert.deepEqual(withOpenHelp(null), []);
  assert.deepEqual([helpFlag(0), helpFlag(1), helpFlag(3), helpFlag(undefined)], ['', 'Help requested', 'Help requested (3)', '']);
  assert.deepEqual(['setup', 'questions', 'website', 'other', 'new'].map(helpTopicLabel), ['Setting up', 'Questions', 'Name or website change', 'Something else', 'new']);
  const r = { id: 5, accountId: 2, email: 'a@brand.test', topic: 'website', message: 'Hi', createdAt: '2026-11-20T09:30:00.000Z', resolvedAt: null };
  assert.equal(helpLine(r), 'Name or website change · 20 Nov 2026, 09:30 UTC');
  assert.equal(helpLine(r, true), 'a@brand.test (#2) · Name or website change · 20 Nov 2026, 09:30 UTC');
  assert.deepEqual([helpState(r), helpState({ ...r, resolvedAt: '2026-11-21T08:00:00.000Z' })], ['Open', 'Resolved on 21 Nov 2026, 08:00 UTC']);
});

test('owner: the setup body carries the version it was loaded with; a stale save and a name clash in words; a brand name as the Worker stores it', () => {
  const model = setupModel(ACCOUNT);
  assert.equal(setupBody(7, model, false, 1763000000000).version, 1763000000000);
  assert.equal(setupBody(7, model, false, null).version, null, 'an account not set up yet');
  assert.ok(!('version' in setupBody(7, model)), 'none given: none sent');
  assert.equal(saveErrorText({ error: 'setup_changed' }),
    'Not saved: the setup was changed after this page loaded it (by the customer, or in another window or tab); reload the account to see the latest version, then make your change again.');
  assert.equal(saveErrorText({ error: 'duplicate_brand_name' }), 'Not saved: another brand of this account already has that name.');
  assert.deepEqual([brandNameOf('  Sample   Ledger Group '), brandNameOf(''), brandNameOf('   '), brandNameOf('x'.repeat(81)), brandNameOf('x'.repeat(80)).length],
    ['Sample Ledger Group', null, null, null, 80]);
});

test('owner (Phase 12A): the projected spend and its share of the plan price; none before day 3; Enterprise without a share', () => {
  assert.equal(projectedText(81.1, 149), 'Projected $81.10, 54% of the $149 price');
  assert.equal(projectedText(0, 69), 'Projected $0.00, 0% of the $69 price');
  assert.equal(projectedText(400, 349), 'Projected $400.00, 115% of the $349 price');
  assert.equal(projectedText(81.1, null), 'Projected $81.10');
  for (const none of [null, undefined]) assert.equal(projectedText(none, 149), 'Projection from day 3');
});

test('plan and checks (2026-12-07): the plan’s source, the paused flag, the button, confirm and answer texts, the Stripe note', () => {
  const billed = { id: 2, tier: 'growth', customerId: 'cus_x', paused: false };
  const byHand = { id: 1, tier: 'starter', customerId: null, paused: true };
  assert.deepEqual([billedByStripe(billed), billedByStripe(byHand), billedByStripe(null)], [true, false, false]);
  assert.deepEqual([planSourceText(billed), planSourceText(byHand)], ['Billed by Stripe', 'Set by Legible']);
  assert.deepEqual([pausedFlag(byHand), pausedFlag(billed), pausedFlag({ paused: 'true' }), pausedFlag(null)], ['Checks paused', '', '', '']);
  assert.deepEqual([checksButtonText(false), checksButtonText(true)], ['Pause checks', 'Resume checks']);
  assert.equal(checksStateText(false), 'Checks are running.');
  assert.equal(checksStateText(true), 'Checks are paused: none run and nothing is spent until you resume them.');
  assert.ok(checksConfirmText(false).startsWith('Pause this account’s checks?') && checksConfirmText(false).endsWith('Press Confirm to pause them.'));
  assert.ok(checksConfirmText(true).startsWith('Resume this account’s checks?') && checksConfirmText(true).endsWith('Press Confirm to resume them.'));
  assert.deepEqual([checksDoneText(true), checksDoneText(false)], ['Checks paused.', 'Checks resumed: they start again from the next check day.']);
  assert.equal(STRIPE_PAUSE_NOTE, 'Pausing stops checks here; Stripe keeps billing. To stop billing, cancel or pause the subscription in Stripe.');
});
