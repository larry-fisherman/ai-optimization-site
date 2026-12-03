// Asks one engine `n` times and settles every answer, as Promise.allSettled does, in the order asked. Used by the daily
// check (pipeline.js) and the owner's probe (admin.js).
//
// By default the answers are asked at once. An engine with `pace` in the registry (Perplexity, whose account allows one
// request a second) is asked one answer after another, starts at least pace.gapMs apart, and a 429 is asked again inside
// the check, at most pace.retries times an answer: after the response's Retry-After or pace.gapMs, whichever is longer,
// plus up to pace.jitterMs at random so two checks running at once (the queue's max_concurrency 2) do not stay in step,
// never more than pace.maxWaitMs. Anything else, or a 429 after the last retry, is that answer's failure, handled by the
// caller as before. Worst case for 3 answers: 12 requests and about 3 x (45 s + 3 x 5 s) = 3 minutes of waiting on the
// network, inside a queue consumer's 15; no D1 call is added.
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function settleRuns(engine, n, ask, { sleep = wait, clock = Date.now, random = Math.random } = {}) {
  const pace = engine && engine.pace;
  if (!pace) return Promise.allSettled(Array.from({ length: n }, () => ask()));
  const out = [];
  let last = null;
  const paced = async () => {
    const gap = last === null ? 0 : Math.min(pace.gapMs, Math.max(0, pace.gapMs - (clock() - last)));
    if (gap > 0) await sleep(gap);
    last = clock();
    return ask();
  };
  for (let i = 0; i < n; i++) {
    for (let retry = 0; ; retry++) {
      try {
        out.push({ status: 'fulfilled', value: await paced() });
        break;
      } catch (reason) {
        const e = (reason && reason.cause) || reason;
        if (retry >= pace.retries || !e || e.message !== `${engine.id}_429`) {
          out.push({ status: 'rejected', reason });
          break;
        }
        await sleep(Math.min(pace.maxWaitMs, Math.max(Number(e.retryAfterMs) || 0, pace.gapMs) + Math.round(random() * pace.jitterMs)));
      }
    }
  }
  return out;
}
