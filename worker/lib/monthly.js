// The monthly summary: one report per brand and month, built once from the month's stored checks (when its draft
// is made) and rendered with the team's notes as they are when it is previewed or sent. Nothing here calls a
// model. This module imports nothing from pipeline.js or retention.js (pipeline.js imports it).
import { canRun, enginesFor, RUN_STATUSES } from './plans.js';
import { engineById } from './engines/index.js';
import { escapeHtml } from './report.js';
import { sendEmail } from './resend.js';

export const NOTE_STATUSES = Object.freeze(['correct', 'outdated', 'incorrect']);
export const NOTE_KINDS = Object.freeze(['readability', 'recommendation', 'description']);
export const MAX_NOTE = 500;
export const MAX_NOTES = 10;

// A real calendar month as YYYY-MM.
export const isMonth = v => typeof v === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(v);
// The month of a time, YYYY-MM (UTC), and the month before it.
export const monthOf = now => new Date(now).toISOString().slice(0, 7);
export function previousMonth(month) {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

// --- Build (step 4) ---
//
// The report's data comes in two parts:
// - the snapshot (assembleReport), built once from the month's checks when the draft is made and stored on the
//   report row as data_json: the per-engine counts, the per-assistant table, the other names and the date span;
// - the team's notes (withNotes), read again whenever the report is rendered, so notes entered after the draft
//   are in the preview and in what is sent.
// buildReport(env, brandId, month) returns { data, snapshot } or { skip }: the brand or its account is gone
// ('gone'), the account cannot run checks ('inactive'), the brand is switched off ('inactive_brand'), the plan has
// no engines ('no_engines'), or the month has no answered check ('no_checks'). Two D1 calls: the brand with its
// account and any report already stored for the month, and one batch of aggregates counted in SQL.
// Rows read by one build, worst case for a Pro brand holding all 300 prompts on 4 engines, every day of a
// 31-day month: the month's checks, 300 x 4 x 31 = 37,200; the month's mentions, at most 20 per category answer
// (10 listed names plus up to 10 entered competitors), so up to 744,000, each with one primary-key read of its
// check for the engine filter: up to about 1.5 million rows in all. At about 8 names per answer it is about
// 37,200 + 2 x 297,600, roughly 630,000. A preview or a send reads none of these again.

const MONTH_NAMES = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);
const SHORT_MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
export const TOP_NAMES = 15;
const DAY_MS = 24 * 60 * 60 * 1000;
const marks = list => list.map(() => '?').join(', ');

