// The sign-in page (login.html). Three jobs:
// 1. A link from the sign-in or welcome email arrives as /login#t=<token>. js/app/token.js has already taken the
//    token out of the address bar, holds it in memory and has put the page in its "Signing you in…" state (the
//    form and the other copy hidden). On load the token is posted to /api/auth/verify, /api/auth/me confirms the
//    browser kept the session cookie, and the browser goes to /dashboard. A link signs in as often as it is opened
//    until it expires (owner decision 2026-11-19), so a mail scanner that opened it first does not spend it. If it
//    fails, the form comes back with a message asking for a new link.
// 2. Opened without a link by someone already signed in: /api/auth/me says so and the browser goes to /dashboard.
// 3. Otherwise the form asks the Worker to email a sign-in link (POST /api/auth/request, with the Turnstile token).
// All text goes through textContent.
import { api } from './api.js';
import { linkArrived, takeLinkToken, showRequestForm } from './token.js';

const BAD_LINK = 'This sign-in link has expired or is no longer valid. Ask for a new one below.';
const FAILED = 'Sorry, that didn’t work. Please try again, or email contact@legibletechnologies.com.';
const NO_COOKIE = 'Your browser did not keep the sign-in, so we could not open your dashboard. This usually means cookies are blocked for this site. Allow cookies for this site and ask for a new link below, or email contact@legibletechnologies.com.';
const SENT = 'If that address has a Legible account, a sign-in link is on its way. The link expires in 15 minutes, so use the newest email.';

export function initLogin(root) {
  const form = root.querySelector('[data-login-form]');
  const status = root.querySelector('[data-form-status]');
  const btn = form.querySelector('[type="submit"]');
  const say = text => { status.textContent = text; };
  // Turnstile loads with render=explicit, so it draws no widget on its own. It is drawn here, which runs only
  // after js/app/token.js has taken any #t= token out of the address (js/main.js imports token.js first and
  // loads this module later).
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
  if (window.turnstile) renderWidget();
  else document.querySelector('script[data-turnstile-script]')?.addEventListener('load', renderWidget);
  const resetWidget = () => { try { if (widgetId !== undefined) window.turnstile.reset(widgetId); } catch { /* widget not ready */ } };

  // The form back in view with a message, after a link that did not sign in.
  const showForm = message => {
    showRequestForm();
    say(message);
  };

  if (linkArrived()) {
    const linkToken = takeLinkToken();
    if (linkToken) signInFromLink(linkToken);
    else showForm(BAD_LINK);
  } else {
    goIfSignedIn();
  }

  // Runs once, on load: the token goes in a JSON body to the verify endpoint and is then forgotten.
  async function signInFromLink(token) {
    try {
      const res = await api('/api/auth/verify', { method: 'POST', body: { token } });
      if (!(res.ok && res.data.ok)) { showForm(res.data.message || BAD_LINK); return; }
      // Check that the browser kept the session cookie before leaving the page.
      const me = await api('/api/auth/me', { stayOn401: true });
      if (me.status === 401) { showForm(NO_COOKIE); return; }
      if (!me.ok) { showForm(FAILED); return; }
      window.location.replace('/dashboard'); // the page stays on "Signing you in…" while the browser leaves
    } catch (err) {
      showForm(FAILED);
      console.error(err);
    }
  }

  // Someone already signed in has no use for the form: straight to the dashboard. Signed out (401) or any
  // failure leaves the form as it is.
  async function goIfSignedIn() {
    try {
      const me = await api('/api/auth/me', { stayOn401: true });
      if (me.ok && me.data && typeof me.data.email === 'string') window.location.replace('/dashboard');
    } catch (err) {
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
      const res = await api('/api/auth/request', { method: 'POST', body: { email: form.elements.email.value.trim(), turnstileToken } });
      if (res.ok && res.data.ok) {
        form.reset();
        say(SENT);
      } else {
        say(res.data.message || FAILED);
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
