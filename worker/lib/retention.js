// Retention for the daily-check tables, run from the 03:00 cron after the existing cleanup(). Every delete is
// chunked and every round is one db.batch, so a run stays well inside D1's 50 queries per invocation: at most
// RAW_ROUNDS + 1 + 1 + PURGE_ROUNDS D1 calls. One night deletes at most NIGHT_CHECKS checks (plus their
// mentions and check_runs) across the raw pass and the account purge together; a backlog continues the next night.
// Rows written (deletes count): before Phase 12B a check was about 1 row plus about 8 mentions, so 5,000 checks were
// about 45,000 rows, inside D1 Free's 100,000 a day with room for the 06:00 checks. Since 12B (RUNS_PER_CHECK 3) a
// check is about 1 + 2 check_runs + 3 x 8 mentions, about 27 rows, so a full night is about 135,000 rows deleted,
// and each 3-answer check also writes about 3 times the rows it did. That is past D1 Free's daily allowance, which is
// why 12B needs Workers Paid (D1 Paid has no daily row cap: 50 million rows written a month included, then billed per
// million). On Paid a full night is about 4 million rows a month, so NIGHT_CHECKS stays 5,000: it now bounds the
// night's work rather than a daily allowance. (Raising it later is a cost decision, not a limit.)
// The foreign keys have no ON DELETE, so deletes go child-first: mentions, check_runs (answers 2..N, Phase 12B), then
// checks. Expired sign-in links and sessions
// (migrations/0005_auth.sql) are deleted on every run, whatever the retention vars say: they ride in the daily
// counts' batch, so they cost no D1 call of their own, and get their own batch only when that part is off. Help
// requests (migrations/0011_self_serve.sql) resolved more than HELP_RETENTION_DAYS ago ride in the same batch, and an
// account's help requests go with the account purge, before the account row. Weekly AI crawler access results
// (crawler_checks, Phase 12G) beyond the latest CRAWLER_KEEP per brand ride in the same batch; a purged account's go
// before its brands.
import { dayOf } from './pipeline.js';
import { RUN_STATUSES } from './plans.js';

export const RAW_CHUNK = 2000;
export const NIGHT_CHECKS = 5000;
export const RAW_ROUNDS = 10;
export const PURGE_ROUNDS = 12;
export const PURGE_ACCOUNTS = 5;
export const SUBSCRIPTION_CHUNK = 500;
export const HELP_RETENTION_DAYS = 90;
export const CRAWLER_KEEP = 12; // weekly robots.txt results kept per brand (Phase 12G)
const DAY_MS = 24 * 60 * 60 * 1000;

// A retention period in whole days: digits only, at least 1 ("1e3" and "90days" are not accepted). Empty or
// invalid means that part is off (nothing is deleted); an invalid value is logged with the var's name.
export function retentionDays(value, name = 'retention') {
  const s = String(value ?? '').trim();
  if (/^[1-9]\d{0,5}$/.test(s)) return Number(s);
  if (s) console.error('retention_var_invalid', name);
  return null;
}

