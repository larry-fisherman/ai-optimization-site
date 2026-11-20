// The owner area (owner.html, Phase 10D). Signed out, js/app/owner-login.js shows the sign-in form (or signs in from
// an emailed link); signed in, this file opens the area: the account menu in the header (account.js
// mountOwnerMenu: "Owner", the address, Sign out), three tabs (Accounts, Reports, Today), and the code of each
// (owner-accounts.js, owner-reports.js, and the day's figures here). Every request goes to /api/owner/* and stays on
// the page when it answers 401 (stayOn401): the owner session has ended, so the page reloads into its sign-in form.
// All text goes through textContent; nothing is inserted as HTML. The owner area is not public copy.
import { api } from './api.js';
import { mountOwnerMenu } from './account.js';
import { tabIndexFor } from './views.js';
import { initOwnerLogin } from './owner-login.js';
import { initAccounts } from './owner-accounts.js';
import { initReports } from './owner-reports.js';
import { el, digestRows, digestDays } from './owner-data.js';

export function initOwner(root) {
  const $ = sel => root.querySelector(sel);
  const area = $('[data-owner-area]');
  const signin = $('[data-owner-signin]');
  const status = $('[data-app-status]');
  // The owner session ended (or never was): back to the sign-in form, which a reload shows.
  const signedOut = () => window.location.assign('/owner');

  initOwnerLogin(root, {
    onSignedIn: start,
    onSignedOut: () => { area.hidden = true; signin.hidden = false; },
  });

  function start(me) {
    signin.hidden = true;
    area.hidden = false;
    $('[data-owner-meta]').textContent = `Signed in as ${me.email}`;
    mountOwnerMenu(document, me, signOut);
    const reports = initReports(root, { signedOut });
    const accounts = initAccounts(root, { signedOut, openReport: reports.open, onReportsChanged: reports.reload });
    reports.onSent(() => accounts.refresh());
    initTabs({ reports: () => reports.load(), today: loadToday });
    accounts.load();
  }

  async function signOut(button) {
    button.disabled = true;
    status.textContent = 'Signing you out…';
    try {
      await api('/api/owner/auth/logout', { method: 'POST', stayOn401: true });
    } catch (err) {
      console.error(err);
    }
    window.location.assign('/owner');
  }

  // Tabs: arrow keys, Home and End move between them (views.js tabIndexFor); a panel's data loads when first shown.
  function initTabs(loaders) {
    const tabs = [...root.querySelectorAll('[data-owner-tab]')];
    const panelOf = tab => document.getElementById(tab.getAttribute('aria-controls'));
    const loaded = new Set();
    const choose = (tab, focus) => {
      for (const t of tabs) {
        const on = t === tab;
        t.ariaSelected = on ? 'true' : 'false';
        t.tabIndex = on ? 0 : -1;
        panelOf(t).hidden = !on;
      }
      if (focus) tab.focus();
      const name = tab.id === 'otab-reports' ? 'reports' : tab.id === 'otab-today' ? 'today' : null;
      if (name && !loaded.has(name)) { loaded.add(name); loaders[name](); }
    };
    for (const tab of tabs) {
      tab.addEventListener('click', () => choose(tab, false));
      tab.addEventListener('keydown', e => {
        const next = tabIndexFor(e.key, tabs.indexOf(tab), tabs.length);
        if (next === null) return;
        e.preventDefault();
        choose(tabs[next], true);
      });
    }
  }

  // Today: the digest figures for today or yesterday (UTC), as label and value rows.
  const daySelect = $('[data-ot-day]');
  const todayState = $('[data-ot-state]');
  const todayRows = $('[data-ot-rows]');
  const [today, yesterday] = digestDays(Date.now());
  for (const [value, text] of [[today, `Today, ${today}`], [yesterday, `Yesterday, ${yesterday}`]]) {
    const opt = el('option', null, text);
    opt.value = value;
    daySelect.append(opt);
  }
  daySelect.addEventListener('change', loadToday);

  async function loadToday() {
    todayState.classList.remove('dash__state--error');
    todayState.textContent = 'Loading the figures…';
    todayRows.replaceChildren();
    try {
      const res = await api('/api/owner/today', { query: { day: daySelect.value }, stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok) throw new Error(`today ${res.status}`);
      $('[data-ot-title]').textContent = res.data.lines[0] || 'Daily checks';
      for (const row of digestRows(res.data.lines)) {
        const item = el('div', row.label ? 'owner__digest-row' : 'owner__digest-row owner__digest-row--note');
        item.append(el('dt', row.label ? null : 'visually-hidden', row.label || 'Note'), el('dd', null, row.value));
        todayRows.append(item);
      }
      todayState.textContent = '';
    } catch (err) {
      console.error(err);
      todayState.classList.add('dash__state--error');
      todayState.textContent = 'Sorry, the figures didn’t load. Choose the day again to retry.';
    }
  }
}
