// The sign-in page (login.html). Two jobs:
// 1. The form asks the Worker to email a one-time link (POST /api/auth/request, with the Turnstile token).
// 2. A link from that email arrives as /login#t=<token>. The token is in the fragment, so it never reaches a
//    server log or a Referer header. It is taken out of the address bar at once, then posted to
//    /api/auth/verify, which sets the session cookie; then the browser goes to /dashboard.
// All text goes through textContent.
import { api } from './api.js';

const LINK = /^#t=([A-Za-z0-9_-]{20,128})$/;
const BAD_LINK = 'This sign-in link has expired or has already been used. Ask for a new one below.';
const FAILED = 'Sorry, that didn’t work. Please try again, or email contact@legibletechnologies.com.';

export function initLogin(root) {
  const form = root.querySelector('[data-login-form]');
  const status = root.querySelector('[data-form-status]');
  const btn = form.querySelector('[type="submit"]');
  const say = text => { status.textContent = text; };
  const resetWidget = () => { try { window.turnstile?.reset(); } catch { /* widget not ready */ } };

  if (window.location.hash.startsWith('#t=')) {
    const match = LINK.exec(window.location.hash);
    history.replaceState(null, '', window.location.pathname + window.location.search);
    if (match) signIn(match[1]);
    else say(BAD_LINK);
  }

  async function signIn(token) {
    btn.disabled = true;
    say('Signing you in…');
    try {
      const res = await api('/api/auth/verify', { method: 'POST', body: { token } });
      if (res.ok && res.data.ok) {
        window.location.replace('/dashboard');
        return; // stay busy while the browser leaves
      }
      say(res.data.message || BAD_LINK);
    } catch (err) {
      say(FAILED);
      console.error(err);
    }
    btn.disabled = false;
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const token = form.elements['cf-turnstile-response']?.value;
    if (!token) { say('Please complete the check below the form, then send again.'); return; }
    btn.disabled = true;
    say('Sending…');
    try {
      const res = await api('/api/auth/request', { method: 'POST', body: { email: form.elements.email.value.trim(), turnstileToken: token } });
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
