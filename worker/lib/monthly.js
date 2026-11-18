// The monthly summary: one report per brand and month, built from the month's stored checks and the team's notes.
// Nothing here calls a model. This module imports nothing from pipeline.js (pipeline.js imports it).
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
// buildReport(env, brandId, month) reads one brand's month and returns the report's data, or { skip } when there
// is no report to make: the brand or its account is gone ('gone'), the account cannot run checks ('inactive'), the
// brand is switched off ('inactive_brand'), the plan has no engines ('no_engines'), or the month has no answered
// check ('no_checks'). Two D1 calls: the brand with its account and any report already stored for the month, and
// one batch of aggregates counted in SQL. Rows read: the month's checks of the brand (a Pro brand with 300
// prompts on 4 engines: about 37,000) and the month's mentions of its category answers (about 8 per answer, so
// up to about 300,000 for that brand), plus at most 4 x 31 daily_rollups rows.

const MONTH_NAMES = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);
const SHORT_MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
export const TOP_NAMES = 15;
const marks = list => list.map(() => '?').join(', ');

// 'YYYY-MM' -> 'November 2026'; 'YYYY-MM-DD' -> '3 Nov 2026'.
export const monthLabel = month => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
export const dayLabel = day => `${Number(day.slice(8, 10))} ${SHORT_MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
// The month's days as inclusive YYYY-MM-DD bounds ('-31' sorts after every real day of the month).
export const monthRange = month => ({ from: `${month}-01`, to: `${month}-31` });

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
    db.prepare('SELECT kind, position, engine, status, text FROM team_notes WHERE brand_id = ? AND month = ? ORDER BY kind, position').bind(b, month),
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

// The report's data from its query results. Pure. Returns null when the month has no answered check.
// input: { context, engines: [id], month, rollups, days, cells, prompts, names, notes } (as queryReport returns).
export function assembleReport(input) {
  const { context, month } = input;
  const days = input.days;
  if (!days || !days.days) return null;
  const engines = input.engines.map(id => engineById(id)).filter(Boolean).map(e => ({ id: e.id, label: e.label }));
  const ids = engines.map(e => e.id);
  const zero = { category_checks: 0, named: 0, brand_checks: 0, recognised: 0, failed: 0, skipped: 0 };
  const totals = engines.map(e => {
    const r = input.rollups.find(x => x.engine === e.id) || zero;
    return {
      engine: e.id, label: e.label,
      categoryChecks: r.category_checks || 0, named: r.named || 0, brandChecks: r.brand_checks || 0,
      recognised: r.recognised || 0, failed: r.failed || 0, skipped: r.skipped || 0,
    };
  });
  const noteRows = kind => input.notes.filter(n => n.kind === kind).sort((a, b) => a.position - b.position);
  const descriptions = noteRows('description').filter(n => ids.includes(n.engine))
    .sort((a, b) => ids.indexOf(a.engine) - ids.indexOf(b.engine))
    .map(n => ({ engine: n.engine, label: engines.find(e => e.id === n.engine).label, status: n.status, review: REVIEW[n.status] || '', text: n.text }));
  const cells = new Map(input.cells.map(c => [`${c.prompt_id}:${c.engine}`, c]));
  const checkedPrompts = new Set(input.cells.map(c => c.prompt_id));
  const rows = input.prompts.filter(p => checkedPrompts.has(p.id)).map(p => ({
    prompt: { id: p.id, kind: p.kind, text: p.text },
    cells: engines.map(e => {
      const c = cells.get(`${p.id}:${e.id}`);
      const checked = c ? c.checked || 0 : 0;
      const positive = c ? c.positive || 0 : 0;
      const d = p.kind === 'brand' ? descriptions.find(x => x.engine === e.id) : null;
      return { engine: e.id, checked, positive, result: cellResult(p.kind, checked, positive), review: d ? d.review : null };
    }),
  }));
  return {
    month,
    monthLabel: monthLabel(month),
    brand: { id: context.brand_id, name: context.name, domain: context.domain },
    account: { id: context.account_id, email: context.email },
    period: { first: days.first, last: days.last, days: days.days },
    engines,
    totals,
    rows,
    otherNames: input.names.map(n => ({ name: n.name, count: n.n, tracked: n.tracked === 1 })),
    notes: {
      readability: noteRows('readability').map(n => n.text),
      recommendations: noteRows('recommendation').map(n => n.text),
      descriptions,
    },
  };
}

// Returns { data, context } or { skip, context }. `context` may be passed in when the caller has loaded it.
export async function buildReport(env, brandId, month, context) {
  const ctx = context === undefined ? await loadContext(env, brandId, month) : context;
  const skip = skipReason(env, ctx);
  if (skip) return { skip, context: ctx };
  const data = assembleReport(await queryReport(env, ctx, month));
  return data ? { data, context: ctx } : { skip: 'no_checks', context: ctx };
}

// --- Render (step 5) ---
//
// The customer's email, in the style of renderReport (worker/lib/report.js): inline styles, every value through
// escapeHtml, plain text alongside. DRAFT wording for the owner to approve (O17). Counts only, no rates.

export const MONTHLY_DISCLAIMER = 'How these results are made: each engine is asked through its API, without live web search, so its answers may differ from what the engine’s own app shows. “Named” and “recognised” are simple text checks on each answer. These are observations of what the assistants answered this month, not a guarantee of what they will answer.';
export const CHATGPT_NOTE = 'ChatGPT results come from OpenAI’s API, which can answer differently from the ChatGPT app.';
export const NAMES_NOTE = 'The names the assistants gave in their answers to questions about your field, with how many answers gave each. The assistants chose these names; Legible does not.';
export const RECOMMENDATIONS_NOTE = 'These are the Legible team’s suggestions. They are not a prediction of what changing them would do.';
export const DASHBOARD_URL = 'https://legibletechnologies.com/login';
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

export function renderMonthly(data) {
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
    `<p style="margin-top:24px">${escapeHtml(dashboard)} <a href="${escapeHtml(DASHBOARD_URL)}">${escapeHtml(DASHBOARD_URL)}</a></p>`,
    `<p style="color:#555;font-size:13px">${escapeHtml(MONTHLY_FOOT)}</p>`,
    '</div>',
  ].join('\n');
  const plain = [MONTHLY_DISCLAIMER, '', `Your Legible monthly summary: ${heading}`, ...text, '', `${dashboard} ${DASHBOARD_URL}`, '', MONTHLY_FOOT].join('\n');
  return { subject: monthlySubject(data), html: out, text: plain };
}

// --- Wiring (step 6) ---
//
// On the 2nd of each month (UTC) the 03:00 cron calls enqueueMonthly for the month before: one D1 query and
// sendBatch calls of at most 100 { kind: 'report', brandId, month } messages, then one { kind: 'report-notice',
// month } message delayed by NOTICE_DELAY_SECONDS. Each report message is built in the queue consumer
// (handleReportMessage, at most 5 D1 calls) and stored as a draft; in `auto` mode it is emailed at once. The
// notice emails the owner one list of the month's drafts (and of any report that failed) with the commands to
// run. REPORT_SEND_MODE: 'owner_first' (the default, and anything that is not 'auto') or 'auto'.
// Idempotent on reports' unique (brand_id, month): a replayed message finds its row and does nothing, and a
// report is emailed only by the one caller whose UPDATE moved it to 'sent'.

export const REPORT_SEND_MODES = Object.freeze(['owner_first', 'auto']);
export const sendMode = env => (env && env.REPORT_SEND_MODE === 'auto' ? 'auto' : 'owner_first');
export const NOTICE_DELAY_SECONDS = 3600; // after the report messages and their retries (60 + 300 + 300 seconds)
export const SEND_BATCH_MAX = 100;
export const LIST_MAX = 200;
export const NOTICE_SUBJECT = month => `Legible monthly reports ready to review: ${monthLabel(month)}`;
const isId = v => Number.isInteger(v) && v > 0;
const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);
const iso = ms => (ms == null ? null : new Date(ms).toISOString());

// Active brands of runnable accounts that have at least one answered check in the month and no draft or sent
// report for it yet (a 'failed' one is built again).
const MONTHLY_SQL = `SELECT b.id AS brand_id FROM brands b JOIN accounts a ON a.id = b.account_id
  WHERE b.active = 1 AND a.status IN (${marks(RUN_STATUSES)})
    AND EXISTS (SELECT 1 FROM checks c WHERE c.brand_id = b.id AND c.run_date >= ? AND c.run_date <= ? AND c.status = 'ok')
    AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.brand_id = b.id AND r.month = ? AND r.status IN ('draft', 'sent'))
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

