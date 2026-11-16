// Starts the page named by <main data-app="...">: "login" or "dashboard". Loaded by js/main.js with a
// dynamic import, only on those two pages. All text goes through textContent; nothing is inserted as HTML.
import { api } from './api.js';
import { initLogin } from './login.js';

const PLANS = { starter: 'Starter', growth: 'Growth', pro: 'Pro', enterprise: 'Enterprise' };

export function initApp() {
  const root = document.querySelector('[data-app]');
  if (!root) return;
  if (root.dataset.app === 'login') initLogin(root);
  else if (root.dataset.app === 'dashboard') initDashboard(root);
}

// For now: who is signed in, their plan, whether the account is set up yet, and a sign-out button.
// The results views replace this. Signed out, api() sends the browser to /login.
async function initDashboard(root) {
  const status = root.querySelector('[data-app-status]');
  const account = root.querySelector('[data-app-account]');
  const error = root.querySelector('[data-app-error]');
  const signout = root.querySelector('[data-app-signout]');
  const fail = err => {
    status.textContent = '';
    account.hidden = true;
    error.hidden = false;
    if (err) console.error(err);
  };

  signout.addEventListener('click', async () => {
    signout.disabled = true;
    status.textContent = 'Signing you out…';
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch (err) {
      console.error(err);
    }
    window.location.assign('/login');
  });

  status.textContent = 'Loading your dashboard…';
  try {
    const res = await api('/api/auth/me');
    if (!res.ok || typeof res.data.email !== 'string') { fail(); return; }
    root.querySelector('[data-app-email]').textContent = res.data.email;
    root.querySelector('[data-app-plan]').textContent = PLANS[res.data.tier] || String(res.data.tier || '');
    root.querySelector('[data-app-setup]').hidden = res.data.setup === true;
    root.querySelector('[data-app-ready]').hidden = res.data.setup !== true;
    status.textContent = '';
    account.hidden = false;
  } catch (err) {
    fail(err);
  }
}