// Returns { rawChecks, rollups, usage, reports, subscriptions, loginTokens, sessions, accounts, rounds } (rows
// deleted, accounts purged, D1 calls made). Monthly reports (migrations/0006_reports.sql) older than
// ROLLUP_RETENTION_DAYS go in the daily counts' batch; an account's reports and its brands' team notes go with the
// account purge. The minimal Stripe record (subscriptions, migrations/0001_init.sql) is kept
// SUBSCRIPTION_RETENTION_DAYS: it goes last in the account purge when the account stopped that long ago, and a row
// with no account and a status that cannot run goes that long after its last update (at most SUBSCRIPTION_CHUNK a
// night, in the daily counts' batch, so no D1 call of its own).
export async function cleanupTracking(env, now = Date.now()) {
  const db = env.DB;
  const out = { rawChecks: 0, rollups: 0, usage: 0, reports: 0, subscriptions: 0, loginTokens: 0, sessions: 0, accounts: 0, rounds: 0 };
  const runMarks = RUN_STATUSES.map(() => '?').join(', ');
  const subDays = retentionDays(env.SUBSCRIPTION_RETENTION_DAYS, 'SUBSCRIPTION_RETENTION_DAYS');
  const subCutoff = subDays ? now - subDays * DAY_MS : null;

  // Raw answers: the names they gave, the other answers (check_runs), then the checks, oldest first.
  let budget = NIGHT_CHECKS; // checks this run may still delete
  const rawDays = retentionDays(env.RAW_RETENTION_DAYS, 'RAW_RETENTION_DAYS');
  if (rawDays) {
    const cutoff = dayOf(now - rawDays * DAY_MS);
    for (let round = 0; round < RAW_ROUNDS && budget > 0; round++) {
      const size = Math.min(RAW_CHUNK, budget);
      const oldest = `SELECT id FROM checks WHERE run_date < ? ORDER BY id LIMIT ${size}`;
      const [, , checks] = await db.batch([
        db.prepare(`DELETE FROM mentions WHERE check_id IN (${oldest})`).bind(cutoff),
        db.prepare(`DELETE FROM check_runs WHERE check_id IN (${oldest})`).bind(cutoff),
        db.prepare(`DELETE FROM checks WHERE id IN (${oldest})`).bind(cutoff),
      ]);
      out.rounds += 1;
      out.rawChecks += checks.meta.changes;
      budget -= checks.meta.changes;
      if (checks.meta.changes < size) break;
    }
  }

  // Sign-in links and sessions past their own expiry (a used link stays until it expires). Not tied to a
  // retention var: an expired row is of no use to anyone.
  const expired = [
    db.prepare('DELETE FROM login_tokens WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
  ];
  // Stripe records with no account (never set up, or purged) whose status cannot run, untouched for the period.
  if (subDays) {
    expired.push(db.prepare(`DELETE FROM subscriptions WHERE customer_id IN (SELECT s.customer_id FROM subscriptions s
      WHERE s.updated_at < ? AND s.status NOT IN (${runMarks}) AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.customer_id = s.customer_id)
      LIMIT ${SUBSCRIPTION_CHUNK})`).bind(subCutoff, ...RUN_STATUSES));
  }
  // Help requests resolved more than HELP_RETENTION_DAYS ago (D18). Open ones stay until resolved or purged with
  // their account. Last in the list, so the counts below keep their places.
  expired.push(db.prepare('DELETE FROM help_requests WHERE resolved_at IS NOT NULL AND resolved_at < ?').bind(now - HELP_RETENTION_DAYS * DAY_MS));
  // AI crawler access (Phase 12G, migrations/0014_crawler_access.sql): each brand keeps its latest CRAWLER_KEEP weekly
  // robots.txt results, whatever the retention vars say. After the help requests, so the counts above keep their places.
  expired.push(db.prepare(`DELETE FROM crawler_checks WHERE id IN (SELECT c.id FROM crawler_checks c
    WHERE (SELECT COUNT(*) FROM crawler_checks n WHERE n.brand_id = c.brand_id
      AND (n.checked_at > c.checked_at OR (n.checked_at = c.checked_at AND n.id > c.id))) >= ${CRAWLER_KEEP})`));
  const expiredCounts = results => {
    out.loginTokens = results[0].meta.changes;
    out.sessions = results[1].meta.changes;
    if (subDays) out.subscriptions += results[2].meta.changes;
  };

  // Daily counts, with the expired sign-in rows in the same batch.
  const rollupDays = retentionDays(env.ROLLUP_RETENTION_DAYS, 'ROLLUP_RETENTION_DAYS');
  if (rollupDays) {
    const cutoff = dayOf(now - rollupDays * DAY_MS);
    const [rollups, usage, reports, ...rest] = await db.batch([
      db.prepare('DELETE FROM daily_rollups WHERE day < ?').bind(cutoff),
      db.prepare('DELETE FROM usage_daily WHERE day < ?').bind(cutoff),
      db.prepare('DELETE FROM reports WHERE created_at < ?').bind(now - rollupDays * DAY_MS),
      ...expired,
    ]);
    out.rollups = rollups.meta.changes;
    out.usage = usage.meta.changes;
    out.reports = reports.meta.changes;
    expiredCounts(rest);
  } else {
    expiredCounts(await db.batch(expired));
  }
  out.rounds += 1;

  // Everything for accounts that have not been runnable for longer than the period (accounts.inactive_since)
  // and whose status is not runnable now: the delete cannot be undone, so a stale inactive_since on an active
  // account is never enough. Each round removes up to RAW_CHUNK of the account's checks with their mentions and
  // check_runs;
  // the smaller tables (team notes and monthly reports included), the account's sessions, sign-in links and help
  // requests and the account row go in the round that finds no checks left.
  const goneDays = retentionDays(env.CANCELLED_RETENTION_DAYS, 'CANCELLED_RETENTION_DAYS');
  if (goneDays && budget > 0) {
    const cutoff = now - goneDays * DAY_MS;
    const accounts = (await db.prepare(
      `SELECT id, customer_id, inactive_since FROM accounts WHERE inactive_since IS NOT NULL AND inactive_since < ? AND status NOT IN (${RUN_STATUSES.map(() => '?').join(', ')}) ORDER BY inactive_since, id LIMIT ${PURGE_ACCOUNTS}`
    ).bind(cutoff, ...RUN_STATUSES).all()).results;
    out.rounds += 1;
    let rounds = PURGE_ROUNDS;
    const empty = 'NOT EXISTS (SELECT 1 FROM checks WHERE account_id = ?)';
    const brands = 'SELECT id FROM brands WHERE account_id = ?';
    for (const { id, customer_id: customer, inactive_since: since } of accounts) {
      let done = false;
      while (!done && rounds > 0 && budget > 0) {
        rounds -= 1;
        out.rounds += 1;
        const chunk = `SELECT id FROM checks WHERE account_id = ? ORDER BY id LIMIT ${Math.min(RAW_CHUNK, budget)}`;
        const statements = [
          db.prepare(`DELETE FROM mentions WHERE check_id IN (${chunk})`).bind(id),
          db.prepare(`DELETE FROM check_runs WHERE check_id IN (${chunk})`).bind(id),
          db.prepare(`DELETE FROM checks WHERE id IN (${chunk})`).bind(id),
          db.prepare(`DELETE FROM daily_rollups WHERE brand_id IN (${brands}) AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM usage_daily WHERE account_id = ? AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM competitors WHERE brand_id IN (${brands}) AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM team_notes WHERE brand_id IN (${brands}) AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM crawler_checks WHERE brand_id IN (${brands}) AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM reports WHERE (account_id = ? OR brand_id IN (${brands})) AND ${empty}`).bind(id, id, id),
          db.prepare(`DELETE FROM prompts WHERE account_id = ? AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM brands WHERE account_id = ? AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM sessions WHERE account_id = ? AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM login_tokens WHERE account_id = ? AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM help_requests WHERE account_id = ? AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM accounts WHERE id = ? AND ${empty} AND status NOT IN (${runMarks})`).bind(id, id, ...RUN_STATUSES),
        ];
        const accountAt = statements.length - 1;
        // Last, the account's Stripe record, once the account has stopped for SUBSCRIPTION_RETENTION_DAYS and only
        // after its row is gone (with a CANCELLED period shorter than that, the no-account rule above takes it later).
        if (subDays && customer && since < subCutoff) {
          statements.push(db.prepare(`DELETE FROM subscriptions WHERE customer_id = ? AND status NOT IN (${runMarks})
            AND NOT EXISTS (SELECT 1 FROM accounts WHERE customer_id = ?)`).bind(customer, ...RUN_STATUSES, customer));
        }
        const results = await db.batch(statements);
        budget -= results[2].meta.changes;
        out.rawChecks += results[2].meta.changes;
        done = results[accountAt].meta.changes > 0;
        if (statements.length > accountAt + 1) out.subscriptions += results[accountAt + 1].meta.changes;
      }
      if (done) out.accounts += 1;
      if (rounds <= 0 || budget <= 0) break;
    }
  }
  return out;
}