// 'YYYY-MM' -> 'November 2026'; 'YYYY-MM-DD' -> '3 Nov 2026'.
export const monthLabel = month => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
export const dayLabel = day => `${Number(day.slice(8, 10))} ${SHORT_MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
// The month's days as inclusive YYYY-MM-DD bounds ('-31' sorts after every real day of the month).
export const monthRange = month => ({ from: `${month}-01`, to: `${month}-31` });

// Whether retention may already have deleted some of the month's raw checks: its first day is before the
// RAW_RETENTION_DAYS cutoff that worker/lib/retention.js uses (the var parsed the same strict way; empty or
// invalid means raw checks are never deleted). Such a month gets no new report (409 raw_expired): its rollups
// would outlast its checks and mentions, and the summary and the table would disagree.
export function rawExpired(env, month, now = Date.now()) {
  const s = String((env && env.RAW_RETENTION_DAYS) ?? '').trim();
  if (!/^[1-9]\d{0,5}$/.test(s)) return false;
  const cutoff = new Date(now - Number(s) * DAY_MS).toISOString().slice(0, 10);
  return `${month}-01` < cutoff;
}

// The brand, its account, and the report already stored for that month (report_id and report_status, or NULL).
export const CONTEXT_SQL = `SELECT b.id AS brand_id, b.name, b.domain, b.active AS brand_active,
    a.id AS account_id, a.email, a.tier, a.status, a.limits_json,
    r.id AS report_id, r.status AS report_status
  FROM brands b JOIN accounts a ON a.id = b.account_id
  LEFT JOIN reports r ON r.brand_id = b.id AND r.month = ?
  WHERE b.id = ?`;

export const loadContext = (env, brandId, month) => env.DB.prepare(CONTEXT_SQL).bind(month, brandId).first();

// Why there is no report for this brand and account, or null when one can be built.
export function skipReason(env, context) {
  if (!context) return 'gone';
  if (!canRun(context.status)) return 'inactive';
  if (!context.brand_active) return 'inactive_brand';
  if (!enginesFor(env, context).length) return 'no_engines';
  return null;
}

const NOTES_SQL = 'SELECT kind, position, engine, status, text FROM team_notes WHERE brand_id = ? AND month = ? ORDER BY kind, position';

// One batch: per-engine counts and the days with an answer (daily_rollups), per prompt and engine counts
// (GROUP BY over checks), the brand's prompts, the most frequent other names, and the team's notes.
export async function queryReport(env, context, month) {
  const db = env.DB;
  const engines = enginesFor(env, context);
  const inE = marks(engines);
  const { from, to } = monthRange(month);
  const b = context.brand_id;
  const [rollups, days, cells, prompts, names, notes] = await db.batch([
    db.prepare(`SELECT engine, SUM(category_checks) AS category_checks, SUM(named) AS named, SUM(brand_checks) AS brand_checks,
        SUM(recognised) AS recognised, SUM(failed) AS failed, SUM(skipped) AS skipped FROM daily_rollups
      WHERE brand_id = ? AND engine IN (${inE}) AND day >= ? AND day <= ? GROUP BY engine`).bind(b, ...engines, from, to),
    db.prepare(`SELECT MIN(day) AS first, MAX(day) AS last, COUNT(DISTINCT day) AS days FROM daily_rollups
      WHERE brand_id = ? AND engine IN (${inE}) AND day >= ? AND day <= ? AND category_checks + brand_checks > 0`).bind(b, ...engines, from, to),
    db.prepare(`SELECT prompt_id, engine, SUM(status = 'ok') AS checked, SUM(status = 'ok' AND COALESCE(named, recognised, 0) = 1) AS positive
      FROM checks WHERE brand_id = ? AND account_id = ? AND run_date >= ? AND run_date <= ? AND engine IN (${inE})
      GROUP BY prompt_id, engine`).bind(b, context.account_id, from, to, ...engines),
    db.prepare('SELECT id, kind, text FROM prompts WHERE brand_id = ? ORDER BY id').bind(b),
    db.prepare(`SELECT m.name, COUNT(*) AS n, MAX(m.tracked) AS tracked FROM mentions m JOIN checks c ON c.id = m.check_id
      WHERE m.brand_id = ? AND m.run_date >= ? AND m.run_date <= ? AND c.engine IN (${inE})
      GROUP BY m.name ORDER BY n DESC, m.name LIMIT ${TOP_NAMES}`).bind(b, from, to, ...engines),
    db.prepare(NOTES_SQL).bind(b, month),
  ]);
  return {
    context, engines, month,
    rollups: rollups.results, days: days.results[0] || null, cells: cells.results,
    prompts: prompts.results, names: names.results, notes: notes.results,
  };
}

const REVIEW = Object.freeze({ correct: 'described correctly', outdated: 'described with outdated details', incorrect: 'described incorrectly' });
const plural = (n, one, many) => (n === 1 ? `${n} ${one}` : `${n} ${many}`);

// One cell of the per-assistant table: the month's result for one prompt on one engine, from counts only.
// "Named on some days" and "Recognised on some days" are wording for the owner to approve (O17).
export function cellResult(kind, checked, positive) {
  if (!checked) return 'No answer this month';
  const days = `(${positive} of ${plural(checked, 'day', 'days')})`;
  if (kind === 'brand') {
    if (positive === checked) return `Recognised ${days}`;
    return positive ? `Recognised on some days ${days}` : `Not recognised ${days}`;
  }
  if (positive === checked) return `Named ${days}`;
  return positive ? `Named on some days ${days}` : `Not named ${days}`;
}

// The snapshot from its query results. Pure. Returns null when the month has no answered check.
// input: { context, engines: [id], month, rollups, days, cells, prompts, names } (as queryReport returns).
// It is what data_json stores: { month, monthLabel, brand, period, engines, totals, rows, otherNames }.
export function assembleReport(input) {
  const { context, month } = input;
  const days = input.days;
  if (!days || !days.days) return null;
  const engines = input.engines.map(id => engineById(id)).filter(Boolean).map(e => ({ id: e.id, label: e.label }));
  const zero = { category_checks: 0, named: 0, brand_checks: 0, recognised: 0, failed: 0, skipped: 0 };
  const totals = engines.map(e => {
    const r = input.rollups.find(x => x.engine === e.id) || zero;
    return {
      engine: e.id, label: e.label,
      categoryChecks: r.category_checks || 0, named: r.named || 0, brandChecks: r.brand_checks || 0,
      recognised: r.recognised || 0, failed: r.failed || 0, skipped: r.skipped || 0,
    };
  });
  const cells = new Map(input.cells.map(c => [`${c.prompt_id}:${c.engine}`, c]));
  const checkedPrompts = new Set(input.cells.map(c => c.prompt_id));
  const rows = input.prompts.filter(p => checkedPrompts.has(p.id)).map(p => ({
    prompt: { id: p.id, kind: p.kind, text: p.text },
    cells: engines.map(e => {
      const c = cells.get(`${p.id}:${e.id}`);
      const checked = c ? c.checked || 0 : 0;
      const positive = c ? c.positive || 0 : 0;
      return { engine: e.id, checked, positive, result: cellResult(p.kind, checked, positive) };
    }),
  }));
  return {
    month,
    monthLabel: monthLabel(month),
    brand: { id: context.brand_id, name: context.name, domain: context.domain },
    period: { first: days.first, last: days.last, days: days.days },
    engines,
    totals,
    rows,
    otherNames: input.names.map(n => ({ name: n.name, count: n.n, tracked: n.tracked === 1 })),
  };
}

// The report's data: a snapshot with the team's notes (team_notes rows) laid over it. Pure. Descriptions are kept
// for the snapshot's engines only, in its order, and each sits beside that engine's result for brand questions.
export function withNotes(snapshot, noteRows = []) {
  const ids = snapshot.engines.map(e => e.id);
  const of = kind => noteRows.filter(n => n.kind === kind).sort((a, b) => a.position - b.position);
  const descriptions = of('description').filter(n => ids.includes(n.engine))
    .sort((a, b) => ids.indexOf(a.engine) - ids.indexOf(b.engine))
    .map(n => ({ engine: n.engine, label: snapshot.engines.find(e => e.id === n.engine).label, status: n.status, review: REVIEW[n.status] || '', text: n.text }));
  return {
    ...snapshot,
    rows: snapshot.rows.map(row => ({
      prompt: row.prompt,
      cells: row.cells.map(c => {
        const d = row.prompt.kind === 'brand' ? descriptions.find(x => x.engine === c.engine) : null;
        return { ...c, review: d ? d.review : null };
      }),
    })),
    notes: { readability: of('readability').map(n => n.text), recommendations: of('recommendation').map(n => n.text), descriptions },
  };
}

// Returns { data, snapshot, context } or { skip, context }. `context` may be passed in when the caller has loaded it.
export async function buildReport(env, brandId, month, context) {
  const ctx = context === undefined ? await loadContext(env, brandId, month) : context;
  const skip = skipReason(env, ctx);
  if (skip) return { skip, context: ctx };
  const q = await queryReport(env, ctx, month);
  const snapshot = assembleReport(q);
  return snapshot ? { data: withNotes(snapshot, q.notes), snapshot, context: ctx } : { skip: 'no_checks', context: ctx };
}

// --- Render (step 5) ---
//
// The customer's email, in the style of renderReport (worker/lib/report.js): inline styles, every value through
// escapeHtml, plain text alongside. DRAFT wording for the owner to approve (O17). Counts only, no rates.

export const MONTHLY_DISCLAIMER = 'How these results are made: each engine is asked through its API, without live web search, so its answers may differ from what the engine’s own app shows. “Named” and “recognised” are simple text checks on each answer. These are observations of what the assistants answered this month, not a guarantee of what they will answer.';
export const CHATGPT_NOTE = 'ChatGPT results come from OpenAI’s API, which can answer differently from the ChatGPT app.';
export const NAMES_NOTE = 'The names the assistants gave in their answers to questions about your field, with how many answers gave each. The assistants chose these names; Legible does not.';
export const RECOMMENDATIONS_NOTE = 'These are the Legible team’s suggestions. They are not a prediction of what changing them would do.';
export const DEFAULT_SITE_URL = 'https://legibletechnologies.com';
// The sign-in page the email points at: SITE_URL (one per environment in wrangler.jsonc) plus /login. The queue
// consumer has no request to take an origin from, so it is a var.
export const loginUrl = env => `${String((env && env.SITE_URL) || DEFAULT_SITE_URL).replace(/\/+$/, '')}/login`;
export const MONTHLY_FOOT = 'Legible Technologies. You receive this summary once a month as part of your Legible plan. Questions: contact@legibletechnologies.com';
export const monthlySubject = data => `Your Legible monthly summary: ${data.monthLabel}, ${data.brand.name}`;

// The visibility summary: templated sentences from the counts.
export function summaryLines(data) {
  const p = data.period;
  const lines = [`This summary covers ${data.brand.name} for ${data.monthLabel}: checks ran on ${plural(p.days, 'day', 'days')}, from ${dayLabel(p.first)} to ${dayLabel(p.last)} (UTC).`];
  for (const t of data.totals) {
    const field = t.categoryChecks
      ? `named ${data.brand.name} in ${t.named} of ${plural(t.categoryChecks, 'check', 'checks')} of questions about your field`
      : 'had no checks of questions about your field';
    const brand = t.brandChecks
      ? `recognised it in ${t.recognised} of ${plural(t.brandChecks, 'check', 'checks')} of questions about the brand itself`
      : 'had no checks of questions about the brand itself';
    const missed = [];
    if (t.failed) missed.push(plural(t.failed, 'failed check', 'failed checks'));
    if (t.skipped) missed.push(plural(t.skipped, 'skipped check', 'skipped checks'));
    lines.push(`${t.label} ${field}, and ${brand}.${missed.length ? ` Not counted: ${missed.join(' and ')}.` : ''}`);
  }
  return lines;
}

export function renderMonthly(data, siteLogin = loginUrl()) {
  const html = [];
  const text = [];
  const h2 = t => { html.push(`<h2 style="font-size:16px;margin:20px 0 6px">${escapeHtml(t)}</h2>`); text.push('', t.toUpperCase()); };
  const para = s => { html.push(`<p style="margin:0 0 8px">${escapeHtml(s)}</p>`); text.push(s); };
  const note = s => { html.push(`<p style="margin:0 0 8px;color:#555;font-size:13px">${escapeHtml(s)}</p>`); text.push(s); };
  const list = (items, ordered) => {
    const tag = ordered ? 'ol' : 'ul';
    html.push(`<${tag} style="margin:0 0 8px;padding-left:20px">${items.map(i => `<li>${escapeHtml(i)}</li>`).join('')}</${tag}>`);
    text.push(...items.map((i, n) => (ordered ? `${n + 1}. ${i}` : `- ${i}`)));
  };
  const cell = 'style="border:1px solid #ccc;padding:6px;text-align:left;vertical-align:top"';

  h2('Visibility summary');
  for (const line of summaryLines(data)) para(line);

  h2('Per-assistant answers');
  html.push('<table style="border-collapse:collapse;font-size:14px;margin:0 0 8px">');
  html.push(`<thead><tr><th ${cell}>Prompt</th>${data.engines.map(e => `<th ${cell}>${escapeHtml(e.label)}</th>`).join('')}</tr></thead><tbody>`);
  data.rows.forEach((row, i) => {
    const kind = row.prompt.kind === 'brand' ? 'question about the brand itself' : 'question about your field';
    const cells = row.cells.map(c => (c.review ? `${c.result}; Legible team review: ${c.review}` : c.result));
    html.push(`<tr><th ${cell}>${escapeHtml(row.prompt.text)}<br><span style="font-weight:normal;color:#555;font-size:12px">${escapeHtml(kind)}</span></th>${cells.map(c => `<td ${cell}>${escapeHtml(c)}</td>`).join('')}</tr>`);
    text.push(`Prompt ${i + 1} (${kind}): ${row.prompt.text}`);
    row.cells.forEach((c, k) => text.push(`  ${data.engines[k].label}: ${cells[k]}`));
  });
  html.push('</tbody></table>');
  if (data.engines.some(e => e.id === 'openai')) note(CHATGPT_NOTE);
  if (data.notes.descriptions.length) {
    para(`The Legible team’s review of how each assistant describes ${data.brand.name}:`);
    list(data.notes.descriptions.map(d => `${d.label}: ${d.review}. ${d.text}`), false);
  }

  h2('Other names the assistants gave');
  note(NAMES_NOTE);
  if (data.otherNames.length) {
    list(data.otherNames.map(n => `${n.name}${n.tracked ? ' (a competitor you listed)' : ''}: in ${plural(n.count, 'answer', 'answers')}`), false);
  } else para('No other names were given this month.');

  if (data.notes.readability.length) {
    h2('Site readability findings');
    list(data.notes.readability, false);
  }
  if (data.notes.recommendations.length) {
    h2('Prioritised recommendations');
    list(data.notes.recommendations, true);
    note(RECOMMENDATIONS_NOTE);
  }

  const heading = `${data.brand.name}${data.brand.domain ? ` (${data.brand.domain})` : ''}, ${data.monthLabel}`;
  const dashboard = 'Your dashboard shows the results day by day. Sign in at';
  const out = [
    '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#111;max-width:640px">',
    `<p style="padding:10px 12px;background:#f3f4f6;border-radius:6px"><strong>${escapeHtml(MONTHLY_DISCLAIMER)}</strong></p>`,
    `<p>Your Legible monthly summary: ${escapeHtml(heading)}</p>`,
    ...html,
    `<p style="margin-top:24px">${escapeHtml(dashboard)} <a href="${escapeHtml(siteLogin)}">${escapeHtml(siteLogin)}</a></p>`,
    `<p style="color:#555;font-size:13px">${escapeHtml(MONTHLY_FOOT)}</p>`,
    '</div>',
  ].join('\n');
  const plain = [MONTHLY_DISCLAIMER, '', `Your Legible monthly summary: ${heading}`, ...text, '', `${dashboard} ${siteLogin}`, '', MONTHLY_FOOT].join('\n');
  return { subject: monthlySubject(data), html: out, text: plain };
}

// --- Wiring (step 6) ---
//
// On the 2nd of each month (UTC) the 03:00 cron calls enqueueMonthly for the month before: one D1 query and
// sendBatch calls of at most 100 { kind: 'report', brandId, month } messages, then one { kind: 'report-notice',
// month } message delayed by NOTICE_DELAY_SECONDS. Each report message is built in the queue consumer
// (handleReportMessage, at most 5 D1 calls) and stored as a draft with its snapshot; in `auto` mode it is emailed
// at once. The notice emails the owner one list of the month's drafts (and of any report that failed) with the
// commands to run. REPORT_SEND_MODE: 'owner_first' (the default, and anything that is not 'auto') or 'auto'.
// Idempotent on reports' unique (brand_id, month): a replayed message finds its row and does nothing.
// Sending: one UPDATE claims a draft as 'sending', the email goes out with the Idempotency-Key
// monthly-report/<id> (Resend sends a repeated key once, for 24 hours), then the row is marked 'sent'. A failed
// email puts it back to 'draft'. A claim older than SEND_CLAIM_MS (the isolate died, or the last UPDATE failed)
// may be taken over by a later send, and the same key keeps that from emailing twice.

export const REPORT_SEND_MODES = Object.freeze(['owner_first', 'auto']);
export const sendMode = env => (env && env.REPORT_SEND_MODE === 'auto' ? 'auto' : 'owner_first');
export const NOTICE_DELAY_SECONDS = 3600; // after the report messages and their retries (60 + 300 + 300 seconds)
export const SEND_CLAIM_MS = 10 * 60 * 1000;
export const SEND_BATCH_MAX = 100;
export const LIST_MAX = 200;
export const NOTICE_SUBJECT = month => `Legible monthly reports ready to review: ${monthLabel(month)}`;
export const idempotencyKey = id => `monthly-report/${id}`;
const isId = v => Number.isInteger(v) && v > 0;
const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);
const iso = ms => (ms == null ? null : new Date(ms).toISOString());

// Active brands of runnable accounts that have at least one answered check in the month and no report for it
// that is a draft, being sent or sent (a 'failed' one is built again).
const MONTHLY_SQL = `SELECT b.id AS brand_id FROM brands b JOIN accounts a ON a.id = b.account_id
  WHERE b.active = 1 AND a.status IN (${marks(RUN_STATUSES)})
    AND EXISTS (SELECT 1 FROM checks c WHERE c.brand_id = b.id AND c.run_date >= ? AND c.run_date <= ? AND c.status = 'ok')
    AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.brand_id = b.id AND r.month = ? AND r.status IN ('draft', 'sending', 'sent'))
  ORDER BY b.id`;

// Returns { month, brands, notice }.
export async function enqueueMonthly(env, now = Date.now(), month = previousMonth(monthOf(now))) {
  const { from, to } = monthRange(month);
  const rows = (await env.DB.prepare(MONTHLY_SQL).bind(...RUN_STATUSES, from, to, month).all()).results;
  const bodies = rows.map(r => ({ kind: 'report', brandId: r.brand_id, month }));
  for (let i = 0; i < bodies.length; i += SEND_BATCH_MAX) {
    await env.RUN_QUEUE.sendBatch(bodies.slice(i, i + SEND_BATCH_MAX).map(body => ({ body })));
  }
  if (bodies.length) await env.RUN_QUEUE.send({ kind: 'report-notice', month }, { delaySeconds: NOTICE_DELAY_SECONDS });
  console.log('monthly_enqueued', month, bodies.length);
  return { month, brands: bodies.length, notice: bodies.length > 0 };
}

// Stores a built report as a draft with its snapshot, or over a 'failed' row; returns its id, or null when a
// draft, sending or sent row already exists (a replay, or another delivery got there first). One D1 call.
async function storeDraft(env, context, month, snapshot, mail, now) {
  const row = await env.DB.prepare(`INSERT INTO reports (account_id, brand_id, month, status, error, data_json, subject, html, text, created_at)
      VALUES (?, ?, ?, 'draft', NULL, ?, ?, ?, ?, ?)
    ON CONFLICT(brand_id, month) DO UPDATE SET account_id = excluded.account_id, status = 'draft', error = NULL, data_json = excluded.data_json,
      subject = excluded.subject, html = excluded.html, text = excluded.text, created_at = excluded.created_at, claimed_at = NULL, sent_at = NULL
    WHERE reports.status = 'failed'
    RETURNING id`).bind(context.account_id, context.brand_id, month, JSON.stringify(snapshot), mail.subject, mail.html, mail.text, now).first();
  return row ? row.id : null;
}

// Emails one report to the account, once. Returns 'sent', 'not_claimed' (it is sent, or another send holds a
// recent claim: nothing was sent) or 'send_failed' (back to draft). D1 calls: the claim, then the mark or the reset.
export async function deliverReport(env, id, to, mail, now, fetchFn = fetch) {
  const claim = await env.DB.prepare(`UPDATE reports SET status = 'sending', claimed_at = ?, subject = ?, html = ?, text = ?
    WHERE id = ? AND (status = 'draft' OR (status = 'sending' AND claimed_at < ?))`)
    .bind(now, mail.subject, mail.html, mail.text, id, now - SEND_CLAIM_MS).run();
  if (!claim.meta.changes) return 'not_claimed';
  try {
    await sendEmail(env, { to, subject: mail.subject, html: mail.html, text: mail.text, headers: { 'Idempotency-Key': idempotencyKey(id) } }, fetchFn);
  } catch (e) {
    console.error('report_send_failed', errorCode(e));
    await env.DB.prepare("UPDATE reports SET status = 'draft', claimed_at = NULL WHERE id = ? AND status = 'sending' AND claimed_at = ?").bind(id, now).run();
    return 'send_failed';
  }
  await env.DB.prepare("UPDATE reports SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'sending' AND claimed_at = ?").bind(now, id, now).run();
  return 'sent';
}

// One { kind: 'report', brandId, month } message. Returns 'invalid', a skip reason ('gone', 'inactive',
// 'inactive_brand', 'no_engines', 'no_checks'), 'raw_expired', 'duplicate', 'draft', 'sent' or 'send_failed'
// (auto mode; the report stays a draft and the owner's notice lists it). Anything thrown (D1) is retried.
// D1 calls: the context (1), the aggregates (1), the draft (1), and in auto mode the claim (1) and the mark or
// the reset (1): 5 at most. A month whose raw checks have started to age out builds nothing: a 'failed' row for it
// is given the error 'raw_expired' (1 call).
export async function handleReportMessage(env, body, deps = {}) {
  const now = deps.now || Date.now();
  const { brandId, month } = body;
  if (!isId(brandId) || !isMonth(month)) {
    console.error('report_invalid_message');
    return 'invalid';
  }
  const context = await loadContext(env, brandId, month);
  if (context && ['draft', 'sending', 'sent'].includes(context.report_status)) return 'duplicate';
  const skip = skipReason(env, context);
  if (skip) return skip;
  if (rawExpired(env, month, now)) {
    if (context.report_status === 'failed') {
      await env.DB.prepare("UPDATE reports SET error = 'raw_expired' WHERE id = ? AND status = 'failed'").bind(context.report_id).run();
    }
    return 'raw_expired';
  }
  const built = await buildReport(env, brandId, month, context);
  if (built.skip) return built.skip;
  const mail = renderMonthly(built.data, loginUrl(env));
  const id = await storeDraft(env, context, month, built.snapshot, mail, now);
  if (!id) return 'duplicate';
  if (sendMode(env) !== 'auto') return 'draft';
  const sent = await deliverReport(env, id, context.email, mail, now, deps.fetch || fetch);
  return sent === 'not_claimed' ? 'duplicate' : sent;
}

// A report message that ran out of deliveries: one 'failed' row (error 'dead_letter') for its brand and month,
// unless the month already has a row. Returns 'invalid', 'failed' or 'duplicate'. One D1 call.
export async function handleReportDeadLetter(env, body, deps = {}) {
  const now = deps.now || Date.now();
  const { brandId, month } = body;
  if (!isId(brandId) || !isMonth(month)) {
    console.error('dead_letter_invalid_message');
    return 'invalid';
  }
  const res = await env.DB.prepare(`INSERT INTO reports (account_id, brand_id, month, status, error, created_at)
      SELECT b.account_id, b.id, ?, 'failed', 'dead_letter', ? FROM brands b WHERE b.id = ?
    ON CONFLICT(brand_id, month) DO NOTHING`).bind(month, now, brandId).run();
  return res.meta.changes ? 'failed' : 'duplicate';
}

// The owner's "drafts ready" email for a month: the drafts and failed reports, with what to run. DRAFT wording
// for the owner to approve (O17). Returns { subject, lines }.
export function noticeLines(month, reports, mode) {
  const label = monthLabel(month);
  const drafts = reports.filter(r => r.status === 'draft');
  const failed = reports.filter(r => r.status === 'failed');
  const item = r => `- Report ${r.id}: ${r.brand_name} (brand ${r.brand_id}), ${r.email}, ${label}${r.status === 'failed' && r.error ? ` (${r.error})` : ''}`;
  const lines = [mode === 'auto'
    ? `These monthly reports for ${label} could not be emailed to the customer and are waiting as drafts.`
    : `The monthly report drafts for ${label} are ready. Nothing has been sent to customers yet.`];
  if (drafts.length) lines.push('', 'Drafts:', ...drafts.map(item));
  if (failed.length) lines.push('', 'Could not be built:', ...failed.map(item));
  lines.push(
    '',
    'For each draft:',
    '1. Add the team’s findings, recommendations and description review for that brand and month: node tools/admin.mjs notes <file.json> (see tools/notes.example.json; brandId is the brand number above)',
    '2. Read the report as the customer will get it: node tools/admin.mjs report-preview <id>',
    '3. Send it to the customer: node tools/admin.mjs report-send <id>',
    'Sending uses the notes as they are at that moment, and sends each report once.',
    `All of the month’s reports: node tools/admin.mjs report-list ${month}`,
  );
  if (failed.some(r => r.error !== 'raw_expired')) lines.push(`To build the dead_letter ones again: node tools/admin.mjs trigger monthly ${month}`);
  if (failed.some(r => r.error === 'raw_expired')) lines.push('A raw_expired report cannot be built: retention has started deleting that month’s checks.');
  return { subject: NOTICE_SUBJECT(month), lines };
}

// One { kind: 'report-notice', month } message: emails OWNER_NOTIFY_EMAIL the month's drafts and failed reports,
// when there are any. Returns 'invalid', 'none', 'off' (no owner address) or 'sent'. A failed send throws, so the
// message is retried. One D1 call.
export async function handleReportNotice(env, body, deps = {}) {
  const { month } = body;
  if (!isMonth(month)) {
    console.error('report_notice_invalid_message');
    return 'invalid';
  }
  const reports = (await env.DB.prepare(`SELECT r.id, r.status, r.error, r.brand_id, b.name AS brand_name, a.email FROM reports r
    JOIN brands b ON b.id = r.brand_id JOIN accounts a ON a.id = r.account_id
    WHERE r.month = ? AND r.status IN ('draft', 'failed') ORDER BY r.id LIMIT ${LIST_MAX}`).bind(month).all()).results;
  if (!reports.length) return 'none';
  if (!env.OWNER_NOTIFY_EMAIL) return 'off';
  const { subject, lines } = noticeLines(month, reports, sendMode(env));
  await sendEmail(env, { to: env.OWNER_NOTIFY_EMAIL, subject, html: `<p>${lines.map(escapeHtml).join('<br>')}</p>`, text: lines.join('\n') }, deps.fetch || fetch);
  return 'sent';
}

// --- The owner's release: POST /api/admin/reports (see admin.js) ---

// The report row with its brand and account, and the team's notes for its brand and month: one batch.
async function loadReport(env, id) {
  const db = env.DB;
  const [r, n] = await db.batch([
    db.prepare(`SELECT r.id AS report_id, r.status AS report_status, r.error, r.month, r.data_json, r.subject, r.html, r.text,
        r.claimed_at, r.sent_at, b.id AS brand_id, b.name, b.active AS brand_active, a.id AS account_id, a.email, a.status
      FROM reports r JOIN brands b ON b.id = r.brand_id JOIN accounts a ON a.id = r.account_id WHERE r.id = ?`).bind(id),
    db.prepare(`SELECT kind, position, engine, status, text FROM team_notes
      WHERE brand_id = (SELECT brand_id FROM reports WHERE id = ?) AND month = (SELECT month FROM reports WHERE id = ?)
      ORDER BY kind, position`).bind(id, id),
  ]);
  return { row: r.results[0] || null, notes: n.results };
}

// { action: 'list', month? }: the reports, newest month first, without their text. One D1 call.
export async function listReports(env, month) {
  const where = month ? 'WHERE r.month = ?' : '';
  const stmt = env.DB.prepare(`SELECT r.id, r.month, r.status, r.error, r.brand_id, b.name AS brand_name, r.account_id, a.email, r.created_at, r.sent_at
    FROM reports r JOIN brands b ON b.id = r.brand_id JOIN accounts a ON a.id = r.account_id
    ${where} ORDER BY r.month DESC, r.id DESC LIMIT ${LIST_MAX}`);
  const rows = (await (month ? stmt.bind(month) : stmt).all()).results;
  return {
    status: 200,
    body: {
      ok: true,
      month: month || null,
      reports: rows.map(r => ({
        id: r.id, month: r.month, status: r.status, error: r.error ?? null,
        brand: { id: r.brand_id, name: r.brand_name }, account: { id: r.account_id, email: r.email },
        createdAt: iso(r.created_at), sentAt: iso(r.sent_at),
      })),
    },
  };
}

// The email for a stored report: its snapshot with the current notes. null when it has no snapshot.
function renderStored(env, row, notes) {
  let snapshot;
  try { snapshot = JSON.parse(row.data_json); } catch { snapshot = null; }
  if (!snapshot || typeof snapshot !== 'object') return null;
  return renderMonthly(withNotes(snapshot, notes), loginUrl(env));
}

const failedBody = (id, row) => ({ status: 409, body: { ok: false, error: 'report_failed', id, reason: row.error ?? null } });

// { action: 'preview', id }: a sent report exactly as it was sent; otherwise the report as it would be sent now
// (its stored snapshot with the current notes). Stores and sends nothing, and reads no checks or mentions.
// 1 D1 call.
export async function previewReport(env, id) {
  const { row, notes } = await loadReport(env, id);
  if (!row) return { status: 404, body: { ok: false, error: 'report_not_found' } };
  const base = { ok: true, id, month: row.month, status: row.report_status, brand: { id: row.brand_id, name: row.name }, to: row.email };
  if (row.report_status === 'sent') {
    return { status: 200, body: { ...base, sentAt: iso(row.sent_at), subject: row.subject, text: row.text, html: row.html } };
  }
  if (row.report_status === 'failed') return failedBody(id, row);
  const mail = renderStored(env, row, notes);
  if (!mail) return failedBody(id, row);
  return { status: 200, body: { ...base, sentAt: null, subject: mail.subject, text: mail.text, html: mail.html } };
}

// { action: 'send', id }: renders the stored snapshot with the current notes and emails it to the account, once.
// 409 already_sent (nothing is sent again), send_in_progress (another send claimed it under 10 minutes ago),
// report_failed (it was never built; `reason` says why), inactive or inactive_brand; 502 send_failed (it stays a
// draft). D1 calls: the report with its notes, the claim, the mark (or the reset): 3. No checks or mentions read.
export async function sendReport(env, id, now = Date.now(), fetchFn = fetch) {
  const { row, notes } = await loadReport(env, id);
  if (!row) return { status: 404, body: { ok: false, error: 'report_not_found' } };
  if (row.report_status === 'sent') return { status: 409, body: { ok: false, error: 'already_sent', id, sentAt: iso(row.sent_at) } };
  if (row.report_status === 'failed') return failedBody(id, row);
  if (row.report_status === 'sending' && row.claimed_at >= now - SEND_CLAIM_MS) return { status: 409, body: { ok: false, error: 'send_in_progress', id } };
  if (!canRun(row.status)) return { status: 409, body: { ok: false, error: 'inactive', id } };
  if (!row.brand_active) return { status: 409, body: { ok: false, error: 'inactive_brand', id } };
  const mail = renderStored(env, row, notes);
  if (!mail) return failedBody(id, row);
  const result = await deliverReport(env, id, row.email, mail, now, fetchFn);
  if (result === 'not_claimed') return { status: 409, body: { ok: false, error: 'send_in_progress', id } };
  if (result === 'send_failed') return { status: 502, body: { ok: false, error: 'send_failed', id } };
  return {
    status: 200,
    body: { ok: true, id, month: row.month, brand: { id: row.brand_id, name: row.name }, to: row.email, subject: mail.subject, sentAt: iso(now) },
  };
}
