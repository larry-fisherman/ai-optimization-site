// Customer sign-in without passwords: POST /api/auth/request emails a sign-in link, POST /api/auth/verify
// trades it for a session cookie (as often as it is opened until the link expires), POST /api/auth/logout ends the session, GET /api/auth/me says who is signed in.
// Owner sign-in (Phase 10D) is the same flow on its own endpoints, cookie and rows: POST /api/owner/auth/request,
// /verify and /logout, for the addresses in OWNER_EMAILS only. sessions.kind and login_tokens.kind
// (migrations/0010_owner_sessions.sql) keep the two apart: every customer query reads kind = 'customer' rows only and
// every owner query kind = 'owner' rows only, and each kind has its own cookie, so neither session can stand in for
// the other.
// Sign-in tokens and session ids are 32 random bytes in base64url. Neither is ever stored or logged: the
// database holds only HMAC-SHA256(SESSION_SECRET, value) in hex (migrations/0005_auth.sql). Email addresses are
// never logged either; a log line carries an error code and nothing else.
import { jsonResponse } from './http.js';
import { hmacHex } from './stripe.js';
import { MAX_BODY_BYTES, parseEmail, accountEmailKey } from './validate.js';
import { verifyTurnstile } from './turnstile.js';
import { hashIp } from './limits.js';
import { sendEmail } from './resend.js';
import { dashboardUrl, siteUrl, emailHtml, textFooter, h1, p, button, fallbackLink } from './email-layout.js';
import { RUN_STATUSES, READ_STATUSES, canRead } from './plans.js';

// The __Host- prefix makes the browser refuse the cookie unless it is Secure, has Path=/ and no Domain.
export const SESSION_COOKIE = '__Host-legible_session';
export const LOGIN_PATH = '/login';
export const DEFAULT_SESSION_TTL_DAYS = 30;
export const DEFAULT_LOGIN_LINK_TTL_MIN = 15;
// Sign-in requests per hour: from one IP, and for one address (counted whether or not it has an account).
export const LOGIN_IP_LIMIT = 10;
export const LOGIN_EMAIL_LIMIT = 5;
export const LOGIN_SUBJECT = 'Your Legible sign-in link';

// Owner sign-in. A separate cookie (SameSite=Strict: the owner area is never entered from another site), 12-hour
// sessions, 15-minute links whatever LOGIN_LINK_TTL_MIN says, and a 1-hour read-only customer session for
// "View as customer".
export const OWNER_COOKIE = '__Host-legible_owner';
export const OWNER_PATH = '/owner';
export const OWNER_SESSION_HOURS = 12;
export const OWNER_LINK_TTL_MIN = 15;
export const VIEW_AS_MINUTES = 60;
export const OWNER_LOGIN_SUBJECT = 'Your Legible owner sign-in link';

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes in unpadded base64url
const HOUR_MS = 3600 * 1000;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const MSG = {
  auth_unconfigured: 'Sign-in isn’t available right now. Please try again later.',
  invalid_json: 'Something went wrong with that request. Please try again.',
  invalid_email: 'Please enter a valid email address.',
  turnstile_failed: 'We couldn’t complete the security check. Please try again.',
  rate_limited: 'Too many sign-in requests. Please try again in an hour.',
  invalid_link: 'This sign-in link has expired or is no longer valid. Ask for a new one below.',
  owner_unconfigured: 'Owner sign-in is not switched on.',
};
const refuse = (error, status, headers) => jsonResponse({ ok: false, error, ...(MSG[error] ? { message: MSG[error] } : {}) }, status, headers);
// Only the error's leading code is logged (for example D1_ERROR or resend_500), never a value.
const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);

// The HMAC key. Both sides trimmed, so a secret saved with a trailing newline still works. '' means sign-in is off.
export const sessionSecret = env => String((env && env.SESSION_SECRET) || '').trim();

