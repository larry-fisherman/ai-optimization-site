// Free preview form: progressive enhancement over a Worker endpoint (POST /api/audit).
// Without JS (or if this throws) the form is hidden and a link to the contact page shows instead.
const track = (...args) => (window.legibleTrack ? window.legibleTrack(...args) : (window.legibleTrackQ ||= []).push(args));

export function initAudit() {
  const root = document.querySelector('.audit-form');
  if (!root) return;
  const form = root.querySelector('form');
  const status = root.querySelector('[data-form-status]');
  const btn = form.querySelector('[type="submit"]');
  const fallback = root.querySelector('.audit-form__fallback a');

  const say = (text, link) => {
    status.textContent = text;
    if (link) {
      const a = document.createElement('a');
      a.href = link.href;
      a.textContent = link.label;
      if (link.external) a.rel = 'noopener';
      status.append(' ', a, '.');
    }
  };
  const resetWidget = () => { try { window.turnstile?.reset(); } catch { /* widget not ready */ } };

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const site = form.elements.website;
    if (site.value.trim() && !/^[a-z][a-z0-9+.-]*:\/\//i.test(site.value.trim())) site.value = `https://${site.value.trim()}`;
    const token = form.elements['cf-turnstile-response']?.value;
    if (!token) { say('Please complete the check below the form, then send again.'); return; }
    btn.disabled = true;
    say('Sending…');
    try {
      const res = await fetch('/api/audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email: form.elements.email.value.trim(), url: site.value.trim(), turnstileToken: token }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 202 && data.ok) {
        form.reset();
        say('Check your inbox. We are asking Claude about your business and will email you its answers, usually within a few minutes. This is an automated preview, not a full audit. If it doesn’t, check your spam folder.');
        track('Audit Preview Submit');
      } else if (res.status === 429 && data.error === 'email_limit') {
        say(data.message || 'You have used your free previews.', { href: data.bookingUrl || fallback.href, label: 'Book a consultation', external: true });
      } else if (data.message) {
        say(data.message);
        track('Audit Preview Error');
      } else {
        throw new Error(`HTTP ${res.status}`);
      }
    } catch (err) {
      say('Sorry, that didn’t send. Please try again, or contact us:', { href: '/contact?topic=audit', label: 'contact page' });
      track('Audit Preview Error');
      console.error(err);
    } finally {
      btn.disabled = false;
      resetWidget();
    }
  });
}
