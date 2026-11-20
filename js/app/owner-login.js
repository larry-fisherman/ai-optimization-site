// The owner area's sign-in (owner.html, Phase 10D): the customer sign-in flow of login.js on its own endpoints.
// 1. A link from the owner sign-in email arrives as /owner#t=<token>. js/app/token.js has already taken the token
//    out of the address bar, holds it in memory and has put the page in its "Signing you in…" state. On load the
//    token is posted to /api/owner/auth/verify, /api/owner/me confirms the browser kept the owner cookie, and the
//    page reloads as /owner, signed in. If it fails, the form comes back with a message asking for a new link.
// 2. Otherwise /api/owner/me says whether the owner is signed in: then `onSignedIn(me)` opens the area; signed out,
//    the form asks for a link (POST /api/owner/auth/request, with the Turnstile token); while owner sign-in is
//    switched off (503) the page says so.
// All text goes through textContent. Every request stays on this page when signed out (stayOn401).
import { api } from './api.js';
import { linkArrived, takeLinkToken, showRequestForm } from './token.js';

const BAD_LINK = 'This sign-in link has expired or is no longer valid. Ask for a new one below.';
const FAILED = 'Sorry, that didn’t work. Please try again.';
const NO_COOKIE = 'Your browser did not keep the sign-in. This usually means cookies are blocked for this site. Allow cookies for this site and ask for a new link below.';
const SENT = 'If that address may sign in here, a link is on its way. It expires in 15 minutes, so use the newest email.';
const OFF = 'Owner sign-in is switched off: OWNER_EMAILS is empty for this environment.';

export function initOwnerLogin(root, { onSignedIn, onSignedOut }) {
  const form = root.querySelector('[data-owner-form]');
  const status = root.querySelector('[data-form-status]');
  const btn = form.querySelector('[type="submit"]');
  const say = text => { status.textContent = text; };
  // Turnstile is drawn here (render=explicit), after token.js has taken any #t= link out of the address.
  const widget = form.querySelector('.cf-turnstile');
  let widgetId;
  const renderWidget = () => {
    if (widgetId !== undefined || !window.turnstile || !widget) return;
    try {
      widgetId = window.turnstile.render(widget, { sitekey: widget.getAttribute('data-sitekey'), theme: widget.getAttribute('data-theme') || 'auto' });
    } catch (err) {
      console.error(err);
    }
  };
  const resetWidget = () => { try { if (widgetId !== undefined) window.turnstile.reset(widgetId); } catch { /* widget not ready */ } };
  const showForm = message => {
    showRequestForm();
    onSignedOut();
    if (window.turnstile) renderWidget();
    else document.querySelector('script[data-turnstile-script]')?.addEventListener('load', renderWidget);
    if (message) say(message);
  };

  if (linkArrived()) {
    const linkToken = takeLinkToken();
    if (linkToken) signInFromLink(linkToken);
    else showForm(BAD_LINK);
  } else {
    checkSignedIn();
  }

  // Runs once, on load: the token goes in a JSON body to the owner verify endpoint and is then forgotten.
  async function signInFromLink(token) {
    try {
      const res = await api('/api/owner/auth/verify', { method: 'POST', body: { token }, stayOn401: true });
      if (!(res.ok && res.data.ok)) { showForm(res.status === 503 ? OFF : (res.data.message || BAD_LINK)); return; }
      const me = await api('/api/owner/me', { stayOn401: true });
      if (me.status === 401) { showForm(NO_COOKIE); return; }
      if (!me.ok) { showForm(FAILED); return; }
      window.location.replace('/owner'); // the page stays on "Signing you in…" while it reloads, signed in
    } catch (err) {
      showForm(FAILED);
      console.error(err);
    }
  }

  // Signed in already: the area. Signed out (401): the form. Switched off (503): the form with the reason.
  async function checkSignedIn() {
    try {
      const me = await api('/api/owner/me', { stayOn401: true });
      if (me.ok && me.data && typeof me.data.email === 'string') { onSignedIn(me.data); return; }
      showForm(me.status === 503 ? OFF : '');
    } catch (err) {
      showForm(FAILED);
      console.error(err);
    }
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const turnstileToken = form.elements['cf-turnstile-response']?.value;
    if (!turnstileToken) { say('Please complete the check below the form, then send again.'); return; }
    btn.disabled = true;
    say('Sending…');
    try {
      const res = await api('/api/owner/auth/request', { method: 'POST', body: { email: form.elements.email.value.trim(), turnstileToken }, stayOn401: true });
      if (res.ok && res.data.ok) {
        form.reset();
        say(SENT);
      } else {
        say(res.status === 503 ? OFF : (res.data.message || FAILED));
      }
    } catch (err) {
      say(FAILED);
      console.error(err);
    } finally {
      btn.disabled = false;
      resetWidget();
    }
  });
}
