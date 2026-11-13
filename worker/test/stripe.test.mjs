import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TIERS, isTier, couponAmountOff, tierConfig, checkoutParams, portalUrl, toForm, hmacHex, verifyStripeSignature, FIRST_MONTH_CENTS,
} from '../lib/stripe.js';
import { handleCheckout, handleStripeWebhook, subscriptionRow } from '../lib/checkout.js';
import worker from '../index.js';

// Fake values only: never real keys (the repo's secret scan would catch real-looking ones).
const ENV = {
  STRIPE_SECRET_KEY: 'sk_test_fake',
  STRIPE_WEBHOOK_SECRET: 'whsec_fake',
  STRIPE_PRICE_STARTER: 'price_starter_fake', STRIPE_COUPON_STARTER: 'coupon_starter_fake',
  STRIPE_PRICE_GROWTH: 'price_growth_fake', STRIPE_COUPON_GROWTH: 'coupon_growth_fake',
  STRIPE_PRICE_PRO: 'price_pro_fake', STRIPE_COUPON_PRO: 'coupon_pro_fake',
  OWNER_NOTIFY_EMAIL: 'owner@legible.test', RESEND_API_KEY: 'fake-resend-key',
};
const ORIGIN = 'https://site.test';
const ctx = () => { const p = []; return { waitUntil: x => p.push(x), done: () => Promise.all(p) }; };
const post = (path, body, headers = {}) => new Request(ORIGIN + path, {
  method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers }, body,
});

test('tier allow-list', () => {
  assert.deepEqual(Object.keys(TIERS), ['starter', 'growth', 'pro']);
  for (const t of ['starter', 'growth', 'pro']) assert.equal(isTier(t), true);
  for (const t of ['enterprise', 'STARTER', '__proto__', 'constructor', '', null, 69, {}]) assert.equal(isTier(t), false, String(t));
  assert.equal(tierConfig(ENV, 'enterprise'), null);
  assert.equal(tierConfig({ ...ENV, STRIPE_PRICE_GROWTH: '' }, 'growth'), null);
  assert.equal(tierConfig({ ...ENV, STRIPE_SECRET_KEY: '' }, 'starter'), null);
  assert.deepEqual(tierConfig(ENV, 'pro'), { tier: 'pro', name: 'Pro', cents: 34900, price: 'price_pro_fake', coupon: 'coupon_pro_fake' });
});

test('coupon math: first invoice is $1, then the tier price', () => {
  assert.equal(FIRST_MONTH_CENTS, 100);
  assert.equal(couponAmountOff('starter'), 6800);
  assert.equal(couponAmountOff('growth'), 14800);
  assert.equal(couponAmountOff('pro'), 34800);
  for (const t of Object.keys(TIERS)) assert.equal(TIERS[t].cents - couponAmountOff(t), 100);
  assert.throws(() => couponAmountOff('enterprise'));
});

test('checkout params always enable automatic tax and tax ID collection', () => {
  for (const t of Object.keys(TIERS)) {
    const p = checkoutParams(tierConfig(ENV, t), ORIGIN);
    assert.equal(p.mode, 'subscription');
    assert.deepEqual(p.automatic_tax, { enabled: true });
    assert.deepEqual(p.tax_id_collection, { enabled: true });
    assert.equal(p.billing_address_collection, 'required');
    assert.deepEqual(p.line_items, [{ price: `price_${t}_fake`, quantity: 1 }]);
    assert.deepEqual(p.discounts, [{ coupon: `coupon_${t}_fake` }]);
    assert.equal(p.success_url, `${ORIGIN}/pricing-thanks`);
    assert.equal(p.cancel_url, `${ORIGIN}/packages`);
    assert.match(p.custom_text.submit.message, /\$1 for your first month, plus applicable tax/);
    assert.ok(p.custom_text.submit.message.includes(`$${TIERS[t].cents / 100} per month plus applicable tax until you cancel`));
    assert.ok(p.custom_text.submit.message.includes(`${ORIGIN}/terms`));
    assert.equal(p.consent_collection, undefined);
    const form = toForm(p);
    assert.equal(form.get('automatic_tax[enabled]'), 'true');
    assert.equal(form.get('tax_id_collection[enabled]'), 'true');
    assert.equal(form.get('line_items[0][price]'), `price_${t}_fake`);
    assert.equal(form.get('discounts[0][coupon]'), `coupon_${t}_fake`);
  }
  assert.deepEqual(checkoutParams(tierConfig(ENV, 'starter'), ORIGIN, { tosConsent: true }).consent_collection, { terms_of_service: 'required' });
  const test = 'https://billing.stripe.com/p/login/test_8x2fZg4528jzbNi8stabK00';
  assert.equal(portalUrl({ STRIPE_PORTAL_URL: test }), test);
  assert.equal(portalUrl({ STRIPE_PORTAL_URL: 'https://evil.test/p/login/x' }), '');
  assert.equal(portalUrl({}), '');
  assert.ok(checkoutParams(tierConfig(ENV, 'starter'), ORIGIN, { portal: test }).custom_text.submit.message.includes(`portal (${test})`));
});

