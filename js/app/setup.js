// The customer's own setup in the dashboard (Phase 11A-2, D13 as amended, D14 to D18), in the 11B shell:
// - the guided setup: four steps (your business; questions to check, with suggestions; competitors; check and
//   start), shown in place of the sections until the account is set up, and again (steps 1 to 3, then the check)
//   for "Add a brand" in Your questions, up to the plan's brand limit;
// - the question editor in Your questions: one panel per brand; the name and website shown locked with "Ask Legible
//   to change this" (only Legible changes them, D16 as amended); other names, what the business does, where its
//   customers are, the questions and the competitors editable; "Suggest more"; the plan's counters; Save changes and
//   Undo changes; who changed it last; the removed questions with "See past results";
// - "Get help from Legible": a modal <dialog> (like the answers sheet) with a topic and a message, reachable from
//   the sidebar, the Help section, the wizard and the editor.
// Calls: GET and POST /api/dashboard/setup, POST /api/dashboard/suggest, POST /api/dashboard/help (and nothing
// else). Every rule, limit and error text is in setup-data.js (pure, tested); this file wires them to the page.
//
// Rules kept (tests/test_site.py Dashboard): text goes in through textContent and form values only, never as HTML;
// no attribute is written (ARIA state through properties: ariaInvalid, ariaCurrent, ariaDescribedByElements); no
// link is set from data; nothing is stored. What is typed lives in memory only, so leaving the page loses it (the
// page says so). Customer text is never put in an attribute.
import { api } from './api.js';
import {
  CUSTOMER_KIND_LABELS, MAX_NAME, MAX_PROMPT, WIZARD_STEPS, PROMPT_KINDS,
  customerModel, copyModel, sameModel, emptyBrand, emptyCompetitor, promptCount, domainOf, brandNameOf,
  setupRequest, chosenPrompts, wizardStepProblems, editorProblems, mergeSuggestions, keepChoices,
  questionsUsedText, lastChangedText, changeRequestText, saveErrorText,
  helpRequest, helpProblem, helpCountText, helpErrorText, PAUSED_TEXT, setupScheduleText,
} from './setup-data.js';

const STEP_TITLES = Object.freeze(['Your business', 'Questions to check', 'Competitors (optional)', 'Check and start']);
const LOAD_FAILED = 'Sorry, your questions didn’t load. Refresh the page to try again.';
const SUGGEST_FAILED = 'Sorry, the suggested questions didn’t load. Add your own questions below, or go back a step and come here again to retry.';

let uidCount = 0;
const uid = prefix => `${prefix}-${++uidCount}`;