// Stores a built report as a draft, or over a 'failed' row; returns its id, or null when a draft or sent row
// already exists (a replay, or another delivery got there first). One D1 call.
async function storeDraft(env, context, month, mail, now) {
  const row = await env.DB.prepare(`INSERT INTO reports (account_id, brand_id, month, status, subject, html, text, created_at)
      VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)
    ON CONFLICT(brand_id, month) DO UPDATE SET account_id = excluded.account_id, status = 'draft', subject = excluded.subject,
      html = excluded.html, text = excluded.text, created_at = excluded.created_at, sent_at = NULL
    WHERE reports.status = 'failed'
    RETURNING id`).bind(context.account_id, context.brand_id, month, mail.subject, mail.html, mail.text, now).first();
  return row ? row.id : null;
}

// Emails one report to the account, once: the UPDATE that moves it from draft (or failed) to sent, with the text
// just built, is the claim, and only its winner sends. A failed send puts it back to draft. Returns 'sent',
// 'already_sent' (nothing claimed, nothing sent) or 'send_failed'. One D1 call, two when the send fails.
export async function deliverReport(env, id, to, mail, now, fetchFn = fetch) {
  const claim = await env.DB.prepare(`UPDATE reports SET status = 'sent', sent_at = ?, subject = ?, html = ?, text = ?
    WHERE id = ? AND status IN ('draft', 'failed')`).bind(now, mail.subject, mail.html, mail.text, id).run();
  if (!claim.meta.changes) return 'already_sent';
  try {
    await sendEmail(env, { to, subject: mail.subject, html: mail.html, text: mail.text }, fetchFn);
    return 'sent';
  } catch (e) {
    console.error('report_send_failed', errorCode(e));
    await env.DB.prepare("UPDATE reports SET status = 'draft', sent_at = NULL WHERE id = ? AND status = 'sent' AND sent_at = ?").bind(id, now).run();
    return 'send_failed';
  }
}

