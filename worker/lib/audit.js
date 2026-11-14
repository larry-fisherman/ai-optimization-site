// POST /api/audit: validate, verify Turnstile, apply limits, store, then generate and email in waitUntil.
import { jsonResponse } from './http.js';
import { MAX_BODY_BYTES, parseEmail, validateUrl } from './validate.js';
import { isDisposable } from './disposable.js';
import { hasMailServer } from './mx.js';
import { verifyTurnstile } from './turnstile.js';
import { hashIp, ipWithinLimit, emailCount, dailyCount, intVar } from './limits.js';
import { fetchHomepage, pageDigest } from './fetchpage.js';
import { extractProfile, askBlind, homepageNote, questionA, questionB, domainName } from './anthropic.js';
import { isRecognised, isMentioned, extractNames } from './findings.js';
import { sendEmail } from './resend.js';
import { renderReport, BOOKING_URL, escapeHtml } from './report.js';

const MSG = {
  invalid_json: 'Something went wrong with that request. Please try again.',
  invalid_email: 'Please enter a valid email address.',
  invalid_url: 'Please enter a public website address, such as yourcompany.com.',
  disposable_email: 'Please use a regular email address, not a temporary one.',
  undeliverable_email: 'That email address can’t receive mail. Please check it and try again.',
  turnstile_failed: 'We could not confirm you are human. Please try again.',
  ip_limit: 'Too many requests from your network. Please try again later.',
  daily_cap: 'We have reached today’s limit for free previews. Please try again tomorrow, or book a consultation.',
};

const clip = (s, n) => String(s ?? '').replace(/[\r\n]+/g, ' ').slice(0, n);

async function notifyOwner(env, deps, { email, url, status, findings }) {
  if (!env.OWNER_NOTIFY_EMAIL) return;
  const yn = v => (v ? 'yes' : 'no');
  const f = findings && findings.profile ? findings : null;
  const lines = [`Status: ${status}`, `Email: ${clip(email, 254)}`, `URL: ${clip(url, 300)}`];
  if (f) {
    lines.push(`Name: ${clip(f.profile.name, 80)}`, `Category: ${clip(f.profile.category, 80) || '(none)'}`,
      `Recognised by Claude: ${yn(f.recognised)}`, `Named in category answer: ${f.categoryQueried ? yn(f.mentioned) : 'n/a (no category)'}`);
    if (f.unavailable.length) lines.push(`Unavailable parts: ${f.unavailable.join(', ')}`);
  }
  const subject = `Preview request: ${status}`;
  const text = lines.join('\n');
  const html = `<p>${lines.map(escapeHtml).join('<br>')}</p>`;
  try {
    await sendEmail(env, { to: env.OWNER_NOTIFY_EMAIL, subject, html, text }, deps.fetch);
  } catch (e) {
    console.error('owner_notify_failed', e.message);
  }
}

// Profile, two blind queries and the homepage note. Parts that fail are reported as unavailable;
// throws only when every model call failed. Never logs bodies, keys or answers.
export async function generateFindings(env, deps, url, digest) {
  const unavailable = [];
  const hostname = url.hostname;
  const domain = domainName(hostname);
  let profile;
  try {
    profile = await extractProfile(env, digest, hostname, deps.fetch);
  } catch (e) {
    console.error('profile_failed', e.message);
    profile = { name: domain, category: '', location: '' };
    unavailable.push('profile');
  }
  const qA = questionA(profile.name, domain);
  const qB = profile.category ? questionB(profile.category, profile.location) : null;
  const settle = p => p.then(v => ({ v }), e => ({ e }));
  const [ra, rb, rn] = await Promise.all([
    settle(askBlind(env, qA, deps.fetch)),
    qB ? settle(askBlind(env, qB, deps.fetch)) : Promise.resolve({ skipped: true }),
    settle(homepageNote(env, digest, deps.fetch)),
  ]);
  const val = (r, label) => {
    if (r.e) { console.error('part_failed', label, r.e.message); unavailable.push(label); }
    return r.v ?? null;
  };
  const answerA = val(ra, 'what Claude said about you');
  const answerB = val(rb, 'category recommendations');
  const note = val(rn, 'homepage note');
  if (!answerA && !answerB && !note) throw new Error('all_model_calls_failed');

  const recognised = answerA ? isRecognised(answerA) : false;
  const mentioned = answerB ? isMentioned(answerB, profile.name, hostname) : false;
  const listed = answerB ? extractNames(answerB, { name: profile.name, hostname }) : [];
  return {
    data: { url: url.href, ...profile, questionA: qA, questionB: qB, answerA, answerB, recognised, mentioned, listed, note },
    findings: { profile, categoryQueried: !!qB, recognised, mentioned, listed, unavailable },
  };
}

