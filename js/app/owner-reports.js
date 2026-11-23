// The owner area's Reports tab and report preview (owner.html, Phase 10D). The list comes from GET
// /api/owner/reports (every account, newest month first); a preview from GET /api/owner/report, shown as the
// email's text version in a <pre> through textContent (the HTML version is never put in the page); Send posts to
// POST /api/owner/report/send, which claims and sends the report once (a second send answers 409 already_sent).
// Send asks first: the first press shows who it goes to and turns into "Yes, send it"; Cancel, closing the
// preview or opening another puts it back.
import { api } from './api.js';
import { el, monthName, reportStatusLabel, formatWhen, sendStep, canSend } from './owner-data.js';

const SEND_ERRORS = Object.freeze({
  already_sent: 'This report was already sent.',
  send_in_progress: 'Another send of this report is under way. Wait ten minutes, then reload and check its status.',
  inactive: 'Not sent: the account’s subscription is not running.',
  inactive_brand: 'Not sent: this brand is switched off in the setup.',
  report_failed: 'Not sent: this report could not be built.',
  send_failed: 'Not sent: the email service refused it. It is still a draft; try again later.',
});

export function initReports(root, { signedOut }) {
  const $ = sel => root.querySelector(sel);
  const state = $('[data-or-state]');
  const table = $('[data-or-table]');
  const rowsBox = $('[data-or-rows]');
  const monthSelect = $('[data-or-month]');
  const dialog = $('[data-or-preview]');
  const title = $('[data-or-preview-title]');
  const meta = $('[data-or-preview-meta]');
  const pState = $('[data-or-preview-state]');
  const subject = $('[data-or-preview-subject]');
  const text = $('[data-or-preview-text]');
  const sendArea = $('[data-or-send-area]');
  const confirm = $('[data-or-confirm]');
  const sendButton = $('[data-or-send]');
  const cancel = $('[data-or-cancel]');
  const sendState = $('[data-or-send-state]');

  let months = new Set();
  let shown = null; // the report in the preview
  let step = 'idle';
  let opener = null;
  let loadedOnce = false;
  const sentListeners = [];

  const setState = (box, words, error = false) => {
    box.classList.toggle('dash__state--error', error);
    box.textContent = words;
  };

  monthSelect.addEventListener('change', load);

  async function load() {
    loadedOnce = true;
    setState(state, 'Loading the reports…');
    try {
      const res = await api('/api/owner/reports', { query: { month: monthSelect.value || null }, stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok) throw new Error(`reports ${res.status}`);
      const reports = res.data.reports || [];
      for (const r of reports) {
        if (months.has(r.month)) continue;
        months.add(r.month);
        const opt = el('option', null, monthName(r.month));
        opt.value = r.month;
        monthSelect.append(opt);
      }
      // Months newest first, after "All months".
      const options = [...monthSelect.options].slice(1).sort((a, b) => (a.value < b.value ? 1 : -1));
      monthSelect.append(...options);
      rowsBox.replaceChildren(...reports.map(reportRow));
      table.hidden = reports.length === 0;
      setState(state, reports.length ? '' : 'No reports yet. Drafts are built on the 2nd of each month for the month before.');
    } catch (err) {
      console.error(err);
      table.hidden = true;
      setState(state, 'Sorry, the reports didn’t load. Choose the month again to retry.', true);
    }
  }

  function reportRow(r) {
    const tr = el('tr');
    // The row header opens the preview, as an account's address opens the account.
    const th = el('th');
    th.scope = 'row';
    const b = el('button', 'owner__open');
    b.type = 'button';
    // its name starts with the words on it (WCAG 2.5.3), then says which report: "October 2026 Preview, the report for …"
    b.append(el('span', 'owner__open-email', monthName(r.month)), ' ', el('span', 'owner__open-id', 'Preview'), el('span', 'visually-hidden', `, the report for ${r.brand.name}`));
    b.addEventListener('click', () => open(r.id, b));
    th.append(b);
    const status = el('td');
    status.append(el('span', `owner__report-status owner__report-status--${r.status}`, reportStatusLabel(r.status)));
    if (r.error) status.append(el('span', 'owner__hint', ` (${r.error})`));
    tr.append(th, status, el('td', null, r.brand.name), el('td', null, r.account.email), el('td', 'owner__nowrap', formatWhen(r.createdAt)), el('td', 'owner__nowrap', r.sentAt ? formatWhen(r.sentAt) : '–'));
    return tr;
  }

  // --- The preview ---

  const applyStep = next => {
    step = next;
    const asking = step === 'confirm';
    confirm.hidden = !asking;
    cancel.hidden = !asking;
    sendButton.textContent = asking ? 'Yes, send it' : 'Send to the customer';
    if (asking && shown) confirm.textContent = `Send the ${monthName(shown.month)} report for ${shown.brand.name} to ${shown.to}? The customer receives it at once, and it cannot be unsent.`;
  };

  async function open(id, button) {
    opener = button || null;
    shown = null;
    applyStep(sendStep(step, 'reset'));
    title.textContent = 'Report';
    meta.textContent = '';
    subject.textContent = '';
    text.textContent = '';
    sendArea.hidden = true;
    setState(sendState, '');
    setState(pState, 'Loading the preview…');
    if (!dialog.open) dialog.showModal();
    title.focus();
    try {
      const res = await api('/api/owner/report', { query: { id }, stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (res.status === 409 && res.data.error === 'report_failed') {
        setState(pState, `This report could not be built${res.data.reason ? ` (${res.data.reason})` : ''}, so there is nothing to preview.`, true);
        return;
      }
      if (!res.ok) throw new Error(`report ${res.status}`);
      shown = res.data;
      title.textContent = `${monthName(shown.month)} · ${shown.brand.name}`;
      meta.textContent = shown.status === 'sent'
        ? `Sent to ${shown.to} on ${formatWhen(shown.sentAt)}. This is the email exactly as sent.`
        : `${reportStatusLabel(shown.status)} for ${shown.to}. This is the email as it would be sent now, with the team’s current notes.`;
      subject.textContent = `Subject: ${shown.subject}`;
      text.textContent = shown.text;
      sendArea.hidden = !canSend(shown);
      setState(pState, '');
    } catch (err) {
      console.error(err);
      setState(pState, 'Sorry, the preview didn’t load. Close it and try again.', true);
    }
  }

  sendButton.addEventListener('click', async () => {
    if (!shown) return;
    const next = sendStep(step, 'press');
    if (next === 'confirm') { applyStep(next); return; }
    sendButton.disabled = true;
    cancel.hidden = true;
    setState(sendState, 'Sending…');
    try {
      const res = await api('/api/owner/report/send', { method: 'POST', body: { id: shown.id }, stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok || !res.data.ok) {
        applyStep('idle');
        setState(sendState, SEND_ERRORS[res.data && res.data.error] || 'Not sent: the request failed. Please try again.', true);
        return;
      }
      applyStep('idle');
      sendArea.hidden = false;
      sendButton.hidden = true;
      setState(sendState, `Sent to ${res.data.to}.`);
      meta.textContent = `Sent to ${res.data.to} on ${formatWhen(res.data.sentAt)}.`;
      if (loadedOnce) load();
      for (const fn of sentListeners) fn();
    } catch (err) {
      console.error(err);
      applyStep('idle');
      setState(sendState, 'Not sent: the request failed. Please try again.', true);
    } finally {
      sendButton.disabled = false;
    }
  });
  cancel.addEventListener('click', () => { applyStep(sendStep(step, 'cancel')); sendButton.focus(); });

  $('[data-or-preview-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => {
    applyStep('idle');
    sendButton.hidden = false;
    if (opener && opener.isConnected) opener.focus();
  });

  return {
    load,
    open,
    // After notes change, a loaded list may show other drafts' text: nothing in the list changes, so nothing to do
    // unless it was loaded; then it is reloaded to stay current.
    reload() { if (loadedOnce) load(); },
    onSent(fn) { sentListeners.push(fn); },
  };
}