test('POST /api/checkout: server-side mapping, request origin, {url}', async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_test_fake' }), { status: 200 });
  };
  const res = await handleCheckout(post('/api/checkout', JSON.stringify({ tier: 'growth', price: 'price_evil', success_url: 'https://evil.test' })), ENV, ctx(), { fetch: fetchFn });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, url: 'https://checkout.stripe.com/c/pay/cs_test_fake' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk_test_fake');
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get('line_items[0][price]'), 'price_growth_fake');
  assert.equal(body.get('success_url'), `${ORIGIN}/pricing-thanks`);
  assert.equal(body.get('automatic_tax[enabled]'), 'true');
  assert.ok(!calls[0].init.body.includes('evil'));
});

test('POST /api/checkout refusals', async () => {
  const never = async () => { throw new Error('no network'); };
  assert.equal((await handleCheckout(post('/api/checkout', JSON.stringify({ tier: 'enterprise' })), ENV, ctx(), { fetch: never })).status, 400);
  assert.equal((await handleCheckout(post('/api/checkout', 'nope'), ENV, ctx(), { fetch: never })).status, 400);
  const unset = await handleCheckout(post('/api/checkout', JSON.stringify({ tier: 'starter' })), { ...ENV, STRIPE_PRICE_STARTER: '' }, ctx(), { fetch: never });
  assert.equal(unset.status, 503);
  assert.equal((await unset.json()).error, 'checkout_unconfigured');
  // Through the router: a foreign Origin is refused before any work.
  const foreign = await worker.fetch(post('/api/checkout', JSON.stringify({ tier: 'starter' }), { Origin: 'https://evil.test' }), ENV, ctx());
  assert.equal(foreign.status, 403);
});

test('Stripe error (e.g. Stripe Tax not set up) is a 503 and the owner is notified', async () => {
  const sent = [];
  const fetchFn = async (url, init) => {
    if (url.startsWith('https://api.stripe.com/')) {
      return new Response(JSON.stringify({ error: { type: 'invalid_request_error', code: 'tax_not_configured', message: 'Stripe Tax has not been activated' } }), { status: 400 });
    }
    sent.push(JSON.parse(init.body));
    return new Response('{}', { status: 200 });
  };
  const c = ctx();
  const res = await handleCheckout(post('/api/checkout', JSON.stringify({ tier: 'pro' })), ENV, c, { fetch: fetchFn });
  await c.done();
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'checkout_unavailable');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ['owner@legible.test']);
  assert.match(sent[0].text, /tax_not_configured/);
  assert.ok(!sent[0].text.includes('sk_test_fake'));
});