function make(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// A labelled text field: { box, input, error }. The label is visible unless `hiddenLabel`.
// `multiline`: a question's wording, which wraps (a one-line box would cut it off on a phone); Enter adds nothing the
// Worker keeps (it folds line breaks into spaces).
function textField(label, value, { max = MAX_NAME, hiddenLabel = false, hint = '', wide = false, multiline = false, onInput } = {}) {
  const box = make('div', `field${wide ? ' field--wide' : ''}`);
  const input = make(multiline ? 'textarea' : 'input', multiline ? 'field__input field__input--text' : 'field__input');
  if (multiline) input.rows = 1;
  else input.type = 'text';
  input.id = uid('f');
  input.maxLength = max;
  input.value = value || '';
  const lab = make('label', hiddenLabel ? 'visually-hidden' : 'field__label', label);
  lab.htmlFor = input.id;
  box.append(lab, input);
  const described = [];
  if (hint) {
    const h = make('p', 'field__hint', hint);
    box.appendChild(h);
    described.push(h);
  }
  const error = make('p', 'field__error');
  box.appendChild(error);
  described.push(error);
  describe(input, described);
  if (onInput) input.addEventListener('input', () => onInput(input.value));
  return { box, input, error };
}

// The field's description (its hint and its error), through element reflection where the browser has it; the
// error also sits right after the field.
function describe(input, els) {
  if ('ariaDescribedByElements' in input) input.ariaDescribedByElements = els;
}

function setError(input, error, message) {
  if (error) error.textContent = message || '';
  if (input) input.ariaInvalid = message ? 'true' : null;
}

// The alert summary over a form: a sentence and the problems as a list; empty when none.
function showAlert(box, problems, lead = 'Please check the following:') {
  if (!problems.length) { box.replaceChildren(); return; }
  const list = make('ul', 'form-alert__list');
  for (const p of problems) list.appendChild(make('li', '', p.message));
  box.replaceChildren(make('p', 'form-alert__title', lead), list);
}

function alertText(box, text, action) {
  const nodes = [make('p', 'form-alert__title', text)];
  if (action) nodes.push(action);
  box.replaceChildren(...nodes);
}

// Wires the setup, the editor and the help request inside `root` (main[data-app="dashboard"]).
// hooks: { isOwnerView(), announce(text), onSetupDone(), onSaved(), openResults(brandId, promptId) }.
export function initSetup(root, hooks) {
  const $ = sel => root.querySelector(sel);
  const help = initHelp(root, hooks);
  let data = null; // GET /api/dashboard/setup's answer
  let loadingSetup = null;

  async function fetchSetup() {
    if (!loadingSetup) {
      loadingSetup = api('/api/dashboard/setup').then(res => {
        if (res.ok && res.data && Array.isArray(res.data.brands) && res.data.limits) data = res.data;
        else throw new Error('setup_not_loaded');
        return data;
      }).finally(() => { loadingSetup = null; });
    }
    return loadingSetup;
  }

  const suggest = body => api('/api/dashboard/suggest', { method: 'POST', body });
  // When checks run, in the setup's words (Phase 12A-3): the plan's check days come from the overview on screen.
  const schedule = () => setupScheduleText(hooks.checkDays ? hooks.checkDays() : null);

  // ---------------------------------------------------------------- the guided setup

  const wz = {
    section: $('[data-wizard]'),
    form: $('[data-wizard-form]'),
    heading: $('[data-wizard-heading]'),
    count: $('[data-wizard-count]'),
    title: $('#wizard-title'),
    alert: $('[data-wizard-alert]'),
    back: $('[data-wizard-back]'),
    cancel: $('[data-wizard-cancel]'),
    next: $('[data-wizard-next]'),
    state: $('[data-wizard-state]'),
    lede: $('[data-wizard-lede]'),
    steps: [...root.querySelectorAll('[data-wizard-step]')],
    progress: [...root.querySelectorAll('[data-wizard-progress]')],
    mode: 'setup', // 'setup' (the first setup) or 'add' (a brand added from the editor)
    step: 1,
    draft: { brand: emptyBrand(), choices: [] },
    suggestKey: null,
    suggestTicket: 0,
    busy: false,
    rowRefs: new Map(), // field -> { input, error } for the dynamic rows
  };
  const fieldInputs = Object.create(null);
  for (const input of root.querySelectorAll('[data-wizard-field]')) {
    const name = input.getAttribute('data-wizard-field');
    fieldInputs[name] = input;
    input.addEventListener('input', () => {
      wz.draft.brand[name] = input.value;
      setError(input, $(`[data-wizard-error="${name}"]`), '');
    });
  }

  // What the plan leaves for this brand: questions (the limit less the other brands'), competitors per brand.
  function wizardCtx() {
    const limits = (data && data.limits) || { prompts: Infinity, brands: 1, competitors: 10 };
    const others = wz.mode === 'add' && data ? data.brands : [];
    const used = others.reduce((n, b) => n + (b.prompts || []).length, 0);
    return { room: limits.prompts - used, used, limit: limits.prompts, competitors: limits.competitors, otherDomains: others.map(b => b.domain) };
  }

  async function showWizard(mode = 'setup') {
    wz.mode = mode;
    wz.section.hidden = false;
    wz.state.textContent = '';
    wz.alert.replaceChildren();
    if (!data) {
      wz.state.textContent = 'Loading…';
      try {
        await fetchSetup();
      } catch (err) {
        console.error(err);
        wz.state.textContent = LOAD_FAILED;
        return;
      }
      wz.state.textContent = '';
    }
    const words = schedule();
    wz.lede.textContent = mode === 'add'
      ? 'Add another brand to check. Its questions count towards your plan’s questions across all your brands.'
      : words.lede;
    $('[data-wizard-questions-text]').textContent = words.questions;
    $('[data-wizard-start-note]').textContent = words.start;
    wz.cancel.hidden = mode !== 'add';
    $('[data-wizard-competitor-max]').textContent = String(data.limits.competitors || 10);
    goTo(1, false);
  }

  function resetWizard() {
    wz.draft = { brand: emptyBrand(), choices: [] };
    wz.suggestKey = null;
    wz.suggestTicket++;
    for (const [name, input] of Object.entries(fieldInputs)) {
      input.value = '';
      setError(input, $(`[data-wizard-error="${name}"]`), '');
    }
  }

  function hideWizard() {
    wz.section.hidden = true;
    wz.suggestTicket++;
  }

  function goTo(step, focus = true) {
    wz.step = step;
    wz.alert.replaceChildren();
    wz.steps.forEach(el => { el.hidden = Number(el.getAttribute('data-wizard-step')) !== step; });
    wz.progress.forEach(li => {
      const n = Number(li.getAttribute('data-wizard-progress'));
      li.ariaCurrent = n === step ? 'step' : null;
      li.classList.toggle('is-done', n < step);
    });
    wz.count.textContent = `Step ${step} of ${WIZARD_STEPS}`;
    wz.heading.textContent = STEP_TITLES[step - 1];
    wz.back.hidden = step === 1;
    wz.next.textContent = step < WIZARD_STEPS ? 'Next' : wz.mode === 'add' ? 'Add this brand' : 'Start checks';
    if (step === 2) {
      renderChoices();
      ensureSuggestions();
    }
    if (step === 3) renderCompetitors();
    if (step === 4) renderReview();
    if (focus) {
      wz.section.scrollIntoView({ block: 'start' });
      wz.title.focus();
    }
  }

  wz.back.addEventListener('click', () => { if (wz.step > 1) goTo(wz.step - 1); });
  wz.cancel.addEventListener('click', () => {
    hideWizard();
    resetWizard();
    showEditor();
    hooks.announce('Adding a brand was cancelled.');
    const add = $('[data-editor-add-brand]');
    if (add) add.focus();
  });
  wz.form.addEventListener('submit', e => {
    e.preventDefault();
    if (wz.busy) return;
    const problems = wizardStepProblems(wz.step, wz.draft, wizardCtx());
    if (showWizardProblems(problems)) return;
    if (wz.step < WIZARD_STEPS) goTo(wz.step + 1);
    else submitWizard();
  });

  // Each problem beside its field and in the summary; focus to the first field at fault. True when there were any.
  function showWizardProblems(problems) {
    for (const [name, input] of Object.entries(fieldInputs)) setError(input, $(`[data-wizard-error="${name}"]`), '');
    for (const ref of wz.rowRefs.values()) setError(ref.input, ref.error, '');
    for (const name of ['questions', 'competitors', 'own']) $(`[data-wizard-error="${name}"]`).textContent = '';
    let first = null;
    for (const p of problems) {
      if (fieldInputs[p.field]) {
        setError(fieldInputs[p.field], $(`[data-wizard-error="${p.field}"]`), p.message);
        first = first || fieldInputs[p.field];
      } else if (wz.rowRefs.has(p.field)) {
        const ref = wz.rowRefs.get(p.field);
        setError(ref.input, ref.error, p.message);
        first = first || ref.input;
      } else {
        const box = $(`[data-wizard-error="${p.field}"]`);
        if (box) box.textContent = p.message;
      }
    }
    showAlert(wz.alert, problems, problems.length === 1 ? 'Please check this before you go on:' : `Please check these ${problems.length} things before you go on:`);
    if (first) first.focus();
    else if (problems.length) wz.title.focus();
    return problems.length > 0;
  }

  // Step 2: the suggested questions, grouped by kind, each with a tick and its own editable text.
  function meterText() {
    const ctx = wizardCtx();
    const n = ctx.used + chosenPrompts(wz.draft.choices).length;
    const meter = $('[data-wizard-used]');
    meter.textContent = questionsUsedText(n, Number.isFinite(ctx.limit) ? ctx.limit : null);
    meter.classList.toggle('meter--over', Number.isFinite(ctx.limit) && n > ctx.limit);
  }

  function renderChoices() {
    wz.rowRefs = new Map();
    const lists = { category: $('[data-wizard-list="category"]'), brand: $('[data-wizard-list="brand"]') };
    lists.category.replaceChildren();
    lists.brand.replaceChildren();
    const counters = { category: 0, brand: 0 };
    let chosen = 0;
    wz.draft.choices.forEach(choice => {
      const n = ++counters[choice.kind];
      const chosenIndex = choice.selected ? chosen++ : -1;
      const li = make('li', `choice${choice.source === 'ai' ? ' choice--ai' : ''}`);
      const box = make('input', 'choice__tick');
      box.type = 'checkbox';
      box.id = uid('c');
      box.checked = choice.selected;
      const tickLabel = make('label', 'visually-hidden', schedule().tick(CUSTOMER_KIND_LABELS[choice.kind].toLowerCase(), n));
      tickLabel.htmlFor = box.id;
      const body = make('div', 'choice__body');
      const text = make('textarea', 'field__input field__input--text choice__text');
      text.rows = 1;
      text.id = uid('t');
      text.maxLength = MAX_PROMPT;
      text.value = choice.text;
      const textLabel = make('label', 'visually-hidden', `${CUSTOMER_KIND_LABELS[choice.kind]}, question ${n}, wording`);
      textLabel.htmlFor = text.id;
      const error = make('p', 'field__error');
      describe(text, [error]);
      body.append(textLabel, text);
      if (choice.source === 'ai') body.appendChild(make('span', 'tag tag--ai', 'Suggested automatically'));
      if (choice.source === 'own') body.appendChild(make('span', 'tag', 'Your question'));
      body.appendChild(error);
      li.classList.toggle('is-off', !choice.selected);
      box.addEventListener('change', () => {
        choice.selected = box.checked;
        li.classList.toggle('is-off', !box.checked);
        meterText();
      });
      text.addEventListener('input', () => {
        choice.text = text.value;
        setError(text, error, '');
      });
      li.append(box, tickLabel, body);
      lists[choice.kind].appendChild(li);
      if (chosenIndex >= 0) wz.rowRefs.set(`question:${chosenIndex}`, { input: text, error });
    });
    for (const kind of PROMPT_KINDS) {
      if (!lists[kind].children.length) lists[kind].appendChild(make('li', 'choices__empty', kind === 'brand' ? 'No questions about your business yet. Add your own below.' : 'No questions about your field yet. Add your own below.'));
    }
    $('[data-wizard-ai-note]').hidden = !wz.draft.choices.some(c => c.source === 'ai');
    meterText();
  }

  // One suggestion request when step 2 opens with business details it has not asked about yet.
  async function ensureSuggestions() {
    const b = wz.draft.brand;
    const body = { name: brandNameOf(b.name) || '', domain: domainOf(b.domain) || '', category: String(b.category || '').trim(), location: String(b.location || '').trim() };
    const key = JSON.stringify(body);
    if (wz.suggestKey === key) return;
    wz.suggestKey = key;
    const ticket = ++wz.suggestTicket;
    const step = $('[data-wizard-step="2"]');
    const state = $('[data-wizard-suggest-state]');
    step.classList.add('is-loading');
    state.classList.remove('dash__state--error');
    state.textContent = 'Suggesting questions for your business…';
    let res;
    try {
      res = await suggest(body);
    } catch (err) {
      console.error(err);
      res = null;
    }
    if (ticket !== wz.suggestTicket) return;
    step.classList.remove('is-loading');
    if (!res || !res.ok || !res.data || !Array.isArray(res.data.templates)) {
      wz.suggestKey = null;
      state.classList.add('dash__state--error');
      state.textContent = res && res.data && res.data.error === 'read_only' ? saveErrorText(res.data) : SUGGEST_FAILED;
      renderChoices();
      return;
    }
    const ctx = wizardCtx();
    const own = wz.draft.choices.filter(c => c.source === 'own');
    const merged = mergeSuggestions(res.data.templates, res.data.ai, ctx.room - own.filter(c => c.selected).length, own);
    wz.draft.choices = keepChoices(wz.draft.choices, merged);
    renderChoices();
    const picked = wz.draft.choices.filter(c => c.selected).length;
    state.textContent = `${merged.length} suggested ${merged.length === 1 ? 'question' : 'questions'}; ${picked} ticked to start with.`
      + (res.data.limited ? ' You have asked for suggestions 10 times today, the most in one day, so only the standard suggestions are shown.' : '');
  }

  $('[data-wizard-own-add]').addEventListener('click', () => {
    const kindSelect = $('[data-wizard-own-kind]');
    const input = $('[data-wizard-own-text]');
    const error = $('[data-wizard-error="own"]');
    const text = String(input.value || '').replace(/\s+/g, ' ').trim();
    const kind = PROMPT_KINDS.includes(kindSelect.value) ? kindSelect.value : 'category';
    let message = '';
    if (!text || text.length > MAX_PROMPT) message = `Write the question in 1 to ${MAX_PROMPT} characters.`;
    else if (wz.draft.choices.some(c => c.text.toLowerCase() === text.toLowerCase())) message = 'This question is already in the list.';
    setError(input, error, message);
    if (message) { input.focus(); return; }
    wz.draft.choices.push({ kind, text, source: 'own', selected: true });
    input.value = '';
    renderChoices();
    hooks.announce('Question added and ticked.');
    input.focus();
  });
  $('[data-wizard-own-text]').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); $('[data-wizard-own-add]').click(); }
  });

  // Step 3: competitors, each with other spellings.
  function renderCompetitors() {
    const list = $('[data-wizard-competitors]');
    const comps = wz.draft.brand.competitors;
    const max = wizardCtx().competitors;
    for (const key of [...wz.rowRefs.keys()]) if (key.startsWith('competitor:')) wz.rowRefs.delete(key);
    list.replaceChildren(...comps.map((c, i) => competitorRow(c, i, () => {
      comps.splice(i, 1);
      renderCompetitors();
      hooks.announce('Competitor removed.');
      $('[data-wizard-competitor-add]').focus();
    }, (field, ref) => wz.rowRefs.set(`competitor:${i}:${field}`, ref))));
    if (!comps.length) list.appendChild(make('li', 'choices__empty', 'No competitors listed. You can add them now or later.'));
    $('[data-wizard-competitor-add]').disabled = comps.length >= max;
  }
  $('[data-wizard-competitor-add]').addEventListener('click', () => {
    wz.draft.brand.competitors.push(emptyCompetitor());
    renderCompetitors();
    const refs = wz.rowRefs.get(`competitor:${wz.draft.brand.competitors.length - 1}:name`);
    if (refs) refs.input.focus();
  });

  // Step 4: everything in one place, each part with "Change" back to its step.
  function renderReview() {
    const b = wz.draft.brand;
    const review = $('[data-wizard-review]');
    const chosen = chosenPrompts(wz.draft.choices);
    const group = (title, step, rows) => {
      const box = make('div', 'review__group');
      const head = make('div', 'review__head');
      head.appendChild(make('h3', 'review__title', title));
      const change = make('button', 'link-button', 'Change');
      change.type = 'button';
      change.appendChild(make('span', 'visually-hidden', ` ${title.toLowerCase()}`));
      change.addEventListener('click', () => goTo(step));
      head.appendChild(change);
      box.appendChild(head);
      const list = make('dl', 'review__rows');
      box.appendChild(list);
      for (const [dt, dd] of rows) {
        const row = make('div', 'review__row');
        row.appendChild(make('dt', '', dt));
        const value = make('dd');
        if (Array.isArray(dd)) {
          const ul = make('ul', 'review__list');
          for (const item of dd) ul.appendChild(make('li', '', item));
          value.appendChild(ul);
        } else value.textContent = dd;
        row.appendChild(value);
        list.appendChild(row);
      }
      return box;
    };
    const ofKind = kind => chosen.filter(p => p.kind === kind).map(p => p.text);
    const ctx = wizardCtx();
    review.replaceChildren(
      group('Your business', 1, [
        ['Business name', brandNameOf(b.name) || ''],
        ['Website', domainOf(b.domain) || ''],
        ['What it does', String(b.category || '').trim()],
        ['Where its customers are', String(b.location || '').trim() || 'Not given'],
        ['Other names', String(b.aliases || '').trim() || 'None'],
      ]),
      group('Questions to check', 2, [
        ['How many', questionsUsedText(ctx.used + chosen.length, Number.isFinite(ctx.limit) ? ctx.limit : null)],
        ...(ofKind('category').length ? [[CUSTOMER_KIND_LABELS.category, ofKind('category')]] : []),
        ...(ofKind('brand').length ? [[CUSTOMER_KIND_LABELS.brand, ofKind('brand')]] : []),
      ]),
      group('Competitors', 3, [['Listed', b.competitors.length ? b.competitors.map(c => String(c.name || '').trim()) : 'None']]),
    );
  }

  async function submitWizard() {
    const brand = { ...wz.draft.brand, prompts: chosenPrompts(wz.draft.choices) };
    const model = wz.mode === 'add' ? [...customerModel(data), brand] : [brand];
    wz.busy = true;
    wz.next.disabled = true;
    wz.back.disabled = true;
    wz.state.classList.remove('dash__state--error');
    wz.state.textContent = wz.mode === 'add' ? 'Adding the brand…' : 'Starting your checks…';
    let res;
    try {
      res = await api('/api/dashboard/setup', { method: 'POST', body: setupRequest(data.version, model) });
    } catch (err) {
      console.error(err);
      res = null;
    }
    wz.busy = false;
    wz.next.disabled = false;
    wz.back.disabled = false;
    wz.state.textContent = '';
    if (res && res.ok) {
      data = null;
      const mode = wz.mode;
      hideWizard();
      resetWizard();
      if (mode === 'add') {
        editor.saved = null;
        await showEditor();
        editor.saveState.textContent = schedule().brandAdded;
        hooks.onSaved();
      } else {
        hooks.onSetupDone();
      }
      return;
    }
    const body = res && res.data;
    const reload = body && body.error === 'setup_changed' ? reloadButton() : null;
    alertText(wz.alert, saveErrorText(body, model), reload);
    wz.title.focus();
  }

  function reloadButton() {
    const b = make('button', 'btn', 'Reload');
    b.type = 'button';
    b.addEventListener('click', () => window.location.reload());
    return b;
  }

  // A competitor's row: name and other spellings, and Remove. `register(field, { input, error })` lets the caller
  // show a problem beside the field.
  function competitorRow(c, i, onRemove, register, onChange) {
    const li = make('li', 'row row--competitor');
    const name = textField(`Competitor ${i + 1}, name`, c.name, { onInput: v => { c.name = v; setError(name.input, name.error, ''); if (onChange) onChange(); } });
    const aliases = textField(`Competitor ${i + 1}, other names (optional)`, c.aliases, { max: 400, onInput: v => { c.aliases = v; setError(aliases.input, aliases.error, ''); if (onChange) onChange(); } });
    const remove = make('button', 'btn btn--quiet row__remove', 'Remove');
    remove.type = 'button';
    remove.appendChild(make('span', 'visually-hidden', ` competitor ${i + 1}`));
    remove.addEventListener('click', onRemove);
    li.append(name.box, aliases.box, remove);
    register('name', { input: name.input, error: name.error });
    register('aliases', { input: aliases.input, error: aliases.error });
    return li;
  }

  // ---------------------------------------------------------------- the question editor

  const editor = {
    box: $('[data-editor]'),
    brands: $('[data-editor-brands]'),
    state: $('[data-editor-state]'),
    alert: $('[data-editor-alert]'),
    save: $('[data-editor-save]'),
    undo: $('[data-editor-undo]'),
    saveState: $('[data-editor-save-state]'),
    saved: null, // the model as last loaded
    model: null, // the model being edited
    refs: new Map(), // `${brand}|${field}` -> { input, error }
    busy: false,
  };

  // Your questions, editable. Loads the setup the first time (and after a save); keeps unsaved edits when the
  // person leaves the section and comes back.
  async function showEditor() {
    editor.box.hidden = false;
    $('.editor__rule').textContent = schedule().rule;
    if (!editor.saved || !data) {
      editor.box.classList.add('is-loading');
      editor.state.classList.remove('dash__state--error');
      editor.state.textContent = 'Loading your questions…';
      try {
        await fetchSetup();
      } catch (err) {
        console.error(err);
        editor.box.classList.remove('is-loading');
        editor.state.classList.add('dash__state--error');
        editor.state.textContent = LOAD_FAILED;
        return;
      }
      editor.saved = customerModel(data);
      editor.model = copyModel(editor.saved);
      editor.box.classList.remove('is-loading');
      editor.state.textContent = '';
    }
    renderEditor();
  }
  function hideEditor() {
    editor.box.hidden = true;
  }

  const dirty = () => !!editor.saved && !sameModel(editor.saved, editor.model);

  function updateEditorState() {
    const limits = data.limits;
    const used = promptCount(editor.model);
    const meter = $('[data-editor-used]');
    meter.textContent = questionsUsedText(used, limits.prompts);
    meter.classList.toggle('meter--over', used > limits.prompts);
    $('[data-editor-brand-count]').textContent = `${editor.model.length} of ${limits.brands} ${limits.brands === 1 ? 'brand' : 'brands'}`;
    $('[data-editor-saves]').textContent = `${data.savesLeftToday} ${data.savesLeftToday === 1 ? 'save' : 'saves'} left today`;
    $('[data-editor-changed]').textContent = lastChangedText(data.setupAt, data.setupBy);
    const changed = dirty();
    editor.save.disabled = !changed || editor.busy;
    editor.undo.disabled = !changed || editor.busy;
    editor.box.classList.toggle('is-dirty', changed);
    if (changed) editor.saveState.textContent = 'You have unsaved changes.';
    else if (editor.saveState.textContent === 'You have unsaved changes.') editor.saveState.textContent = '';
    const more = $('[data-editor-more]');
    more.hidden = editor.model.length >= limits.brands;
    $('[data-editor-add-note]').textContent = `Your plan allows ${limits.brands} brands. A new brand’s name and website can only be changed by Legible after it is added.`;
  }

  function renderEditor() {
    editor.refs = new Map();
    editor.alert.replaceChildren();
    editor.brands.replaceChildren(...editor.model.map((b, i) => brandPanel(b, i)));
    renderRemoved();
    updateEditorState();
  }

  const changed = () => updateEditorState();

  function brandPanel(b, i) {
    const card = make('article', 'card brand-panel');
    const head = make('div', 'brand-panel__head');
    const title = make('h2', 'card__title brand-panel__title', b.name || 'New brand');
    head.appendChild(title);
    head.appendChild(make('p', 'brand-panel__site', b.domain));
    card.appendChild(head);

    // the business: the name and website locked (Legible changes them), the rest editable
    const details = make('section', 'brand-panel__part');
    details.appendChild(make('h3', 'brand-panel__sub', 'Business details'));
    const fields = make('div', 'fields');
    const locked = (label, value, field, line) => {
      const box = make('div', 'field field--locked');
      box.appendChild(make('p', 'field__label', label));
      const shown = make('p', 'locked');
      shown.appendChild(make('span', 'locked__icon', ''));
      shown.appendChild(make('span', 'locked__value', value));
      shown.appendChild(make('span', 'visually-hidden', ' (locked)'));
      box.appendChild(shown);
      const ask = make('p', 'field__hint');
      ask.appendChild(document.createTextNode(`${line} `));
      const btn = make('button', 'link-button', 'Ask Legible to change this');
      btn.type = 'button';
      btn.appendChild(make('span', 'visually-hidden', ` (${label.toLowerCase()})`));
      btn.addEventListener('click', () => help.open('website', changeRequestText(field, b), btn));
      ask.appendChild(btn);
      box.appendChild(ask);
      return box;
    };
    const register = (field, ref) => editor.refs.set(`${i}|${field}`, ref);
    if (b.nameLocked) fields.appendChild(locked('Business name', b.name, 'name', 'Only Legible can change the name.'));
    else {
      const f = textField('Business name', b.name, { onInput: v => { b.name = v; title.textContent = v || 'New brand'; changed(); } });
      register('name', f);
      fields.appendChild(f.box);
    }
    if (b.domainLocked) fields.appendChild(locked('Website', b.domain, 'domain', 'Only Legible can change the website.'));
    else {
      const f = textField('Website', b.domain, { max: 253, onInput: v => { b.domain = v; changed(); } });
      register('domain', f);
      fields.appendChild(f.box);
    }
    const cat = textField('What the business does', b.category, { hint: 'In a few words, for example “family law firm”.', onInput: v => { b.category = v; setError(cat.input, cat.error, ''); changed(); } });
    const loc = textField('Where its customers are (optional)', b.location, { hint: 'A town or region, or “online or nationwide”.', onInput: v => { b.location = v; setError(loc.input, loc.error, ''); changed(); } });
    const ali = textField('Other names people use (optional)', b.aliases, { max: 900, wide: true, hint: 'Separate them with commas. An answer that uses one counts as naming you.', onInput: v => { b.aliases = v; setError(ali.input, ali.error, ''); changed(); } });
    register('category', cat);
    register('location', loc);
    register('aliases', ali);
    fields.append(cat.box, loc.box, ali.box);
    details.appendChild(fields);
    card.appendChild(details);

    // the questions
    const qs = make('section', 'brand-panel__part');
    const qHead = make('div', 'brand-panel__part-head');
    qHead.appendChild(make('h3', 'brand-panel__sub', 'Questions'));
    const qCount = make('p', 'brand-panel__count');
    qHead.appendChild(qCount);
    qs.appendChild(qHead);
    const qList = make('ul', 'rows');
    const qError = make('p', 'field__error');
    const renderQuestions = () => {
      for (const key of [...editor.refs.keys()]) if (key.startsWith(`${i}|question:`)) editor.refs.delete(key);
      qCount.textContent = `${b.prompts.length} ${b.prompts.length === 1 ? 'question' : 'questions'}`;
      qList.replaceChildren(...b.prompts.map((p, j) => {
        const li = make('li', 'row row--question');
        const kindBox = make('div', 'field row__kind');
        const kind = make('select', 'field__input');
        kind.id = uid('k');
        for (const k of PROMPT_KINDS) kind.appendChild(new Option(CUSTOMER_KIND_LABELS[k], k));
        kind.value = p.kind;
        const kindLabel = make('label', 'visually-hidden', `Question ${j + 1} is`);
        kindLabel.htmlFor = kind.id;
        kind.addEventListener('change', () => { p.kind = kind.value; changed(); });
        kindBox.append(kindLabel, kind);
        const text = textField(`Question ${j + 1}`, p.text, { max: MAX_PROMPT, hiddenLabel: true, multiline: true, onInput: v => { p.text = v; setError(text.input, text.error, ''); changed(); } });
        text.box.classList.add('field--grow');
        // Over the plan's question limit when loaded: kept, but not checked (Phase 12A).
        if (p.paused) text.box.appendChild(make('p', 'field__hint', PAUSED_TEXT));
        editor.refs.set(`${i}|question:${j}`, text);
        const remove = make('button', 'btn btn--quiet row__remove', 'Remove');
        remove.type = 'button';
        remove.appendChild(make('span', 'visually-hidden', ` question ${j + 1}`));
        remove.addEventListener('click', () => {
          b.prompts.splice(j, 1);
          renderQuestions();
          changed();
          hooks.announce('Question removed. Save changes to stop checking it.');
          addQ.focus();
        });
        li.append(kindBox, text.box, remove);
        return li;
      }));
      if (!b.prompts.length) qList.appendChild(make('li', 'choices__empty', 'No questions for this brand. Add one below.'));
    };
    renderQuestions();
    qs.append(qList, qError);
    editor.refs.set(`${i}|questions`, { input: null, error: qError });
    const qActions = make('div', 'actions');
    const addQ = make('button', 'btn', 'Add your own question');
    addQ.type = 'button';
    addQ.addEventListener('click', () => {
      b.prompts.push({ kind: 'category', text: '' });
      renderQuestions();
      changed();
      const ref = editor.refs.get(`${i}|question:${b.prompts.length - 1}`);
      if (ref) ref.input.focus();
    });
    const more = make('button', 'btn', 'Suggest more');
    more.type = 'button';
    qActions.append(addQ, more);
    qs.appendChild(qActions);
    const sugg = make('div', 'suggest');
    sugg.hidden = true;
    qs.appendChild(sugg);
    more.addEventListener('click', () => suggestMore(b, sugg, more, () => { renderQuestions(); changed(); }));
    card.appendChild(qs);

    // the competitors
    const cs = make('section', 'brand-panel__part');
    const cHead = make('div', 'brand-panel__part-head');
    cHead.appendChild(make('h3', 'brand-panel__sub', 'Competitors'));
    const cCount = make('p', 'brand-panel__count');
    cHead.appendChild(cCount);
    cs.appendChild(cHead);
    cs.appendChild(make('p', 'dash__note', 'Each answer is checked for these names, and they are marked in your results. Up to ' + data.limits.competitors + ' for each brand.'));
    const cList = make('ul', 'rows');
    const cError = make('p', 'field__error');
    editor.refs.set(`${i}|competitors`, { input: null, error: cError });
    const addC = make('button', 'btn', 'Add a competitor');
    addC.type = 'button';
    const renderComps = () => {
      for (const key of [...editor.refs.keys()]) if (key.startsWith(`${i}|competitor:`)) editor.refs.delete(key);
      cCount.textContent = `${b.competitors.length} of ${data.limits.competitors}`;
      cList.replaceChildren(...b.competitors.map((c, j) => competitorRow(c, j, () => {
        b.competitors.splice(j, 1);
        renderComps();
        changed();
        hooks.announce('Competitor removed.');
        addC.focus();
      }, (field, ref) => editor.refs.set(`${i}|competitor:${j}:${field}`, ref), changed)));
      if (!b.competitors.length) cList.appendChild(make('li', 'choices__empty', 'No competitors listed.'));
      addC.disabled = b.competitors.length >= data.limits.competitors;
    };
    renderComps();
    addC.addEventListener('click', () => {
      b.competitors.push(emptyCompetitor());
      renderComps();
      changed();
      const ref = editor.refs.get(`${i}|competitor:${b.competitors.length - 1}:name`);
      if (ref) ref.input.focus();
    });
    cs.append(cList, cError);
    const cActions = make('div', 'actions');
    cActions.appendChild(addC);
    cs.appendChild(cActions);
    card.appendChild(cs);
    return card;
  }

  // "Suggest more": one suggestion request for the brand; the ones not already listed, to tick and add.
  async function suggestMore(b, box, button, after) {
    box.hidden = false;
    button.disabled = true;
    const state = make('p', 'dash__state', 'Suggesting questions…');
    state.role = 'status';
    box.replaceChildren(make('h4', 'suggest__title', 'Suggested questions'), state);
    let res;
    try {
      res = await suggest({ name: b.name, domain: b.domain, category: String(b.category || '').trim(), location: String(b.location || '').trim() });
    } catch (err) {
      console.error(err);
      res = null;
    }
    button.disabled = false;
    const close = make('button', 'btn btn--quiet', 'Close suggestions');
    close.type = 'button';
    close.addEventListener('click', () => { box.hidden = true; box.replaceChildren(); button.focus(); });
    if (!res || !res.ok || !res.data || !Array.isArray(res.data.templates)) {
      state.classList.add('dash__state--error');
      state.textContent = res && res.data && res.data.error ? saveErrorText(res.data) : 'Sorry, the suggested questions didn’t load. Try again in a moment.';
      box.appendChild(close);
      return;
    }
    const room = data.limits.prompts - promptCount(editor.model);
    const items = mergeSuggestions(res.data.templates, res.data.ai, room, b.prompts);
    if (!items.length) {
      state.textContent = 'Every suggested question is already in your list.';
      box.appendChild(close);
      return;
    }
    state.textContent = `${items.length} suggested ${items.length === 1 ? 'question' : 'questions'} not in your list yet.${res.data.limited ? ' Only the standard ones are shown today.' : ''}`;
    if (items.some(x => x.source === 'ai')) box.appendChild(make('p', 'wizard__ai-note', 'Suggested automatically by Claude (Anthropic) from your business name, website, what you do and where your customers are. Check each one before you keep it.'));
    const list = make('ul', 'suggest__list');
    for (const item of items) {
      const li = make('li', 'suggest__item');
      const tick = make('input', 'choice__tick');
      tick.type = 'checkbox';
      tick.id = uid('s');
      tick.checked = item.selected;
      tick.addEventListener('change', () => { item.selected = tick.checked; });
      const label = make('label', 'suggest__label', item.text);
      label.htmlFor = tick.id;
      label.appendChild(make('span', 'tag', CUSTOMER_KIND_LABELS[item.kind]));
      li.append(tick, label);
      list.appendChild(li);
    }
    const add = make('button', 'btn btn--primary', 'Add the ticked questions');
    add.type = 'button';
    add.addEventListener('click', () => {
      const picked = items.filter(x => x.selected);
      for (const x of picked) b.prompts.push({ kind: x.kind, text: x.text });
      box.hidden = true;
      box.replaceChildren();
      after();
      hooks.announce(`${picked.length} ${picked.length === 1 ? 'question' : 'questions'} added. Save changes to start checking them.`);
      button.focus();
    });
    const actions = make('div', 'actions');
    actions.append(add, close);
    box.append(list, actions);
  }

  function renderRemoved() {
    const card = $('[data-editor-removed-card]');
    const removed = Array.isArray(data.removed) ? data.removed : [];
    card.hidden = !removed.length;
    const many = data.brands.length > 1;
    $('[data-editor-removed]').replaceChildren(...removed.map(r => {
      const li = make('li', 'removed__item');
      const body = make('div', 'removed__body');
      body.appendChild(make('p', 'removed__text', r.text));
      const brand = data.brands.find(x => x.id === r.brandId);
      body.appendChild(make('p', 'removed__meta', [CUSTOMER_KIND_LABELS[r.kind] || '', many && brand ? brand.name : ''].filter(Boolean).join(' · ')));
      const see = make('button', 'link-button', 'See past results');
      see.type = 'button';
      see.appendChild(make('span', 'visually-hidden', ` for “${r.text}”`));
      see.addEventListener('click', () => hooks.openResults(r.brandId, r.id));
      li.append(body, see);
      return li;
    }));
  }

  editor.undo.addEventListener('click', () => {
    editor.model = copyModel(editor.saved);
    renderEditor();
    editor.saveState.textContent = 'Changes undone.';
    editor.save.focus();
  });

  editor.save.addEventListener('click', async () => {
    if (editor.busy) return;
    for (const ref of editor.refs.values()) setError(ref.input, ref.error, '');
    const problems = editorProblems(editor.model, data.limits);
    let first = null;
    for (const p of problems) {
      const ref = editor.refs.get(`${p.brand}|${p.field}`);
      if (ref) {
        setError(ref.input, ref.error, p.message);
        first = first || ref.input;
      }
    }
    if (problems.length) {
      const named = problems.map(p => ({ message: p.brand !== null && editor.model[p.brand] ? `${editor.model[p.brand].name}: ${p.message}` : p.message }));
      showAlert(editor.alert, named, 'Not saved yet. Please check:');
      (first || editor.save).focus();
      return;
    }
    editor.alert.replaceChildren();
    editor.busy = true;
    updateEditorState();
    editor.saveState.textContent = 'Saving…';
    let res;
    try {
      res = await api('/api/dashboard/setup', { method: 'POST', body: setupRequest(data.version, editor.model) });
    } catch (err) {
      console.error(err);
      res = null;
    }
    editor.busy = false;
    if (res && res.ok) {
      editor.saved = null;
      data = null;
      editor.saveState.textContent = '';
      await showEditor();
      editor.saveState.textContent = schedule().saved;
      hooks.onSaved();
      return;
    }
    const body = res && res.data;
    editor.saveState.textContent = '';
    updateEditorState();
    let action = null;
    if (body && body.error === 'setup_changed') {
      action = make('button', 'btn', 'Reload the latest version');
      action.type = 'button';
      action.addEventListener('click', async () => {
        editor.saved = null;
        data = null;
        await showEditor();
        editor.saveState.textContent = 'The latest version is shown. Your unsaved changes were dropped.';
        editor.save.focus();
      });
    }
    alertText(editor.alert, saveErrorText(body, editor.model), action);
    editor.alert.scrollIntoView({ block: 'center' });
    editor.save.focus();
  });

  $('[data-editor-add-brand]').addEventListener('click', () => {
    if (dirty()) {
      editor.saveState.textContent = 'Save or undo your changes before you add a brand.';
      return;
    }
    hideEditor();
    resetWizard();
    showWizard('add');
    wz.title.focus();
  });

  return {
    showWizard: () => { resetWizard(); return showWizard('setup'); },
    hideWizard,
    showEditor,
    hideEditor,
    // The section changed: an "Add a brand" in progress is dropped (the page says what is typed is not kept).
    leave() {
      if (wz.mode === 'add' && !wz.section.hidden) { hideWizard(); resetWizard(); }
    },
    addingBrand: () => wz.mode === 'add' && !wz.section.hidden,
    openHelp: help.open,
  };
}