// One { kind: 'report', brandId, month } message. Returns 'invalid', a skip reason ('gone', 'inactive',
// 'inactive_brand', 'no_engines', 'no_checks'), 'duplicate', 'draft', 'sent' or 'send_failed' (auto mode; the
// report stays a draft and the owner's notice lists it). Anything thrown (D1) is retried by the caller.
// D1 calls: the context (1), the aggregates (1), the draft (1), and in auto mode the claim (1) and, if the email
// fails, the reset (1): 5 at most.
export async function handleReportMessage(env, body, deps = {}) {
  const now = deps.now || Date.now();
  const { brandId, month } = body;
  if (!isId(brandId) || !isMonth(month)) {
    console.error('report_invalid_message');
    return 'invalid';
  }
  const context = await loadContext(env, brandId, month);
  if (context && (context.report_status === 'draft' || context.report_status === 'sent')) return 'duplicate';
  const built = await buildReport(env, brandId, month, context);
  if (built.skip) return built.skip;
  const mail = renderMonthly(built.data);
  const id = await storeDraft(env, context, month, mail, now);
  if (!id) return 'duplicate';
  if (sendMode(env) !== 'auto') return 'draft';
  return deliverReport(env, id, context.email, mail, now, deps.fetch || fetch);
}

// A report message that ran out of deliveries: one 'failed' row for its brand and month, unless the month already
// has a row. Returns 'invalid', 'failed' or 'duplicate'. One D1 call.
export async function handleReportDeadLetter(env, body, deps = {}) {
  const now = deps.now || Date.now();
  const { brandId, month } = body;
  if (!isId(brandId) || !isMonth(month)) {
    console.error('dead_letter_invalid_message');
    return 'invalid';
  }
  const res = await env.DB.prepare(`INSERT INTO reports (account_id, brand_id, month, status, created_at)
      SELECT b.account_id, b.id, ?, 'failed', ? FROM brands b WHERE b.id = ?
    ON CONFLICT(brand_id, month) DO NOTHING`).bind(month, now, brandId).run();
  return res.meta.changes ? 'failed' : 'duplicate';
}

// The owner's "drafts ready" email for a month: the drafts and failed reports, with what to run. DRAFT wording
// for the owner to approve (O17). Returns { subject, lines }.
export function noticeLines(month, reports, mode) {
  const label = monthLabel(month);
  const drafts = reports.filter(r => r.status === 'draft');
  const failed = reports.filter(r => r.status === 'failed');
  const item = r => `- Report ${r.id}: ${r.brand_name} (brand ${r.brand_id}), ${r.email}, ${label}`;
  const lines = [mode === 'auto'
    ? `These monthly reports for ${label} could not be emailed to the customer and are waiting as drafts.`
    : `The monthly report drafts for ${label} are ready. Nothing has been sent to customers yet.`];
  if (drafts.length) lines.push('', 'Drafts:', ...drafts.map(item));
  if (failed.length) lines.push('', 'Could not be built (the queue message ran out of retries):', ...failed.map(item));
  lines.push(
    '',
    'For each draft:',
    '1. Add the team’s findings, recommendations and description review for that brand and month: node tools/admin.mjs notes <file.json> (see tools/notes.example.json; brandId is the brand number above)',
    '2. Read the report as the customer will get it: node tools/admin.mjs report-preview <id>',
    '3. Send it to the customer: node tools/admin.mjs report-send <id>',
    'Sending rebuilds the report with the notes as they are at that moment, and sends each report once.',
    `All of the month’s reports: node tools/admin.mjs report-list ${month}`,
  );
  if (failed.length) lines.push(`To build the failed ones again: node tools/admin.mjs trigger monthly ${month}`);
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
  const reports = (await env.DB.prepare(`SELECT r.id, r.status, r.brand_id, b.name AS brand_name, a.email FROM reports r
    JOIN brands b ON b.id = r.brand_id JOIN accounts a ON a.id = r.account_id
    WHERE r.month = ? AND r.status IN ('draft', 'failed') ORDER BY r.id LIMIT ${LIST_MAX}`).bind(month).all()).results;
  if (!reports.length) return 'none';
  if (!env.OWNER_NOTIFY_EMAIL) return 'off';
  const { subject, lines } = noticeLines(month, reports, sendMode(env));
  await sendEmail(env, { to: env.OWNER_NOTIFY_EMAIL, subject, html: `<p>${lines.map(escapeHtml).join('<br>')}</p>`, text: lines.join('\n') }, deps.fetch || fetch);
  return 'sent';
}

