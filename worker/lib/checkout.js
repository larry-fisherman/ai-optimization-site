// POST /api/checkout and POST /api/stripe-webhook. TEST keys until the owner says go live.
// Refunds are not handled in code (issued by hand in the Stripe dashboard). No card data is stored.
import { jsonResponse } from './http.js';
import { sendEmail } from './resend.js';
import { escapeHtml } from './report.js';
import {
  TIERS, isTier, tierConfig, checkoutParams, stripePost, verifyStripeSignature, CHECKOUT_URL_PREFIX, portalUrl,
} from './stripe.js';
import { billingTextLines, billingEmailHtml, TERMS_REFUNDS_PATH } from './billing.js';
import { ACCOUNT_STATUSES, RUN_STATUSES, canRun, checkDaysFor, weekdayOr } from './plans.js';
import { accountEmailKey } from './validate.js';
import { createLoginToken, sessionSecret, sessionTtlDays, LOGIN_PATH, OWNER_PATH, DEFAULT_SESSION_TTL_DAYS } from './auth.js';
import { C, FONT, dashboardUrl, siteUrl, emailHtml, textFooter, h1, p, button, fallbackLink, link as emailLink } from './email-layout.js';
import { requireAdmin } from './admin.js';

const MAX_CHECKOUT_BODY = 1024;
const MAX_WEBHOOK_BODY = 512 * 1024;
const UNAVAILABLE = 'Sorry, checkout isn’t available right now. Please try again later.';
const clip = (s, n) => String(s ?? '').replace(/[\r\n]+/g, ' ').slice(0, n);

// Emails OWNER_NOTIFY_EMAIL the lines as text, each escaped in the HTML part. Nothing when the var is empty; a
// failure is logged as its code and never thrown. Also used for the self-serve emails (worker/lib/self-serve.js).
export async function notifyOwner(env, fetchFn, subject, lines) {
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

// --- Customer accounts from Stripe ---

export const WELCOME_SUBJECT = 'Welcome to Legible: sign in and set up your checks';
export const WELCOME_LINK_MINUTES = 24 * 60;
// Wording approved by the owner (11D, O29, 2026-11-23).
export const newCustomerSubject = id => `New customer: account ${id}`;
const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);
const planName = tier => (Object.hasOwn(TIERS, tier) ? TIERS[tier].name : String(tier || ''));
const marks = list => list.map(() => '?').join(', ');
const STATUS_MARKS = marks(ACCOUNT_STATUSES);
const RUN_MARKS = marks(RUN_STATUSES);
const TIER_LIST = Object.keys(TIERS);
const TIER_MARKS = marks(TIER_LIST);

// The welcome email, in the shared layout (email-layout.js). Wording approved by the owner (11D, O29). Every
// value is escaped in the HTML part. `days` is SESSION_TTL_DAYS as in force; the link lives WELCOME_LINK_MINUTES.
// `checkDays` is the plan's check days when it is not checked every day (Phase 12A-3, Starter; checkDaysFor), which
// words the setup paragraph's start (wording item 12A3-17); null keeps the approved every-day wording.
// "How billing works" (worker/lib/billing.js, wording item 29-08, pending) follows the setup paragraph: `portal` is the
// environment's Stripe portal login (STRIPE_PORTAL_URL; '' leaves that fact without a link) and `site` the site's
// address for the terms link.
export const WELCOME_WHY = 'You’re receiving this because you subscribed to a Legible plan.';
export function renderWelcomeEmail(link, loginPage, tier, { days = DEFAULT_SESSION_TTL_DAYS, dashboard = dashboardUrl(), checkDays = null, portal = '', site = siteUrl() } = {}) {
  const hours = WELCOME_LINK_MINUTES / 60;
  const stayFor = days === 1 ? '1 day' : `${days} days`;
  const thanks = `Thank you for subscribing to the Legible ${planName(tier)} plan.`;
  const open = `Use the button below to open your dashboard. This link signs you in on this device, and you’ll stay signed in for ${stayFor}.`;
  const noPassword = 'There’s no password to remember. If you’re signed out later, or use another device, enter your email on the sign-in page and we’ll send you a fresh link:';
  const once = `This link is valid for ${hours === 1 ? '1 hour' : `${hours} hours`}, and it works until then, so don’t forward this email: anyone with the link can sign in.`;
  const start = Array.isArray(checkDays) && checkDays.length
    ? `Your checks start at the next run on a ${weekdayOr(checkDays)} (06:00 UTC) after you finish.`
    : 'Your daily checks start at the next daily run (06:00 UTC) after you finish.';
  const setup = `When you open your dashboard, a short setup asks about your business and suggests questions to check. It takes a few minutes. ${start} If you’d like help at any step, choose Get help from Legible in the dashboard.`;
  const billing = { portal, refunds: `${site}${TERMS_REFUNDS_PATH}` };
  const text = ['Welcome to Legible', '', thanks, '', open.replace('the button below', 'the link below'), '', link, '', once, '', noPassword, loginPage, '', setup, '',
    ...billingTextLines(billing), '', ...textFooter({ why: WELCOME_WHY, dashboard })].join('\n');
  const body = [
    h1('Welcome to Legible'),
    p(thanks, { strong: true, margin: '12px 0 14px' }),
    p(open),
    button(link, 'Open your dashboard'),
    fallbackLink(link),
    p(once, { muted: true, small: true, margin: '0 0 22px' }),
    `<p class="em-text" style="margin:0 0 14px;font-family:${FONT};font-size:16px;line-height:25px;color:${C.charcoal}">${escapeHtml(noPassword)}<br>${emailLink(loginPage, loginPage)}</p>`,
    p(setup, { margin: '0' }),
    billingEmailHtml(billing),
  ].join('\n');
  const html = emailHtml({ title: WELCOME_SUBJECT, preheader: `Open your dashboard: you’ll stay signed in on this device for ${stayFor}.`, body, why: WELCOME_WHY, dashboard });
  return { subject: WELCOME_SUBJECT, html, text };
}