// A whole number of at least 1 and at most `max` from a var; anything else gives the fallback.
function ttlVar(value, fallback, max) {
  const s = String(value ?? '').trim();
  if (!/^[1-9]\d{0,4}$/.test(s)) return fallback;
  return Math.min(Number(s), max);
}
export const sessionTtlDays = env => ttlVar(env && env.SESSION_TTL_DAYS, DEFAULT_SESSION_TTL_DAYS, 365);
export const linkTtlMinutes = env => ttlVar(env && env.LOGIN_LINK_TTL_MIN, DEFAULT_LOGIN_LINK_TTL_MIN, 24 * 60);

// OWNER_EMAILS: comma-separated addresses, each trimmed and lowercased (accountEmailKey); empty items dropped.
// [] (the var empty or unset) means owner sign-in is off. Compared with the exact address, lowercased and trimmed.
export function ownerEmails(env) {
  return [...new Set(String((env && env.OWNER_EMAILS) || '').split(',').map(accountEmailKey).filter(Boolean))];
}
export const isOwnerEmail = (env, email) => ownerEmails(env).includes(accountEmailKey(email));

// 32 random bytes, base64url without padding (43 characters).
export function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// What is stored in place of a token or a session id.
export const hashToken = (env, value) => hmacHex(sessionSecret(env), value);

// --- Cookie ---

