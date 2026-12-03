// The monthly summary: one report per brand and month, built once from the month's stored checks (when its draft
// is made) and rendered with the team's notes as they are when it is previewed or sent. Nothing here calls a
// model. This module imports nothing from pipeline.js or retention.js (pipeline.js imports it).
import { canRun, enginesFor, RUN_STATUSES, checkDaysFor, weekdaysAnd } from './plans.js';
import { engineById } from './engines/index.js';
import { ENGINE as GOOGLE_ENGINE } from './engines/google.js';
import { escapeHtml } from './report.js';
import { OK_RUNS, POSITIVE_RUNS, CITED_RUNS, POSITION_SUM, POSITION_N, avgPosition, CITED_RULE_FROM } from './runs.js';
import { sendEmail } from './resend.js';
import {
  C, FONT, DEFAULT_SITE_URL, siteUrl, dashboardUrl, emailHtml, textFooter, h1, h2, eyebrow, p, list, button, fallbackLink, panel, divider,
} from './email-layout.js';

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
// 37,200 + 2 x 297,600, roughly 630,000. A preview or a send reads none of these again. Since Phase 12B each check
// stores the names of every answer (RUNS_PER_CHECK, 3), and since Phase 12C the names query counts them all, so the
// mentions part is up to about three times the figures above (worst case about 4.5 million rows; about 1.8 million
// at 8 names an answer).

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
// (GROUP BY over checks, with the own-site citations), the brand's prompts, the most frequent other names, and the
// team's notes. Web search only (Phase 12A-2): every count is of web search answers (the rollups' search_* counters,
// checks with mode = 'search'); plain rows from before the switch are never read, so a month with none is no_checks.
export async function queryReport(env, context, month) {
  const db = env.DB;
  const engines = enginesFor(env, context);
  const inE = marks(engines);
  const { from, to } = monthRange(month);
  const b = context.brand_id;
  // Phase 12A-3: the plan's check days (Starter), or null. The sentence naming them is kept only when every web search
  // check stored this month (answered, failed or skipped) fell on one of them, so a month that ran on other days too
  // (before the schedule, or before a change to Starter) never reads "Checked on Mondays, …" under a daily period.
  const checkDays = checkDaysFor(env, context.tier);
  const offDays = checkDays
    ? db.prepare(`SELECT COUNT(DISTINCT day) AS n FROM daily_rollups
        WHERE brand_id = ? AND engine IN (${inE}) AND day >= ? AND day <= ?
          AND search_category_checks + search_brand_checks + search_failed + search_skipped > 0
          AND CAST(strftime('%w', day) AS INTEGER) NOT IN (${marks(checkDays)})`).bind(b, ...engines, from, to, ...checkDays)
    : db.prepare('SELECT 0 AS n');
  const [rollups, days, cells, prompts, names, notes, off] = await db.batch([
    // Phase 12C: with the answer counters (migrations/0012_runs.sql; a day before 12B was backfilled one per check).
    db.prepare(`SELECT engine, SUM(search_category_checks) AS category_checks, SUM(search_named) AS named,
        SUM(search_brand_checks) AS brand_checks, SUM(search_recognised) AS recognised, SUM(cited) AS cited,
        SUM(search_failed) AS failed, SUM(search_skipped) AS skipped,
        SUM(category_runs) AS category_runs, SUM(named_runs) AS named_runs, SUM(brand_runs) AS brand_runs, SUM(recognised_runs) AS recognised_runs,
        SUM(cited_runs) AS cited_runs, SUM(position_sum) AS position_sum, SUM(position_n) AS position_n, SUM(not_shown) AS not_shown FROM daily_rollups
      WHERE brand_id = ? AND engine IN (${inE}) AND day >= ? AND day <= ? GROUP BY engine`).bind(b, ...engines, from, to),
    // The days with a web search answer.
    db.prepare(`SELECT MIN(day) AS first, MAX(day) AS last, COUNT(DISTINCT day) AS days FROM daily_rollups
      WHERE brand_id = ? AND engine IN (${inE}) AND day >= ? AND day <= ? AND search_category_checks + search_brand_checks > 0`).bind(b, ...engines, from, to),
    db.prepare(`SELECT prompt_id, engine, SUM(status = 'ok') AS checked, SUM(status = 'ok' AND COALESCE(named, recognised, 0) = 1) AS positive,
        SUM(${CITED_RUNS} > 0) AS cited,
        SUM(${OK_RUNS}) AS answers, SUM(${POSITIVE_RUNS}) AS positive_answers, SUM(${CITED_RUNS}) AS cited_answers,
        SUM(${POSITION_SUM}) AS position_sum, SUM(${POSITION_N}) AS position_n,
        SUM(status = 'skipped' AND error = 'not_shown') AS not_shown, SUM(status = 'skipped' AND error = 'quota') AS quota
      FROM checks WHERE brand_id = ? AND account_id = ? AND run_date >= ? AND run_date <= ? AND engine IN (${inE}) AND mode = 'search'
      GROUP BY prompt_id, engine`).bind(b, context.account_id, from, to, ...engines),
    db.prepare('SELECT id, kind, text FROM prompts WHERE brand_id = ? ORDER BY id').bind(b),
    // The most frequent other names in web search answers, the top TOP_NAMES, ranked in SQL. Every answer's names
    // (Phase 12C): n is the number of answers that gave the name.
    db.prepare(`SELECT m.name AS name, COUNT(*) AS n, MAX(m.tracked) AS tracked
        FROM mentions m JOIN checks c ON c.id = m.check_id
        WHERE m.brand_id = ? AND m.run_date >= ? AND m.run_date <= ? AND c.engine IN (${inE}) AND c.mode = 'search'
        GROUP BY m.name ORDER BY n DESC, m.name LIMIT ${TOP_NAMES}`).bind(b, from, to, ...engines),
    db.prepare(NOTES_SQL).bind(b, month),
    offDays,
  ]);
  return {
    context, engines, month,
    // The account's check days when its plan is not checked every day (Phase 12A-3: Starter) and every check of the
    // month fell on one of them, else null.
    checkDays: checkDays && !((off.results[0] && off.results[0].n) > 0) ? checkDays : null,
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

// Phase 12C (wording item 12C-13): one cell of a snapshot with answers (hasRuns): "Named in 41 of 90 answers
// (average position 2)", "Not named (0 of 30 answers)", "Recognised in 2 of 3 answers". The position is for
// questions about the field only, and only when some answer named the brand. Google AI Overviews (Phase 12D, wording
// items 12D-04 and 12D-05): a cell with no answer but checks without an overview, or checks not made at the monthly
// Google limit, says so (`google`: { notShown, quota }), never "Not named".
export function runCellResult(kind, answers, positive, positionAvg = null, google = null) {
  if (!answers && google && google.notShown) return 'No AI Overview shown';
  if (!answers && google && google.quota) return 'Not checked (monthly Google limit)';
  if (!answers) return 'No answer this month';
  const of = plural(answers, 'answer', 'answers');
  if (!positive) return kind === 'brand' ? `Not recognised (0 of ${of})` : `Not named (0 of ${of})`;
  if (kind === 'brand') return `Recognised in ${positive} of ${of}`;
  return `Named in ${positive} of ${of}${typeof positionAvg === 'number' ? ` (average position ${positionAvg})` : ''}`;
}

// The snapshot from its query results. Pure. Returns null when the month has no answered check.
// input: { context, engines: [id], month, rollups, days, cells, prompts, names } (as queryReport returns).
// It is what data_json stores: { month, monthLabel, brand, period, engines, totals, rows, otherNames, searchOnly }.
// Web search only (Phase 12A-2): every count is of web search answers; each total has cited beside its counts, each
// cell has cited, otherNames is one list, and searchOnly is true. Snapshots stored before keep their own shape and
// render as they did: Phase 7b's two kinds (hasModes), or the earliest flat one. Phase 12A-3: a plan that is not
// checked every day (Starter) also stores its checkDays (UTC weekdays, 0 Sunday) as they were when the snapshot was
// built; a plan checked every day stores none, so its snapshot is as before.
// Phase 12C: hasRuns is true, each total adds the answer counts (categoryAnswers, namedAnswers, brandAnswers,
// recognisedAnswers, citedAnswers, positionSum, positionN) and each cell adds answers, positiveAnswers, citedAnswers
// and positionAvg, its result worded in answers (runCellResult). Input without answer counts (a check from before
// 12B is one answer) reads its check counts as answers.
// Phase 12D: Google AI Overviews' total and cells (engine 'aioverview' only) add notShown (Google showed no AI
// Overview) and quota (not checked at the monthly Google limit), which are part of skipped and counted apart.
export function assembleReport(input) {
  const { context, month } = input;
  const days = input.days;
  if (!days || !days.days) return null;
  const engines = input.engines.map(id => engineById(id)).filter(Boolean).map(e => ({ id: e.id, label: e.label }));
  const totals = engines.map(e => {
    const r = input.rollups.find(x => x.engine === e.id) || {};
    const or = (v, fallback) => (v == null ? fallback || 0 : v);
    return {
      engine: e.id, label: e.label,
      categoryChecks: r.category_checks || 0, named: r.named || 0, brandChecks: r.brand_checks || 0,
      recognised: r.recognised || 0, cited: r.cited || 0, failed: r.failed || 0, skipped: r.skipped || 0,
      categoryAnswers: or(r.category_runs, r.category_checks), namedAnswers: or(r.named_runs, r.named),
      brandAnswers: or(r.brand_runs, r.brand_checks), recognisedAnswers: or(r.recognised_runs, r.recognised),
      citedAnswers: or(r.cited_runs, r.cited), positionSum: r.position_sum || 0, positionN: r.position_n || 0,
      ...(e.id === GOOGLE_ENGINE ? {
        notShown: r.not_shown || 0,
        quota: input.cells.filter(c => c.engine === e.id).reduce((n, c) => n + (c.quota || 0), 0),
      } : {}),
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
      const answers = c && c.answers != null ? c.answers : checked;
      const positiveAnswers = c && c.positive_answers != null ? c.positive_answers : positive;
      const positionAvg = p.kind === 'brand' || !c ? null : avgPosition(c.position_sum, c.position_n);
      const google = e.id === GOOGLE_ENGINE ? { notShown: c ? c.not_shown || 0 : 0, quota: c ? c.quota || 0 : 0 } : null;
      return {
        engine: e.id, checked, positive, cited: c ? c.cited || 0 : 0,
        answers, positiveAnswers, citedAnswers: c && c.cited_answers != null ? c.cited_answers : (c ? c.cited || 0 : 0), positionAvg,
        ...(google || {}),
        result: runCellResult(p.kind, answers, positiveAnswers, positionAvg, google),
      };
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
    searchOnly: true,
    hasRuns: true,
    ...(validCheckDays(input.checkDays) ? { checkDays: [...input.checkDays] } : {}),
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
// The customer's email, in the shared layout (worker/lib/email-layout.js): every value through escapeHtml, a
// plain-text part that reads on its own. DRAFT wording for the owner to approve (O17). Counts only, no rates.
// It reads only the snapshot's counts (checked, positive) and labels, so a snapshot stored before this layout
// renders the same way. A web-search-only snapshot (searchOnly, Phase 12A-2) shows one kind of result, with its
// own-site citations and the one-sentence disclaimer (MONTHLY_DISCLAIMER_SEARCH). Snapshots stored before render
// as they did: one with Phase 7b's fields (hasModes) shows its two kinds of result, labelled "With live web search"
// and "From built-in knowledge"; one without them (a draft built before web search days), or a month with no
// answered search check, renders exactly as before, with the disclaimer of that time (showsModes).

// Web search only (Phase 12A-2, wording item 12A2-02): one sentence on how each assistant is asked. Phase 12F
// (wording item 12F-08, owner O-Q7): the closing sentence is the two-line honesty copy.
export const MONTHLY_DISCLAIMER_SEARCH = 'How these results are made: each assistant is asked through its API with live web search, so its answers may differ from what its own app shows a person. “Named” and “recognised” are simple text checks on each answer. For 90 days your dashboard shows every answer as the AI gave it, with its sources; links are shown as text and an answer is cut to 4,000 characters. No one can guarantee an AI assistant will mention or cite you.';
// The disclaimer of the reports built with Phase 7b's two kinds of result, kept for their unsent drafts. Their
// schedule differed by plan and phase and is not in the snapshot, so it names no days (wording item 12A2-21; sent
// reports are frozen text and unchanged).
export const MONTHLY_DISCLAIMER = 'How these results are made: each assistant is asked through its API. Some checks asked it with live web search, so those answers reflect what it finds online; the others were answered from its built-in knowledge. Either way, its answers may differ from what its own app shows a person. “Named” and “recognised” are simple text checks on each answer. These are observations of what the assistants answered this month, not a guarantee of what they will answer.';
// The disclaimer of the reports built before web search days, kept for their stored drafts.
export const MONTHLY_DISCLAIMER_PLAIN = 'How these results are made: each AI assistant is asked through its API, without live web search, so its answers may differ from what the assistant’s own app shows. “Named” and “recognised” are simple text checks on each answer. These are observations of what the assistants answered this month, not a guarantee of what they will answer.';
export const SEARCH_LABEL = 'With live web search';
export const PLAIN_LABEL = 'From built-in knowledge';
export const CITED_TITLE = 'Where your site was cited';
export const CHATGPT_NOTE = 'ChatGPT results come from OpenAI’s API, which can answer differently from the ChatGPT app.';
// Added when the report has Google AI Overviews, which no API of Google's gives.
export const GOOGLE_NOTE = 'Google AI Overviews has no API of its own. We run each question as a Google search through a search-data provider, once per check, and read the AI Overview when Google shows one.';
// Added when the month started before the cited rule changed (runs.js CITED_RULE_FROM).
export const CITED_RULE_NOTE = `From ${dayLabel(CITED_RULE_FROM)}, “Your site cited as a source” counts only sources the answer cited. Before that it counted every source returned with the answer.`;
export const NAMES_NOTE = 'The names the assistants gave in their answers to questions about your field, with how many answers gave each. The assistants chose these names; Legible does not.';
// With the two kinds shown, the note says the lists are kept apart.
export const NAMES_NOTE_MODES = 'The names the assistants gave in their answers to questions about your field, with how many answers gave each, for each kind of answer apart. The assistants chose these names; Legible does not.';
export const RECOMMENDATIONS_NOTE = 'These are the Legible team’s suggestions. They are not a prediction of what changing them would do.';
export { DEFAULT_SITE_URL };
// The sign-in page: SITE_URL (one per environment in wrangler.jsonc) plus /login. The queue consumer has no
// request to take an origin from, so it is a var. The report links the dashboard (SITE_URL + /dashboard), which
// sends a signed-out reader to this page.
export const loginUrl = env => `${siteUrl(env)}/login`;
export const MONTHLY_TITLE = 'Your monthly AI visibility summary';
export const MONTHLY_FOOT = 'You receive this summary once a month as part of your Legible plan.';
export const DASHBOARD_LINE = 'Your dashboard shows these results day by day.';
export const monthlySubject = data => `Your Legible monthly summary: ${data.monthLabel}, ${data.brand.name}`;
// At most this many dots in a row; above it the row is drawn to scale and says so.
export const DOT_CAP = 20;

// Whether a snapshot is web search only (built from Phase 12A-2): one kind of result, every count a search answer.
export const isSearchOnly = data => data.searchOnly === true;
// Whether a snapshot counts answers (built from Phase 12C): several answers per question per check, each counted,
// with the average position when named. Older snapshots keep counting checks and days.
export const hasRuns = data => isSearchOnly(data) && data.hasRuns === true;
// "Average position 2.1 when named" (wording item 12C-02), or '' when no answer named the brand.
export const positionLine = (sum, n) => {
  const avg = avgPosition(sum, n);
  return avg === null ? '' : `Average position ${avg} when named`;
};
// Whether a snapshot has Phase 7b's web search fields (built after web search days began, before Phase 12A-2).
export const hasModes = data => Array.isArray(data.totals) && data.totals.some(t => t && typeof t.searchCategoryChecks === 'number');
// Whether the report shows the two kinds of result: the snapshot has the fields and the month has at least one
// answered live web search check. A month with none (SEARCH_DAYS empty, or before web search days began) renders as
// before, with the disclaimer that says so, since the two-mode copy would not be true of it.
export const showsModes = data => hasModes(data)
  && data.totals.some(t => (Number(t.searchCategoryChecks) || 0) + (Number(t.searchBrandChecks) || 0) > 0);

// A totals row split by mode: the search share as counted, the built-in knowledge share the rest.
export function modeTotals(t) {
  const n = v => Number(v) || 0;
  const search = { categoryChecks: n(t.searchCategoryChecks), named: n(t.searchNamed), brandChecks: n(t.searchBrandChecks), recognised: n(t.searchRecognised),
    failed: Math.min(n(t.searchFailed), n(t.failed)), skipped: Math.min(n(t.searchSkipped), n(t.skipped)) };
  return {
    search,
    plain: {
      categoryChecks: Math.max(0, n(t.categoryChecks) - search.categoryChecks), named: Math.max(0, n(t.named) - search.named),
      brandChecks: Math.max(0, n(t.brandChecks) - search.brandChecks), recognised: Math.max(0, n(t.recognised) - search.recognised),
      failed: n(t.failed) - search.failed, skipped: n(t.skipped) - search.skipped,
    },
    cited: n(t.cited),
    searchAnswers: search.categoryChecks + search.brandChecks,
  };
}

// A cell's two shares: { search: { checked, positive, cited }, plain: { checked, positive } }.
export function cellModes(c) {
  const s = c.search || { checked: 0, positive: 0, cited: 0 };
  return {
    search: { checked: s.checked || 0, positive: s.positive || 0, cited: s.cited || 0 },
    plain: { checked: Math.max(0, (c.checked || 0) - (s.checked || 0)), positive: Math.max(0, (c.positive || 0) - (s.positive || 0)) },
  };
}

export const citedLine = m => (m.searchAnswers
  ? `Your site cited as a source in ${m.cited} of ${plural(m.searchAnswers, 'search answer', 'search answers')}`
  : 'Your site cited as a source: no search answers this month');

// The prompts and engines whose search answers cited the customer's own site this month, with counts, in table
// order: [{ prompt, cells: [{ engine, label, cited, checked }] }]. Empty when there are none (or no web search data).
export function citedRows(data) {
  if (isSearchOnly(data)) {
    // Phase 12C: over answers.
    const runs = hasRuns(data);
    return data.rows.map(row => ({
      prompt: row.prompt,
      cells: row.cells.map((c, k) => ({ engine: c.engine, label: data.engines[k].label, cited: (runs ? c.citedAnswers : c.cited) || 0, checked: (runs ? c.answers : c.checked) || 0 })).filter(c => c.cited > 0),
    })).filter(r => r.cells.length);
  }
  if (!showsModes(data)) return [];
  return data.rows.map(row => ({
    prompt: row.prompt,
    cells: row.cells.map((c, k) => ({ engine: c.engine, label: data.engines[k].label, ...cellModes(c).search }))
      .filter(c => c.cited > 0).map(c => ({ engine: c.engine, label: c.label, cited: c.cited, checked: c.checked })),
  })).filter(r => r.cells.length);
}

// The visibility summary: templated sentences from the counts (the text part's "At a glance").
export function summaryLines(data) {
  const p = data.period;
  const lines = [`This summary covers ${data.brand.name} for ${data.monthLabel}: ${periodLine(data).replace(/^C/, 'c')}`];
  if (showsModes(data)) {
    const of = (n, m, verb, obj, what) => (m ? `${verb} ${obj} in ${n} of ${plural(m, 'check', 'checks')} of ${what}` : `no checks of ${what}`);
    for (const t of data.totals) {
      const m = modeTotals(t);
      const both = x => `${of(x.named, x.categoryChecks, 'named', data.brand.name, 'questions about your field')}; ${of(x.recognised, x.brandChecks, 'recognised', 'it', 'questions about the brand itself')}`;
      const missed = notCountedModes(t).map(x => ` ${x}`).join('');
      lines.push(`${t.label}, ${SEARCH_LABEL.toLowerCase()}: ${both(m.search)}. ${PLAIN_LABEL}: ${both(m.plain)}. ${citedLine(m)}.${missed}`);
    }
    return lines;
  }
  if (hasRuns(data)) {
    // Phase 12C (wording item 12C-14): answers, with the average position when named.
    for (const t of data.totals) {
      const pos = positionLine(t.positionSum, t.positionN);
      const field = t.categoryAnswers
        ? `named ${data.brand.name} in ${t.namedAnswers} of ${plural(t.categoryAnswers, 'answer', 'answers')} to questions about your field${pos ? ` (${pos.replace(/^A/, 'a')})` : ''}`
        : 'had no answers to questions about your field';
      const brand = t.brandAnswers
        ? `recognised it in ${t.recognisedAnswers} of ${plural(t.brandAnswers, 'answer', 'answers')} to questions about the brand itself`
        : 'had no answers to questions about the brand itself';
      const google = googleLines(t).map(x => ` ${x}.`).join('');
      lines.push(`${t.label} ${field}, and ${brand}. ${citedLine({ searchAnswers: t.categoryAnswers + t.brandAnswers, cited: t.citedAnswers || 0 })}.${notCounted(t)}${google}`);
    }
    return lines;
  }
  for (const t of data.totals) {
    const field = t.categoryChecks
      ? `named ${data.brand.name} in ${t.named} of ${plural(t.categoryChecks, 'check', 'checks')} of questions about your field`
      : 'had no checks of questions about your field';
    const brand = t.brandChecks
      ? `recognised it in ${t.recognised} of ${plural(t.brandChecks, 'check', 'checks')} of questions about the brand itself`
      : 'had no checks of questions about the brand itself';
    // A web-search-only snapshot adds how many of the assistant's answers cited the brand's own site.
    const cited = isSearchOnly(data) ? ` ${citedLine({ searchAnswers: t.categoryChecks + t.brandChecks, cited: t.cited || 0 })}.` : '';
    lines.push(`${t.label} ${field}, and ${brand}.${cited}${notCounted(t)}`);
  }
  return lines;
}

// Google AI Overviews' skips (Phase 12D: notShown and quota) are counted apart (googleLines), so not here.
function notCounted(t) {
  const missed = [];
  const skipped = Math.max(0, (t.skipped || 0) - (t.notShown || 0) - (t.quota || 0));
  if (t.failed) missed.push(plural(t.failed, 'failed check', 'failed checks'));
  if (skipped) missed.push(plural(skipped, 'skipped check', 'skipped checks'));
  return missed.length ? ` Not counted: ${missed.join(' and ')}.` : '';
}

// Google AI Overviews (Phase 12D, wording items 12D-01 to 12D-03): a total that carries notShown (the Google engine's)
// gets "Google showed an AI Overview for 12 of 15 checks" (left out when Google was searched for none), "No AI
// Overview shown: 3" and "Not checked (monthly Google limit): 0". [] for every other total.
export function googleLines(t) {
  if (!t || typeof t.notShown !== 'number') return [];
  const shown = (t.categoryChecks || 0) + (t.brandChecks || 0);
  const searched = shown + t.notShown;
  const lines = [];
  if (searched) lines.push(`Google showed an AI Overview for ${shown} of ${plural(searched, 'check', 'checks')}`);
  lines.push(`No AI Overview shown: ${t.notShown}`, `Not checked (monthly Google limit): ${t.quota || 0}`);
  return lines;
}

// With the two kinds shown: the checks of each kind that were not counted, each kind in its own sentence (with its
// full stop), never added together. [] when none.
export function notCountedModes(t) {
  const m = modeTotals(t);
  return [[SEARCH_LABEL, m.search], [PLAIN_LABEL, m.plain]].map(([label, x]) => {
    const missed = notCounted(x).trim();
    return missed ? missed.replace(/^Not counted: /, `Not counted, ${label.toLowerCase()}: `) : '';
  }).filter(Boolean);
}

// Check days (Phase 12A-3): a snapshot's checkDays, a non-empty list of distinct UTC weekdays (0 Sunday to 6
// Saturday) that is not every day.
export const validCheckDays = days => Array.isArray(days) && days.length > 0 && days.length < 7
  && days.every(d => Number.isInteger(d) && d >= 0 && d <= 6) && new Set(days).size === days.length;
// The monthly sentence for a plan checked on some days only (wording item 12A3-04): "Checked on Mondays, Wednesdays
// and Fridays." The days are the snapshot's, so a report reads as its plan did that month.
export const checkDaysSentence = days => `Checked on ${weekdaysAnd(days)}.`;

// The period line: the days covered and, with the two kinds shown, how many of them had each kind of answer. A
// snapshot with checkDays (Phase 12A-3, Starter) adds the one sentence naming them.
export function periodLine(data) {
  const p = data.period;
  const base = `Checks ran on ${plural(p.days, 'day', 'days')}, from ${dayLabel(p.first)} to ${dayLabel(p.last)} (UTC)`;
  if (validCheckDays(data.checkDays)) return `${base}. ${checkDaysSentence(data.checkDays)}`;
  if (!showsModes(data) || typeof p.searchDays !== 'number') return `${base}.`;
  return `${base}: ${plural(p.searchDays, 'day', 'days')} ${SEARCH_LABEL.toLowerCase()} and ${plural(p.plainDays || 0, 'day', 'days')} ${PLAIN_LABEL.toLowerCase()}.`;
}

// The other names to show: { kinds: [{ heading, items }] } with the two kinds shown, else { flat: [...] }, one list
// under the neutral heading, as before: a draft stored with the old flat list, or a month with no live web search
// answer (all its names are built-in knowledge ones).
export function namesToShow(data) {
  const names = data.otherNames;
  if (Array.isArray(names)) return { flat: names };
  const of = mode => (names && Array.isArray(names[mode]) ? names[mode] : []);
  if (!showsModes(data)) return { flat: of('plain') };
  return { kinds: [{ heading: SEARCH_LABEL, items: of('search') }, { heading: PLAIN_LABEL, items: of('plain') }] };
}

// The filled and empty dots for "n of m": one dot per check up to DOT_CAP; above it, DOT_CAP dots to scale,
// never showing none when n > 0 or all when n < m.
export function dotCounts(n, m) {
  if (!(m > 0)) return { filled: 0, empty: 0, scaled: false };
  if (m <= DOT_CAP) return { filled: n, empty: m - n, scaled: false };
  let filled = Math.round((n / m) * DOT_CAP);
  if (n > 0 && filled === 0) filled = 1;
  if (n < m && filled === DOT_CAP) filled = DOT_CAP - 1;
  return { filled, empty: DOT_CAP - filled, scaled: true };
}

// One cell of the results table as a mark, a word and the day counts. The words are cellResult's.
export function cellMark(kind, checked, positive) {
  const brand = kind === 'brand';
  if (!checked) return { mark: '–', word: 'No answer this month', days: '', level: 'none' };
  const days = `${positive} of ${plural(checked, 'day', 'days')}`;
  if (positive === checked) return { mark: '✓', word: brand ? 'Recognised' : 'Named', days, level: 'all' };
  if (positive) return { mark: '◐', word: brand ? 'Recognised on some days' : 'Named on some days', days, level: 'some' };
  return { mark: '✗', word: brand ? 'Not recognised' : 'Not named', days, level: 'no' };
}
const cellText = (kind, c) => {
  const m = cellMark(kind, c.checked, c.positive);
  const cited = c.cited ? `, your site cited on ${plural(c.cited, 'day', 'days')}` : '';
  return `${m.mark} ${m.word}${m.days ? ` (${m.days})` : ''}${cited}${c.review ? `; Legible team review: ${c.review}` : ''}`;
};
export const LEGEND = '✓ on every day it was checked · ◐ on some days · ✗ on none of them · – no answer this month. Day counts are in brackets.';
// Phase 12C (wording item 12C-15): a snapshot with answers.
export const LEGEND_RUNS = '✓ in every answer · ◐ in some answers · ✗ in none of them · – no answer this month. Every answer the assistants gave this month is counted.';
// One cell of a snapshot with answers as a mark, a word and its line beneath: "41 of 90 answers · average position 2".
export function runCellMark(kind, c) {
  const brand = kind === 'brand';
  const n = c.answers || 0;
  const p = c.positiveAnswers || 0;
  if (!n && c.notShown) return { mark: '–', word: 'No AI Overview shown', days: '', level: 'none' };
  if (!n && c.quota) return { mark: '–', word: 'Not checked (monthly Google limit)', days: '', level: 'none' };
  if (!n) return { mark: '–', word: 'No answer this month', days: '', level: 'none' };
  const pos = !brand && typeof c.positionAvg === 'number' && p ? ` · average position ${c.positionAvg}` : '';
  const days = `${p} of ${plural(n, 'answer', 'answers')}${pos}`;
  if (p === n) return { mark: '✓', word: brand ? 'Recognised' : 'Named', days, level: 'all' };
  if (p) return { mark: '◐', word: brand ? 'Recognised in some answers' : 'Named in some answers', days, level: 'some' };
  return { mark: '✗', word: brand ? 'Not recognised' : 'Not named', days, level: 'no' };
}
const runCellText = (kind, c) => {
  const m = runCellMark(kind, c);
  const cited = c.citedAnswers ? `, your site cited in ${plural(c.citedAnswers, 'answer', 'answers')}` : '';
  return `${m.mark} ${c.result}${cited}${c.review ? `; Legible team review: ${c.review}` : ''}`;
};
export const LEGEND_MODES = `✓ on every day it was checked · ◐ on some days · ✗ on none of them · – no answer this month. The large mark is the result ${SEARCH_LABEL.toLowerCase()}; the line beneath it is the result ${PLAIN_LABEL.toLowerCase()}.`;

// A cell with web search data, as text: the search result first, then built-in knowledge.
function modeCellText(kind, c) {
  const { search, plain } = cellModes(c);
  const sm = cellMark(kind, search.checked, search.positive);
  const pm = cellMark(kind, plain.checked, plain.positive);
  const part = (m, none) => (m.level === 'none' ? `– ${none}` : `${m.mark} ${m.word} (${m.days})`);
  const cited = search.cited ? `, your site cited on ${plural(search.cited, 'day', 'days')}` : '';
  return `${SEARCH_LABEL.toLowerCase()} ${part(sm, 'No web search answer')}${cited}; ${PLAIN_LABEL.toLowerCase()} ${part(pm, 'No built-in answer')}${c.review ? `; Legible team review: ${c.review}` : ''}`;
}

// A cell with web search data, as HTML: the search result as the main mark and word, its day count and own-site
// citations, then the built-in knowledge result beneath in smaller text. Shaded when search named or recognised
// the brand on every day it was checked.
function modeCell(kind, c, last, label) {
  const S = 'font-family:' + FONT;
  const cellStyle = `padding:12px 10px;border-top:1px solid ${C.line};${S};font-size:14px;line-height:20px;vertical-align:top;text-align:left`;
  const { search, plain } = cellModes(c);
  const sm = cellMark(kind, search.checked, search.positive);
  const pm = cellMark(kind, plain.checked, plain.positive);
  const pos = sm.level === 'all';
  const quiet = l => l === 'no' || l === 'none';
  const word = search.checked ? sm.word : 'No web search answer';
  const small = (inner, extra = '') => `<br><span class="em-muted" style="font-size:13px;line-height:18px;color:${C.muted}${extra}">${inner}</span>`;
  return `<td class="rt-c em-line${pos ? ' em-pos' : ''}${last ? ' rt-last' : ''}"${pos ? ` bgcolor="${C.positive}"` : ''} style="${cellStyle}${pos ? `;background-color:${C.positive}` : ''}">`
    + `<span class="rt-lbl em-muted" style="display:none;mso-hide:all;max-height:0;overflow:hidden;font-weight:600;color:${C.muted}">${escapeHtml(label)}: </span>`
    + `<span class="em-${quiet(sm.level) ? 'muted' : 'mark'}" style="font-weight:700;color:${quiet(sm.level) ? C.muted : C.blue700}">${escapeHtml(sm.mark)}</span> `
    + `<span class="em-text" style="font-weight:600;color:${C.charcoal}">${escapeHtml(word)}</span>`
    + (search.checked ? small(escapeHtml(sm.days)) : '')
    + (search.cited ? small(escapeHtml(`Your site cited on ${plural(search.cited, 'day', 'days')}`)) : '')
    + `<br><span class="em-muted em-line" style="display:inline-block;margin-top:6px;padding-top:4px;border-top:1px dotted ${C.line};font-size:12px;line-height:17px;color:${C.muted}">${escapeHtml(`Built-in: ${pm.mark} ${plain.checked ? pm.days : 'no answer'}`)}</span>`
    + (c.review ? small(`Team review: ${escapeHtml(c.review)}`) : '')
    + '</td>';
}
const KIND_LABEL = { brand: 'About your brand', category: 'About your field' };

export function renderMonthly(data, dashboard = dashboardUrl()) {
  const b = data.brand.name;
  const S = 'font-family:' + FONT;
  const heading = `${b}${data.brand.domain ? ` (${data.brand.domain})` : ''}, ${data.monthLabel}`;
  const period = periodLine(data);
  const hasChatGpt = data.engines.some(e => e.id === 'openai');
  const html = [];
  const text = [MONTHLY_TITLE, heading, ''];

  // Header.
  html.push(eyebrow(`Monthly summary · ${data.monthLabel}`), h1(MONTHLY_TITLE),
    p(heading, { strong: true, margin: '0 0 4px' }), p(period, { muted: true, small: true, margin: '0 0 8px' }));

  // At a glance: one card per assistant, in plan order.
  html.push(h2('At a glance'));
  text.push('AT A GLANCE', ...summaryLines(data));
  let scaled = false;
  const dots = (n, m) => {
    const d = dotCounts(n, m);
    scaled = scaled || d.scaled;
    if (!d.filled && !d.empty) return '';
    return `<p aria-hidden="true" style="margin:6px 0 0;${S};font-size:13px;line-height:14px;letter-spacing:2px;mso-line-height-rule:exactly"><span class="em-mark" style="color:${C.blue}">${'●'.repeat(d.filled)}</span><span style="color:${C.emptyDot}">${'○'.repeat(d.empty)}</span></p>`;
  };
  const half = (label, count, n, m, side) => `<td class="em-col${side ? ' em-col-gap' : ''}" valign="top" width="50%" style="width:50%;${side ? 'padding-left:10px' : 'padding-right:10px'}">
<p class="em-muted" style="margin:0 0 4px;${S};font-size:13px;line-height:18px;color:${C.muted}">${escapeHtml(label)}</p>
<p class="em-text" style="margin:0;${S};font-size:16px;line-height:22px;font-weight:700;color:${C.charcoal}">${escapeHtml(count)}</p>${dots(n, m)}</td>`;
  const modes = showsModes(data);
  const small = (inner, margin = '4px 0 0') => `<p class="em-muted" style="margin:${margin};${S};font-size:13px;line-height:18px;color:${C.muted}">${escapeHtml(inner)}</p>`;
  // With web search data: in each half, the live web search result in bold with its dots, then the built-in
  // knowledge result beneath it in smaller text; under both, how many search answers cited the customer's site.
  const modeHalf = (label, verb, s, pl, side) => `<td class="em-col${side ? ' em-col-gap' : ''}" valign="top" width="50%" style="width:50%;${side ? 'padding-left:10px' : 'padding-right:10px'}">
<p class="em-muted" style="margin:0 0 6px;${S};font-size:13px;line-height:18px;color:${C.muted}">${escapeHtml(label)}</p>
<p class="em-text" style="margin:0 0 2px;${S};font-size:13px;line-height:18px;font-weight:600;color:${C.charcoal}">${escapeHtml(SEARCH_LABEL)}</p><p class="em-text" style="margin:0;${S};font-size:16px;line-height:22px;font-weight:700;color:${C.charcoal}">${escapeHtml(s.m ? `${verb} in ${s.n} of ${plural(s.m, 'check', 'checks')}` : 'No checks this month')}</p>${dots(s.n, s.m)}
${small(`${PLAIN_LABEL}: ${pl.m ? `${verb.toLowerCase()} in ${pl.n} of ${plural(pl.m, 'check', 'checks')}` : 'no checks this month'}`, '8px 0 0')}</td>`;
  for (const t of data.totals) {
    if (modes) {
      const m = modeTotals(t);
      const missed = notCountedModes(t);
      html.push(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="em-tint em-line" bgcolor="${C.tint}" style="background-color:${C.tint};border:1px solid ${C.line};border-radius:10px;margin:0 0 12px"><tr><td style="padding:16px 18px">
<p class="em-text" style="margin:0 0 12px;${S};font-size:17px;line-height:22px;font-weight:700;color:${C.charcoal}">${escapeHtml(t.label)}</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
${modeHalf('Questions about your field', 'Named', { n: m.search.named, m: m.search.categoryChecks }, { n: m.plain.named, m: m.plain.categoryChecks }, false)}
${modeHalf(`Questions about ${b}`, 'Recognised', { n: m.search.recognised, m: m.search.brandChecks }, { n: m.plain.recognised, m: m.plain.brandChecks }, true)}
</tr></table>
<p class="em-text em-line" style="margin:12px 0 0;padding-top:10px;border-top:1px solid ${C.line};${S};font-size:14px;line-height:20px;font-weight:600;color:${C.charcoal}">${escapeHtml(citedLine(m))}</p>${missed.map((x, i) => small(x, i ? '2px 0 0' : '8px 0 0')).join('')}
</td></tr></table>`);
      continue;
    }
    // Phase 12C: a snapshot with answers counts answers (dots per answer) and gives the average position when named.
    const runs = hasRuns(data);
    const f = runs ? { n: t.namedAnswers, m: t.categoryAnswers, r: t.recognisedAnswers, rm: t.brandAnswers, unit: ['answer', 'answers'], none: 'No answers this month', cited: t.citedAnswers }
      : { n: t.named, m: t.categoryChecks, r: t.recognised, rm: t.brandChecks, unit: ['check', 'checks'], none: 'No checks this month', cited: t.cited };
    const named = f.m ? `Named in ${f.n} of ${plural(f.m, ...f.unit)}` : f.none;
    const recognised = f.rm ? `Recognised in ${f.r} of ${plural(f.rm, ...f.unit)}` : f.none;
    const missed = notCounted(t).trim();
    const pos = runs ? positionLine(t.positionSum, t.positionN) : '';
    // A web-search-only snapshot: how many of the assistant's answers cited the brand's own site, under the halves.
    const citedHtml = isSearchOnly(data)
      ? `<p class="em-text em-line" style="margin:12px 0 0;padding-top:10px;border-top:1px solid ${C.line};${S};font-size:14px;line-height:20px;font-weight:600;color:${C.charcoal}">${escapeHtml(citedLine({ searchAnswers: f.m + f.rm, cited: f.cited || 0 }))}</p>`
      : '';
    html.push(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="em-tint em-line" bgcolor="${C.tint}" style="background-color:${C.tint};border:1px solid ${C.line};border-radius:10px;margin:0 0 12px"><tr><td style="padding:16px 18px">
<p class="em-text" style="margin:0 0 12px;${S};font-size:17px;line-height:22px;font-weight:700;color:${C.charcoal}">${escapeHtml(t.label)}</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
${half('Questions about your field', named, f.n, f.m, false)}
${half(`Questions about ${b}`, recognised, f.r, f.rm, true)}
</tr></table>${pos ? small(pos, '8px 0 0') : ''}${citedHtml}${missed ? `<p class="em-muted" style="margin:12px 0 0;${S};font-size:13px;line-height:18px;color:${C.muted}">${escapeHtml(missed)}</p>` : ''}${googleLines(t).map((x, i) => small(x, i ? '2px 0 0' : '8px 0 0')).join('')}
</td></tr></table>`);
  }
  const dotWhat = modes ? 'live web search check' : 'check';
  // Phase 12C (wording item 12C-16): a dot per answer.
  html.push(p(hasRuns(data)
    ? (scaled
      ? `Each filled dot is an answer that named or recognised ${b}. Rows with more than ${DOT_CAP} answers are drawn to scale; the counts above are exact.`
      : `Each filled dot is an answer that named or recognised ${b}; each empty dot is one that did not.`)
    : scaled
      ? `Each filled dot is a ${dotWhat} whose answer named or recognised ${b}. Rows with more than ${DOT_CAP} checks are drawn to scale; the counts above are exact.`
      : `Each filled dot is a ${dotWhat} whose answer named or recognised ${b}; each empty dot is one that did not.`, { muted: true, small: true }));

  // Question by question: prompts as rows, assistants as columns; stacked on narrow screens.
  html.push(h2('Question by question'));
  text.push('', 'QUESTION BY QUESTION');
  const cellStyle = `padding:12px 10px;border-top:1px solid ${C.line};${S};font-size:14px;line-height:20px;vertical-align:top;text-align:left`;
  const head = `<tr class="rt-head"><th class="em-tint em-text em-line" bgcolor="${C.tint}" style="${cellStyle};border-top:0;background-color:${C.tint};font-size:13px;font-weight:700;color:${C.charcoal};width:34%">Question</th>${data.engines.map(e => `<th class="em-tint em-text em-line" bgcolor="${C.tint}" style="${cellStyle};border-top:0;background-color:${C.tint};font-size:13px;font-weight:700;color:${C.charcoal}">${escapeHtml(e.label)}</th>`).join('')}</tr>`;
  const body = data.rows.map((row, i) => {
    const kind = row.prompt.kind === 'brand' ? 'brand' : 'category';
    text.push(`Question ${i + 1}, ${KIND_LABEL[kind].toLowerCase()}: ${row.prompt.text}`);
    const cells = row.cells.map((c, k) => {
      if (modes) {
        text.push(`  ${data.engines[k].label}: ${modeCellText(kind, c)}`);
        return modeCell(kind, c, k === row.cells.length - 1, data.engines[k].label);
      }
      const runs = hasRuns(data);
      const m = runs ? runCellMark(kind, c) : cellMark(kind, c.checked, c.positive);
      text.push(`  ${data.engines[k].label}: ${runs ? runCellText(kind, c) : cellText(kind, c)}`);
      const pos = m.level === 'all';
      const last = k === row.cells.length - 1 ? ' rt-last' : '';
      return `<td class="rt-c em-line${pos ? ' em-pos' : ''}${last}"${pos ? ` bgcolor="${C.positive}"` : ''} style="${cellStyle}${pos ? `;background-color:${C.positive}` : ''}">`
        + `<span class="rt-lbl em-muted" style="display:none;mso-hide:all;max-height:0;overflow:hidden;font-weight:600;color:${C.muted}">${escapeHtml(data.engines[k].label)}: </span>`
        + `<span class="em-${m.level === 'no' || m.level === 'none' ? 'muted' : 'mark'}" style="font-weight:700;color:${m.level === 'no' || m.level === 'none' ? C.muted : C.blue700}">${escapeHtml(m.mark)}</span> `
        + `<span class="em-text" style="font-weight:600;color:${C.charcoal}">${escapeHtml(m.word)}</span>`
        + (m.days ? `<br><span class="em-muted" style="font-size:13px;color:${C.muted}">${escapeHtml(m.days)}</span>` : '')
        + (runs
          ? (c.citedAnswers ? `<br><span class="em-muted" style="font-size:13px;color:${C.muted}">${escapeHtml(`Your site cited in ${plural(c.citedAnswers, 'answer', 'answers')}`)}</span>` : '')
          : (c.cited ? `<br><span class="em-muted" style="font-size:13px;color:${C.muted}">${escapeHtml(`Your site cited on ${plural(c.cited, 'day', 'days')}`)}</span>` : ''))
        + (c.review ? `<br><span class="em-muted" style="font-size:13px;color:${C.muted}">Team review: ${escapeHtml(c.review)}</span>` : '')
        + '</td>';
    });
    return `<tr><td class="rt-q em-line" style="${cellStyle}"><span class="em-text" style="font-weight:600;color:${C.charcoal}">${escapeHtml(row.prompt.text)}</span><br><span class="em-muted" style="font-size:13px;color:${C.muted}">${escapeHtml(KIND_LABEL[kind])}</span></td>${cells.join('')}</tr>`;
  });
  html.push(`<table role="presentation" class="rt em-line" width="100%" cellspacing="0" cellpadding="0" border="0" style="border:1px solid ${C.line};border-radius:10px;border-collapse:separate;margin:0 0 10px">${head}${body.join('')}</table>`);
  const legend = modes ? LEGEND_MODES : hasRuns(data) ? LEGEND_RUNS : LEGEND;
  html.push(p(`Key: ${legend}`, { muted: true, small: true }));
  text.push(`Key: ${legend}`);

  if (data.notes.descriptions.length) {
    const intro = `The Legible team read how each assistant describes ${b}:`;
    html.push(p(intro, { margin: '18px 0 10px' }), list(data.notes.descriptions.map(d => `${d.label}: ${d.review}. ${d.text}`)));
    text.push('', intro, ...data.notes.descriptions.map(d => `- ${d.label}: ${d.review}. ${d.text}`));
  }

  // Where the customer's own site was cited: only when some search answer cited it.
  const cited = citedRows(data);
  if (cited.length) {
    const note = `How many of each assistant’s live web search answers listed a page of ${data.brand.domain || 'your website'} among their sources, question by question.`;
    html.push(h2(CITED_TITLE), p(note, { muted: true, small: true }));
    text.push('', CITED_TITLE.toUpperCase(), note);
    const rows = cited.map(r => `<tr><td class="em-line" style="padding:10px 0;border-top:1px solid ${C.line};${S};font-size:15px;line-height:21px"><span class="em-text" style="font-weight:600;color:${C.charcoal}">${escapeHtml(r.prompt.text)}</span>${r.cells.map(c => `<br><span class="em-muted" style="font-size:14px;color:${C.muted}">${escapeHtml(`${c.label}: in ${c.cited} of ${plural(c.checked, 'search answer', 'search answers')}`)}</span>`).join('')}</td></tr>`).join('');
    html.push(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 8px">${rows}</table>`);
    for (const r of cited) text.push(`- ${r.prompt.text}`, ...r.cells.map(c => `  ${c.label}: in ${c.cited} of ${plural(c.checked, 'search answer', 'search answers')}`));
  }

  // Other names.
  const namesNote = modes ? NAMES_NOTE_MODES : NAMES_NOTE;
  html.push(h2('Other names the assistants gave'), p(namesNote, { muted: true, small: true, margin: modes ? '0 0 4px' : undefined }));
  text.push('', 'OTHER NAMES THE ASSISTANTS GAVE', namesNote);
  const nameRows = items => `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 8px">${items.map(n => `<tr><td class="em-line" style="padding:9px 0;border-top:1px solid ${C.line};${S};font-size:15px;line-height:21px"><span class="em-text" style="color:${C.charcoal}">${escapeHtml(n.name)}</span>${n.tracked ? `<br><span class="em-muted" style="font-size:13px;color:${C.muted}">A competitor you listed</span>` : ''}</td><td class="em-line em-muted" align="right" valign="top" style="padding:9px 0 9px 12px;border-top:1px solid ${C.line};${S};font-size:14px;line-height:21px;white-space:nowrap;color:${C.muted}">${escapeHtml(`in ${plural(n.count, 'answer', 'answers')}`)}</td></tr>`).join('')}</table>`;
  const nameLines = items => items.map(n => `- ${n.name}${n.tracked ? ' (a competitor you listed)' : ''}: in ${plural(n.count, 'answer', 'answers')}`);
  const shown = namesToShow(data);
  if (shown.kinds) {
    // One short list per kind of answer, live web search first, each with its own empty line.
    for (const k of shown.kinds) {
      html.push(`<p class="em-text" style="margin:16px 0 4px;${S};font-size:15px;line-height:21px;font-weight:700;color:${C.charcoal}">${escapeHtml(k.heading)}</p>`);
      text.push('', `${k.heading}:`);
      if (k.items.length) {
        html.push(nameRows(k.items));
        text.push(...nameLines(k.items));
      } else {
        const none = `No other names were given in answers ${k.heading.toLowerCase()} this month.`;
        html.push(p(none, { muted: true, small: true, margin: '0 0 8px' }));
        text.push(none);
      }
    }
  } else if (shown.flat.length) {
    html.push(nameRows(shown.flat));
    text.push(...nameLines(shown.flat));
  } else {
    html.push(p('No other names were given this month.'));
    text.push('No other names were given this month.');
  }

  // The team's sections, when there are any.
  if (data.notes.readability.length) {
    html.push(h2('Site readability findings'), list(data.notes.readability, true));
    text.push('', 'SITE READABILITY FINDINGS', ...data.notes.readability.map((t, n) => `${n + 1}. ${t}`));
  }
  if (data.notes.recommendations.length) {
    html.push(h2('Prioritised recommendations'), list(data.notes.recommendations, true), p(RECOMMENDATIONS_NOTE, { muted: true, small: true }));
    text.push('', 'PRIORITISED RECOMMENDATIONS', ...data.notes.recommendations.map((t, n) => `${n + 1}. ${t}`), RECOMMENDATIONS_NOTE);
  }

  // The dashboard.
  html.push(divider(), p(DASHBOARD_LINE, { margin: '24px 0 6px' }), button(dashboard, 'Open your dashboard'), fallbackLink(dashboard, 'Or open this address:'));
  text.push('', 'OPEN YOUR DASHBOARD', DASHBOARD_LINE, dashboard);

  // How these results are made: quiet, near the end.
  const disclaimer = isSearchOnly(data) ? MONTHLY_DISCLAIMER_SEARCH : modes ? MONTHLY_DISCLAIMER : MONTHLY_DISCLAIMER_PLAIN;
  const more = [
    ...(hasChatGpt ? [CHATGPT_NOTE] : []),
    ...(isSearchOnly(data) && data.engines.some(e => e.id === 'aioverview') ? [GOOGLE_NOTE] : []),
    ...(isSearchOnly(data) && monthRange(data.month).from < CITED_RULE_FROM ? [CITED_RULE_NOTE] : []),
  ];
  const split = disclaimer.indexOf(': ');
  const how = disclaimer.slice(0, split);
  const rest = disclaimer.slice(split + 2).replace(/^./, ch => ch.toUpperCase());
  html.push(panel(`<p class="em-text" style="margin:0 0 6px;${S};font-size:14px;line-height:20px;font-weight:700;color:${C.charcoal}">${escapeHtml(how)}</p>`
    + [rest, ...more].map((line, i) => p(line, { muted: true, small: true, margin: i < more.length ? '0 0 8px' : '0' })).join('')));
  text.push('', 'HOW THESE RESULTS ARE MADE', disclaimer, ...more);

  const engines = data.engines.map(e => e.label);
  const preheader = `${b}, ${data.monthLabel}: how ${engines.length > 1 ? `${engines.slice(0, -1).join(', ')} and ${engines.at(-1)}` : engines[0]} answered this month.`;
  const out = emailHtml({ title: `${MONTHLY_TITLE}: ${heading}`, preheader, tag: data.monthLabel, body: html.join('\n'), why: MONTHLY_FOOT, dashboard });
  const plain = [...text, '', ...textFooter({ why: MONTHLY_FOOT, dashboard })].join('\n');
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
  const mail = renderMonthly(built.data, dashboardUrl(env));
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

// The owner's "drafts ready" email for a month: the drafts and failed reports, with what to do. `owner` is the
// owner area's address on this environment's site. Wording approved in 11D (O29). Returns { subject, lines }.
export function noticeLines(month, reports, mode, owner = `${siteUrl()}/owner`) {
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
    `For each draft: add the team’s notes, preview it and send it in the owner area (Reports): ${owner}. The command-line steps still work: node tools/admin.mjs notes, report-preview and report-send.`,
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
  const { subject, lines } = noticeLines(month, reports, sendMode(env), `${siteUrl(env)}/owner`);
  await sendEmail(env, { to: env.OWNER_NOTIFY_EMAIL, subject, html: `<p>${lines.map(escapeHtml).join('<br>')}</p>`, text: lines.join('\n') }, deps.fetch || fetch);
  return 'sent';
}

// --- The owner's release: POST /api/admin/reports (see admin.js) ---

// The report row with its brand and account, and the team's notes for its brand and month: one batch.
async function loadReport(env, id) {
  const db = env.DB;
  const [r, n] = await db.batch([
    db.prepare(`SELECT r.id AS report_id, r.status AS report_status, r.error, r.month, r.data_json, r.subject, r.html, r.text,
        r.claimed_at, r.sent_at, b.id AS brand_id, b.name, b.active AS brand_active, a.id AS account_id, a.email, a.status, a.tier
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
  return renderMonthly(withNotes(snapshot, notes), dashboardUrl(env));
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
