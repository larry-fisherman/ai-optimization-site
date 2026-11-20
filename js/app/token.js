// Holds the sign-in token from a /login#t=<token> link (or, for the owner, /owner#t=<token>), in memory only.
// js/main.js imports this module first and calls captureLinkToken() before anything else, so the fragment is
// out of the address bar before analytics or any other module can read the page address. The token is never
// written to a query string, to storage or into the page.
const LINK = /^#t=([A-Za-z0-9_-]{20,128})$/;
const held = { token: '', arrived: false };
// While this class is on <html> the sign-in page shows only its "Signing you in…" state. login.js removes it with
// showRequestForm() when the link fails.
export const LINK_CLASS = 'login-link';

// On the sign-in page and the owner page only: if the address carries #t=..., remember the token and remove the fragment at once.
// Also marks the page (the `login-link` class on <html>, css/dashboard.css) so it shows only "Signing you in…"
// as soon as js/main.js runs, before js/app/login.js has loaded. Safe to call more than once. Every other page, and every
// other fragment, is left alone.
export function captureLinkToken() {
  try {
    if (!document.querySelector('[data-app="login"]') && !document.querySelector('[data-app="owner"]')) return;
    const fragment = window.location.hash;
    if (!fragment.startsWith('#t=')) return;
    history.replaceState(null, '', window.location.pathname + window.location.search);
    held.arrived = true;
    document.documentElement.classList.add(LINK_CLASS);
    const match = LINK.exec(fragment);
    held.token = match ? match[1] : '';
  } catch (e) {
    console.error(e);
  }
}

// True when the page was opened from a sign-in link, well formed or not.
export const linkArrived = () => held.arrived;

// Hands the token over once and forgets it. '' when there is none.
export function takeLinkToken() {
  const token = held.token;
  held.token = '';
  return token;
}

// The sign-in page's request-a-link form (and its copy) back in view after a failed link (on either page). (If the page's code
// cannot load at all, js/main.js removes the same class itself.)
export function showRequestForm() {
  document.documentElement.classList.remove(LINK_CLASS);
}

captureLinkToken();
