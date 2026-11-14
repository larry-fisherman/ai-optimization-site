// Pricing page: "Subscribe" links (data-tier) ask the Worker for a Stripe Checkout URL, then go there.
// No price IDs or keys here: the Worker maps the tier name server-side. The page posts with fetch
// (connect-src 'self') and navigates to the returned URL; it never submits a form to Stripe.
// Without JS (or if this throws) each button stays a plain link to the contact page.
const track = (...args) => (window.legibleTrack ? window.legibleTrack(...args) : (window.legibleTrackQ ||= []).push(args));
const CHECKOUT_PREFIX = 'https://checkout.stripe.com/';

export function initCheckout() {
  const buttons = document.querySelectorAll('a[data-tier]');
  if (!buttons.length) return;
  const status = document.querySelector('[data-checkout-status]');
  let busy = false;

  const say = (text, withContact) => {
    if (!status) return;
    status.textContent = text;
    if (withContact) {
      const a = document.createElement('a');
      a.href = '/contact';
      a.textContent = 'contact us';
      status.append(' ', a, ' and we’ll set up your plan.');
    }
  };
  addEventListener('pageshow', () => { busy = false; buttons.forEach(b => b.removeAttribute('aria-disabled')); });

  buttons.forEach(btn => btn.addEventListener('click', async e => {
    // Let modified clicks open the contact page in a new tab as usual.
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (busy) return;
    busy = true;
    btn.setAttribute('aria-disabled', 'true');
    say('Opening secure checkout…');
    try {
      const res = await fetch('/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ tier: btn.dataset.tier }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && typeof data.url === 'string' && data.url.startsWith(CHECKOUT_PREFIX)) {
        track('Checkout Start', { label: btn.dataset.tier });
        window.location.assign(data.url);
        return; // stay busy while the browser leaves
      }
      say(data.message ? `${data.message} You can also` : 'Sorry, checkout didn’t open. Please try again, or', true);
      if (status) status.scrollIntoView({ block: 'nearest' });
      track('Checkout Error', { label: btn.dataset.tier });
    } catch (err) {
      say('Sorry, checkout didn’t open. Please try again, or', true);
      if (status) status.scrollIntoView({ block: 'nearest' });
      track('Checkout Error', { label: btn.dataset.tier });
      console.error(err);
    }
    busy = false;
    btn.removeAttribute('aria-disabled');
  }));
}
