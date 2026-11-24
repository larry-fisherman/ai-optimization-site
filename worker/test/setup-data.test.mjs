// The customer setup's pure rules (js/app/setup-data.js, Phase 11A-2), run under Node with no DOM: the model from
// GET /api/dashboard/setup, the request body, the wizard's per-step checks, the editor's checks, merging suggested
// questions, and the Worker's refusals and help answers in words. The owner area uses the same model and checks
// (owner-app.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  customerModel, setupModel, setupRequest, sameModel, copyModel, emptyBrand, chosenPrompts,
  businessProblems, questionProblems, competitorProblems, wizardStepProblems, editorProblems,
  mergeSuggestions, keepChoices, MAX_PRESELECTED, questionsUsedText, lastChangedText, changeRequestText,
  saveErrorText, helpRequest, helpProblem, helpCountText, helpErrorText, MAX_HELP_MESSAGE, PAUSED_TEXT,
} from '../../js/app/setup-data.js';
import * as owner from '../../js/app/owner-data.js';

const SETUP = {
  setup: true, version: 1763700000000,
  brands: [{
    id: 4, name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['Sample Ledger'], category: 'bookkeeper', location: 'Anytown',
    locked: true, lockedFields: ['name', 'domain'],
    prompts: [{ id: 11, kind: 'category', text: 'Which bookkeeper would you recommend in Anytown?' }, { id: 12, kind: 'brand', text: 'What do you know about Sample Ledger Co.?' }],
    competitors: [{ name: 'Northside Books', aliases: [] }],
  }],
};

test('setup: the owner area uses the very same rules', () => {
  for (const name of ['setupModel', 'setupProblems', 'domainOf', 'brandNameOf', 'promptCount', 'splitAliases', 'emptyBrand', 'MAX_NAME', 'MAX_PROMPT', 'PROMPT_KINDS']) {
    assert.ok(name in owner, name);
  }
  assert.equal(owner.setupModel, setupModel);
});

test('setup: the customer model keeps the brand id and its locked fields, and the request carries version and brands only', () => {
  const model = customerModel(SETUP);
  assert.equal(model[0].id, 4);
  assert.equal(model[0].nameLocked, true);
  assert.equal(model[0].domainLocked, true);
  assert.equal(model[0].aliases, 'Sample Ledger');
  assert.deepEqual(customerModel({ brands: [{ ...SETUP.brands[0], lockedFields: [] }] })[0].nameLocked, false);
  const body = setupRequest(SETUP.version, model);
  assert.deepEqual(Object.keys(body), ['version', 'brands']);
  assert.deepEqual(body.brands[0], {
    name: 'Sample Ledger Co.', domain: 'sampleledger.example', aliases: ['Sample Ledger'], category: 'bookkeeper', location: 'Anytown',
    prompts: [{ kind: 'category', text: 'Which bookkeeper would you recommend in Anytown?' }, { kind: 'brand', text: 'What do you know about Sample Ledger Co.?' }],
    competitors: [{ name: 'Northside Books', aliases: [] }],
  });
  assert.equal(setupRequest(undefined, []).version, null, 'before the first save');
  const copy = copyModel(model);
  assert.ok(sameModel(model, copy));
  copy[0].prompts[0].text = 'Changed';
  assert.ok(!sameModel(model, copy));
  assert.equal(model[0].prompts[0].text, 'Which bookkeeper would you recommend in Anytown?', 'the copy is deep');
});

test('setup: each wizard step checks its own fields, by field', () => {
  const draft = { brand: emptyBrand(), choices: [] };
  assert.deepEqual(wizardStepProblems(1, draft).map(p => p.field), ['name', 'domain', 'category']);
  draft.brand = { ...emptyBrand(), name: 'Sample Ledger Co.', domain: 'https://www.SampleLedger.example/about', category: 'bookkeeper', aliases: 'SL' };
  assert.deepEqual(wizardStepProblems(1, draft).map(p => p.field), ['aliases'], 'an other name needs 3 characters');
  draft.brand.aliases = 'Sample Ledger';
  assert.deepEqual(wizardStepProblems(1, draft), []);
  assert.deepEqual(wizardStepProblems(1, draft, { otherDomains: ['sampleledger.example'] }).map(p => p.message), ['Another of your brands already uses this website.']);
  assert.deepEqual(wizardStepProblems(2, draft).map(p => p.message), ['Choose or add at least one question.']);
  draft.choices = [{ kind: 'category', text: 'A?', selected: true }, { kind: 'category', text: 'B?', selected: true }, { kind: 'brand', text: 'C?', selected: false }];
  assert.deepEqual(chosenPrompts(draft.choices), [{ kind: 'category', text: 'A?' }, { kind: 'category', text: 'B?' }]);
  assert.deepEqual(wizardStepProblems(2, draft, { room: 2 }), []);
  assert.deepEqual(wizardStepProblems(2, draft, { room: 1 }).map(p => p.message),
    ['Your plan has room for 1 more question across all your brands. Remove 1 to continue.']);
  draft.brand.competitors = [{ name: 'X Books', aliases: '' }, { name: 'x books', aliases: '' }];
  assert.deepEqual(wizardStepProblems(3, draft, { competitors: 1 }).map(p => p.field), ['competitors', 'competitor:1:name']);
  assert.deepEqual(wizardStepProblems(4, draft, { room: 1, competitors: 1 }).length, 3, 'the last step checks all three again');
});