export function sessionCookie(id, maxAgeSeconds) {
  return `${SESSION_COOKIE}=${id}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}
export const clearedCookie = () => sessionCookie('', 0);
export function ownerCookie(id, maxAgeSeconds) {
  return `${OWNER_COOKIE}=${id}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Strict`;
}
export const clearedOwnerCookie = () => ownerCookie('', 0);

// The value of the named cookie, or '' when the request has none of the right shape.
export function readCookie(request, name) {
  for (const part of String(request.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    const value = part.slice(i + 1).trim();
    if (TOKEN_SHAPE.test(value)) return value;
  }
  return '';
}
// The customer session id the request carries, or ''.
export const readSessionCookie = request => readCookie(request, SESSION_COOKIE);
// The owner session id the request carries, or ''.
export const readOwnerCookie = request => readCookie(request, OWNER_COOKIE);

// --- Sessions ---

// The account the request is signed in as, or null: no cookie, an unknown or expired session, an owner session
// (kind 'owner' never counts as a customer), or an account whose status no longer allows reading (canRead). The
// account carries owner_view = 1 when the session is the owner's "View as customer" one (viewed_by_owner). A view
// session counts only while the same request also carries a live owner session (getOwnerSession: the owner cookie,
// unexpired, its address still in OWNER_EMAILS), so owner sign-out or removal from OWNER_EMAILS ends the view at
// once; without one it reads as no session. One D1 call when the request carries a cookie (two for a view session),
// none otherwise. The row carries every account column setupAccount needs (inactive_since included), so the
// customer's own setup (self-serve.js) passes it as opts.account with no lookup of its own.
export async function getSession(request, env, now = Date.now()) {
  if (!sessionSecret(env)) return null;
  const id = readSessionCookie(request);
  if (!id) return null;
  const account = await env.DB.prepare(
    "SELECT a.id, a.customer_id, a.email, a.normalised_email, a.tier, a.status, a.limits_json, a.setup_at, a.setup_by, a.inactive_since, s.viewed_by_owner AS owner_view FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.id_hash = ? AND s.kind = 'customer' AND s.expires_at > ?"
  ).bind(await hashToken(env, id), now).first();
  if (!(account && canRead(account.status))) return null;
  if (account.owner_view === 1 && !(await getOwnerSession(request, env, now))) return null;
  return account;
}

// For the router's `auth: true` routes. Returns { account } or { response }: 503 while SESSION_SECRET is
// unset, 401 without a valid session.
export async function requireSession(request, env, now = Date.now()) {
  if (!sessionSecret(env)) return { response: refuse('auth_unconfigured', 503) };
  let account;
  try {
    account = await getSession(request, env, now);
  } catch (e) {
    console.error('session_lookup_failed', errorCode(e));
    return { response: jsonResponse({ error: 'server_error' }, 500) };
  }
  if (!account) return { response: jsonResponse({ error: 'unauthorized' }, 401) };
  return { account };
}

// --- Sign-in links ---

// Stores the hash of a new sign-in token for the account and returns the token itself, which goes into the link
// and nowhere else. The token signs in as often as it is opened until it expires (owner decision 2026-11-19: a
// mail scanner that opens the link first must not lock the customer out). Also used for the welcome email's link.
export async function createLoginToken(env, accountId, ttlMinutes, now = Date.now()) {
  const token = randomToken();
  await env.DB.prepare("INSERT INTO login_tokens (token_hash, kind, account_id, created_at, expires_at, used_at) VALUES (?, 'customer', ?, ?, ?, NULL)")
    .bind(await hashToken(env, token), accountId, now, now + ttlMinutes * MINUTE_MS).run();
  return token;
}

// The account a sign-in link for this address opens: accounts are matched on the exact address (trimmed and
// lowercased only). Among the readable ones, the most recently updated that can run checks; if none can, the
// most recently updated. Returns { id, email } or null.
export async function findLoginAccount(db, emailKey) {
  const marks = list => list.map(() => '?').join(', ');
  return db.prepare(
    `SELECT id, email FROM accounts WHERE normalised_email = ? AND status IN (${marks(READ_STATUSES)}) ORDER BY CASE WHEN status IN (${marks(RUN_STATUSES)}) THEN 0 ELSE 1 END, updated_at DESC, id DESC LIMIT 1`
  ).bind(emailKey, ...READ_STATUSES, ...RUN_STATUSES).first();
}

// The sign-in email, in the shared layout (email-layout.js). Draft wording for the owner to approve. Every
// value is escaped in the HTML part. `minutes` is LOGIN_LINK_TTL_MIN and `days` SESSION_TTL_DAYS, as in force.
export const LOGIN_IGNORE = 'If you didn’t ask for this, you can ignore it.';
export const LOGIN_WHY = 'You’re receiving this because someone asked to sign in to Legible with this email address.';
const count = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
export function renderLoginEmail(link, minutes, { days = DEFAULT_SESSION_TTL_DAYS, dashboard = dashboardUrl() } = {}) {
  const life = count(minutes, 'minute', 'minutes');
  const intro = 'Use the button below to sign in to your Legible dashboard on this device.';
  const stay = `You’ll stay signed in there for ${count(days, 'day', 'days')}, so you won’t need a new link each time you visit.`;
  const once = `The link expires in ${life}.`;
  const forward = 'It works until then, so don’t forward this email: anyone with the link can sign in.';
  const text = ['Sign in to Legible', '', intro.replace('the button below', 'the link below'), stay, '', link, '', once, forward, LOGIN_IGNORE, '', ...textFooter({ why: LOGIN_WHY, dashboard })].join('\n');
  const body = [
    h1('Sign in to Legible'),
    p(intro, { margin: '12px 0 8px' }),
    p(stay),
    button(link, 'Sign in to your dashboard'),
    fallbackLink(link),
    p(once, { muted: true, small: true, margin: '0 0 4px' }),
    p(forward, { muted: true, small: true, margin: '0 0 4px' }),
    p(LOGIN_IGNORE, { muted: true, small: true, margin: '0' }),
  ].join('\n');
  const html = emailHtml({ title: LOGIN_SUBJECT, preheader: `Your sign-in link. It expires in ${life}.`, body, why: LOGIN_WHY, dashboard });
  return { subject: LOGIN_SUBJECT, html, text };
}

// --- Request plumbing ---

// The router already refuses a POST whose Origin is not the site's own; the handlers check again so that
// none of them can be reached another way. The origin compared is the request's own URL, never a header.
const sameOrigin = request => {
  const origin = request.headers.get('Origin');
  return !!origin && origin === new URL(request.url).origin;
};

// Returns { body } or { response }.
async function readJson(request) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) return { response: refuse('too_large', 413) };
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return { response: refuse('too_large', 413) };
  let body;
  try { body = JSON.parse(raw); } catch { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { response: refuse('invalid_json', 400) };
  return { body };
}

// Counts this attempt under `key` and returns true while it is within `limit` for the current hour
// (the rate_limits table, as ipWithinLimit in limits.js; the 03:00 cleanup prunes old windows).
async function withinLimit(db, key, limit, now) {
  const windowStart = Math.floor(now / HOUR_MS) * HOUR_MS;
  const row = await db.prepare(
    'INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1 RETURNING count'
  ).bind(key, windowStart).first();
  return (row?.count ?? 1) <= limit;
}

// --- Endpoints ---

// Looks the address up and, when it has a readable account, stores a token and emails the link. Runs after
// the response has been decided, so nothing here can change what the caller sees. Returns true when an email went out.
export async function deliverLoginLink(env, deps, emailKey, origin) {
  try {
    const account = await findLoginAccount(env.DB, emailKey);
    if (!account) return false;
    const minutes = linkTtlMinutes(env);
    const token = await createLoginToken(env, account.id, minutes, deps.now);
    const mail = renderLoginEmail(`${origin}${LOGIN_PATH}#t=${token}`, minutes, { days: sessionTtlDays(env), dashboard: dashboardUrl(env) });
    await sendEmail(env, { to: account.email, subject: mail.subject, html: mail.html, text: mail.text }, deps.fetch);
    return true;
  } catch (e) {
    console.error('login_link_failed', errorCode(e));
    return false;
  }
}

