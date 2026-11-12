#!/usr/bin/env node
// Creates Legible's Stripe Products, monthly Prices (tax-exclusive) and first-month coupons.
// Not deployed. Reads STRIPE_SECRET_KEY from the environment and prints only the created object IDs.
//
//   STRIPE_SECRET_KEY=... node tools/stripe-setup.mjs          # test mode (sk_test_ / rk_test_ only)
//   STRIPE_SECRET_KEY=... node tools/stripe-setup.mjs --live   # live mode, only when the owner says go live
//
// Safe to re-run: products and coupons use fixed IDs and prices use lookup keys, so existing
// objects are reused and printed instead of duplicated. The customer portal and Stripe Tax are
// configured by the owner in the Stripe dashboard, not here.
import { TIERS, couponAmountOff, toForm, STRIPE_API } from '../worker/lib/stripe.js';

const live = process.argv.includes('--live');
const key = process.env.STRIPE_SECRET_KEY || '';
if (!key) {
  console.error('STRIPE_SECRET_KEY is not set.');
  process.exit(1);
}
if (!live && !/^(sk|rk)_test_/.test(key)) {
  console.error('Refusing to run: STRIPE_SECRET_KEY is not a test key. Pass --live only when the owner says go live.');
  process.exit(1);
}
if (live && !/^(sk|rk)_live_/.test(key)) {
  console.error('Refusing to run: --live was passed but STRIPE_SECRET_KEY is not a live key.');
  process.exit(1);
}

async function stripe(method, path, params) {
  const init = { method, headers: { Authorization: `Bearer ${key}` } };
  if (params) {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = toForm(params).toString();
  }
  const res = await fetch(`${STRIPE_API}${path}`, init);
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// Errors: print Stripe's type/code/message only (they never contain the key).
function fail(what, r) {
  const e = (r.data && r.data.error) || {};
  console.error(`${what} failed (${r.status}): ${e.type || ''} ${e.code || ''} ${e.message || ''}`.trim());
  process.exit(1);
}

async function ensureProduct(tier) {
  const id = `legible_${tier}`;
  const got = await stripe('GET', `/products/${id}`);
  if (got.ok) return got.data.id;
  if (got.status !== 404) fail(`Looking up product ${id}`, got);
  const made = await stripe('POST', '/products', {
    id,
    name: `Legible ${TIERS[tier].name}`,
    metadata: { tier },
  });
  if (!made.ok) fail(`Creating product ${id}`, made);
  return made.data.id;
}

async function ensurePrice(tier, product) {
  const lookup = `legible_${tier}_monthly`;
  const found = await stripe('GET', `/prices?active=true&lookup_keys[]=${encodeURIComponent(lookup)}`);
  if (!found.ok) fail(`Looking up price ${lookup}`, found);
  const existing = (found.data.data || [])[0];
  if (existing) {
    if (existing.unit_amount !== TIERS[tier].cents || existing.tax_behavior !== 'exclusive') {
      console.error(`Price ${existing.id} (${lookup}) does not match ${TIERS[tier].cents} cents, tax-exclusive. Fix it in the dashboard.`);
      process.exit(1);
    }
    return existing.id;
  }
  const made = await stripe('POST', '/prices', {
    product,
    currency: 'usd',
    unit_amount: TIERS[tier].cents,
    recurring: { interval: 'month' },
    tax_behavior: 'exclusive',
    lookup_key: lookup,
    metadata: { tier },
  });
  if (!made.ok) fail(`Creating price ${lookup}`, made);
  return made.data.id;
}

// amount_off = price minus $1, duration once: the first invoice is $1 plus tax, then the full price.
async function ensureCoupon(tier, product) {
  const id = `legible_${tier}_first_month`;
  const got = await stripe('GET', `/coupons/${id}`);
  if (got.ok) {
    if (got.data.amount_off !== couponAmountOff(tier) || got.data.duration !== 'once') {
      console.error(`Coupon ${id} does not match ${couponAmountOff(tier)} cents off, once. Fix it in the dashboard.`);
      process.exit(1);
    }
    return got.data.id;
  }
  if (got.status !== 404) fail(`Looking up coupon ${id}`, got);
  const made = await stripe('POST', '/coupons', {
    id,
    name: `${TIERS[tier].name}: first month $1`,
    amount_off: couponAmountOff(tier),
    currency: 'usd',
    duration: 'once',
    applies_to: { products: [product] },
    metadata: { tier },
  });
  if (!made.ok) fail(`Creating coupon ${id}`, made);
  return made.data.id;
}

const lines = [];
for (const tier of Object.keys(TIERS)) {
  const product = await ensureProduct(tier);
  const price = await ensurePrice(tier, product);
  const coupon = await ensureCoupon(tier, product);
  const T = tier.toUpperCase();
  lines.push(`"STRIPE_PRICE_${T}": "${price}",`, `"STRIPE_COUPON_${T}": "${coupon}",`);
  console.error(`${tier}: product ${product}`);
}
console.log(`// ${live ? 'LIVE' : 'TEST'} mode IDs. Paste into the ${live ? 'production' : 'env.staging'} "vars" block of wrangler.jsonc.`);
for (const l of lines) console.log(l);
