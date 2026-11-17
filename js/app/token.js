// Holds the one-time sign-in token from a /login#t=<token> link, in memory only.
// js/main.js imports this module first and calls captureLinkToken() before anything else, so the fragment is
// out of the address bar before analytics or any other module can read the page address. The token is never
// written to a query string, to storage or into the page.
const LINK = /^#t=([A-Za-z0-9_-]{20,128})$/;
const held = { token: '', arrived: false };

// On the sign-in page only: if the address carries #t=..., remember the token and remove the fragment at once.
// Safe to call more than once. Every other page, and every other fragment, is left alone.
export function captureLinkToken() {
  try {
    if (!document.querySelector('[data-app="login"]')) return;
    const fragment = window.location.hash;
    if (!fragment.startsWith('#t=')) return;
    history.replaceState(null, '', window.location.pathname + window.location.search);
    held.arrived = true;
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

captureLinkToken();