// POST /api/auth/request { email, turnstileToken }
// 200 { ok: true } whether or not the address has an account: the lookup, the token and the email all happen
// in waitUntil, after the answer is fixed, so neither the body nor the time taken says which it was.
// 503 auth_unconfigured, 403 forbidden, 413 too_large, 400 invalid_json | invalid_email | turnstile_failed,
// 429 rate_limited per IP only. Both limits are counted before the lookup, for any address; over the per-address
// limit the answer is the generic 200 and nothing is looked up, stored or sent.
// D1 calls: 2 before the answer (the two limits), then 1 lookup and, for an account, 1 insert.
export async function handleAuthRequest(request, env, ctx, deps = {}) {
  return requestLink(request, env, ctx, deps, 'login', (emailKey, origin, d) => deliverLoginLink(env, d, emailKey, origin));
}

// The request-a-link flow shared by customers and the owner: Origin, body, address, Turnstile and both rate limits,
// then `deliver(emailKey, origin, deps)` in waitUntil once the answer is fixed. The answer never depends on what
// deliver finds. `bucket` names the rate-limit keys: 'login' for the customer form (login-ip:, login-email:) and
// 'owner' for the owner form (owner-ip:, owner-email:), so requests through one form can never use up the other's
// allowance (the customer form must not be able to lock the owner out); the limits and answers are the same.
async function requestLink(request, env, ctx, deps, bucket, deliver) {
  deps = { fetch: deps.fetch || fetch, now: deps.now || Date.now() };
  const secret = sessionSecret(env);
  if (!secret) return refuse('auth_unconfigured', 503);
  if (!sameOrigin(request)) return jsonResponse({ error: 'forbidden' }, 403);
  const read = await readJson(request);
  if (read.response) return read.response;
  const email = parseEmail(read.body.email);
  if (!email.ok) return refuse('invalid_email', 400);

  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (!(await verifyTurnstile(read.body.turnstileToken, env.TURNSTILE_SECRET, ip, deps.fetch))) {
    return refuse('turnstile_failed', 400);
  }

  // Only hashes go into rate_limits. The address limit uses the rate-limit form of the address ("+tag" and
  // Gmail dots dropped), so variants of one mailbox share a limit; the account lookup uses the exact address.
  // Over the per-IP limit the caller is told (429). Over the per-address limit the answer is the same generic
  // 200 as always and nothing is sent: someone else asking for links to a customer's address cannot make the
  // customer's own request answer differently, and the customer gets no more than five emails an hour.
  let addressOver;
  try {
    const ipHash = await hashIp(ip, secret);
    if (!(await withinLimit(env.DB, `${bucket}-ip:${ipHash}`, LOGIN_IP_LIMIT, deps.now))) return refuse('rate_limited', 429);
    const emailHash = await hmacHex(secret, `${bucket}-email:${email.normalised}`);
    addressOver = !(await withinLimit(env.DB, `${bucket}-email:${emailHash}`, LOGIN_EMAIL_LIMIT, deps.now));
  } catch (e) {
    console.error('login_limit_failed', errorCode(e));
    return jsonResponse({ ok: false, error: 'server_error' }, 500);
  }
  if (addressOver) return jsonResponse({ ok: true }, 200);

  const work = deliver(accountEmailKey(email.email), new URL(request.url).origin, deps);
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work);
  else await work;
  return jsonResponse({ ok: true }, 200);
}