// ---------------------------------------------------------------- "Get help from Legible"

function initHelp(root, hooks) {
  const $ = sel => root.querySelector(sel);
  const dialog = $('[data-help]');
  const form = $('[data-help-form]');
  const topic = $('[data-help-subject]');
  const message = $('[data-help-message]');
  const count = $('[data-help-count]');
  const error = $('[data-help-error]');
  const send = $('[data-help-send]');
  const sent = $('[data-help-sent]');
  const title = $('#help-title');
  let opener = null;
  let byUser = false;
  let busy = false;

  const updateCount = () => { count.textContent = helpCountText(message.value); };
  message.addEventListener('input', () => { updateCount(); error.textContent = ''; message.ariaInvalid = null; });

  function open(topicValue = 'other', prefill = '', from = null) {
    opener = from;
    form.hidden = false;
    sent.hidden = true;
    error.textContent = '';
    message.ariaInvalid = null;
    topic.value = ['setup', 'questions', 'website', 'other'].includes(topicValue) ? topicValue : 'other';
    message.value = prefill || '';
    updateCount();
    const ownerView = hooks.isOwnerView();
    send.disabled = ownerView;
    if (ownerView) error.textContent = 'Owner view: help requests cannot be sent from here.';
    if (!dialog.open) dialog.showModal();
    if (prefill) {
      message.focus();
      message.setSelectionRange(message.value.length, message.value.length);
    } else title.focus();
  }

  for (const b of root.querySelectorAll('[data-help-open]')) {
    b.addEventListener('click', () => open(b.getAttribute('data-help-topic') || 'other', '', b));
  }
  const close = () => { byUser = true; dialog.close(); };
  for (const sel of ['[data-help-close]', '[data-help-cancel]', '[data-help-done]']) $(sel).addEventListener('click', close);
  dialog.addEventListener('cancel', () => { byUser = true; });
  dialog.addEventListener('click', e => { if (e.target === dialog) close(); });
  dialog.addEventListener('close', () => {
    if (byUser && opener && opener.isConnected) opener.focus();
    byUser = false;
    opener = null;
  });

  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (busy) return;
    const problem = helpProblem(topic.value, message.value);
    if (problem) {
      error.textContent = problem;
      message.ariaInvalid = 'true';
      message.focus();
      return;
    }
    busy = true;
    send.disabled = true;
    send.textContent = 'Sending…';
    let res;
    try {
      res = await api('/api/dashboard/help', { method: 'POST', body: helpRequest(topic.value, message.value) });
    } catch (err) {
      console.error(err);
      res = null;
    }
    busy = false;
    send.disabled = false;
    send.textContent = 'Send request';
    if (res && res.ok && res.data && res.data.ok) {
      form.hidden = true;
      sent.hidden = false;
      sent.focus();
      hooks.announce('Your help request was sent.');
      return;
    }
    error.textContent = helpErrorText(res && res.data);
  });

  return { open };
}