async function signed(payload, secret = 'whsec_fake', t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${await hmacHex(secret, `${t}.${payload}`)}`;
}

test('signature verification: valid, wrong secret, stale timestamp, malformed', async () => {
  const payload = '{"id":"evt_1"}';
  const now = Date.now();
  assert.equal(await verifyStripeSignature(payload, await signed(payload), 'whsec_fake', now), true);
  assert.equal(await verifyStripeSignature(payload, await signed(payload, 'whsec_other'), 'whsec_fake', now), false);
  const stale = Math.floor(now / 1000) - 301;
  assert.equal(await verifyStripeSignature(payload, await signed(payload, 'whsec_fake', stale), 'whsec_fake', now), false);
  assert.equal(await verifyStripeSignature(payload + ' ', await signed(payload), 'whsec_fake', now), false);
  assert.equal(await verifyStripeSignature(payload, '', 'whsec_fake', now), false);
  assert.equal(await verifyStripeSignature(payload, 'v1=abc', 'whsec_fake', now), false);
  assert.equal(await verifyStripeSignature(payload, await signed(payload), '', now), false);
  // A second v1 (secret rotation) is accepted when either matches.
  const t = Math.floor(now / 1000);
  const both = `t=${t},v1=${'0'.repeat(64)},v1=${await hmacHex('whsec_fake', `${t}.${payload}`)}`;
  assert.equal(await verifyStripeSignature(payload, both, 'whsec_fake', now), true);
});

function fakeDb() {
  const state = { events: new Map(), subs: new Map() };
  const prepare = sql => ({
    bind: (...a) => ({
      run: async () => {
        if (sql.startsWith('INSERT OR IGNORE INTO stripe_events')) {
          if (state.events.has(a[0])) return { meta: { changes: 0 } };
          state.events.set(a[0], a[1]);
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith('INSERT INTO subscriptions')) {
          const [customer_id, tier, status, email, updated_at] = a;
          const old = state.subs.get(customer_id);
          if (!old) state.subs.set(customer_id, { tier, status, email, updated_at });
          else if (updated_at >= old.updated_at) state.subs.set(customer_id, { tier: tier ?? old.tier, status, email: email ?? old.email, updated_at });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith('DELETE FROM stripe_events')) { state.events.delete(a[0]); return { meta: {} }; }
        throw new Error('unexpected sql ' + sql);
      },
    }),
  });
  return { state, prepare };
}

test('webhook: 503 without secret, 400 on bad signature, processed once, replay ignored', async () => {
  const sent = [];
  const fetchFn = async (_u, init) => { sent.push(JSON.parse(init.body)); return new Response('{}'); };
  const db = fakeDb();
  const env = { ...ENV, DB: db };
  const event = {
    id: 'evt_test_1', type: 'checkout.session.completed', created: 1700000000,
    data: { object: { customer: 'cus_fake', metadata: { tier: 'growth' }, customer_details: { email: 'buyer@legible.test' } } },
  };
  const payload = JSON.stringify(event);
  const hook = async (sig, e = env) => {
    const c = ctx();
    const r = await handleStripeWebhook(new Request(ORIGIN + '/api/stripe-webhook', { method: 'POST', headers: { 'Stripe-Signature': sig }, body: payload }), e, c, { fetch: fetchFn });
    await c.done();
    return r;
  };
  assert.equal((await hook(await signed(payload), { ...env, STRIPE_WEBHOOK_SECRET: '' })).status, 503);
  // Through the router: no Origin needed (signature-authenticated); a bad signature never reaches D1 or the network.
  const viaRouter = await worker.fetch(new Request(ORIGIN + '/api/stripe-webhook', { method: 'POST', headers: { 'Stripe-Signature': 't=1,v1=' + '0'.repeat(64) }, body: payload }), env, ctx());
  assert.equal(viaRouter.status, 400);
  const viaAlias = await worker.fetch(new Request(ORIGIN + '/api/stripe/webhook', { method: 'POST', headers: { 'Stripe-Signature': 't=1,v1=' + '0'.repeat(64) }, body: payload }), env, ctx());
  assert.equal(viaAlias.status, 400);
  assert.equal((await hook(await signed(payload, 'whsec_other'))).status, 400);
  assert.equal(db.state.events.size, 0);
  const ok = await hook(await signed(payload));
  assert.equal(ok.status, 200);
  assert.deepEqual(db.state.subs.get('cus_fake'), { tier: 'growth', status: 'active', email: 'buyer@legible.test', updated_at: 1700000000000 });
  assert.equal(sent.length, 1);
  const again = await hook(await signed(payload));
  assert.equal(again.status, 200);
  assert.equal((await again.json()).duplicate, true);
  assert.equal(sent.length, 1);
});

test('subscription rows for the handled events; unknown tiers are dropped', () => {
  const ev = (type, object) => ({ id: 'evt', type, created: 1, data: { object } });
  assert.equal(subscriptionRow(ev('customer.subscription.updated', { customer: 'cus_1', status: 'past_due', metadata: { tier: 'pro' } })).status, 'past_due');
  assert.equal(subscriptionRow(ev('customer.subscription.deleted', { customer: 'cus_1', status: 'canceled' })).status, 'canceled');
  assert.equal(subscriptionRow(ev('invoice.payment_failed', { customer: 'cus_1', customer_email: 'a@legible.test' })).status, 'payment_failed');
  assert.equal(subscriptionRow(ev('checkout.session.completed', { customer: 'cus_1', metadata: { tier: 'enterprise' } })).tier, null);
  assert.equal(subscriptionRow(ev('charge.refunded', { customer: 'cus_1' })), null);
  assert.equal(subscriptionRow(ev('customer.subscription.updated', {})), null);
});
