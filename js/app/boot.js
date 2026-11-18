// Starts the page named by <main data-app="...">: "login" or "dashboard". Loaded by js/main.js with a
// dynamic import, only on those two pages. All text goes through textContent; nothing is inserted as HTML.
import { initLogin } from './login.js';
import { initDashboard } from './views.js';

export function initApp() {
  const root = document.querySelector('[data-app]');
  if (!root) return;
  if (root.dataset.app === 'login') initLogin(root);
  else if (root.dataset.app === 'dashboard') initDashboard(root);
}
