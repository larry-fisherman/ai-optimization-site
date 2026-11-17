// The sign-in page (login.html). Two jobs:
// 1. The form asks the Worker to email a one-time link (POST /api/auth/request, with the Turnstile token).
// 2. A link from that email arrives as /login#t=<token>. js/app/token.js has already taken the token out of
//    the address bar and holds it in memory. Nothing is sent on page load: the page shows a "Finish signing
//    in" button, and only a click posts the token to /api/auth/verify. A mail scanner or link preview that
//    opens the page therefore cannot spend the link, and nobody is signed in without choosing to be.
// All text goes through textContent.
import { api } from './api.js';
import { linkArrived, takeLinkToken } from './token.js';

const BAD_LINK = 'This sign-in link has expired or has already been used. Ask for a new one below.';
const FAILED = 'Sorry, that didn’t work. Please try again, or email contact@legibletechnologies.com.';
const NO_COOKIE = 'Your browser did not keep the sign-in, so we could not open your dashboard. This usually means cookies are blocked for this site. Allow cookies for this site and ask for a new link below, or email contact@legibletechnologies.com.';

export function initLogin(root) {
  const form = root.querySelector('[data-login-form]');
  const status = root.querySelector('[data-form-status]');
  const btn = form.querySelector('[type="submit"]');
  const finish = root.querySelector('[data-login-finish]');
  const finishBtn = root.querySelector('[data-login-finish-button]');
  const finishStatus = root.querySelector('[data-login-finish-status]');
  const say = text => { status.textContent = text; };
  const resetWidget = () => { try { window.turnstile?.reset(); } catch { /* widget not ready */ } };

  if (linkArrived()) {
    const linkToken = takeLinkToken();
    if (linkToken) offerFinish(linkToken);
    else say(BAD_LINK);
  }

  // Shows the button; the token stays in this closure until the click.
  function offerFinish(linkToken) {
    let pending = linkToken;
    finish.hidden = false;
    finishBtn.addEventListener('click', async () => {
      if (!pending) return;
      const token = pending;
      pending = '';
      finishBtn.disabled = true;
      finishStatus.textContent = 'Signing you in…';
      const stop = message => {
        finish.hidden = true;
        say(message);
      };
      try {
        const res = await api('/api/auth/verify', { method: 'POST', body: { token } });
        if (!(res.ok && res.data.ok)) { stop(res.data.message || BAD_LINK); return; }
        // The link is spent. Check that the browser kept the session cookie before leaving the page.
        const me = await api('/api/auth/me', { stayOn401: true });
        if (me.status === 401) { stop(NO_COOKIE); return; }
        window.location.replace('/dashboard'); // stay busy while the browser leaves
      } catch (err) {
        stop(FAILED);
        console.error(err);
      }
    });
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
        say('If that address has a Legible account, a sign-in link is on its way. It works once and expires soon, so use the newest email.');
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