// Emails the account a welcome with a 24-hour sign-in link on `origin`. Returns 'sent', or a short reason it
// was not; never throws.
export async function sendWelcome(env, account, origin, now, fetchFn) {
  if (!sessionSecret(env)) return 'not sent: sign-in is not configured (SESSION_SECRET)';
  try {
    const token = await createLoginToken(env, account.id, WELCOME_LINK_MINUTES, now);
    const mail = renderWelcomeEmail(`${origin}${LOGIN_PATH}#t=${token}`, `${origin}${LOGIN_PATH}`, account.tier, {
      days: sessionTtlDays(env), dashboard: dashboardUrl(env), checkDays: checkDaysFor(env, account.tier), portal: portalUrl(env), site: siteUrl(env),
    });
    await sendEmail(env, { to: account.email, subject: mail.subject, html: mail.html, text: mail.text }, fetchFn);
    return 'sent';
  } catch (e) {
    console.error('welcome_failed', errorCode(e));
    return `not sent: ${errorCode(e)}`;
  }
}

// The owner's lines for a new account. Customers set up their own questions (Phase 11A); `origin` is the site the
// webhook came in on, for the owner area's address. Wording approved in 11D (O29).
export function newCustomerLines(account, welcome, origin) {
  return [
    newCustomerSubject(account.id),
    `Account id: ${account.id}`,
    `Email: ${clip(account.email, 254)}`,
    `Plan: ${planName(account.tier)}`,
    `Welcome email: ${welcome}`,
    'The customer sets up their own business, competitors and questions from the dashboard. You will get a "Customer set up" email when they finish, and a "Help requested" email if they ask for help.',
    `Review or edit their setup in the owner area: ${origin}${OWNER_PATH}`,
    `For Enterprise or a manual setup: node tools/admin.mjs setup <file.json>, with "accountId": ${account.id} in the file.`,
  ];
}

// The account's status and tier always come from the subscriptions row as stored (the upsert's event-time
// guard has already decided which event wins), read inside the same statement that writes the account, so two
// deliveries finishing in any order leave the account equal to the stored row. inactive_since follows the rule
// of inactiveSince() in admin.js: cleared while the status can run, otherwise kept, or set to now.
// A stored status that is not an account status (invoice.payment_failed's "payment_failed") changes nothing.
const SUB = 'SELECT {col} FROM subscriptions WHERE customer_id = ?';
const MIRROR_ACCOUNT = `UPDATE accounts SET
    status = (${SUB.replace('{col}', 'status')}),
    tier = COALESCE((${SUB.replace('{col}', 'tier')} AND tier IN (${TIER_MARKS})), tier),
    inactive_since = CASE WHEN (${SUB.replace('{col}', 'status')}) IN (${RUN_MARKS}) THEN NULL ELSE COALESCE(inactive_since, ?) END,
    updated_at = ?
  WHERE customer_id = ? AND (${SUB.replace('{col}', 'status')}) IN (${STATUS_MARKS})
  RETURNING id, status, tier`;
export const mirrorStatement = (db, customer, now) => db.prepare(MIRROR_ACCOUNT)
  .bind(customer, customer, ...TIER_LIST, customer, ...RUN_STATUSES, now, now, customer, customer, ...ACCOUNT_STATUSES);