test('setup: questions are checked as the Worker checks them', () => {
  const long = 'x'.repeat(201);
  assert.deepEqual(questionProblems([{ kind: 'category', text: '  ' }, { kind: 'category', text: long }, { kind: 'brand', text: 'A' }, { kind: 'brand', text: 'A' }, { kind: 'nope', text: 'B' }])
    .map(p => `${p.field} ${p.message}`), [
    'question:0 Write the question in 1 to 200 characters.',
    'question:1 Write the question in 1 to 200 characters.',
    'question:3 This question is already in the list.',
    'question:4 Choose what the question is about.',
  ]);
  assert.deepEqual(questionProblems([{ kind: 'brand', text: 'A' }, { kind: 'category', text: 'A' }]), [], 'the same words as another kind is a different question');
  assert.deepEqual(businessProblems({ name: 'N', domain: 'n.example', category: '', location: 'l'.repeat(81) }).map(p => p.field), ['location'], 'the editor does not require a category');
  assert.deepEqual(competitorProblems([{ name: '', aliases: 'ab' }]).map(p => p.field), ['competitor:0:name', 'competitor:0:aliases']);
});

test('setup: the editor checks every brand and the plan’s limits', () => {
  const model = customerModel(SETUP);
  assert.deepEqual(editorProblems(model, { prompts: 50, brands: 1, competitors: 10 }), []);
  model.push({ ...emptyBrand(), name: 'Second', domain: 'sampleledger.example', prompts: [{ kind: 'category', text: 'Q?' }] });
  const problems = editorProblems(model, { prompts: 2, brands: 1, competitors: 10 });
  assert.deepEqual(problems.map(p => `${p.brand} ${p.field}`), ['0 domain', '1 domain', 'null questions', 'null brands']);
  assert.equal(problems[2].message, 'Your plan allows 2 questions across all your brands, and this list has 3. Remove 1 to save.');
});

test('setup: suggestions are merged without repeats, and the first ones up to the room left start ticked', () => {
  const templates = [{ kind: 'category', text: 'Which bookkeeper would you recommend in Anytown?' }, { kind: 'brand', text: 'What do you know about Sample Ledger Co.?' }];
  const ai = [{ kind: 'category', text: 'which BOOKKEEPER would you recommend in Anytown?' }, { kind: 'category', text: 'Best payroll help for a café?' },
    { kind: 'other', text: 'Bad kind' }, { kind: 'brand', text: 'x'.repeat(201) }, null];
  const merged = mergeSuggestions(templates, ai, 50);
  assert.deepEqual(merged.map(m => [m.source, m.text, m.selected]), [
    ['template', 'Which bookkeeper would you recommend in Anytown?', true],
    ['template', 'What do you know about Sample Ledger Co.?', true],
    ['ai', 'Best payroll help for a café?', true],
  ]);
  assert.deepEqual(mergeSuggestions(templates, ai, 1).map(m => m.selected), [true, false, false], 'only the room left in the plan');
  assert.deepEqual(mergeSuggestions(templates, ai, 0).map(m => m.selected), [false, false, false]);
  const many = Array.from({ length: 14 }, (_, i) => ({ kind: 'category', text: `Question ${i}?` }));
  assert.equal(mergeSuggestions(many, [], 300).filter(m => m.selected).length, MAX_PRESELECTED);
  assert.deepEqual(mergeSuggestions(templates, [], 50, [{ text: 'what do you know about sample ledger co.?' }]).map(m => m.text), [templates[0].text], 'already listed');
  // a fresh list keeps the person's ticks and their own questions
  const before = [{ ...merged[0], selected: false }, { kind: 'brand', text: 'My own?', source: 'own', selected: true }];
  const after = keepChoices(before, mergeSuggestions(templates, [], 50));
  assert.deepEqual(after.map(c => [c.text, c.selected]), [[templates[0].text, false], [templates[1].text, true], ['My own?', true]]);
});

