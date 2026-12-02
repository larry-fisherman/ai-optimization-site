// POST /api/audit: validate, verify Turnstile, apply limits, store a pending row, and hand it to the preview queue
// (AUDIT_QUEUE, its own queue so a preview never waits behind the 06:00 checks; Phase 12A-2: the two questions are
// asked with live web search, which can take up to 45 seconds, longer than waitUntil allows after the response).
// The queue consumer (handleAuditMessage) claims the row, generates and emails the report.
// Row statuses: pending (queued), processing (claimed by a delivery), sent, failed, and stale: a row left processing
// or pending, marked so by the nightly cleanup (worker/index.js). Every status but failed counts toward the limits;
// a late final update still turns a stale row into sent or failed.
// Phase 12B (migrations/0012_runs.sql): a claim stamps claimed_at, and a redelivery may reclaim a row still processing
// whose claim is more than RECLAIM_MS old. The two web search questions' estimated spend is stored in cost_micros,
// which the daily checks count under DAILY_SPEND_CAP_USD (worker/lib/pipeline.js).
import { jsonResponse } from './http.js';
import { MAX_BODY_BYTES, parseEmail, validateUrl } from './validate.js';
import { isDisposable } from './disposable.js';
import { hasMailServer } from './mx.js';
import { verifyTurnstile } from './turnstile.js';
import { hashIp, ipWithinLimit, emailCount, dailyCount, intVar } from './limits.js';
import { fetchHomepage, pageDigest } from './fetchpage.js';
import { extractProfile, homepageNote, questionA, questionB, domainName } from './anthropic.js';
import { ask as askRunClaude } from './engines/anthropic.js';
import { estimateCostMicros } from './engines/pricing.js';
import { isRecognised, isMentioned, extractNames, citesDomain } from './findings.js';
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
  // Wording item 12A2-22: the request was stored but could not be handed to the preview queue.
  preview_unavailable: 'Sorry, we couldn’t start your preview just now. Please try again in a few minutes.',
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

// Is the site among an answer's sources: a source's domain is the site's hostname (without www.) or a subdomain of
// it, as the daily checks' cited rule. false with no sources.
export const siteCited = (citations, hostname) => citesDomain(citations, hostname);

// One of the two questions, asked through the daily checks' Claude client with live web search (Phase 12A-2), on
// ANTHROPIC_RUN_MODEL and with BLIND_SYSTEM, as a daily check asks it. { answer, citations }; throws when it fails
// or when the client is not configured. An answer that came back adds its estimated cost to `spend.micros` (Phase
// 12B), an answer given without searching included: it was billed.
async function askWithSearch(env, question, fetchFn, spend) {
  const r = await askRunClaude(env, question, fetchFn, { search: true });
  if (!r) throw new Error('anthropic_unconfigured');
  if (spend) spend.micros += estimateCostMicros('anthropic', r.pricedAs || r.model, r.usage, r.searches);
  // An answer given without searching is not a web search answer: that part is unavailable.
  if (r.searched === false) throw new Error('anthropic_no_search_used');
  return {
    answer: r.answer,
    citations: Array.isArray(r.citations) ? r.citations : [],
    citedSources: Array.isArray(r.citedSources) ? r.citedSources : [],
  };
}