// Creates the account for a stored subscriptions row (its status and tier, read in the statement), unless the
// customer already has one or the row has no known tier or account status. `email` is the row's email; its
// key is accountEmailKey(), the same function the sign-in lookup uses. RETURNING gives the new account, or
// nothing when it was not created (so a welcome goes once per new account).
const CREATE_ACCOUNT = `INSERT INTO accounts (customer_id, email, normalised_email, tier, status, limits_json, setup_at, inactive_since, created_at, updated_at)
  SELECT s.customer_id, ?, ?, s.tier, s.status, NULL, NULL, CASE WHEN s.status IN (${RUN_MARKS}) THEN NULL ELSE ? END, ?, ?
  FROM subscriptions s WHERE s.customer_id = ? AND s.tier IN (${TIER_MARKS}) AND s.status IN (${STATUS_MARKS})
  ON CONFLICT(customer_id) DO NOTHING RETURNING id, email, tier, status`;
export const createStatement = (db, customer, email, now) => db.prepare(CREATE_ACCOUNT)
  .bind(email, accountEmailKey(email), ...RUN_STATUSES, now, now, now, customer, ...TIER_LIST, ...ACCOUNT_STATUSES);

// Mirrors the stored subscription row onto the customer's account, before the webhook answers. The account is
// found by Stripe customer id only, never by email. For checkout.session.completed a missing account is created
// from the stored row (whatever the order the events arrived in), when the row has an email and a tier.
// `stored` is the subscriptions row read back after the upsert. Returns { created, account?, lines }; never
// throws, so the webhook's answer and the subscription row cannot depend on it.
export async function mirrorAccount(env, type, stored, now) {
  const customer = stored && stored.customer_id;
  try {
    const db = env.DB;
    const mirrored = await mirrorStatement(db, customer, now).first();
    if (mirrored) {
      return { created: false, lines: [`Account ${mirrored.id}: status ${mirrored.status}, tier ${mirrored.tier}${canRun(mirrored.status) ? '' : ' (read-only, no checks)'}`] };
    }
    const exists = await db.prepare('SELECT id FROM accounts WHERE customer_id = ?').bind(customer).first();
    if (exists) return { created: false, lines: [`Account ${exists.id}: unchanged (the stored status ${clip(stored.status, 40)} is not an account status)`] };
    if (type !== 'checkout.session.completed') return { created: false, lines: [] };
    if (!stored.email) return { created: false, lines: ['Account: none for this customer, and Stripe has given no email, so none was created'] };
    if (!isTier(stored.tier)) return { created: false, lines: ['Account: not created, the checkout names no plan tier'] };
    const account = await createStatement(db, customer, stored.email, now).first();
    if (!account) return { created: false, lines: [`Account: not created (stored status ${clip(stored.status, 40)}, or another delivery created it)`] };
    return { created: true, account, lines: [] };
  } catch (e) {
    console.error('account_mirror_failed', errorCode(e));
    return {
      created: false,
      lines: [`Account step failed (${errorCode(e)}): check this customer with node tools/admin.mjs show --customer-id ${clip(customer, 80)}, or run node tools/admin.mjs backfill.`],
    };
  }
}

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
      // One batch: the upsert (an older event never overwrites a newer one), the event's email kept even when the
      // event is older (it fills a NULL email and never replaces one), and the row as stored.
      let stored;
      try {
        const db = env.DB;
        const results = await db.batch([
          db.prepare(UPSERT_SQL).bind(row.customer, row.tier, row.status, row.email, row.at),
          db.prepare('UPDATE subscriptions SET email = ? WHERE customer_id = ? AND email IS NULL AND ? IS NOT NULL').bind(row.email, row.customer, row.email),
          db.prepare('SELECT customer_id, tier, status, email FROM subscriptions WHERE customer_id = ?').bind(row.customer),
        ]);
        stored = results[2].results[0];
      } catch (e) {
        // Forget the event so Stripe's retry is processed.
        console.error('webhook_store_failed', event.type);
        await env.DB.prepare('DELETE FROM stripe_events WHERE id = ?').bind(event.id).run().catch(() => {});
        return jsonResponse({ error: 'store_failed' }, 500);
      }
      // The account follows the stored row before the answer. The welcome email and the owner's notice go after
      // it. A failure in the account step or the welcome is logged and named in the notice, and never fails the webhook.
      const account = await mirrorAccount(env, event.type, stored, now);
      const origin = new URL(request.url).origin;
      ctx.waitUntil((async () => {
        const extra = account.lines;
        if (account.created) {
          const welcome = canRun(account.account.status)
            ? await sendWelcome(env, account.account, origin, now, fetchFn)
            : 'not sent (the stored status cannot run checks)';
          extra.push(...newCustomerLines(account.account, welcome, origin));
        }
        await notifyOwner(env, fetchFn, account.created ? newCustomerSubject(account.account.id) : `Stripe: ${event.type}`, [
          `Event: ${event.type}`, `Customer: ${clip(row.customer, 80)}`, `Tier: ${row.tier || '(unchanged)'}`,
          `Status: ${row.status}`, `Email: ${clip(row.email, 254) || '(not in event)'}`, ...extra,
        ]);
      })());
    }
  }
  return jsonResponse({ received: true }, 200);
}