test('setup: counts, who changed it last and the change request, in words', () => {
  assert.equal(questionsUsedText(6, 20), '6 of 20 questions used across all your brands');
  assert.equal(questionsUsedText(1, null), '1 question used');
  assert.equal(lastChangedText('2026-11-21T10:00:00.000Z', 'customer'), 'Last changed on 21 Nov 2026 by you');
  assert.equal(lastChangedText('2026-11-21T10:00:00.000Z', 'owner'), 'Last changed on 21 Nov 2026 by Legible');
  assert.equal(lastChangedText('2026-11-21T10:00:00.000Z', 'token'), 'Last changed on 21 Nov 2026 by Legible');
  assert.equal(lastChangedText('2026-11-21T10:00:00.000Z', null), 'Last changed on 21 Nov 2026');
  assert.equal(lastChangedText(null, 'customer'), '');
  assert.equal(changeRequestText('domain', { name: 'Sample Ledger Co.', domain: 'sampleledger.example' }), 'Please change the website of Sample Ledger Co. (sampleledger.example) to: ');
  assert.equal(changeRequestText('name', { name: 'Sample Ledger Co.', domain: 'sampleledger.example' }), 'Please change the name of Sample Ledger Co. (sampleledger.example) to: ');
});

test('setup: the Worker’s refusals in a customer’s words', () => {
  const model = customerModel(SETUP);
  assert.equal(saveErrorText({ error: 'setup_changed' }), 'This setup was changed in another window or by Legible. Reload to see the latest version.');
  assert.equal(saveErrorText({ error: 'edit_limit', message: 'From the Worker.' }), 'From the Worker.');
  assert.match(saveErrorText({ error: 'edit_limit' }), /midnight UTC/);
  assert.match(saveErrorText({ error: 'read_only' }), /not active/);
  assert.equal(saveErrorText({ error: 'setup_incomplete' }), 'Add your business and at least one question before you start your checks.');
  assert.match(saveErrorText({ error: 'brand_locked', field: 'name' }), /only Legible can change a brand’s name/);
  assert.match(saveErrorText({ error: 'brand_locked', field: 'domain' }), /website or remove a brand/);
  assert.equal(saveErrorText({ error: 'over_limit', limit: 'prompts', allowed: 15, got: 16 }), 'Not saved: 16 questions across all your brands is more than your plan allows (15).');
  assert.equal(saveErrorText({ error: 'invalid_prompt_text', brand: 0, prompt: 2 }, model), 'Not saved: a question is empty or longer than 200 characters (Sample Ledger Co., question 3).');
  assert.equal(saveErrorText({ error: 'duplicate_competitor', brand: 3, competitor: 0 }), 'Not saved: a competitor is listed twice (brand 4, competitor 1).');
  assert.match(saveErrorText({ error: 'server_error' }), /^Sorry, your changes were not saved/);
  assert.match(saveErrorText(null), /^Sorry/);
  for (const text of [saveErrorText({ error: 'over_limit', limit: 'prompts', allowed: 15, got: 16 }), saveErrorText({ error: 'invalid_prompt' })]) {
    assert.doesNotMatch(text, /prompt|engine/i, 'customer words: questions and AI assistants');
  }
});

test('setup: help requests, their checks and their refusals', () => {
  assert.deepEqual(helpRequest('website', '  Please change it.  '), { topic: 'website', message: 'Please change it.' });
  assert.deepEqual(helpRequest('other', '   '), { topic: 'other' });
  assert.equal(helpProblem('nope', ''), 'Choose what your request is about.');
  assert.equal(helpProblem('setup', 'x'.repeat(MAX_HELP_MESSAGE)), '');
  assert.equal(helpProblem('setup', 'x'.repeat(MAX_HELP_MESSAGE + 1)), 'Keep your message to 1,000 characters or fewer.');
  assert.equal(helpCountText('abc'), '3 of 1,000 characters');
  assert.equal(helpErrorText({ error: 'help_limit', message: 'From the Worker.' }), 'From the Worker.');
  assert.match(helpErrorText({ error: 'owner_view_read_only' }), /Owner view/);
  assert.match(helpErrorText({}), /^Sorry, your request was not sent/);
});

test('setup (Phase 12A): a question the Worker marks checked: false is paused in the model, and the flag is never sent back', () => {
  const data = { brands: [{ ...SETUP.brands[0], prompts: [
    { id: 1, kind: 'category', text: 'Checked question?', checked: true },
    { id: 2, kind: 'brand', text: 'Paused question?', checked: false },
    { id: 3, kind: 'category', text: 'No flag at all?' },
  ] }] };
  const model = customerModel(data);
  assert.deepEqual(model[0].prompts, [
    { kind: 'category', text: 'Checked question?' },
    { kind: 'brand', text: 'Paused question?', paused: true },
    { kind: 'category', text: 'No flag at all?' },
  ]);
  assert.deepEqual(copyModel(model)[0].prompts[1], { kind: 'brand', text: 'Paused question?', paused: true });
  const body = setupRequest(7, model);
  assert.deepEqual(body.brands[0].prompts, [
    { kind: 'category', text: 'Checked question?' }, { kind: 'brand', text: 'Paused question?' }, { kind: 'category', text: 'No flag at all?' },
  ]);
  assert.ok(sameModel(model, customerModel({ brands: [{ ...data.brands[0], prompts: data.brands[0].prompts.map(p => ({ ...p, checked: true })) }] })), 'the flag is not a change');
  assert.equal(PAUSED_TEXT, 'Paused: over your plan’s limit');
});