// POST /api/auth/verify { token }
// 200 { ok: true } with the session cookie. 400 invalid_link for every way a link can fail (malformed,
// unknown, expired, or an account that can no longer read), so the answer does not say which.
// Reusable until it expires (owner decision 2026-11-19, reversing the Phase 4 single-use rule): each successful
// verify creates its own session, so a mail scanner or link preview that opens the link first does not lock the
// customer out. The trade-off (a forwarded email signs someone in until the link expires) is in the README.
// One db.batch, which D1 runs as one transaction: the session insert, only for an unexpired token of a readable
// account; then `used_at` is set, on the first successful use only (the session just inserted exists), to the time
// the link was first used. It blocks nothing. If the insert fails the whole batch rolls back. D1 calls: 1 (the batch).
export async function handleAuthVerify(request, env, ctx, deps = {}) {
  const now = deps.now || Date.now();
  if (!sessionSecret(env)) return refuse('auth_unconfigured', 503);
  if (!sameOrigin(request)) return jsonResponse({ error: 'forbidden' }, 403);
  const read = await readJson(request);
  if (read.response) return read.response;
  const token = read.body.token;
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) return refuse('invalid_link', 400);
  try {
    const tokenHash = await hashToken(env, token);
    const sessionId = randomToken();
    const ttlMs = sessionTtlDays(env) * DAY_MS;
    const sessionHash = await hashToken(env, sessionId);
    const [inserted] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO sessions (id_hash, kind, account_id, created_at, expires_at) SELECT ?, 'customer', a.id, ?, ? FROM login_tokens t JOIN accounts a ON a.id = t.account_id WHERE t.token_hash = ? AND t.kind = 'customer' AND t.expires_at > ? AND a.status IN (${READ_STATUSES.map(() => '?').join(', ')}) RETURNING account_id`
      ).bind(sessionHash, now, now + ttlMs, tokenHash, now, ...READ_STATUSES),
      env.DB.prepare(
        'UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM sessions WHERE id_hash = ?)'
      ).bind(now, tokenHash, sessionHash),
    ]);
    if (!(inserted && inserted.results && inserted.results.length)) return refuse('invalid_link', 400);
    return jsonResponse({ ok: true }, 200, { 'Set-Cookie': sessionCookie(sessionId, Math.floor(ttlMs / 1000)) });
  } catch (e) {
    console.error('login_verify_failed', errorCode(e));
    return jsonResponse({ ok: false, error: 'server_error' }, 500);
  }
}

// POST /api/auth/logout (no body)
// Deletes the session row and clears the cookie. 200 { ok: true } with or without a session.
// D1 calls: 1 when the request carries a session cookie, otherwise none.
export async function handleAuthLogout(request, env, ctx, deps = {}) {
  if (!sameOrigin(request)) return jsonResponse({ error: 'forbidden' }, 403);
  const cleared = { 'Set-Cookie': clearedCookie() };
  const id = readSessionCookie(request);
  if (id && sessionSecret(env)) {
    try {
      await env.DB.prepare("DELETE FROM sessions WHERE id_hash = ? AND kind = 'customer'").bind(await hashToken(env, id)).run();
    } catch (e) {
      console.error('logout_failed', errorCode(e));
      return jsonResponse({ ok: false, error: 'server_error' }, 500, cleared);
    }
  }
  return jsonResponse({ ok: true }, 200, cleared);
}

// GET /api/auth/me, an `auth: true` route: the router has already resolved the session and passes the account
// as deps.account. 200 { email, tier, status, setup }; `setup` is false until the owner has set the account up.
// The owner's "View as customer" session adds ownerView: true (the dashboard shows its banner).
// D1 calls: 1 (the router's session lookup).
export async function handleAuthMe(request, env, ctx, deps = {}) {
  let account = deps.account;
  if (!account) {
    const session = await requireSession(request, env, deps.now || Date.now());
    if (session.response) return session.response;
    account = session.account;
  }
  return jsonResponse({
    email: account.email, tier: account.tier, status: account.status, setup: account.setup_at != null,
    ...(account.owner_view === 1 ? { ownerView: true } : {}),
  }, 200);
}

// --- Owner sign-in (Phase 10D) ---

const ownerOff = env => !sessionSecret(env) || !ownerEmails(env).length;
const marks = list => list.map(() => '?').join(', ');

// The owner sign-in email. Draft wording for the owner to approve (.agent/wording-for-approval.md).
export const OWNER_LOGIN_WHY = 'You’re receiving this because someone asked to sign in to the Legible owner area with this email address.';
export function renderOwnerLoginEmail(link, minutes, { owner = `${siteUrl()}${OWNER_PATH}` } = {}) {
  const life = count(minutes, 'minute', 'minutes');
  const intro = 'Use the button below to sign in to the Legible owner area on this device.';
  const stay = 'You’ll stay signed in there for 12 hours.';
  const once = `The link expires in ${life}.`;
  const text = ['Sign in to the owner area', '', intro.replace('the button below', 'the link below'), stay, '', link, '', once, LOGIN_IGNORE, '', ...textFooter({ why: OWNER_LOGIN_WHY, dashboard: owner })].join('\n');
  const body = [
    h1('Sign in to the owner area'),
    p(intro, { margin: '12px 0 8px' }),
    p(stay),
    button(link, 'Sign in to the owner area'),
    fallbackLink(link),
    p(once, { muted: true, small: true, margin: '0 0 4px' }),
    p(LOGIN_IGNORE, { muted: true, small: true, margin: '0' }),
  ].join('\n');
  const html = emailHtml({ title: OWNER_LOGIN_SUBJECT, preheader: `Your owner sign-in link. It expires in ${life}.`, tag: 'Owner area', body, why: OWNER_LOGIN_WHY, dashboard: owner });
  return { subject: OWNER_LOGIN_SUBJECT, html, text };
}

// For an address in OWNER_EMAILS: stores the hash of a new owner token (kind 'owner', no account) and emails the
// /owner#t= link. Any other address: nothing at all. Runs after the answer is fixed. Returns true when an email went out.
export async function deliverOwnerLink(env, deps, emailKey, origin) {
  try {
    if (!ownerEmails(env).includes(emailKey)) return false;
    const token = randomToken();
    await env.DB.prepare("INSERT INTO login_tokens (token_hash, kind, account_id, owner_email, created_at, expires_at, used_at) VALUES (?, 'owner', NULL, ?, ?, ?, NULL)")
      .bind(await hashToken(env, token), emailKey, deps.now, deps.now + OWNER_LINK_TTL_MIN * MINUTE_MS).run();
    const mail = renderOwnerLoginEmail(`${origin}${OWNER_PATH}#t=${token}`, OWNER_LINK_TTL_MIN, { owner: `${origin}${OWNER_PATH}` });
    await sendEmail(env, { to: emailKey, subject: mail.subject, html: mail.html, text: mail.text }, deps.fetch);
    return true;
  } catch (e) {
    console.error('owner_link_failed', errorCode(e));
    return false;
  }
}