// --- POST /api/admin/backfill-accounts (owner only, tools/admin.mjs backfill [--welcome]) ---

export const BACKFILL_MAX = 20; // accounts per call: each welcome is 1 D1 call and 1 Resend call (Workers Free: 50 subrequests)
// subscriptions rows with no account for their customer id.
const ORPHANS = 'FROM subscriptions s WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.customer_id = s.customer_id)';
const USABLE = `${ORPHANS} AND s.email IS NOT NULL AND s.tier IN (${TIER_MARKS}) AND s.status IN (${STATUS_MARKS})`;

// Welcome links carry a sign-in token, so they go out only on a real https site, never a localhost Worker.
const httpsSite = origin => {
  const u = new URL(origin);
  return u.protocol === 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
};

// { welcome?: boolean }. Creates an account (not set up yet) for each subscriptions row that has an email, a
// known tier and an account status but no account, oldest first, at most BACKFILL_MAX a call, with the same
// statement the webhook uses (email key from accountEmailKey). Rows it cannot use are listed with the reason.
// With `welcome: true` each new account that can run checks also gets the welcome, its link on this request's
// own origin, which must then be https and not localhost (400 welcome_needs_https). Nothing is matched by email.
// 200 { ok, created: [{ accountId, customerId, email, tier, status, welcome }], skipped: [{ customerId, reason }], more }.
// D1 calls: 3, plus 1 per welcome.
export async function handleAdminBackfill(request, env, ctx, deps = {}) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  const fetchFn = deps.fetch || fetch;
  const now = deps.now || Date.now();
  const raw = await request.text();
  if (raw.length > 1024) return jsonResponse({ ok: false, error: 'too_large' }, 413);
  let body;
  try { body = raw.trim() ? JSON.parse(raw) : {}; } catch { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonResponse({ ok: false, error: 'invalid_json' }, 400);
  if (body.welcome !== undefined && typeof body.welcome !== 'boolean') return jsonResponse({ ok: false, error: 'invalid_welcome' }, 400);
  const origin = new URL(request.url).origin;
  if (body.welcome === true && !httpsSite(origin)) return jsonResponse({ ok: false, error: 'welcome_needs_https' }, 400);
  const db = env.DB;
  try {
    const [skippedRows, candidates] = await db.batch([
      db.prepare(`SELECT s.customer_id, s.tier, s.status, s.email ${ORPHANS} AND (s.email IS NULL OR s.tier IS NULL OR s.tier NOT IN (${TIER_MARKS}) OR s.status NOT IN (${STATUS_MARKS})) ORDER BY s.updated_at`)
        .bind(...TIER_LIST, ...ACCOUNT_STATUSES),
      db.prepare(`SELECT s.customer_id, s.email ${USABLE} ORDER BY s.updated_at LIMIT ${BACKFILL_MAX}`).bind(...TIER_LIST, ...ACCOUNT_STATUSES),
    ]);
    const made = candidates.results.length
      ? await db.batch(candidates.results.map(c => createStatement(db, c.customer_id, c.email, now)))
      : [];
    const more = (await db.prepare(`SELECT EXISTS (SELECT 1 ${USABLE}) AS more`).bind(...TIER_LIST, ...ACCOUNT_STATUSES).first('more')) === 1;
    const out = [];
    for (const r of made) {
      const a = r.results[0];
      if (!a) continue;
      let welcome = 'not asked';
      if (body.welcome === true) welcome = canRun(a.status) ? await sendWelcome(env, a, origin, now, fetchFn) : 'not sent (the status cannot run)';
      const customerId = candidates.results[made.indexOf(r)].customer_id;
      out.push({ accountId: a.id, customerId, email: a.email, tier: a.tier, status: a.status, welcome });
    }
    const reason = r => (!r.email ? 'no_email' : !TIER_LIST.includes(r.tier) ? 'no_known_tier' : `status_${clip(r.status, 40)}`);
    return jsonResponse({ ok: true, created: out, skipped: skippedRows.results.map(r => ({ customerId: r.customer_id, reason: reason(r) })), more }, 200);
  } catch (e) {
    console.error('admin_backfill_failed', errorCode(e));
    return jsonResponse({ ok: false, error: 'backfill_failed' }, 500);
  }
}
