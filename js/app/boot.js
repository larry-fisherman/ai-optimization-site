// Starts the page named by <main data-app="...">: "login", "dashboard" or "owner" (the owner area, Phase 10D).
// Loaded by js/main.js with a dynamic import, only on those pages. All text goes through textContent; nothing is inserted as HTML.
import { initLogin } from './login.js';
import { initDashboard } from './views.js';
import { initOwner } from './owner.js';

export function initApp() {
  const root = document.querySelector('[data-app]');
  if (!root) return;
  if (root.dataset.app === 'login') initLogin(root);
  else if (root.dataset.app === 'dashboard') initDashboard(root);
  else if (root.dataset.app === 'owner') initOwner(root);
}
