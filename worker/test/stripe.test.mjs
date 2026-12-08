import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TIERS, isTier, tierConfig, checkoutParams, portalUrl, toForm, hmacHex, verifyStripeSignature,
} from '../lib/stripe.js';
import { handleCheckout, handleStripeWebhook, subscriptionRow } from '../lib/checkout.js';
import worker from '../index.js';
import { createD1 } from './_d1.mjs';
import { mirrorAccount, renderWelcomeEmail, WELCOME_SUBJECT } from '../lib/checkout.js';

// Fake values only: never real keys (the repo's secret scan would catch real-looking ones).
const ENV = {
  STRIPE_SECRET_KEY: 'sk_test_fake',
  STRIPE_WEBHOOK_SECRET: 'whsec_fake',
  STRIPE_PRICE_STARTER: 'price_starter_fake',
  STRIPE_PRICE_GROWTH: 'price_growth_fake',
  STRIPE_PRICE_PRO: 'price_pro_fake',
  OWNER_NOTIFY_EMAIL: 'owner@legible.test', RESEND_API_KEY: 'fake-resend-key',
  SESSION_SECRET: 'fake-session-secret', // for the welcome email's sign-in link (Phase 5)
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
  assert.deepEqual(tierConfig(ENV, 'pro'), { tier: 'pro', name: 'Pro', cents: 44900, price: 'price_pro_fake' });
});