// Profile, the two questions (with live web search) and the homepage note. Parts that fail are reported as
// unavailable; throws only when every model call failed. Never logs bodies, keys or answers. `deps.spend` ({ micros },
// optional) collects the two questions' estimated cost.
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
    settle(askWithSearch(env, qA, deps.fetch, deps.spend)),
    qB ? settle(askWithSearch(env, qB, deps.fetch, deps.spend)) : Promise.resolve({ skipped: true }),
    settle(homepageNote(env, digest, deps.fetch)),
  ]);
  const val = (r, label) => {
    if (r.e) { console.error('part_failed', label, r.e.message); unavailable.push(label); }
    return r.v ?? null;
  };
  const a = val(ra, 'what Claude said about you');
  const b = val(rb, 'category recommendations');
  const note = val(rn, 'homepage note');
  const answerA = a ? a.answer : null;
  const answerB = b ? b.answer : null;
  if (!answerA && !answerB && !note) throw new Error('all_model_calls_failed');

  // The daily checks' rule (isRecognisedSearch, revised 2026-11-24): no "found nothing" phrase, and one of the
  // sources the answer actually cited is on the site. The domain in the text does not count: the question names it.
  const recognised = answerA ? isRecognised(answerA) && citesDomain(a.citedSources, hostname) : false;
  const mentioned = answerB ? isMentioned(answerB, profile.name, hostname) : false;
  const listed = answerB ? extractNames(answerB, { name: profile.name, hostname }) : [];
  const sourcesA = a ? a.citations : [];
  const sourcesB = b ? b.citations : [];
  return {
    data: {
      url: url.href, ...profile, questionA: qA, questionB: qB, answerA, answerB, recognised, mentioned, listed, note,
      sourcesA, sourcesB, citedA: siteCited(sourcesA, hostname), citedB: siteCited(sourcesB, hostname),
    },
    findings: { profile, categoryQueried: !!qB, recognised, mentioned, listed, unavailable },
  };
}

// The report's work, run by the queue consumer (handleAuditMessage) on a row it has claimed (status processing).
// `claim` is the claimed_at value this delivery's claim wrote (Phase 12B): the row stays this delivery's only while
// claimed_at still holds it, since a redelivery that reclaims the row after RECLAIM_MS writes its own.
// - Right before the email, one read checks the claim is still ours (processing, or stale if the cleanup got there
//   first, with our claimed_at). If it is not, a later delivery has reclaimed the row: this one sends nothing, writes
//   nothing and tells the owner nothing, and returns 'superseded'. (The consumer no longer reads the row's status
//   after the work, so a delivery makes as many D1 calls as before.)
// - The final UPDATE applies only to the row with our claim. Our spend is added to cost_micros in the same batch,
//   whatever the claim (a call that came back was billed, so a superseded delivery's spend counts too, and every
//   delivery adds rather than overwrites). If that batch fails before any email was sent, the error is thrown so the
//   delivery is retried (it can reclaim the row after RECLAIM_MS and try again). If the email has gone, the error is
//   logged and the delivery ends (acked): a retry would reclaim the row and email again. The row then stays
//   processing until the nightly cleanup marks it stale, which the digest reports.
// Returns the status written ('sent' or 'failed'), 'superseded', or 'sent_unrecorded' (emailed, final update failed).
const ADD_SPEND = 'UPDATE audit_requests SET cost_micros = COALESCE(cost_micros, 0) + ? WHERE id = ?';

export async function processAudit(env, deps, { id, email, url, claim }) {
  let status = 'failed';
  let report = null;
  let findings = null;
  const spend = { micros: 0 };
  try {
    const html = await fetchHomepage(url, deps.fetch);
    const gen = await generateFindings(env, { ...deps, spend }, url, pageDigest(html));
    const mail = renderReport(gen.data);
    const mine = await env.DB.prepare("SELECT 1 AS mine FROM audit_requests WHERE id = ? AND claimed_at = ? AND status IN ('processing', 'stale')")
      .bind(id, claim).first();
    if (!mine) {
      console.error('audit_superseded', id);
      // No email and no row change, but the calls were billed: the spend is added all the same.
      await env.DB.prepare(ADD_SPEND).bind(spend.micros, id).run();
      return 'superseded';
    }
    await sendEmail(env, { to: email, subject: mail.subject, html: mail.html, text: mail.text }, deps.fetch);
    report = mail.text;
    findings = gen.findings;
    status = 'sent';
  } catch (e) {
    console.error('audit_failed', id, e.message);
  }
  let applied;
  try {
    [, applied] = await env.DB.batch([
      env.DB.prepare(ADD_SPEND).bind(spend.micros, id),
      env.DB.prepare("UPDATE audit_requests SET status = ?, report = ?, findings = ? WHERE id = ? AND status IN ('processing', 'stale') AND claimed_at = ?")
        .bind(status, report, findings ? JSON.stringify(findings) : null, id, claim),
    ]);
  } catch (e) {
    console.error('audit_update_failed', id);
    if (status !== 'sent') throw e;
    // Not retried; but a genuine late duplicate of this message arriving after RECLAIM_MS could still reclaim the row
    // (still processing) and email a second time.
    return 'sent_unrecorded';
  }
  // Reclaimed between the check and here (the email, if any, has gone): the later delivery's row is left alone.
  if (applied && applied.meta && applied.meta.changes === 0) {
    console.error('audit_superseded', id);
    return 'superseded';
  }
  await notifyOwner(env, deps, { email, url: url.href, status, findings });
  return status;
}

