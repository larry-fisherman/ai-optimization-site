// Retention for the daily-check tables, run from the 03:00 cron after the existing cleanup(). Every delete is
// chunked and every round is one db.batch, so a run stays well inside D1's 50 queries per invocation: at most
// RAW_ROUNDS + 1 + 1 + PURGE_ROUNDS D1 calls. One night deletes at most NIGHT_CHECKS checks (plus their
// mentions) across the raw pass and the account purge together, because deletes count toward D1 Free's
// 100,000 rows written a day and the 06:00 checks need that allowance too; a backlog continues the next night.
// The foreign keys have no ON DELETE, so deletes go child-first. Expired sign-in links and sessions
// (migrations/0005_auth.sql) are deleted on every run, whatever the retention vars say: they ride in the daily
// counts' batch, so they cost no D1 call of their own, and get their own batch only when that part is off.
import { dayOf } from './pipeline.js';
import { RUN_STATUSES } from './plans.js';

export const RAW_CHUNK = 2000;
export const NIGHT_CHECKS = 5000;
export const RAW_ROUNDS = 10;
export const PURGE_ROUNDS = 12;
export const PURGE_ACCOUNTS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

// A retention period in whole days: digits only, at least 1 ("1e3" and "90days" are not accepted). Empty or
// invalid means that part is off (nothing is deleted); an invalid value is logged with the var's name.
export function retentionDays(value, name = 'retention') {
  const s = String(value ?? '').trim();
  if (/^[1-9]\d{0,5}$/.test(s)) return Number(s);
  if (s) console.error('retention_var_invalid', name);
  return null;
}

// Returns { rawChecks, rollups, usage, reports, loginTokens, sessions, accounts, rounds } (rows deleted, accounts
// purged, D1 calls made). Monthly reports (migrations/0006_reports.sql) older than ROLLUP_RETENTION_DAYS go in the
// daily counts' batch; an account's reports and its brands' team notes go with the account purge.
export async function cleanupTracking(env, now = Date.now()) {
  const db = env.DB;
  const out = { rawChecks: 0, rollups: 0, usage: 0, reports: 0, loginTokens: 0, sessions: 0, accounts: 0, rounds: 0 };

  // Raw answers: the names they gave, then the checks, oldest first.
  let budget = NIGHT_CHECKS; // checks this run may still delete
  const rawDays = retentionDays(env.RAW_RETENTION_DAYS, 'RAW_RETENTION_DAYS');
  if (rawDays) {
    const cutoff = dayOf(now - rawDays * DAY_MS);
    for (let round = 0; round < RAW_ROUNDS && budget > 0; round++) {
      const size = Math.min(RAW_CHUNK, budget);
      const oldest = `SELECT id FROM checks WHERE run_date < ? ORDER BY id LIMIT ${size}`;
      const [, checks] = await db.batch([
        db.prepare(`DELETE FROM mentions WHERE check_id IN (${oldest})`).bind(cutoff),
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

  // Daily counts, with the expired sign-in rows in the same batch.
  const rollupDays = retentionDays(env.ROLLUP_RETENTION_DAYS, 'ROLLUP_RETENTION_DAYS');
  if (rollupDays) {
    const cutoff = dayOf(now - rollupDays * DAY_MS);
    const [rollups, usage, reports, tokens, sessions] = await db.batch([
      db.prepare('DELETE FROM daily_rollups WHERE day < ?').bind(cutoff),
      db.prepare('DELETE FROM usage_daily WHERE day < ?').bind(cutoff),
      db.prepare('DELETE FROM reports WHERE created_at < ?').bind(now - rollupDays * DAY_MS),
      ...expired,
    ]);
    out.rollups = rollups.meta.changes;
    out.usage = usage.meta.changes;
    out.reports = reports.meta.changes;
    out.loginTokens = tokens.meta.changes;
    out.sessions = sessions.meta.changes;
  } else {
    const [tokens, sessions] = await db.batch(expired);
    out.loginTokens = tokens.meta.changes;
    out.sessions = sessions.meta.changes;
  }
  out.rounds += 1;

  // Everything for accounts that have not been runnable for longer than the period (accounts.inactive_since)
  // and whose status is not runnable now: the delete cannot be undone, so a stale inactive_since on an active
  // account is never enough. Each round removes up to RAW_CHUNK of the account's checks with their mentions;
  // the smaller tables (team notes and monthly reports included), the account's sessions and sign-in links and
  // the account row go in the round that finds no checks left.
  const goneDays = retentionDays(env.CANCELLED_RETENTION_DAYS, 'CANCELLED_RETENTION_DAYS');
  if (goneDays && budget > 0) {
    const cutoff = now - goneDays * DAY_MS;
    const accounts = (await db.prepare(
      `SELECT id FROM accounts WHERE inactive_since IS NOT NULL AND inactive_since < ? AND status NOT IN (${RUN_STATUSES.map(() => '?').join(', ')}) ORDER BY inactive_since, id LIMIT ${PURGE_ACCOUNTS}`
    ).bind(cutoff, ...RUN_STATUSES).all()).results;
    out.rounds += 1;
    let rounds = PURGE_ROUNDS;
    const empty = 'NOT EXISTS (SELECT 1 FROM checks WHERE account_id = ?)';
    const brands = 'SELECT id FROM brands WHERE account_id = ?';
    for (const { id } of accounts) {
      let done = false;
      while (!done && rounds > 0 && budget > 0) {
        rounds -= 1;
        out.rounds += 1;
        const chunk = `SELECT id FROM checks WHERE account_id = ? ORDER BY id LIMIT ${Math.min(RAW_CHUNK, budget)}`;
        const results = await db.batch([
          db.prepare(`DELETE FROM mentions WHERE check_id IN (${chunk})`).bind(id),
          db.prepare(`DELETE FROM checks WHERE id IN (${chunk})`).bind(id),
          db.prepare(`DELETE FROM daily_rollups WHERE brand_id IN (${brands}) AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM usage_daily WHERE account_id = ? AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM competitors WHERE brand_id IN (${brands}) AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM team_notes WHERE brand_id IN (${brands}) AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM reports WHERE (account_id = ? OR brand_id IN (${brands})) AND ${empty}`).bind(id, id, id),
          db.prepare(`DELETE FROM prompts WHERE account_id = ? AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM brands WHERE account_id = ? AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM sessions WHERE account_id = ? AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM login_tokens WHERE account_id = ? AND ${empty}`).bind(id, id),
          db.prepare(`DELETE FROM accounts WHERE id = ? AND ${empty} AND status NOT IN (${RUN_STATUSES.map(() => '?').join(', ')})`).bind(id, id, ...RUN_STATUSES),
        ]);
        budget -= results[1].meta.changes;
        out.rawChecks += results[1].meta.changes;
        done = results[results.length - 1].meta.changes > 0;
      }
      if (done) out.accounts += 1;
      if (rounds <= 0 || budget <= 0) break;
    }
  }
  return out;
}
