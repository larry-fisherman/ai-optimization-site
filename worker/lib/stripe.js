// Stripe helpers: the tier allow-list, coupon math, Checkout Session parameters, the REST client
// and webhook signature verification. Plain fetch and WebCrypto; no SDK.

export const STRIPE_API = 'https://api.stripe.com/v1';
export const FIRST_MONTH_CENTS = 100; // $1 first month, before tax
export const CHECKOUT_URL_PREFIX = 'https://checkout.stripe.com/';
export const SIGNATURE_TOLERANCE_S = 300;

// The only tiers sold through Checkout. Enterprise is agreed by hand (Calendly), never here.
export const TIERS = Object.freeze({
  starter: Object.freeze({ name: 'Starter', cents: 6900, priceVar: 'STRIPE_PRICE_STARTER', couponVar: 'STRIPE_COUPON_STARTER' }),
  growth: Object.freeze({ name: 'Growth', cents: 14900, priceVar: 'STRIPE_PRICE_GROWTH', couponVar: 'STRIPE_COUPON_GROWTH' }),
  pro: Object.freeze({ name: 'Pro', cents: 34900, priceVar: 'STRIPE_PRICE_PRO', couponVar: 'STRIPE_COUPON_PRO' }),
});

export const isTier = t => typeof t === 'string' && Object.hasOwn(TIERS, t);

// amount_off for the first-month coupon: tier price minus $1, so the first invoice is $1 plus tax.
export function couponAmountOff(tier) {
  if (!isTier(tier)) throw new Error('unknown_tier');
  return TIERS[tier].cents - FIRST_MONTH_CENTS;
}

const dollars = cents => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;

// Price and coupon IDs come from wrangler.jsonc vars, never from the client.
// Returns null when the tier is unknown or its configuration is incomplete.
export function tierConfig(env, tier) {
  if (!isTier(tier)) return null;
  const t = TIERS[tier];
  const price = String(env[t.priceVar] || '').trim();
  const coupon = String(env[t.couponVar] || '').trim();
  if (!price || !coupon || !env.STRIPE_SECRET_KEY) return null;
  return { tier, name: t.name, cents: t.cents, price, coupon };
}

export const PORTAL_PREFIX = 'https://billing.stripe.com/p/login/';

// The per-environment portal login link (STRIPE_PORTAL_URL), or '' if unset or not a Stripe portal URL.
export const portalUrl = env => {
  const u = String((env && env.STRIPE_PORTAL_URL) || '').trim();
  return u.startsWith(PORTAL_PREFIX) ? u : '';
};

export function customText(tier, origin, portal = '') {
  const t = TIERS[tier];
  return `Today you pay ${dollars(FIRST_MONTH_CENTS)} for your first month, plus applicable tax. ` +
    `After that, ${t.name} renews at ${dollars(t.cents)} per month plus applicable tax until you cancel. ` +
    `Cancel any time in the Stripe customer portal${portal ? ` (${portal})` : ''}. Terms and refunds: ${origin}/terms`;
}

// Checkout Session parameters. Always: subscription mode, the coupon, automatic tax, required billing
// address and tax ID collection. The origin is the request's own (checked by the router), never client JSON.
export function checkoutParams(cfg, origin, { tosConsent = false, portal = '' } = {}) {
  const p = {
    mode: 'subscription',
    line_items: [{ price: cfg.price, quantity: 1 }],
    discounts: [{ coupon: cfg.coupon }],
    automatic_tax: { enabled: true },
    billing_address_collection: 'required',
    tax_id_collection: { enabled: true },
    success_url: `${origin}/pricing-thanks`,
    cancel_url: `${origin}/packages`,
    custom_text: { submit: { message: customText(cfg.tier, origin, portal) } },
    metadata: { tier: cfg.tier },
    subscription_data: { metadata: { tier: cfg.tier } },
  };
  // Only when a terms URL is set in the Stripe dashboard (Settings → Public details); otherwise Stripe rejects it.
  if (tosConsent) p.consent_collection = { terms_of_service: 'required' };
  return p;
}

// application/x-www-form-urlencoded with Stripe's bracket notation (a[b][0][c]=v).
export function toForm(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v === undefined || v === null) continue;
    if (typeof v === 'object') toForm(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

export async function stripePost(env, path, params, fetchFn = fetch) {
  const res = await fetchFn(`${STRIPE_API}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY || ''}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: toForm(params).toString(),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// Stripe-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.payload">[,v1=...]
export function parseSignatureHeader(header) {
  const out = { t: null, v1: [] };
  for (const part of String(header || '').split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't' && /^\d+$/.test(v)) out.t = Number(v);
    else if (k === 'v1' && /^[0-9a-f]{64}$/i.test(v)) out.v1.push(v.toLowerCase());
  }
  return out;
}

export async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyStripeSignature(payload, header, secret, nowMs = Date.now(), tolerance = SIGNATURE_TOLERANCE_S) {
  if (!secret || typeof payload !== 'string') return false;
  const { t, v1 } = parseSignatureHeader(header);
  if (t === null || !v1.length) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - t) > tolerance) return false;
  const expected = await hmacHex(secret, `${t}.${payload}`);
  let match = false;
  for (const sig of v1) match = timingSafeEqual(expected, sig) || match; // compare every candidate
  return match;
}