// POST /api/owner/auth/request { email, turnstileToken }
// The customer request flow exactly (Origin, Turnstile, the same rate limits in the owner's own buckets, the generic 200
// fixed before anything is looked up), except that the link goes only to an address in OWNER_EMAILS. 503
// owner_unconfigured while OWNER_EMAILS (or SESSION_SECRET) is empty. D1 calls: 2 before the answer, then 1 insert
// for an owner address.
export async function handleOwnerRequest(request, env, ctx, deps = {}) {
  if (ownerOff(env)) return refuse('owner_unconfigured', 503);
  return requestLink(request, env, ctx, deps, 'owner', (emailKey, origin, d) => deliverOwnerLink(env, d, emailKey, origin));
}

// POST /api/owner/auth/verify { token }
// 200 { ok: true } with the owner cookie (12 hours). 400 invalid_link for every failure, a customer's link included.
// A link signs in as often as it is opened until it expires (15 minutes), as customer links do, and only while its
// address is still in OWNER_EMAILS. One db.batch (the session insert, then the first-use mark). D1 calls: 1.
export async function handleOwnerVerify(request, env, ctx, deps = {}) {
  const now = deps.now || Date.now();
  if (ownerOff(env)) return refuse('owner_unconfigured', 503);
  if (!sameOrigin(request)) return jsonResponse({ error: 'forbidden' }, 403);
  const read = await readJson(request);
  if (read.response) return read.response;
  const token = read.body.token;
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) return refuse('invalid_link', 400);
  const emails = ownerEmails(env);
  try {
    const tokenHash = await hashToken(env, token);
    const sessionId = randomToken();
    const ttlMs = OWNER_SESSION_HOURS * HOUR_MS;
    const sessionHash = await hashToken(env, sessionId);
    const [inserted] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO sessions (id_hash, kind, account_id, owner_email, viewed_by_owner, created_at, expires_at) SELECT ?, 'owner', NULL, t.owner_email, 0, ?, ? FROM login_tokens t WHERE t.token_hash = ? AND t.kind = 'owner' AND t.expires_at > ? AND t.owner_email IN (${marks(emails)}) RETURNING owner_email`
      ).bind(sessionHash, now, now + ttlMs, tokenHash, now, ...emails),
      env.DB.prepare(
        "UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND kind = 'owner' AND used_at IS NULL AND EXISTS (SELECT 1 FROM sessions WHERE id_hash = ?)"
      ).bind(now, tokenHash, sessionHash),
    ]);
    if (!(inserted && inserted.results && inserted.results.length)) return refuse('invalid_link', 400);
    return jsonResponse({ ok: true }, 200, { 'Set-Cookie': ownerCookie(sessionId, Math.floor(ttlMs / 1000)) });
  } catch (e) {
    console.error('owner_verify_failed', errorCode(e));
    return jsonResponse({ ok: false, error: 'server_error' }, 500);
  }
}

// POST /api/owner/auth/logout (no body): deletes the owner session and clears the owner cookie; when the
// request's customer cookie holds a "View as customer" session, deletes that row and clears the customer cookie in
// the same response. A real customer session is left alone. 200 with or without either. D1 calls: 1 (one batch).
export async function handleOwnerLogout(request, env, ctx, deps = {}) {
  if (!sameOrigin(request)) return jsonResponse({ error: 'forbidden' }, 403);
  const respond = (body, status, clearView) => {
    const res = jsonResponse(body, status, { 'Set-Cookie': clearedOwnerCookie() });
    if (clearView) res.headers.append('Set-Cookie', clearedCookie());
    return res;
  };
  const id = readOwnerCookie(request);
  const viewId = readSessionCookie(request);
  let viewEnded = false;
  if ((id || viewId) && sessionSecret(env)) {
    try {
      const statements = [];
      if (id) statements.push(env.DB.prepare("DELETE FROM sessions WHERE id_hash = ? AND kind = 'owner'").bind(await hashToken(env, id)));
      if (viewId) statements.push(env.DB.prepare("DELETE FROM sessions WHERE id_hash = ? AND kind = 'customer' AND viewed_by_owner = 1").bind(await hashToken(env, viewId)));
      const results = await env.DB.batch(statements);
      viewEnded = !!viewId && results[results.length - 1].meta.changes > 0;
    } catch (e) {
      console.error('owner_logout_failed', errorCode(e));
      return respond({ ok: false, error: 'server_error' }, 500, false);
    }
  }
  return respond({ ok: true }, 200, viewEnded);
}

// The owner the request is signed in as ({ email }), or null: no owner cookie, an unknown or expired session, a
// customer session (kind 'customer' never counts), or an address no longer in OWNER_EMAILS. One D1 call when the
// request carries an owner cookie.
export async function getOwnerSession(request, env, now = Date.now()) {
  if (ownerOff(env)) return null;
  const id = readOwnerCookie(request);
  if (!id) return null;
  const row = await env.DB.prepare("SELECT owner_email FROM sessions WHERE id_hash = ? AND kind = 'owner' AND account_id IS NULL AND expires_at > ?")
    .bind(await hashToken(env, id), now).first();
  return row && ownerEmails(env).includes(row.owner_email) ? { email: row.owner_email } : null;
}

// For the router's `owner: true` routes. Returns { owner } or { response }: 503 owner_unconfigured while
// OWNER_EMAILS or SESSION_SECRET is empty, 401 without a valid owner session.
export async function requireOwner(request, env, now = Date.now()) {
  if (ownerOff(env)) return { response: refuse('owner_unconfigured', 503) };
  let owner;
  try {
    owner = await getOwnerSession(request, env, now);
  } catch (e) {
    console.error('owner_session_lookup_failed', errorCode(e));
    return { response: jsonResponse({ error: 'server_error' }, 500) };
  }
  if (!owner) return { response: jsonResponse({ error: 'unauthorized' }, 401) };
  return { owner };
}

// "View as customer": a customer session for that account, marked viewed_by_owner, lasting VIEW_AS_MINUTES.
// Only for an account that can sign in (READ_STATUSES), as a customer's own link. `previousId` is the customer
// session id the browser already holds ('' for none): a view session there is deleted (a second view-as leaves no
// orphan), a real customer session is left in place (only its cookie is replaced) and reported. Returns { id,
// maxAge, replacedOwn } or null when there is no such account (then nothing is deleted). D1 calls: 1 (one batch).
export async function createOwnerView(env, accountId, now = Date.now(), previousId = '') {
  const id = randomToken();
  const ttlMs = VIEW_AS_MINUTES * MINUTE_MS;
  const db = env.DB;
  const readable = `SELECT 1 FROM accounts WHERE id = ? AND status IN (${marks(READ_STATUSES)})`;
  const statements = [
    db.prepare(`INSERT INTO sessions (id_hash, kind, account_id, owner_email, viewed_by_owner, created_at, expires_at) SELECT ?, 'customer', a.id, NULL, 1, ?, ? FROM accounts a WHERE a.id = ? AND a.status IN (${marks(READ_STATUSES)}) RETURNING account_id`)
      .bind(await hashToken(env, id), now, now + ttlMs, accountId, ...READ_STATUSES),
  ];
  if (previousId) {
    const previous = await hashToken(env, previousId);
    statements.push(
      db.prepare(`DELETE FROM sessions WHERE id_hash = ? AND kind = 'customer' AND viewed_by_owner = 1 AND EXISTS (${readable})`).bind(previous, accountId, ...READ_STATUSES),
      db.prepare("SELECT 1 AS own FROM sessions WHERE id_hash = ? AND kind = 'customer' AND viewed_by_owner = 0 AND expires_at > ?").bind(previous, now),
    );
  }
  const [inserted, , own] = await db.batch(statements);
  if (!(inserted.results && inserted.results.length)) return null;
  return { id, maxAge: Math.floor(ttlMs / 1000), replacedOwn: !!(own && own.results.length) };
}
