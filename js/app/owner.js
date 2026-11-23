// The owner area (owner.html, Phase 10D; on the dashboard's app shell since Phase 11C, D23). Signed out,
// js/app/owner-login.js shows the sign-in form (or signs in from an emailed link); signed in, this file opens the
// area: the account menu in the header (account.js mountOwnerMenu: "Owner", the address, Sign out), the sidebar (and
// on phones the tab bar) of four sections (js/app/shell.js: Accounts, Help requests, Reports, Today), and the code
// of each (owner-accounts.js, owner-help.js, owner-reports.js, and the day's figures here). The section is held in
// memory only: owner code reads nothing from the address, and the page opens on Accounts. Every request goes to
// /api/owner/* and stays on the page when it answers 401 (stayOn401): the owner session has ended, so the page
// reloads into its sign-in form. All text goes through textContent; nothing is inserted as HTML. The owner area is
// not public copy.
import { api } from './api.js';
import { mountOwnerMenu } from './account.js';
import { initShell } from './shell.js';
import { initOwnerLogin } from './owner-login.js';
import { initAccounts } from './owner-accounts.js';
import { initReports } from './owner-reports.js';
import { initHelp } from './owner-help.js';
import { el, digestRows, digestDays } from './owner-data.js';

// The sections, in nav order, and their names (the page's <h1> and the tab title).
export const OWNER_SECTIONS = Object.freeze(['accounts', 'help', 'reports', 'today']);
const SECTION_NAMES = Object.freeze({ accounts: 'Accounts', help: 'Help requests', reports: 'Reports', today: 'Today' });

export function initOwner(root) {
  const $ = sel => root.querySelector(sel);
  const area = $('[data-owner-area]');
  const signin = $('[data-owner-signin]');
  const status = $('[data-app-status]');
  const title = $('[data-app-title]');
  // The owner session ended (or never was): back to the sign-in form, which a reload shows.
  const signedOut = () => window.location.assign('/owner');

  initOwnerLogin(root, {
    onSignedIn: start,
    onSignedOut: () => { area.hidden = true; signin.hidden = false; },
  });

  function start(me) {
    signin.hidden = true;
    area.hidden = false;
    $('[data-owner-nav]').hidden = false;
    $('[data-owner-tabbar]').hidden = false;
    mountOwnerMenu(document, me, signOut);
    const reports = initReports(root, { signedOut });
    let help = null;
    const accounts = initAccounts(root, {
      signedOut, openReport: reports.open, onReportsChanged: reports.reload, onHelpChanged: () => help.load(),
    });
    help = initHelp(root, {
      signedOut,
      // "Open account" in Help requests: the Accounts section, with that account open (focus goes to its address).
      openAccount: id => { show('accounts', false); accounts.open(id); },
      onChanged: () => accounts.load(),
      onCount: showHelpCount,
    });
    reports.onSent(() => accounts.refresh());
    const loaders = { reports: () => reports.load(), today: loadToday };
    const loaded = new Set();
    let current = null;
    const shell = initShell(root, section => {
      // "Accounts" while an account is open goes back to the table.
      if (section === 'accounts' && current === 'accounts' && accounts.isOpen()) accounts.showList();
      show(section, true);
    });

    // The section on screen: its view shown and the others hidden, its links marked current, its name as the page's
    // <h1> and in the tab title, its data loaded when it is first shown. `moved`: the owner chose it, so focus goes
    // to the heading and the change is announced.
    function show(section, moved) {
      const s = OWNER_SECTIONS.includes(section) ? section : 'accounts';
      current = s;
      for (const view of root.querySelectorAll('[data-owner-view]')) view.hidden = view.getAttribute('data-owner-view') !== s;
      shell.setCurrent(s);
      title.textContent = SECTION_NAMES[s];
      document.title = `${SECTION_NAMES[s]} — Owner area — Legible`;
      if (loaders[s] && !loaded.has(s)) { loaded.add(s); loaders[s](); }
      if (moved) {
        window.scrollTo(0, 0);
        title.focus();
        status.textContent = `${SECTION_NAMES[s]} shown.`;
      }
    }

    show('accounts', false);
    accounts.load();
    help.load(); // now, not when first shown: its count goes in the nav
  }

  // The number of open help requests, as text in each "Help requests" nav item: "Help requests (2)" to a screen
  // reader, a small badge on screen; none when there are none.
  function showHelpCount(n, truncated) {
    for (const box of root.querySelectorAll('[data-owner-help-count]')) {
      box.hidden = !n;
      box.replaceChildren();
      if (n) box.append(el('span', 'visually-hidden', ' ('), `${n}${truncated ? '+' : ''}`, el('span', 'visually-hidden', ')'));
    }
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
