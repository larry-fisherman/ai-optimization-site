// POST /api/checkout and POST /api/stripe-webhook. TEST keys until the owner says go live.
// Refunds are not handled in code (issued by hand in the Stripe dashboard). No card data is stored.
import { jsonResponse } from './http.js';
import { sendEmail } from './resend.js';
import { escapeHtml } from './report.js';
import {
  isTier, tierConfig, checkoutParams, stripePost, verifyStripeSignature, CHECKOUT_URL_PREFIX,
} from './stripe.js';

const MAX_CHECKOUT_BODY = 1024;
const MAX_WEBHOOK_BODY = 512 * 1024;
const UNAVAILABLE = 'Sorry, checkout isn’t available right now. Please try again later.';
const clip = (s, n) => String(s ?? '').replace(/[\r\n]+/g, ' ').slice(0, n);

async function notifyOwner(env, fetchFn, subject, lines) {
  if (!env.OWNER_NOTIFY_EMAIL) return;
  const text = lines.join('\n');
  const html = `<p>${lines.map(escapeHtml).join('<br>')}</p>`;
  try {
    await sendEmail(env, { to: env.OWNER_NOTIFY_EMAIL, subject, html, text }, fetchFn);
  } catch (e) {
    console.error('owner_notify_failed', e.message);
  }
}

export async function handleCheckout(request, env, ctx, deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_CHECKOUT_BODY) return jsonResponse({ ok: false, error: 'too_large' }, 413);
  const raw = await request.text();
  if (raw.length > MAX_CHECKOUT_BODY) return jsonResponse({ ok: false, error: 'too_large' }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { body = null; }
  const tier = body && typeof body === 'object' ? body.tier : undefined;
  if (!isTier(tier)) {
    return jsonResponse({ ok: false, error: 'invalid_tier', message: 'Please choose Starter, Growth or Pro.' }, 400);
  }
  const cfg = tierConfig(env, tier);
  if (!cfg) {
    // Price vars or the secret key are not set yet (owner-pending setup).
    return jsonResponse({ ok: false, error: 'checkout_unconfigured', message: UNAVAILABLE }, 503);
  }
  // The router has already required Origin === this request's origin; use that, never client JSON.
  const origin = new URL(request.url).origin;
  const params = checkoutParams(cfg, origin, { tosConsent: env.STRIPE_TOS_CONSENT === 'true' });
  let result;
  try {
    result = await stripePost(env, '/checkout/sessions', params, fetchFn);
  } catch (e) {
    result = { ok: false, status: 0, data: { error: { type: 'network', message: e.message } } };
  }
  const url = result.data && result.data.url;
  if (result.ok && typeof url === 'string' && url.startsWith(CHECKOUT_URL_PREFIX)) {
    return jsonResponse({ ok: true, url }, 200);
  }
  // No fallback to untaxed checkout: a Stripe refusal or configuration error is a 503 and the owner is told.
  const err = (result.data && result.data.error) || {};
  console.error('checkout_failed', result.status, clip(err.code || err.type, 60));
  const lines = [`Tier: ${tier}`, `Stripe status: ${result.status}`, `Type: ${clip(err.type, 60)}`,
    `Code: ${clip(err.code, 80)}`, `Message: ${clip(err.message, 300)}`,
    'Most common cause: Stripe Managed Payments (on by default) rejects Checkout parameters it does not support; the Stripe message above names the one it refused. See README → Troubleshooting.'];
  ctx.waitUntil(notifyOwner(env, fetchFn, 'Checkout failed', lines));
  return jsonResponse({ ok: false, error: 'checkout_unavailable', message: UNAVAILABLE }, 503);
}

const HANDLED = new Set(['checkout.session.completed', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.payment_failed']);

// The minimal subscriptions row for an event, or null if the event carries no customer.
export function subscriptionRow(event) {
  const o = (event && event.data && event.data.object) || {};
  const customer = typeof o.customer === 'string' ? o.customer : (o.customer && o.customer.id) || null;
  if (!customer) return null;
  const tierOf = m => (m && isTier(m.tier) ? m.tier : null);
  const at = Number(event.created) > 0 ? Number(event.created) * 1000 : Date.now();
  switch (event.type) {
    case 'checkout.session.completed':
      return { customer, tier: tierOf(o.metadata), status: 'active', email: (o.customer_details && o.customer_details.email) || o.customer_email || null, at };
    case 'customer.subscription.updated':
      return { customer, tier: tierOf(o.metadata), status: clip(o.status, 40) || 'unknown', email: null, at };
    case 'customer.subscription.deleted':
      return { customer, tier: tierOf(o.metadata), status: 'canceled', email: null, at };
    case 'invoice.payment_failed':
      return { customer, tier: null, status: 'payment_failed', email: o.customer_email || null, at };
    default:
      return null;
  }
}

// Upsert; an older event never overwrites a newer one.
export const UPSERT_SQL = 'INSERT INTO subscriptions (customer_id, tier, status, email, updated_at) VALUES (?, ?, ?, ?, ?) ' +
  'ON CONFLICT(customer_id) DO UPDATE SET tier = COALESCE(excluded.tier, subscriptions.tier), status = excluded.status, ' +
  'email = COALESCE(excluded.email, subscriptions.email), updated_at = excluded.updated_at ' +
  'WHERE excluded.updated_at >= subscriptions.updated_at';

export async function handleStripeWebhook(request, env, ctx, deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const now = deps.now || Date.now();
  if (!env.STRIPE_WEBHOOK_SECRET) return jsonResponse({ error: 'webhook_unconfigured' }, 503);
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_WEBHOOK_BODY) return jsonResponse({ error: 'too_large' }, 413);
  const payload = await request.text();
  if (payload.length > MAX_WEBHOOK_BODY) return jsonResponse({ error: 'too_large' }, 413);
  if (!(await verifyStripeSignature(payload, request.headers.get('Stripe-Signature'), env.STRIPE_WEBHOOK_SECRET, now))) {
    return jsonResponse({ error: 'bad_signature' }, 400);
  }
  let event;
  try { event = JSON.parse(payload); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  if (!event || typeof event.id !== 'string' || typeof event.type !== 'string') return jsonResponse({ error: 'invalid_event' }, 400);

  // Idempotent on event id: a replay is acknowledged and ignored.
  const ins = await env.DB.prepare('INSERT OR IGNORE INTO stripe_events (id, type, received_at) VALUES (?, ?, ?)')
    .bind(event.id, clip(event.type, 80), now).run();
  if (ins && ins.meta && ins.meta.changes === 0) return jsonResponse({ received: true, duplicate: true }, 200);

  if (HANDLED.has(event.type)) {
    const row = subscriptionRow(event);
    if (row) {
      try {
        await env.DB.prepare(UPSERT_SQL).bind(row.customer, row.tier, row.status, row.email, row.at).run();
      } catch (e) {
        // Forget the event so Stripe's retry is processed.
        console.error('webhook_store_failed', event.type);
        await env.DB.prepare('DELETE FROM stripe_events WHERE id = ?').bind(event.id).run().catch(() => {});
        return jsonResponse({ error: 'store_failed' }, 500);
      }
      ctx.waitUntil(notifyOwner(env, fetchFn, `Stripe: ${event.type}`, [
        `Event: ${event.type}`, `Customer: ${clip(row.customer, 80)}`, `Tier: ${row.tier || '(unchanged)'}`,
        `Status: ${row.status}`, `Email: ${clip(row.email, 254) || '(not in event)'}`,
      ]));
    }
  }
  return jsonResponse({ received: true }, 200);
}
