// worker/lib/runs.js (Phase 12C): the answer-count fragments on the real migrations, and rate() and avgPosition().
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './_d1.mjs';
import { OK_RUNS, POSITIVE_RUNS, CITED_RUNS, POSITION_SUM, POSITION_N, SEARCH_ONLY, rate, avgPosition } from '../lib/runs.js';

test('runs: rate is a whole percent, null at 0; avgPosition has one decimal, null at 0', () => {
  assert.equal(rate(41, 90), 46);
  assert.equal(rate(46, 90), 51);
  assert.equal(rate(0, 3), 0);
  assert.equal(rate(3, 3), 100);
  assert.equal(rate(1, 3), 33);
  assert.equal(rate(2, 3), 67);
  assert.equal(rate(0, 0), null);
  assert.equal(rate(5, undefined), null);
  assert.equal(avgPosition(21, 10), 2.1);
  assert.equal(avgPosition(7, 3), 2.3);
  assert.equal(avgPosition(4, 2), 2);
  assert.equal(avgPosition(0, 0), null);
  assert.equal(avgPosition(null, null), null);
});

test('runs: the fragments read 12B rows from their run columns and older rows as one answer; plain rows are left out', async () => {
  const db = createD1();
  const run = (sql, ...a) => db.prepare(sql).bind(...a).run();
  await run("INSERT INTO accounts (customer_id, email, normalised_email, tier, status, created_at, updated_at) VALUES (NULL, 'a@b.test', 'a@b.test', 'starter', 'active', 1, 1)");
  await run("INSERT INTO brands (account_id, name, domain, aliases_json, active, created_at) VALUES (1, 'B', 'b.example', '[]', 1, 1)");
  for (let p = 1; p <= 7; p++) await run("INSERT INTO prompts (account_id, brand_id, kind, text, active, created_at) VALUES (1, 1, 'category', ?, 1, 1)", `Q${p}`);
  const add = (prompt, cols) => {
    const keys = Object.keys(cols);
    return run(`INSERT INTO checks (account_id, brand_id, prompt_id, engine, run_date, created_at, ${keys.join(', ')}) VALUES (1, 1, ?, 'anthropic', '2026-11-24', 1, ${keys.map(() => '?').join(', ')})`, prompt, ...Object.values(cols));
  };
  // 12B: three answers, two named (positions 1 and 3), one cited.
  await add(1, { status: 'ok', mode: 'search', named: 1, cited: 0, position: 1, runs: 3, runs_ok: 3, runs_named: 2, runs_cited: 1, position_sum: 4, position_n: 2 });
  // 12B brand question: 2 of 3 ok answers recognised.
  await add(2, { status: 'ok', mode: 'search', recognised: 1, cited: 1, runs: 3, runs_ok: 2, runs_recognised: 2, runs_cited: 2, position_n: 0, position_sum: 0 });
  // Before 0012: one named, cited answer; no position.
  await add(3, { status: 'ok', mode: 'search', named: 1, cited: 1 });
  // Before 0012: one answer, not named.
  await add(4, { status: 'ok', mode: 'search', named: 0, cited: 0 });
  // 12B failed check (every answer failed) and an old failed one: no answers.
  await add(5, { status: 'failed', mode: 'search', runs: 3, runs_ok: 0 });
  await add(6, { status: 'failed', mode: 'search' });
  // A plain row from before the switch: never counted.
  await add(7, { status: 'ok', mode: 'plain', named: 1, cited: 1 });
  const rows = (await db.prepare(`SELECT prompt_id, ${OK_RUNS} AS ok, ${POSITIVE_RUNS} AS pos, ${CITED_RUNS} AS cited, ${POSITION_SUM} AS psum, ${POSITION_N} AS pn
    FROM checks WHERE ${SEARCH_ONLY} ORDER BY prompt_id`).all()).results;
  assert.deepEqual(rows, [
    { prompt_id: 1, ok: 3, pos: 2, cited: 1, psum: 4, pn: 2 },
    { prompt_id: 2, ok: 2, pos: 2, cited: 2, psum: 0, pn: 0 },
    { prompt_id: 3, ok: 1, pos: 1, cited: 1, psum: 0, pn: 0 },
    { prompt_id: 4, ok: 1, pos: 0, cited: 0, psum: 0, pn: 0 },
    { prompt_id: 5, ok: 0, pos: 0, cited: 0, psum: 0, pn: 0 },
    { prompt_id: 6, ok: 0, pos: 0, cited: 0, psum: 0, pn: 0 },
  ]);
});
