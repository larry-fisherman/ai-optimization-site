// Contact form: progressive enhancement over a plain POST to the form's action.
// Formspree answers JSON: a 2xx without an `errors` entry is a success.
// Analytics is optional and loaded separately: queue events until it is ready.
const track = (...args) => (window.legibleTrack ? window.legibleTrack(...args) : (window.legibleTrackQ ||= []).push(args));

export function initContact() {
  const form = document.querySelector('.contact-form');
  if (!form) return;
  const status = form.querySelector('[data-form-status]');
  const btn = form.querySelector('[type="submit"]');
  const fallback = document.querySelector('.contact-form__fallback a');
  const action = form.getAttribute('action') || '';

  // /contact?topic=audit (the audit page's no-JS fallback) and ?topic=agency (the agencies page)
  // start the message for the visitor.
  const PREFILL = {
    audit: 'I’d like an AI visibility preview for my website.',
    agency: 'I’m with an agency and I’d like to talk about referring or reselling Legible for our clients.',
  };
  const topic = new URLSearchParams(location.search).get('topic');
  if (Object.hasOwn(PREFILL, topic || '') && form.elements.message && !form.elements.message.value) {
    form.elements.message.value = PREFILL[topic];
  }

  const say = (text, withEmail) => {
    status.textContent = text;
    if (withEmail && fallback) {
      const a = fallback.cloneNode(true);
      status.append(' ', a, '.');
    }
  };

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const site = form.elements.website;
    if (site && site.value.trim() && !/^[a-z][a-z0-9+.-]*:\/\//i.test(site.value.trim())) site.value = `https://${site.value.trim()}`;
    btn.disabled = true;
    say('Sending…');
    try {
      const res = await fetch(action, { method: 'POST', body: new FormData(form), headers: { Accept: 'application/json' } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.errors) throw new Error(`HTTP ${res.status}`);
      form.reset();
      say('Thanks. Your message has been sent.');
      track('Contact Form Submit');
    } catch (err) {
      say('Sorry, your message didn’t send. Please try again, or email us:', true);
      track('Contact Form Error');
      console.error(err);
    } finally {
      btn.disabled = false;
    }
  });
}
