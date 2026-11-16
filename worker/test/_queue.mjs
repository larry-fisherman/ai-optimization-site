// Test helpers for the daily-check pipeline: a fake Queue binding, fake queue messages, and a D1 call counter.
// Not a *.test.mjs file, so the test runner does not pick it up on its own.
import assert from 'node:assert/strict';

// Collects what the Worker sends. `sent` holds message bodies in order; `batches` the size of each sendBatch.
export function fakeQueue() {
  const q = {
    sent: [],
    batches: [],
    sends: 0,
    async send(body) {
      q.sends += 1;
      q.sent.push(structuredClone(body));
    },
    async sendBatch(messages) {
      assert.ok(messages.length >= 1 && messages.length <= 100, 'sendBatch takes 1 to 100 messages');
      q.batches.push(messages.length);
      for (const m of messages) q.sent.push(structuredClone(m.body));
    },
  };
  return q;
}

export function fakeMessage(body, attempts = 1) {
  const m = {
    body,
    attempts,
    acked: false,
    retried: null,
    ack() {
      assert.equal(m.retried, null, 'ack() after retry() on the same message');
      m.acked = true;
    },
    retry(options) {
      assert.equal(m.acked, false, 'retry() after ack() on the same message');
      m.retried = options || {};
    },
  };
  return m;
}

// Delivers everything in `queue.sent` to the Worker's queue handler, one message per batch (max_batch_size 1),
// including what those deliveries send. A retried message is delivered again with attempts + 1; after
// `maxRetries` retries (so maxRetries + 1 deliveries) it goes to the dead-letter queue instead, as Cloudflare
// does; a dead-letter message that uses up its own deliveries is dropped. `onDeliver(item)` is called before
// each delivery with { body, attempts, queue }. Returns { deliveries, retries, deadLettered, dropped }.
export async function drain(worker, env, queue, { name = 'legible-runs-staging', dlq = 'legible-runs-dlq-staging', maxRetries = 3, onDeliver = null } = {}) {
  const out = { deliveries: 0, retries: [], deadLettered: 0, dropped: 0 };
  const pending = [];
  const take = () => { while (queue.sent.length) pending.push({ body: queue.sent.shift(), attempts: 1, queue: name }); };
  take();
  while (pending.length) {
    const item = pending.shift();
    const message = fakeMessage(item.body, item.attempts);
    if (onDeliver) onDeliver(item);
    await worker.queue({ queue: item.queue, messages: [message] }, env, {});
    out.deliveries += 1;
    assert.ok(message.acked !== Boolean(message.retried), 'a message is either acked or retried');
    if (message.retried) {
      out.retries.push({ body: item.body, attempts: item.attempts, queue: item.queue, delaySeconds: message.retried.delaySeconds });
      if (item.attempts <= maxRetries) {
        pending.push({ body: item.body, attempts: item.attempts + 1, queue: item.queue });
      } else if (item.queue === name) {
        out.deadLettered += 1;
        pending.push({ body: item.body, attempts: 1, queue: dlq });
      } else {
        out.dropped += 1;
      }
    }
    take();
  }
  return out;
}

// Counts D1 calls the way D1 bills them per invocation: each first()/all()/run() is one, and a batch() is one.
export function countD1(db) {
  const counter = { calls: 0 };
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1'));
  const wrap = stmt => {
    const s = Object.create(stmt);
    s.bind = (...values) => wrap(proto.bind.apply(stmt, values));
    for (const method of ['first', 'all', 'run']) {
      s[method] = (...args) => { counter.calls += 1; return proto[method].apply(stmt, args); };
    }
    return s;
  };
  const counted = {
    sqlite: db.sqlite,
    counter,
    prepare: sql => wrap(db.prepare(sql)),
    batch: statements => { counter.calls += 1; return db.batch(statements.map(s => Object.getPrototypeOf(s))); },
  };
  return counted;
}