// --- The owner's release: POST /api/admin/reports (see admin.js) ---

const REPORT_BY_ID_SQL = `SELECT r.id AS report_id, r.status AS report_status, r.month, r.sent_at,
    b.id AS brand_id, b.name, b.domain, b.active AS brand_active,
    a.id AS account_id, a.email, a.tier, a.status, a.limits_json
  FROM reports r JOIN brands b ON b.id = r.brand_id JOIN accounts a ON a.id = r.account_id
  WHERE r.id = ?`;

// { action: 'list', month? }: the reports, newest month first, without their text. One D1 call.
export async function listReports(env, month) {
  const where = month ? 'WHERE r.month = ?' : '';
  const stmt = env.DB.prepare(`SELECT r.id, r.month, r.status, r.brand_id, b.name AS brand_name, r.account_id, a.email, r.created_at, r.sent_at
    FROM reports r JOIN brands b ON b.id = r.brand_id JOIN accounts a ON a.id = r.account_id
    ${where} ORDER BY r.month DESC, r.id DESC LIMIT ${LIST_MAX}`);
  const rows = (await (month ? stmt.bind(month) : stmt).all()).results;
  return {
    status: 200,
    body: {
      ok: true,
      month: month || null,
      reports: rows.map(r => ({
        id: r.id, month: r.month, status: r.status,
        brand: { id: r.brand_id, name: r.brand_name }, account: { id: r.account_id, email: r.email },
        createdAt: iso(r.created_at), sentAt: iso(r.sent_at),
      })),
    },
  };
}

const loadReport = (env, id) => env.DB.prepare(REPORT_BY_ID_SQL).bind(id).first();

// Rebuilds a report (its row as loadReport reads it) from the stored checks and the current notes.
// Returns { context, mail } or { status, body }.
async function rebuild(env, id, context) {
  if (!context) return { status: 404, body: { ok: false, error: 'report_not_found' } };
  const built = await buildReport(env, context.brand_id, context.month, context);
  if (built.skip) return { status: 409, body: { ok: false, error: built.skip, id, reportStatus: context.report_status } };
  return { context, mail: renderMonthly(built.data) };
}

// { action: 'preview', id }: the report as it would be sent now, stored and sent nowhere. 2 D1 calls.
export async function previewReport(env, id) {
  const r = await rebuild(env, id, await loadReport(env, id));
  if (!r.mail) return r;
  const c = r.context;
  return {
    status: 200,
    body: {
      ok: true, id, month: c.month, status: c.report_status, brand: { id: c.brand_id, name: c.name }, to: c.email,
      subject: r.mail.subject, text: r.mail.text, html: r.mail.html,
    },
  };
}

// { action: 'send', id }: rebuilds the report with the current notes and emails it to the account, once. 409
// already_sent when it was sent before (nothing is sent again); 502 send_failed when the email failed (it stays a
// draft). D1 calls: 3, 4 when the email fails.
export async function sendReport(env, id, now = Date.now(), fetchFn = fetch) {
  const context = await loadReport(env, id);
  if (context && context.report_status === 'sent') {
    return { status: 409, body: { ok: false, error: 'already_sent', id, sentAt: iso(context.sent_at) } };
  }
  const r = await rebuild(env, id, context);
  if (!r.mail) return r;
  const result = await deliverReport(env, id, context.email, r.mail, now, fetchFn);
  if (result === 'already_sent') return { status: 409, body: { ok: false, error: 'already_sent', id } };
  if (result === 'send_failed') return { status: 502, body: { ok: false, error: 'send_failed', id } };
  return {
    status: 200,
    body: { ok: true, id, month: context.month, brand: { id: context.brand_id, name: context.name }, to: context.email, subject: r.mail.subject, sentAt: iso(now) },
  };
}