export async function handleAudit(request, env, ctx, deps = {}) {
  deps = { fetch: deps.fetch || fetch, now: deps.now || Date.now() };
  const refuse = (error, status, extra = {}) => jsonResponse({ ok: false, error, message: MSG[error], ...extra }, status);
  // Owner notices about refusals still go out in waitUntil: they are one short email each.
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

  // The report is made by the queue consumer: the message carries the row id only, never the email or the URL.
  // If the row has no id or the send fails, the row is marked failed (so it does not count toward the limits) and
  // the visitor gets the usual JSON error.
  let queued = false;
  if (isId(id)) {
    try {
      await env.AUDIT_QUEUE.send({ kind: 'audit', id });
      queued = true;
    } catch (e) {
      console.error('audit_enqueue_failed', id, String((e && e.message) || 'error').split(':')[0].slice(0, 60));
    }
  } else {
    console.error('audit_enqueue_failed', 'no_id');
  }
  if (!queued) {
    try {
      const mark = isId(id)
        ? env.DB.prepare("UPDATE audit_requests SET status = 'failed' WHERE id = ? AND status = 'pending'").bind(id)
        : env.DB.prepare("UPDATE audit_requests SET status = 'failed' WHERE normalised_email = ? AND created_at = ? AND status = 'pending'").bind(email.normalised, deps.now);
      await mark.run();
    } catch (e) {
      console.error('audit_mark_failed_failed');
    }
    return refusal('preview_unavailable', 503, 'failed: could not queue');
  }
  return jsonResponse({ ok: true }, 202);
}

const isId = v => Number.isInteger(v) && v > 0;

// A row still processing this long after its claim may be claimed again by a redelivery (Phase 12B): a preview takes
// well under two minutes (four calls, the two search ones up to 45 seconds each), so such a claim was lost.
export const RECLAIM_MS = 10 * 60 * 1000;
// Seconds a held-back redelivery waits beyond the claim's RECLAIM_MS, so it arrives once the row is reclaimable.
export const RECLAIM_RETRY_PAD_S = 60;