// Background work.
export async function processAudit(env, deps, { id, email, url }) {
  let status = 'failed';
  let report = null;
  let findings = null;
  try {
    const html = await fetchHomepage(url, deps.fetch);
    const gen = await generateFindings(env, deps, url, pageDigest(html));
    const mail = renderReport(gen.data);
    await sendEmail(env, { to: email, subject: mail.subject, html: mail.html, text: mail.text }, deps.fetch);
    report = mail.text;
    findings = gen.findings;
    status = 'sent';
  } catch (e) {
    console.error('audit_failed', id, e.message);
  }
  try {
    await env.DB.prepare('UPDATE audit_requests SET status = ?, report = ?, findings = ? WHERE id = ?')
      .bind(status, report, findings ? JSON.stringify(findings) : null, id).run();
  } catch (e) {
    console.error('audit_update_failed', id);
  }
  await notifyOwner(env, deps, { email, url: url.href, status, findings });
}

export async function handleAudit(request, env, ctx, deps = {}) {
  deps = { fetch: deps.fetch || fetch, now: deps.now || Date.now() };
  const refuse = (error, status, extra = {}) => jsonResponse({ ok: false, error, message: MSG[error], ...extra }, status);
  const background = p => ctx.waitUntil(p);

  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) return jsonResponse({ ok: false, error: 'too_large' }, 413);
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return jsonResponse({ ok: false, error: 'too_large' }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return refuse('invalid_json', 400); }
  if (!body || typeof body !== 'object') return refuse('invalid_json', 400);

  const email = parseEmail(body.email);
  if (!email.ok) return refuse('invalid_email', 400);
  const checked = validateUrl(body.url);
  if (!checked.ok) return refuse('invalid_url', 400);
  const siteUrl = new URL(checked.url.origin + '/'); // the homepage only

  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (!(await verifyTurnstile(body.turnstileToken, env.TURNSTILE_SECRET, ip, deps.fetch))) {
    return refuse('turnstile_failed', 400);
  }

  // From here on the owner is told about every outcome.
  const refusal = (error, status, label, extra) => {
    background(notifyOwner(env, deps, { email: email.email, url: siteUrl.href, status: label }));
    return refuse(error, status, extra);
  };

  if (isDisposable(email.domain)) return refusal('disposable_email', 400, 'refused: disposable email');
  // A domain with no mail server can never receive the report: refuse before any Claude call.
  if ((await hasMailServer(email.domain, deps.fetch)) === false) {
    return refusal('undeliverable_email', 400, 'refused: no mail server');
  }

  const ipHash = await hashIp(ip, env.TURNSTILE_SECRET);
  const perEmail = intVar(env.PER_EMAIL_LIMIT, 2);
  if (!(await ipWithinLimit(env.DB, ipHash, intVar(env.PER_IP_LIMIT, 5), deps.now))) {
    return refusal('ip_limit', 429, 'refused: ip limit');
  }
  if ((await emailCount(env.DB, email.normalised)) >= perEmail) {
    const used = perEmail === 2 ? 'both of your' : `all ${perEmail} of your`;
    return refusal('email_limit', 429, 'refused: email limit', {
      message: `You have used ${used} free previews. To go further, book a consultation.`,
      bookingUrl: BOOKING_URL,
    });
  }
  if ((await dailyCount(env.DB, deps.now)) >= intVar(env.DAILY_AUDIT_CAP, 50)) {
    return refusal('daily_cap', 503, 'refused: daily cap', { bookingUrl: BOOKING_URL });
  }

  const ins = await env.DB.prepare(
    "INSERT INTO audit_requests (email, normalised_email, url, created_at, status, ip_hash) VALUES (?, ?, ?, ?, 'pending', ?)"
  ).bind(email.email, email.normalised, siteUrl.href, deps.now, ipHash).run();
  const id = ins?.meta?.last_row_id;

  background(processAudit(env, deps, { id, email: email.email, url: siteUrl }));
  return jsonResponse({ ok: true }, 202);
}
