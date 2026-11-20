// The owner area's Accounts tab (owner.html, Phase 10D): the accounts table (filter box, sorting by a column
// heading) and, for one account, its details, "View as customer", the recent checks, the setup form (brands,
// prompts and competitors), the team's notes for a month, and its reports. Data comes from GET /api/owner/accounts
// and GET /api/owner/account; the setup saves through POST /api/owner/account/setup, which applies the token API's
// rules, and the notes through POST /api/owner/notes. Values travel only in api()'s `query` or a JSON body.
// Every element is built with DOM methods and its text set with textContent.
import { api } from './api.js';
import {
  el, planName, statusLabel, isRunning, formatUsd, formatWhen, latestReportText, usedOf, monthName, reportStatusLabel,
  SORT_KEYS, sortAccounts, nextSort, filterAccounts,
  setupModel, emptyBrand, emptyPrompt, emptyCompetitor, promptCount, setupBody, setupProblems, saveErrorText,
  PROMPT_KINDS, KIND_LABELS, NOTE_STATUSES, MAX_NAME, MAX_PROMPT, MAX_NOTE,
  checkTable, checkCountText, notesBody, recentMonths,
} from './owner-data.js';

let uidCount = 0;
const uid = () => `owner-f${++uidCount}`;

export function initAccounts(root, { signedOut, openReport, onReportsChanged }) {
  const $ = sel => root.querySelector(sel);
  const listCard = $('[data-owner-list]');
  const listState = $('[data-owner-list-state]');
  const listTable = $('[data-owner-list-table]');
  const rowsBox = $('[data-owner-rows]');
  const filter = $('[data-owner-filter]');
  const countLine = $('[data-owner-count]');
  const accountBox = $('[data-owner-account]');
  const accountState = $('[data-oa-state]');
  const accountBody = $('[data-oa-body]');
  const sortButtons = [...root.querySelectorAll('[data-owner-sort]')];

  let accounts = [];
  let sort = null;
  let current = null; // the open account's GET /api/owner/account answer
  let opener = null; // the button that opened it, for focus on the way back

  const fail = (box, text) => {
    box.classList.add('dash__state--error');
    box.textContent = text;
  };
  const say = (box, text) => {
    box.classList.remove('dash__state--error');
    box.textContent = text;
  };

  // --- The table ---

  filter.addEventListener('input', renderRows);
  for (const button of sortButtons) {
    button.addEventListener('click', () => {
      const key = button.getAttribute('data-owner-sort');
      if (!SORT_KEYS.includes(key)) return;
      sort = nextSort(sort, key);
      for (const b of sortButtons) {
        b.parentElement.ariaSort = sort && b === button ? sort.dir : 'none';
      }
      renderRows();
    });
  }

  async function load() {
    say(listState, 'Loading accounts…');
    try {
      const res = await api('/api/owner/accounts', { stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok) throw new Error(`accounts ${res.status}`);
      accounts = res.data.accounts || [];
      const more = res.data.truncated ? ' (the newest 500 are shown)' : '';
      countLine.textContent = `${accounts.length} ${accounts.length === 1 ? 'account' : 'accounts'}${more}. Spend is this month’s, ${monthName(res.data.month)}, from the API usage records.`;
      renderRows();
    } catch (err) {
      console.error(err);
      listTable.hidden = true;
      fail(listState, 'Sorry, the accounts didn’t load. Refresh the page to try again.');
    }
  }

  function renderRows() {
    const shown = filterAccounts(sort ? sortAccounts(accounts, sort.key, sort.dir) : accounts, filter.value);
    rowsBox.replaceChildren(...shown.map(accountRow));
    listTable.hidden = shown.length === 0;
    if (!accounts.length) say(listState, 'No accounts yet.');
    else if (!shown.length) say(listState, 'No account matches the filter.');
    else say(listState, filter.value.trim() ? `${shown.length} of ${accounts.length} shown.` : '');
  }

  function accountRow(a) {
    const tr = el('tr');
    const th = el('th');
    th.scope = 'row';
    const open = el('button', 'owner__open');
    open.type = 'button';
    open.append(el('span', 'owner__open-email', a.email), el('span', 'owner__open-id', `#${a.id}`));
    open.addEventListener('click', () => openAccount(a.id, open));
    th.append(open);
    const status = el('td');
    status.append(el('span', `owner__status ${isRunning(a.status) ? 'owner__status--on' : 'owner__status--off'}`, statusLabel(a.status)));
    const setup = el('td', null, a.setup ? 'Yes' : 'Not yet');
    if (!a.setup) setup.classList.add('owner__flag');
    tr.append(
      th,
      el('td', null, planName(a.tier)),
      status,
      setup,
      el('td', 'dash__num', String(a.brands)),
      el('td', 'dash__num', usedOf(a.promptsUsed, a.promptsAllowed)),
      el('td', 'owner__nowrap', formatWhen(a.lastCheckAt)),
      el('td', 'dash__num', formatUsd(a.spendUsd)),
      el('td', null, latestReportText(a.latestReport)),
    );
    return tr;
  }

  // --- One account ---

  $('[data-owner-back]').addEventListener('click', () => {
    accountBox.hidden = true;
    listCard.hidden = false;
    current = null;
    if (opener && opener.isConnected) opener.focus();
  });

  async function openAccount(id, button) {
    opener = button || null;
    listCard.hidden = true;
    accountBox.hidden = false;
    accountBody.hidden = true;
    say(accountState, 'Loading the account…');
    try {
      const res = await api('/api/owner/account', { query: { id }, stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok) throw new Error(`account ${res.status}`);
      current = res.data;
      say(accountState, '');
      renderAccount();
      accountBody.hidden = false;
      $('[data-oa-email]').focus();
    } catch (err) {
      console.error(err);
      fail(accountState, 'Sorry, this account didn’t load. Go back and open it again.');
    }
  }

  function renderAccount() {
    const a = current.account;
    $('[data-oa-email]').textContent = a.email;
    $('[data-oa-sub]').textContent = `Account #${a.id} · ${planName(a.tier)} · ${statusLabel(a.status)}`;
    $('[data-oa-view-state]').textContent = '';
    const facts = $('[data-oa-facts]');
    const fact = (label, value) => {
      const box = el('div', 'owner__fact');
      box.append(el('dt', null, label), el('dd', null, value));
      return box;
    };
    const engines = (a.engines || []).map(id => (current.engineLabels.find(e => e.id === id) || { label: id }).label);
    facts.replaceChildren(
      fact('Plan', planName(a.tier)),
      fact('Status', statusLabel(a.status)),
      fact('Set up', a.setupAt ? formatWhen(new Date(a.setupAt).toISOString()) : 'Not yet'),
      fact('Prompts', usedOf(a.promptsUsed, a.limits ? a.limits.prompts : null)),
      fact('Brands', usedOf(current.brands.length, a.limits ? a.limits.brands : null)),
      fact('Engines', engines.length ? engines.join(', ') : 'None'),
      fact('Spend this month', formatUsd(a.spendUsd)),
      fact('Last check', formatWhen(a.lastCheckAt)),
      fact('Stripe customer', a.customerId || 'None (set up by hand)'),
    );
    renderChecks();
    model = setupModel(current);
    confirmEmpty.checked = false;
    confirmEmptyBox.hidden = true;
    say(saveState, '');
    showProblems = false;
    renderSetup();
    renderNotesForm();
    renderAccountReports();
  }

  // View as customer: a 1-hour read-only customer session for this account, then its dashboard.
  $('[data-oa-view-as]').addEventListener('click', async e => {
    const button = e.currentTarget;
    const state = $('[data-oa-view-state]');
    if (!current) return;
    button.disabled = true;
    state.textContent = 'Opening the dashboard as this customer…';
    try {
      const res = await api('/api/owner/view-as', { method: 'POST', body: { accountId: current.account.id }, stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok) {
        state.textContent = res.status === 404 ? 'This account cannot be viewed: its status does not allow signing in.' : 'Sorry, that didn’t work. Please try again.';
        button.disabled = false;
        return;
      }
      if (res.data && res.data.replacedOwnCustomerSession === true) {
        // This browser was also signed in as a customer: that sign-in is set aside (not deleted) for the view.
        state.textContent = 'Your own customer sign-in in this browser was replaced by this view; sign in again at /login afterwards. ';
        const go = el('a', null, 'Open the dashboard');
        go.href = '/dashboard';
        state.append(go);
        button.disabled = false;
        return;
      }
      window.location.assign('/dashboard');
    } catch (err) {
      console.error(err);
      state.textContent = 'Sorry, that didn’t work. Please try again.';
      button.disabled = false;
    }
  });

  function renderChecks() {
    const c = current.checks;
    $('[data-oa-checks-note]').textContent = `Checks stored from ${c.from} to ${c.to} (UTC), by engine: ok, failed and skipped.`;
    const rows = checkTable(c.rows, current.account.engines, current.engineLabels);
    const body = $('[data-oa-checks]');
    if (!rows.length) {
      const tr = el('tr');
      const td = el('td', 'owner__empty-cell', 'No engines on this plan.');
      td.colSpan = 3;
      tr.append(td);
      body.replaceChildren(tr);
      return;
    }
    body.replaceChildren(...rows.map(r => {
      const tr = el('tr');
      const th = el('th', null, r.label);
      th.scope = 'row';
      const cell = counts => {
        const td = el('td', null, checkCountText(counts));
        if (counts.failed || counts.skipped) td.classList.add('owner__flag');
        return td;
      };
      tr.append(th, cell(r.search), cell(r.plain));
      return tr;
    }));
  }

  // --- The setup form ---

  const setupForm = $('[data-oa-setup]');
  const brandsBox = $('[data-oa-brands]');
  const limitsLine = $('[data-oa-limits]');
  const problemsBox = $('[data-oa-problems]');
  const problemList = $('[data-oa-problem-list]');
  const confirmEmptyBox = $('[data-oa-confirm-empty]');
  const confirmEmpty = $('[data-oa-confirm-empty-box]');
  const saveState = $('[data-oa-save-state]');
  const saveButton = $('[data-oa-save]');
  let model = [];
  let showProblems = false;

  const limits = () => (current && current.account.limits) || null;
  function changed() {
    updateLimits();
    if (showProblems) renderProblems();
  }
  function updateLimits() {
    const l = limits();
    const prompts = promptCount(model);
    const parts = [`Prompts ${usedOf(prompts, l ? l.prompts : null)}`, `Brands ${usedOf(model.length, l ? l.brands : null)}`];
    if (l) parts.push(`up to ${l.competitors} competitors a brand`);
    limitsLine.textContent = parts.join(' · ');
    limitsLine.classList.toggle('owner__limits--over', !!l && (prompts > l.prompts || model.length > l.brands));
  }
  function renderProblems() {
    const problems = setupProblems(model, limits());
    problemList.replaceChildren(...problems.map(p => el('li', null, `${p.where}: ${p.message}`)));
    problemsBox.hidden = problems.length === 0;
    return problems;
  }

  // A labelled text input bound to a value; `label` may be shown or visually hidden.
  function textInput(label, value, onInput, { hidden = false, max = MAX_NAME, cls = 'owner__field', placeholder = '' } = {}) {
    const box = el('div', cls);
    const id = uid();
    const lab = el('label', hidden ? 'visually-hidden' : null, label);
    lab.htmlFor = id;
    const input = el('input');
    input.type = 'text';
    input.id = id;
    input.value = value;
    input.maxLength = max * 2; // room for spaces the Worker collapses; the length is checked after cleaning
    input.autocomplete = 'off';
    if (placeholder) input.placeholder = placeholder;
    input.addEventListener('input', () => { onInput(input.value); changed(); });
    box.append(lab, input);
    return { box, input };
  }
  function smallButton(text, label, onClick, cls = 'owner__remove') {
    const b = el('button', cls, text);
    b.type = 'button';
    if (label) b.ariaLabel = label;
    b.addEventListener('click', onClick);
    return b;
  }
  // Re-renders the brands after a row is added or removed, then focuses `focus(brandsBox)` if given.
  function rerender(focus) {
    renderSetup();
    if (focus) focus(brandsBox)?.focus();
  }

  function renderSetup() {
    brandsBox.replaceChildren(...model.map(brandEditor));
    if (!model.length) brandsBox.append(el('p', 'dash__empty dash__empty--small', 'No brands. Add one to start this account’s daily checks.'));
    if (model.length) confirmEmptyBox.hidden = true;
    updateLimits();
    if (showProblems) renderProblems();
  }

  function brandEditor(b, i) {
    const fs = el('fieldset', 'owner__brand');
    fs.append(el('legend', 'owner__brand-title', `Brand ${i + 1}`));
    const fields = el('div', 'owner__fields');
    fields.append(
      textInput('Name', b.name, v => { b.name = v; }).box,
      textInput('Domain', b.domain, v => { b.domain = v; }, { max: 253, placeholder: 'brand.com' }).box,
      textInput('Other spellings (comma-separated)', b.aliases, v => { b.aliases = v; }, { max: 900, placeholder: 'Brand Co, BrandCo' }).box,
    );
    fs.append(fields);

    // Prompts: kind and text per row.
    const pHead = el('div', 'owner__sub-head');
    pHead.append(el('h3', 'owner__sub-title', `Prompts (${b.prompts.length})`));
    fs.append(pHead);
    const pList = el('ol', 'owner__rows');
    b.prompts.forEach((p, j) => {
      const li = el('li', 'owner__row owner__row--prompt');
      const kindId = uid();
      const kindLabel = el('label', 'visually-hidden', `Prompt ${j + 1}: what it asks about`);
      kindLabel.htmlFor = kindId;
      const kind = el('select');
      kind.id = kindId;
      for (const k of PROMPT_KINDS) {
        const opt = el('option', null, KIND_LABELS[k]);
        opt.value = k;
        kind.append(opt);
      }
      kind.value = p.kind;
      kind.addEventListener('change', () => { p.kind = kind.value; changed(); });
      const kindBox = el('div', 'owner__field owner__field--kind');
      kindBox.append(kindLabel, kind);
      const text = textInput(`Prompt ${j + 1}`, p.text, v => { p.text = v; }, { hidden: true, max: MAX_PROMPT, cls: 'owner__field owner__field--grow', placeholder: 'The question asked, word for word' });
      li.append(kindBox, text.box, smallButton('Remove', `Remove prompt ${j + 1}`, () => {
        b.prompts.splice(j, 1);
        rerender(box => box.querySelectorAll('fieldset')[i]?.querySelector('.owner__add--prompt'));
      }));
      pList.append(li);
    });
    fs.append(pList);
    const addPrompt = smallButton('Add a prompt', null, () => {
      b.prompts.push(emptyPrompt());
      rerender(box => [...box.querySelectorAll('fieldset')[i].querySelectorAll('.owner__row--prompt input')].pop());
    }, 'owner__add');
    addPrompt.classList.add('owner__add--prompt');
    fs.append(addPrompt);

    // Competitors: name and other spellings per row.
    const cHead = el('div', 'owner__sub-head');
    cHead.append(el('h3', 'owner__sub-title', `Competitors (${b.competitors.length})`));
    fs.append(cHead);
    const cList = el('ol', 'owner__rows');
    b.competitors.forEach((c, j) => {
      const li = el('li', 'owner__row owner__row--competitor');
      li.append(
        textInput(`Competitor ${j + 1}`, c.name, v => { c.name = v; }, { hidden: true, cls: 'owner__field owner__field--grow', placeholder: 'Name' }).box,
        textInput(`Competitor ${j + 1}: other spellings`, c.aliases, v => { c.aliases = v; }, { hidden: true, max: 900, cls: 'owner__field owner__field--grow', placeholder: 'Other spellings, comma-separated' }).box,
        smallButton('Remove', `Remove competitor ${j + 1}`, () => {
          b.competitors.splice(j, 1);
          rerender(box => box.querySelectorAll('fieldset')[i]?.querySelector('.owner__add--competitor'));
        }),
      );
      cList.append(li);
    });
    fs.append(cList);
    const addCompetitor = smallButton('Add a competitor', null, () => {
      b.competitors.push(emptyCompetitor());
      rerender(box => [...box.querySelectorAll('fieldset')[i].querySelectorAll('.owner__row--competitor input')].slice(-2)[0]);
    }, 'owner__add');
    addCompetitor.classList.add('owner__add--competitor');
    fs.append(addCompetitor);

    const remove = smallButton(`Remove brand ${i + 1}`, null, () => {
      model.splice(i, 1);
      rerender(() => $('[data-oa-add-brand]'));
    }, 'owner__remove owner__remove--brand');
    fs.append(remove);
    return fs;
  }

  $('[data-oa-add-brand]').addEventListener('click', () => {
    model.push(emptyBrand());
    rerender(box => [...box.querySelectorAll('fieldset')].pop()?.querySelector('input'));
  });
  $('[data-oa-reset]').addEventListener('click', () => {
    if (!current) return;
    model = setupModel(current);
    showProblems = false;
    problemsBox.hidden = true;
    say(saveState, 'Changes undone.');
    renderSetup();
  });

  setupForm.addEventListener('submit', async e => {
    e.preventDefault();
    if (!current) return;
    showProblems = true;
    const problems = renderProblems();
    if (problems.length) {
      say(saveState, `Not saved: ${problems.length === 1 ? '1 thing to fix' : `${problems.length} things to fix`}, listed above.`);
      return;
    }
    if (!model.length && !confirmEmpty.checked) {
      confirmEmptyBox.hidden = false;
      say(saveState, 'Not saved: tick the box to save with no brands.');
      return;
    }
    saveButton.disabled = true;
    say(saveState, 'Saving…');
    try {
      const res = await api('/api/owner/account/setup', { method: 'POST', body: setupBody(current.account.id, model, !model.length && confirmEmpty.checked), stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok || !res.data.ok) {
        if (res.data && res.data.error === 'empty_brands') confirmEmptyBox.hidden = false;
        fail(saveState, saveErrorText(res.data));
        return;
      }
      current = { ...current, account: { ...current.account, ...res.data.account }, brands: res.data.brands };
      model = setupModel(current);
      showProblems = false;
      problemsBox.hidden = true;
      renderSetup();
      renderNotesForm();
      const n = res.data.account.promptsUsed;
      say(saveState, `Saved: ${n} ${n === 1 ? 'prompt' : 'prompts'} across ${res.data.brands.length} ${res.data.brands.length === 1 ? 'brand' : 'brands'}.`);
      load(); // the table's figures
    } catch (err) {
      console.error(err);
      fail(saveState, 'Not saved: the request failed. Please try again.');
    } finally {
      saveButton.disabled = false;
    }
  });

  // --- Team notes ---

  const notesForm = $('[data-oa-notes]');
  const notesBrand = $('[data-oa-notes-brand]');
  const notesMonth = $('[data-oa-notes-month]');
  const readability = $('[data-oa-readability]');
  const recommendations = $('[data-oa-recommendations]');
  const reviewsBox = $('[data-oa-reviews]');
  const notesState = $('[data-oa-notes-state]');
  const notesSave = $('[data-oa-notes-save]');
  let reviews = []; // [{ engine, status select, text input }]

  for (const month of recentMonths(Date.now())) {
    const opt = el('option', null, monthName(month));
    opt.value = month;
    notesMonth.append(opt);
  }
  notesBrand.addEventListener('change', loadNotes);
  notesMonth.addEventListener('change', loadNotes);

  function renderNotesForm() {
    const keep = notesBrand.value;
    notesBrand.replaceChildren(...current.brands.map(b => {
      const opt = el('option', null, `${b.name} (${b.domain})`);
      opt.value = String(b.id);
      return opt;
    }));
    if (current.brands.some(b => String(b.id) === keep)) notesBrand.value = keep;
    const disabled = current.brands.length === 0;
    for (const control of notesForm.querySelectorAll('select, textarea, button')) control.disabled = disabled;
    reviews = (current.account.engines || []).map(engine => {
      const label = (current.engineLabels.find(x => x.id === engine) || { label: engine }).label;
      const row = el('div', 'owner__review');
      const sid = uid();
      const slab = el('label', null, label);
      slab.htmlFor = sid;
      const status = el('select');
      status.id = sid;
      for (const [value, text] of [['', 'No review'], ...NOTE_STATUSES.map(s => [s, s === 'correct' ? 'Described correctly' : s === 'outdated' ? 'Outdated details' : 'Described incorrectly'])]) {
        const opt = el('option', null, text);
        opt.value = value;
        status.append(opt);
      }
      const tid = uid();
      const tlab = el('label', 'visually-hidden', `${label}: what the review says`);
      tlab.htmlFor = tid;
      const text = el('input');
      text.type = 'text';
      text.id = tid;
      text.maxLength = MAX_NOTE;
      text.placeholder = 'What the engine says, and what is wrong or right about it';
      const statusBox = el('div', 'owner__field owner__field--kind');
      statusBox.append(slab, status);
      const textBox = el('div', 'owner__field owner__field--grow');
      textBox.append(tlab, text);
      row.append(statusBox, textBox);
      if (disabled) { status.disabled = true; text.disabled = true; }
      return { engine, status, text, row };
    });
    reviewsBox.replaceChildren(...reviews.map(r => r.row));
    if (!reviews.length) reviewsBox.append(el('p', 'dash__note', 'No engines on this plan.'));
    if (disabled) say(notesState, 'Add a brand to the setup first.');
    else loadNotes();
  }

  async function loadNotes() {
    if (!current || !notesBrand.value) return;
    say(notesState, 'Loading the notes…');
    try {
      const res = await api('/api/owner/notes', { query: { brandId: notesBrand.value, month: notesMonth.value }, stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok) throw new Error(`notes ${res.status}`);
      readability.value = res.data.readability.join('\n');
      recommendations.value = res.data.recommendations.join('\n');
      for (const r of reviews) {
        const d = res.data.descriptions.find(x => x.engine === r.engine);
        r.status.value = d ? d.status : '';
        r.text.value = d ? d.text : '';
      }
      const n = res.data.readability.length + res.data.recommendations.length + res.data.descriptions.length;
      say(notesState, n ? '' : `No notes yet for ${monthName(notesMonth.value)}.`);
    } catch (err) {
      console.error(err);
      fail(notesState, 'Sorry, the notes didn’t load. Choose the month again to retry.');
    }
  }

  notesForm.addEventListener('submit', async e => {
    e.preventDefault();
    if (!current || !notesBrand.value) return;
    const body = notesBody(Number(notesBrand.value), notesMonth.value, readability.value, recommendations.value,
      reviews.map(r => ({ engine: r.engine, status: r.status.value, text: r.text.value })));
    const long = [...body.readability, ...body.recommendations, ...body.descriptions.map(d => d.text)].find(t => t.length > MAX_NOTE);
    if (body.readability.length > 10 || body.recommendations.length > 10) { fail(notesState, 'Not saved: at most 10 findings and 10 recommendations.'); return; }
    if (long) { fail(notesState, `Not saved: each line must be at most ${MAX_NOTE} characters.`); return; }
    const missing = reviews.find(r => r.status.value && !r.text.value.trim());
    if (missing) { fail(notesState, 'Not saved: a review with a verdict needs its text.'); return; }
    notesSave.disabled = true;
    say(notesState, 'Saving…');
    try {
      const res = await api('/api/owner/notes', { method: 'POST', body, stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok || !res.data.ok) { fail(notesState, saveErrorText(res.data)); return; }
      say(notesState, `Saved the notes for ${monthName(res.data.month)}.`);
      onReportsChanged();
    } catch (err) {
      console.error(err);
      fail(notesState, 'Not saved: the request failed. Please try again.');
    } finally {
      notesSave.disabled = false;
    }
  });

  // --- The account's reports ---

  function renderAccountReports() {
    const list = $('[data-oa-reports]');
    const note = $('[data-oa-reports-note]');
    const reports = current.reports || [];
    note.textContent = reports.length ? 'Newest month first. Preview one to read it and send it.' : 'No monthly reports yet. Drafts are built on the 2nd of each month for the month before.';
    list.replaceChildren(...reports.map(r => {
      const li = el('li', 'owner__list-item');
      li.append(
        el('span', 'owner__list-main', `${monthName(r.month)} · ${r.brand.name}`),
        el('span', `owner__report-status owner__report-status--${r.status}`, reportStatusLabel(r.status)),
      );
      const b = smallButton('Preview', `Preview the ${monthName(r.month)} report for ${r.brand.name}`, () => openReport(r.id, b), 'owner__link-button');
      li.append(b);
      return li;
    }));
  }

  return {
    load,
    // After a report is sent: the table's latest report, and the open account's list.
    async refresh() {
      load();
      if (current) {
        const res = await api('/api/owner/account', { query: { id: current.account.id }, stayOn401: true });
        if (res.ok && current && res.data.account.id === current.account.id) {
          current.reports = res.data.reports;
          renderAccountReports();
        }
      }
    },
  };
}