test('checkout params always enable automatic tax and tax ID collection', () => {
  for (const t of Object.keys(TIERS)) {
    const p = checkoutParams(tierConfig(ENV, t), ORIGIN);
    assert.equal(p.mode, 'subscription');
    assert.deepEqual(p.automatic_tax, { enabled: true });
    assert.deepEqual(p.tax_id_collection, { enabled: true });
    assert.equal(p.billing_address_collection, 'required');
    assert.deepEqual(p.line_items, [{ price: `price_${t}_fake`, quantity: 1 }]);
    assert.equal(p.discounts, undefined);
    assert.equal(p.success_url, `${ORIGIN}/pricing-thanks`);
    assert.equal(p.cancel_url, `${ORIGIN}/packages`);
    assert.equal(p.custom_text, undefined); // Managed Payments rejects custom_text
    assert.equal(p.consent_collection, undefined);
    const form = toForm(p);
    assert.equal(form.get('automatic_tax[enabled]'), 'true');
    assert.equal(form.get('tax_id_collection[enabled]'), 'true');
    assert.equal(form.get('line_items[0][price]'), `price_${t}_fake`);
    assert.equal(form.get('discounts[0][coupon]'), null);
    assert.equal(form.get('custom_text[submit][message]'), null);
  }
  assert.deepEqual(checkoutParams(tierConfig(ENV, 'starter'), ORIGIN, { tosConsent: true }).consent_collection, { terms_of_service: 'required' });
  const test = 'https://billing.stripe.com/p/login/test_8x2fZg4528jzbNi8stabK00';
  assert.equal(portalUrl({ STRIPE_PORTAL_URL: test }), test);
  assert.equal(portalUrl({ STRIPE_PORTAL_URL: 'https://evil.test/p/login/x' }), '');
  assert.equal(portalUrl({}), '');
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

test('Stripe error (e.g. a parameter Managed Payments does not support) is a 503 and the owner is notified', async () => {
  const sent = [];
  const fetchFn = async (url, init) => {
    if (url.startsWith('https://api.stripe.com/')) {
      return new Response(JSON.stringify({ error: { type: 'invalid_request_error', code: 'parameter_unknown', message: 'custom_text cannot be used with Managed Payments' } }), { status: 400 });
    }
    sent.push(JSON.parse(init.body));
    return new Response('{}', { status: 200 });
  };
  const c = ctx();
  const res = await handleCheckout(post('/api/checkout', JSON.stringify({ tier: 'pro' })), ENV, c, { fetch: fetchFn });
  await c.done();
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, 'checkout_unavailable');
  assert.equal(body.message, 'Sorry, checkout isn’t available right now. Please try again later.');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ['owner@legible.test']);
  assert.match(sent[0].text, /parameter_unknown/);
  assert.ok(sent[0].text.includes('Managed Payments'));
  assert.ok(!sent[0].text.includes('head office'));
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

test('webhook: 503 without secret, 400 on bad signature, processed once, replay ignored', async () => {
  const sent = [];
  const fetchFn = async (_u, init) => { sent.push(JSON.parse(init.body)); return new Response('{}'); };
  const db = createD1(); // Phase 5: the real migrations (the webhook now batches and writes accounts)
  const sub = () => db.prepare("SELECT tier, status, email, updated_at FROM subscriptions WHERE customer_id = 'cus_fake'").first();
  const events = () => db.prepare('SELECT COUNT(*) AS n FROM stripe_events').first('n');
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
  assert.equal(await events(), 0);
  const ok = await hook(await signed(payload));
  assert.equal(ok.status, 200);
  assert.deepEqual(await sub(), { tier: 'growth', status: 'active', email: 'buyer@legible.test', updated_at: 1700000000000 });
  // Phase 5: the first delivery also creates the account and sends the customer a welcome, so two emails.
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map(m => m.to[0]).sort(), ['buyer@legible.test', 'owner@legible.test']);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM accounts').first('n'), 1);
  const again = await hook(await signed(payload));
  assert.equal(again.status, 200);
  assert.equal((await again.json()).duplicate, true);
  assert.equal(sent.length, 2, 'a replay sends nothing');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM accounts').first('n'), 1);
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

// --- Customer accounts from Stripe (Phase 5), on the real migrations ---

function stripeWorld(patch = {}) {
  const net = { mail: [], resendStatus: 200 };
  const fetchFn = async (url, init) => {
    if (url !== 'https://api.resend.com/emails') throw new Error('unexpected request');
    if (net.resendStatus !== 200) return new Response('{}', { status: net.resendStatus });
    net.mail.push(JSON.parse(init.body));
    return new Response('{"id":"email-1"}');
  };
  const env = { ...ENV, DB: createD1(), ...patch };
  let seq = 0;
  // Sends one signed event through the router at `base` and waits for the work after the answer.
  const send = async (type, object, { created = 1700000000 + seq, base = ORIGIN, id } = {}) => {
    seq += 1;
    const payload = JSON.stringify({ id: id || `evt_${seq}`, type, created, data: { object } });
    const waits = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchFn;
    try {
      const res = await worker.fetch(new Request(base + '/api/stripe/webhook', { method: 'POST', headers: { 'Stripe-Signature': await signed(payload) }, body: payload }), env, { waitUntil: p => waits.push(p) });
      await Promise.all(waits);
      return res;
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const accounts = () => env.DB.prepare('SELECT id, customer_id, email, normalised_email, tier, status, setup_at, inactive_since FROM accounts ORDER BY id').all().then(r => r.results);
  return { env, net, send, accounts };
}
const checkout = (customer, email, tier = 'growth') => ({ customer, metadata: { tier }, customer_details: email ? { email } : undefined });
const owner = net => net.mail.filter(m => m.to[0] === 'owner@legible.test');
const customer = (net, to) => net.mail.filter(m => m.to[0] === to);

test('checkout.session.completed: the account is created, the customer gets a welcome with a 24-hour link, the owner is told to set it up', async () => {
  const w = stripeWorld();
  const before = Date.now();
  const res = await w.send('checkout.session.completed', checkout('cus_A', 'Buyer@Legible.test'), { base: 'https://staging.site.test' });
  assert.equal(res.status, 200);
  const [account] = await w.accounts();
  assert.deepEqual({ ...account, id: undefined }, { id: undefined, customer_id: 'cus_A', email: 'Buyer@Legible.test', normalised_email: 'buyer@legible.test', tier: 'growth', status: 'active', setup_at: null, inactive_since: null });

  const [welcome] = customer(w.net, 'Buyer@Legible.test');
  assert.equal(welcome.subject, 'Welcome to Legible: sign in and set up your checks');
  assert.equal(welcome.subject, WELCOME_SUBJECT);
  const token = welcome.text.match(/^https:\/\/staging\.site\.test\/login#t=([A-Za-z0-9_-]{43})$/m)[1];
  assert.deepEqual(welcome.text.split('\n'), [
    'Welcome to Legible',
    '',
    'Thank you for subscribing to the Legible Growth plan.',
    '',
    'Use the link below to open your dashboard. This link signs you in on this device, and you’ll stay signed in for 30 days.',
    '',
    `https://staging.site.test/login#t=${token}`,
    '',
    'This link is valid for 24 hours, and it works until then, so don’t forward this email: anyone with the link can sign in.',
    '',
    'There’s no password to remember. If you’re signed out later, or use another device, enter your email on the sign-in page and we’ll send you a fresh link:',
    'https://staging.site.test/login',
    '',
    'When you open your dashboard, a short setup asks about your business and suggests questions to check. It takes a few minutes. Your daily checks start at the next daily run (06:00 UTC) after you finish. If you’d like help at any step, choose Get help from Legible in the dashboard.',
    '',
    // "How billing works" (worker/lib/billing.js, wording item 29-08); no STRIPE_PORTAL_URL in this env, so no portal address.
    'How billing works',
    '- You are billed monthly at your plan’s price, plus applicable tax.',
    '- Your plan renews automatically every month until you cancel.',
    '- You can cancel at any time online, in the Stripe customer portal: Manage or cancel your subscription.',
    '- Cancelling stops the next renewal, and your plan stays active until the end of the month you have already paid for.',
    '- Refunds are prorated and given on request, as our terms and refunds (https://legibletechnologies.com/terms#refunds) explain.',
    '',
    '--',
    'Legible Technologies',
    '7920 Minnetonka Blvd, St. Louis Park, MN 55426, United States',
    'Your dashboard: https://legibletechnologies.com/dashboard', // no SITE_URL in this env: the production site
    'Questions: contact@legibletechnologies.com',
    'You’re receiving this because you subscribed to a Legible plan.',
  ]);
  // The HTML part: the shared layout; the button and the plain address both carry the link.
  assert.ok(welcome.html.startsWith('<!doctype html>'));
  assert.equal(welcome.html.split(`href="https://staging.site.test/login#t=${token}"`).length - 1, 2, 'the button and the fallback address');
  assert.ok(welcome.html.includes('Open your dashboard</a>'));
  assert.ok(welcome.html.includes('you’ll stay signed in for 30 days'));
  assert.ok(welcome.html.includes('There’s no password to remember.'));
  assert.ok(!/<script|<link\b|<img\b/i.test(welcome.html), 'no script, external CSS or image');
  assert.ok(!/lucas|founder/i.test(welcome.subject + welcome.text + welcome.html));
  // The link: only its hash stored, for this account, valid for 24 hours.
  const link = await w.env.DB.prepare('SELECT token_hash, account_id, created_at, expires_at, used_at FROM login_tokens').first();
  assert.equal(link.token_hash, await hmacHex('fake-session-secret', token));
  assert.equal(link.account_id, account.id);
  assert.equal(link.expires_at - link.created_at, 24 * 60 * 60 * 1000);
  assert.ok(link.created_at >= before && link.used_at === null);

  const [notice] = owner(w.net);
  assert.equal(notice.subject, `New customer: account ${account.id}`);
  assert.deepEqual(notice.text.split('\n'), [
    'Event: checkout.session.completed', 'Customer: cus_A', 'Tier: growth', 'Status: active', 'Email: Buyer@Legible.test',
    `New customer: account ${account.id}`, `Account id: ${account.id}`, 'Email: Buyer@Legible.test', 'Plan: Growth', 'Welcome email: sent',
    'The customer sets up their own business, competitors and questions from the dashboard. You will get a "Customer set up" email when they finish, and a "Help requested" email if they ask for help.',
    'Review or edit their setup in the owner area: https://staging.site.test/owner',
    `For Enterprise or a manual setup: node tools/admin.mjs setup <file.json>, with "accountId": ${account.id} in the file.`,
  ]);
  assert.ok(!notice.text.includes(token), 'the owner never sees the token');
  assert.equal(w.net.mail.length, 2);
});

test('the welcome email escapes its values', () => {
  const mail = renderWelcomeEmail('https://site.test/login#t=a"b<c>', 'https://site.test/login?x="<y>', 'pro', { days: 7, dashboard: 'https://site.test/dashboard' });
  assert.ok(mail.html.includes('href="https://site.test/login#t=a&quot;b&lt;c&gt;"'));
  assert.ok(mail.html.includes('href="https://site.test/login?x=&quot;&lt;y&gt;"'));
  assert.ok(!mail.html.includes('a"b<c>') && !mail.html.includes('"<y>'));
  assert.ok(mail.text.startsWith('Welcome to Legible\n\nThank you for subscribing to the Legible Pro plan.'));
  assert.ok(mail.text.includes('you’ll stay signed in for 7 days'), 'the session length follows SESSION_TTL_DAYS');
  assert.ok(mail.html.includes('href="https://site.test/dashboard"'));
  assert.ok(mail.text.includes('Your daily checks start at the next daily run (06:00 UTC) after you finish.'));
  // Phase 12A-3: a plan checked on some days only (Starter) says when its checks start (wording item 12A3-17).
  const starter = renderWelcomeEmail('https://site.test/login#t=x', 'https://site.test/login', 'starter', { checkDays: [1, 3, 5] });
  assert.ok(starter.text.includes('Your checks start at the next run on a Monday, Wednesday or Friday (06:00 UTC) after you finish.'));
  assert.ok(!/daily/.test(starter.text));
});

test('a Starter checkout through the webhook sends the welcome naming its check days (Phase 12A-3, 12A3-17); Growth keeps the daily wording', async () => {
  const w = stripeWorld({ CHECK_DAYS_STARTER: '1,3,5' });
  assert.equal((await w.send('checkout.session.completed', checkout('cus_S', 'starter@legible.test', 'starter'))).status, 200);
  const [welcome] = customer(w.net, 'starter@legible.test');
  assert.ok(welcome.text.includes('Thank you for subscribing to the Legible Starter plan.'));
  assert.ok(welcome.text.includes('Your checks start at the next run on a Monday, Wednesday or Friday (06:00 UTC) after you finish.'));
  assert.ok(welcome.html.includes('Your checks start at the next run on a Monday, Wednesday or Friday (06:00 UTC) after you finish.'));
  assert.ok(!/daily/i.test(welcome.text.split('\n').filter(l => l.startsWith('When you open your dashboard')).join('')));
  await w.send('checkout.session.completed', checkout('cus_G', 'growth@legible.test', 'growth'));
  const [growth] = customer(w.net, 'growth@legible.test');
  assert.ok(growth.text.includes('Your daily checks start at the next daily run (06:00 UTC) after you finish.'));
});

test('a replay sends nothing and creates nothing; no email in the event: no account and no welcome, the owner is told', async () => {
  const w = stripeWorld();
  await w.send('checkout.session.completed', checkout('cus_A', 'buyer@legible.test'), { id: 'evt_same' });
  assert.equal(w.net.mail.length, 2);
  const again = await w.send('checkout.session.completed', checkout('cus_A', 'buyer@legible.test'), { id: 'evt_same' });
  assert.equal((await again.json()).duplicate, true);
  assert.equal(w.net.mail.length, 2);
  assert.equal((await w.accounts()).length, 1);
  assert.equal(await w.env.DB.prepare('SELECT COUNT(*) AS n FROM login_tokens').first('n'), 1);

  const res = await w.send('checkout.session.completed', checkout('cus_B', null));
  assert.equal(res.status, 200);
  assert.equal((await w.accounts()).length, 1);
  assert.equal(w.net.mail.length, 3);
  const notice = owner(w.net).at(-1);
  assert.equal(notice.subject, 'Stripe: checkout.session.completed');
  assert.ok(notice.text.includes('Account: none for this customer, and Stripe has given no email, so none was created'));
});

test('subscription events mirror status and tier by customer id, set and clear inactive_since, and never match by email', async () => {
  const w = stripeWorld();
  await w.send('checkout.session.completed', checkout('cus_A', 'buyer@legible.test', 'starter'));
  const id = (await w.accounts())[0].id;
  const row = async () => (await w.accounts()).find(a => a.id === id);

  await w.send('customer.subscription.updated', { customer: 'cus_A', status: 'past_due', metadata: { tier: 'pro' } });
  assert.deepEqual([(await row()).status, (await row()).tier, (await row()).inactive_since], ['past_due', 'pro', null]);
  const t0 = Date.now();
  await w.send('customer.subscription.updated', { customer: 'cus_A', status: 'unpaid', metadata: {} });
  const unpaid = await row();
  assert.deepEqual([unpaid.status, unpaid.tier], ['unpaid', 'pro'], 'no tier in the event keeps the stored tier');
  assert.ok(unpaid.inactive_since >= t0);
  await w.send('customer.subscription.deleted', { customer: 'cus_A', status: 'canceled' });
  assert.deepEqual([(await row()).status, (await row()).inactive_since], ['canceled', unpaid.inactive_since], 'kept from when it first stopped');
  await w.send('customer.subscription.updated', { customer: 'cus_A', status: 'active', metadata: { tier: 'pro' } });
  assert.deepEqual([(await row()).status, (await row()).inactive_since], ['active', null]);
  assert.ok(owner(w.net).at(-1).text.includes(`Account ${id}: status active, tier pro`));

  // An event older than the stored one changes neither the subscription nor the account.
  await w.send('customer.subscription.deleted', { customer: 'cus_A' }, { created: 1600000000 });
  assert.equal((await row()).status, 'active');
  assert.ok(owner(w.net).at(-1).text.includes(`Account ${id}: status active, tier pro`), 'the account still equals the stored row');
  // invoice.payment_failed stores "payment_failed", which is not an account status: the account is left as it is.
  await w.send('invoice.payment_failed', { customer: 'cus_A', customer_email: 'buyer@legible.test' });
  assert.equal((await row()).status, 'active');
  assert.ok(owner(w.net).at(-1).text.includes(`Account ${id}: unchanged (the stored status payment_failed is not an account status)`));

  // An account the owner made by hand for the same address, with no customer id, is never matched by email:
  // a checkout for a new customer id creates its own account.
  await w.env.DB.prepare("INSERT INTO accounts (customer_id, email, normalised_email, tier, status, created_at, updated_at) VALUES (NULL, 'hand@legible.test', 'hand@legible.test', 'starter', 'active', 1, 1)").run();
  await w.send('checkout.session.completed', checkout('cus_H', 'hand@legible.test'));
  const hand = (await w.accounts()).filter(a => a.email === 'hand@legible.test');
  assert.deepEqual(hand.map(a => a.customer_id), [null, 'cus_H']);
  // A subscription event for an unknown customer creates nothing (it carries no email).
  await w.send('customer.subscription.updated', { customer: 'cus_unknown', status: 'active', metadata: { tier: 'pro' } });
  assert.ok(!(await w.accounts()).some(a => a.customer_id === 'cus_unknown'));
});

test('subscription events never touch limits_json: an owner pause (paused), extraEngines and the other limits survive customer.subscription.updated and .deleted (2026-12-07)', async () => {
  const w = stripeWorld();
  await w.send('checkout.session.completed', checkout('cus_P', 'paused@legible.test', 'growth'));
  const id = (await w.accounts())[0].id;
  const limits = JSON.stringify({ prompts: 30, extraEngines: ['aioverview'], paused: true });
  await w.env.DB.prepare('UPDATE accounts SET limits_json = ? WHERE id = ?').bind(limits, id).run();
  const row = () => w.env.DB.prepare('SELECT tier, status, limits_json FROM accounts WHERE id = ?').bind(id).first();
  await w.send('customer.subscription.updated', { customer: 'cus_P', status: 'active', metadata: { tier: 'pro' } });
  assert.deepEqual(await row(), { tier: 'pro', status: 'active', limits_json: limits }, 'the plan follows Stripe; limits_json is kept as it was');
  await w.send('customer.subscription.updated', { customer: 'cus_P', status: 'past_due', metadata: {} });
  assert.deepEqual(await row(), { tier: 'pro', status: 'past_due', limits_json: limits });
  await w.send('customer.subscription.deleted', { customer: 'cus_P', status: 'canceled' });
  assert.deepEqual(await row(), { tier: 'pro', status: 'canceled', limits_json: limits });
  // A checkout replayed for the same customer does not recreate or reset the account.
  await w.send('checkout.session.completed', checkout('cus_P', 'paused@legible.test', 'starter'));
  assert.equal((await w.accounts()).length, 1);
  assert.equal((await row()).limits_json, limits);
});

test('a failure in the account step or the welcome never fails the webhook, the subscription row or the owner notice', async () => {
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    // Resend refuses the welcome: the account exists, the owner is told it was not sent.
    const w = stripeWorld();
    w.net.resendStatus = 500;
    let res = await w.send('checkout.session.completed', checkout('cus_A', 'buyer@legible.test'));
    assert.equal(res.status, 200);
    assert.equal((await w.accounts()).length, 1);

    // The accounts table is unusable: the webhook still answers 200, the subscription is stored, the owner is told.
    const sent = [];
    const db = createD1();
    db.sqlite.exec('DROP TABLE accounts');
    const env = { ...ENV, DB: db };
    const payload = JSON.stringify({ id: 'evt_x', type: 'checkout.session.completed', created: 1700000000, data: { object: checkout('cus_X', 'x@legible.test') } });
    const c = ctx();
    res = await handleStripeWebhook(new Request(ORIGIN + '/api/stripe-webhook', { method: 'POST', headers: { 'Stripe-Signature': await signed(payload) }, body: payload }), env, c,
      { fetch: async (_u, init) => { sent.push(JSON.parse(init.body)); return new Response('{}'); } });
    await c.done();
    assert.equal(res.status, 200);
    assert.equal(await db.prepare("SELECT status FROM subscriptions WHERE customer_id = 'cus_X'").first('status'), 'active');
    assert.equal(sent.length, 1);
    assert.ok(sent[0].text.includes('Account step failed (no such table): check this customer with node tools/admin.mjs show --customer-id cus_X, or run node tools/admin.mjs backfill.'));
    // mirrorAccount itself never throws.
    const out = await mirrorAccount({ DB: { prepare: () => { throw new Error('D1_ERROR: x@legible.test'); } } }, 'customer.subscription.deleted', { customer: 'cus_X', status: 'canceled' }, { now: 1 });
    assert.equal(out.created, false);
  } finally {
    console.error = realError;
  }
  assert.ok(logged.includes('welcome_failed resend_500'));
  assert.ok(logged.every(l => !l.includes('@')), 'no address logged');
});

test('POST /api/admin/backfill-accounts: accounts for subscriptions with an email and no account, welcomes only when asked', async () => {
  const w = stripeWorld({ ADMIN_API_TOKEN: 'fake-admin-token' });
  const db = w.env.DB;
  const sub = (customer, tier, status, email, at) => db.prepare('INSERT INTO subscriptions (customer_id, tier, status, email, updated_at) VALUES (?, ?, ?, ?, ?)').bind(customer, tier, status, email, at).run();
  await sub('cus_1', 'starter', 'active', 'One@Legible.test', 1);
  await sub('cus_2', 'pro', 'canceled', 'two@legible.test', 2);
  await sub('cus_3', 'growth', 'active', null, 3); // no email: left alone
  await sub('cus_4', null, 'active', 'four@legible.test', 4); // no tier
  await sub('cus_5', 'growth', 'payment_failed', 'five@legible.test', 5); // not an account status
  await sub('cus_6', 'growth', 'active', 'six@legible.test', 6);
  await db.prepare("INSERT INTO accounts (customer_id, email, normalised_email, tier, status, created_at, updated_at) VALUES ('cus_6', 'six@legible.test', 'six@legible.test', 'growth', 'active', 1, 1)").run();
  const call = async (body, token = 'fake-admin-token') => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => { w.net.mail.push(JSON.parse(init.body)); return new Response('{}'); };
    try {
      return await worker.fetch(new Request('https://admin.site.test/api/admin/backfill-accounts', {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }), w.env, {});
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  assert.equal((await call({}, 'wrong')).status, 401);
  assert.equal((await call({ welcome: 'yes' })).status, 400);

  let res = await call({});
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(out.created.map(a => [a.customerId, a.email, a.tier, a.status, a.welcome]), [
    ['cus_1', 'One@Legible.test', 'starter', 'active', 'not asked'],
    ['cus_2', 'two@legible.test', 'pro', 'canceled', 'not asked'],
  ]);
  assert.deepEqual(out.skipped, [{ customerId: 'cus_3', reason: 'no_email' }, { customerId: 'cus_4', reason: 'no_known_tier' }, { customerId: 'cus_5', reason: 'status_payment_failed' }]);
  assert.equal(out.more, false);
  assert.equal(w.net.mail.length, 0, 'no welcome unless asked');
  const rows = (await w.accounts()).filter(a => ['cus_1', 'cus_2'].includes(a.customer_id));
  assert.deepEqual(rows.map(a => [a.normalised_email, a.setup_at, a.inactive_since === null]), [['one@legible.test', null, true], ['two@legible.test', null, false]]);

  // Again: nothing new. With --welcome on a fresh row: only a runnable account is emailed, on the request's origin.
  res = await call({ welcome: true });
  assert.deepEqual((await res.json()).created, []);
  await sub('cus_7', 'growth', 'trialing', 'seven@legible.test', 7);
  await sub('cus_8', 'growth', 'unpaid', 'eight@legible.test', 8);
  const third = await (await call({ welcome: true })).json();
  assert.deepEqual(third.created.map(a => [a.customerId, a.welcome]), [['cus_7', 'sent'], ['cus_8', 'not sent (the status cannot run)']]);
  assert.equal(w.net.mail.length, 1);
  assert.deepEqual(w.net.mail[0].to, ['seven@legible.test']);
  assert.match(w.net.mail[0].text, /^https:\/\/admin\.site\.test\/login#t=[A-Za-z0-9_-]{43}$/m);
});

test('backfill: at most 20 accounts a call, and `more` says when to run it again', async () => {
  const w = stripeWorld({ ADMIN_API_TOKEN: 'fake-admin-token' });
  for (let i = 0; i < 23; i++) {
    await w.env.DB.prepare("INSERT INTO subscriptions (customer_id, tier, status, email, updated_at) VALUES (?, 'starter', 'active', ?, ?)").bind(`cus_${i}`, `b${i}@legible.test`, i).run();
  }
  const call = () => worker.fetch(new Request('https://site.test/api/admin/backfill-accounts', { method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: '' }), w.env, {});
  const first = await (await call()).json();
  assert.equal(first.created.length, 20);
  assert.equal(first.more, true);
  const second = await (await call()).json();
  assert.equal(second.created.length, 3);
  assert.equal(second.more, false);
  assert.equal((await w.accounts()).length, 23);
});

test('out of order: a newer subscription update stored first, then the older checkout: one account with the stored status, one welcome, the email kept', async () => {
  const w = stripeWorld();
  // The update (no email) is newer and arrives first: no account yet, nothing created.
  await w.send('customer.subscription.updated', { customer: 'cus_late', status: 'past_due', metadata: { tier: 'pro' } }, { created: 1700000100 });
  assert.equal((await w.accounts()).length, 0);
  // The older checkout: its upsert is ignored, but its email is kept and the account is made from the stored row.
  const res = await w.send('checkout.session.completed', checkout('cus_late', 'late@legible.test', 'pro'), { created: 1700000000, id: 'evt_late_checkout' });
  assert.equal(res.status, 200);
  assert.deepEqual(await w.env.DB.prepare("SELECT tier, status, email FROM subscriptions WHERE customer_id = 'cus_late'").first(), { tier: 'pro', status: 'past_due', email: 'late@legible.test' });
  const accounts = await w.accounts();
  assert.equal(accounts.length, 1);
  assert.deepEqual([accounts[0].status, accounts[0].tier, accounts[0].normalised_email, accounts[0].inactive_since], ['past_due', 'pro', 'late@legible.test', null]);
  assert.equal(customer(w.net, 'late@legible.test').length, 1, 'one welcome');
  assert.equal(owner(w.net).at(-1).subject, `New customer: account ${accounts[0].id}`);
  // A replay sends nothing; a later email never replaces the stored one.
  const before = w.net.mail.length;
  assert.equal((await (await w.send('checkout.session.completed', checkout('cus_late', 'late@legible.test', 'pro'), { created: 1700000000, id: 'evt_late_checkout' })).json()).duplicate, true);
  assert.equal(w.net.mail.length, before);
  await w.send('invoice.payment_failed', { customer: 'cus_late', customer_email: 'other@legible.test' }, { created: 1600000000 });
  assert.equal(await w.env.DB.prepare("SELECT email FROM subscriptions WHERE customer_id = 'cus_late'").first('email'), 'late@legible.test');

  // An older checkout whose stored status cannot run (deleted first): the account is created read-only, with no welcome.
  await w.send('customer.subscription.deleted', { customer: 'cus_gone', status: 'canceled', metadata: { tier: 'starter' } }, { created: 1700000100 });
  await w.send('checkout.session.completed', checkout('cus_gone', 'gone@legible.test', 'starter'), { created: 1700000000 });
  const gone = (await w.accounts()).find(a => a.customer_id === 'cus_gone');
  assert.equal(gone.status, 'canceled');
  assert.ok(gone.inactive_since > 0);
  assert.equal(customer(w.net, 'gone@legible.test').length, 0);
  assert.ok(owner(w.net).at(-1).text.includes('Welcome email: not sent (the stored status cannot run checks)'));
});

test('the account is written before the webhook answers, and reverse-order or concurrent deliveries end equal to the stored row', async () => {
  const w = stripeWorld();
  await w.send('checkout.session.completed', checkout('cus_C', 'c@legible.test', 'growth'), { created: 1700000000 });
  // Written before the answer: no waitUntil work is needed to see it.
  const payload = JSON.stringify({ id: 'evt_sync', type: 'customer.subscription.updated', created: 1700000010, data: { object: { customer: 'cus_C', status: 'past_due', metadata: {} } } });
  const res = await handleStripeWebhook(new Request(ORIGIN + '/api/stripe-webhook', { method: 'POST', headers: { 'Stripe-Signature': await signed(payload) }, body: payload }), w.env, { waitUntil: () => {} }, { fetch: async () => new Response('{}') });
  assert.equal(res.status, 200);
  assert.equal((await w.accounts())[0].status, 'past_due');

  const state = async () => {
    const sub = await w.env.DB.prepare("SELECT status, tier FROM subscriptions WHERE customer_id = 'cus_C'").first();
    const acc = (await w.accounts())[0];
    return { sub, acc: { status: acc.status, tier: acc.tier } };
  };
  // Reverse order: the deletion (newer) first, then an older update. Both end canceled.
  await w.send('customer.subscription.deleted', { customer: 'cus_C', status: 'canceled' }, { created: 1700000030 });
  await w.send('customer.subscription.updated', { customer: 'cus_C', status: 'active', metadata: { tier: 'pro' } }, { created: 1700000020 });
  let st = await state();
  assert.deepEqual(st.sub, { status: 'canceled', tier: 'growth' });
  assert.deepEqual(st.acc, st.sub);
  // Concurrent: several events at once, in shuffled order; the account ends equal to the stored (newest) row.
  await Promise.all([
    w.send('customer.subscription.updated', { customer: 'cus_C', status: 'active', metadata: { tier: 'pro' } }, { created: 1700000050 }),
    w.send('customer.subscription.updated', { customer: 'cus_C', status: 'past_due', metadata: { tier: 'starter' } }, { created: 1700000040 }),
    w.send('customer.subscription.deleted', { customer: 'cus_C', status: 'canceled' }, { created: 1700000045 }),
  ]);
  st = await state();
  assert.deepEqual(st.sub, { status: 'active', tier: 'pro' });
  assert.deepEqual(st.acc, st.sub);
  assert.equal((await w.accounts())[0].inactive_since, null);
});

test('backfill --welcome needs an https site that is not localhost', async () => {
  const w = stripeWorld({ ADMIN_API_TOKEN: 'fake-admin-token' });
  for (const base of ['http://localhost:8787', 'https://localhost:8787', 'http://site.test']) {
    const res = await worker.fetch(new Request(`${base}/api/admin/backfill-accounts`, { method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: '{"welcome":true}' }), w.env, {});
    assert.equal(res.status, 400, base);
    assert.deepEqual(await res.json(), { ok: false, error: 'welcome_needs_https' });
  }
  // Without welcome a local run is fine.
  assert.equal((await worker.fetch(new Request('http://localhost:8787/api/admin/backfill-accounts', { method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: '{}' }), w.env, {})).status, 200);
});

test('backfill stores the email key with accountEmailKey, so the account can sign in', async () => {
  const w = stripeWorld({ ADMIN_API_TOKEN: 'fake-admin-token' });
  await w.env.DB.prepare("INSERT INTO subscriptions (customer_id, tier, status, email, updated_at) VALUES ('cus_u', 'starter', 'active', ?, 1)").bind(' ÉLODIE@Legible.test\t').run();
  const res = await worker.fetch(new Request('https://site.test/api/admin/backfill-accounts', { method: 'POST', headers: { Authorization: 'Bearer fake-admin-token' }, body: '{}' }), w.env, {});
  assert.equal(res.status, 200);
  assert.equal((await w.accounts())[0].normalised_email, 'élodie@legible.test');
});