// One { kind: 'audit', id } message from the preview queue. The row is claimed first, atomically (pending →
// processing, only if exactly one row changed), so two deliveries of the same message never both email; the claim
// stamps claimed_at. A row still processing whose claimed_at is more than RECLAIM_MS old is claimed again (a row
// claimed before migration 0012 has no claimed_at and is not). Then its report is made and emailed (processAudit).
// A redelivery that finds the row processing under a claim younger than RECLAIM_MS is not acked (Phase 12B review): it
// hands the message back (`message.retry`) with a delay that ends RECLAIM_RETRY_PAD_S seconds after the claim turns
// RECLAIM_MS old, so it comes back and can reclaim the row if that claim was lost (a crashed delivery is redelivered
// after about a minute, well inside RECLAIM_MS), or finds it sent or failed and is acked. With max_retries 3 that is
// the original delivery, a crash redelivery and the delayed reclaim, with one delivery to spare; a message that runs
// out goes to the dead-letter queue, which marks a pending or processing row failed (handleAuditDeadLetter).
// Returns 'invalid', 'gone' (no such row), 'retry' (handed back as above; the caller must not ack), 'duplicate' (the
// row is sent, failed or stale, or was claimed before migration 0012), 'superseded' (a later delivery reclaimed the
// row while this one worked: it sent and wrote nothing) or the status it wrote. A D1 error is thrown, so the queue
// retries it with the existing delays.
export async function handleAuditMessage(env, body, deps = {}, message = null) {
  if (!isId(body && body.id)) {
    console.error('audit_invalid_message');
    return 'invalid';
  }
  const now = deps.now || Date.now();
  const claim = await env.DB.prepare(`UPDATE audit_requests SET status = 'processing', claimed_at = ?
    WHERE id = ? AND (status = 'pending' OR (status = 'processing' AND claimed_at < ?))`).bind(now, body.id, now - RECLAIM_MS).run();
  if (!claim || !claim.meta || claim.meta.changes !== 1) {
    const seen = await env.DB.prepare('SELECT status, claimed_at FROM audit_requests WHERE id = ?').bind(body.id).first();
    if (seen && seen.status === 'processing') {
      console.error('audit_already_processing', body.id);
      if (message && Number.isFinite(seen.claimed_at)) {
        const wait = Math.max(0, seen.claimed_at + RECLAIM_MS - now);
        message.retry({ delaySeconds: Math.ceil(wait / 1000) + RECLAIM_RETRY_PAD_S });
        return 'retry';
      }
    }
    return seen ? 'duplicate' : 'gone';
  }
  const row = await env.DB.prepare('SELECT id, email, url, status FROM audit_requests WHERE id = ?').bind(body.id).first();
  if (!row) return 'gone';
  let url;
  try { url = new URL(row.url); } catch { url = null; }
  if (!url) {
    await env.DB.prepare("UPDATE audit_requests SET status = 'failed' WHERE id = ? AND status = 'processing'").bind(row.id).run();
    return 'failed';
  }
  return processAudit(env, { fetch: deps.fetch || fetch, now }, { id: row.id, email: row.email, url, claim: now });
}

// An audit message that ran out of deliveries: its row, if still pending or processing, is marked failed (so it
// does not count toward the requester's limit). Logged by id only. Phase 12B re-review: a processing row whose claim
// is younger than RECLAIM_MS is left alone (acked, 'skipped'): a delivery may still be working on it and emailing, so
// failing it could mark a sent preview failed. If that claim was lost, the nightly cleanup marks the row stale an hour
// after claimed_at. A processing row without claimed_at (claimed before migration 0012) is failed as before.
export async function handleAuditDeadLetter(env, body, deps = {}) {
  if (!isId(body && body.id)) {
    console.error('dead_letter_invalid_message');
    return 'invalid';
  }
  const now = deps.now || Date.now();
  const marked = await env.DB.prepare(`UPDATE audit_requests SET status = 'failed'
    WHERE id = ? AND (status = 'pending' OR (status = 'processing' AND (claimed_at IS NULL OR claimed_at < ?)))`).bind(body.id, now - RECLAIM_MS).run();
  if (!marked || !marked.meta || marked.meta.changes !== 1) {
    const seen = await env.DB.prepare('SELECT status, claimed_at FROM audit_requests WHERE id = ?').bind(body.id).first();
    if (seen && seen.status === 'processing' && Number.isFinite(seen.claimed_at) && seen.claimed_at >= now - RECLAIM_MS) {
      console.error('dead_letter_skipped', 'audit', body.id);
      return 'skipped';
    }
  }
  console.error('dead_letter', 'audit', body.id);
  return 'failed';
}
