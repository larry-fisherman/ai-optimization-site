#!/usr/bin/env node
// Owner CLI for the Worker's /api/admin/* endpoints. Not deployed. No dependencies (Node 22+).
//
// Reads two values from the shell environment only, never from a file:
//   ADMIN_API_TOKEN    the bearer token set on that environment with `wrangler secret put ADMIN_API_TOKEN`
//   LEGIBLE_BASE_URL   the site to talk to: https://legibletechnologies.com, or http://localhost:8787 for
//                      `npx wrangler dev` (staging sits behind Cloudflare Access, which this tool cannot pass)
//
//   node tools/admin.mjs setup <file.json>   # create or update an account from a setup file (see tools/seed.example.json)
//                                            # "limits": { "extraEngines": ["aioverview"] } adds Google AI Overviews to the
//                                            # account's plan (Phase 12D pilot); the limits given replace the stored ones
//   node tools/admin.mjs show <email>        # print that account's current setup
//   node tools/admin.mjs notes <file.json>   # replace one brand's team notes for one month (see tools/notes.example.json)
//   node tools/admin.mjs show --account-id <id>     # the same, by account id (when an address has several accounts)
//   node tools/admin.mjs show --customer-id <id>    # the same, by Stripe customer id
//   node tools/admin.mjs probe <engine> "<prompt>"  # ask one engine once with web search, as every daily check does
//                                                   # (anthropic, openai, perplexity, gemini); adds the citations; stores nothing
//                                                   # aioverview: Google AI Overviews through GOOGLE_AI_PROVIDER (Phase 12D;
//                                                   # always one search, 1 or 2 provider calls; "notShown": true when Google
//                                                   # showed no overview)
//   node tools/admin.mjs probe <engine> "<prompt>" --plain    # the same without web search: a diagnostic only (Phase 12A-2:
//                                                             # the daily checks never ask without search)
//   node tools/admin.mjs probe <engine> "<prompt>" --runs 3   # ask 1 to 5 times at once, as a daily check does with
//                                                             # RUNS_PER_CHECK (Phase 12B); lists each answer and the total cost
//   node tools/admin.mjs trigger daily [YYYY-MM-DD]   # enqueue the day's checks now (only when TRACKING_ENABLED is "true");
//                                                     # the day is today (default) or yesterday, UTC
//   node tools/admin.mjs trigger daily [YYYY-MM-DD] --retry   # the same, and re-run that day's failed and skipped checks
//   node tools/admin.mjs trigger cleanup              # run the 03:00 cleanup and retention now
//   node tools/admin.mjs trigger digest [YYYY-MM-DD]  # send the owner's digest for that day (yesterday unless given; not a future day)
//   node tools/admin.mjs trigger monthly [YYYY-MM]    # enqueue the monthly reports for a past month (the month before unless given)
//   node tools/admin.mjs report-list [YYYY-MM]        # the monthly reports (all months, or one) with their ids and status
//   node tools/admin.mjs report-preview <id>          # the report rebuilt now with the current notes; sends nothing
//   node tools/admin.mjs report-send <id>             # rebuild it with the current notes and email the customer, once
//   node tools/admin.mjs backfill [--welcome]         # create accounts for Stripe subscriptions that have none (20 a call);
//                                                     # --welcome also emails each new runnable account its welcome;
//                                                     # it needs an https LEGIBLE_BASE_URL that is not localhost,
//                                                     # because the links in those emails point at that site
//
// Prints the server's JSON and exits 0 on a 2xx answer, 1 otherwise. Never prints the token.
import { readFileSync } from 'node:fs';

const TIMEOUT_MS = 30000;
// A web search probe can take the engine's whole 45-second search timeout, so it waits longer.
const SEARCH_TIMEOUT_MS = 60000;
const USAGE = [
  'Usage:',
  '  node tools/admin.mjs setup <file.json>',
  '  node tools/admin.mjs show <email>',
  '  node tools/admin.mjs notes <file.json>',
  '  node tools/admin.mjs show --account-id <id>',
  '  node tools/admin.mjs show --customer-id <id>',
  '  node tools/admin.mjs probe <engine> "<prompt>" [--plain] [--runs <1-5>]',
  '  node tools/admin.mjs trigger daily [YYYY-MM-DD] [--retry]',
  '  node tools/admin.mjs trigger cleanup',
  '  node tools/admin.mjs trigger digest [YYYY-MM-DD]',
  '  node tools/admin.mjs trigger monthly [YYYY-MM]',
  '  node tools/admin.mjs report-list [YYYY-MM]',
  '  node tools/admin.mjs report-preview <id>',
  '  node tools/admin.mjs report-send <id>',
  '  node tools/admin.mjs backfill [--welcome]',
  'Environment: ADMIN_API_TOKEN, LEGIBLE_BASE_URL (e.g. https://legibletechnologies.com)',
].join('\n');

function die(message) {
  console.error(message);
  process.exit(1);
}

const [command, arg, ...rest] = process.argv.slice(2);
if (!command || command === '--help' || command === '-h') {
  console.log(USAGE);
  process.exit(command ? 0 : 1);
}
const byFlag = command === 'show' && (arg === '--account-id' || arg === '--customer-id');
const retryFlag = command === 'trigger' && rest.includes('--retry');
const triggerArgs = rest.filter(a => a !== '--retry');
// The probe asks with web search unless --plain is given (Phase 12A-2). --search is still accepted and changes nothing.
// --runs <1-5> (Phase 12B) asks that many times at once. Each flag at most once, after the prompt, in any order.
let plainFlag = false;
let probeRuns;
let probeFlagsOk = command === 'probe' && rest.length >= 1;
if (command === 'probe') {
  const flags = rest.slice(1);
  const seen = new Set();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (seen.has(flag)) probeFlagsOk = false;
    seen.add(flag);
    if (flag === '--plain') plainFlag = true;
    else if (flag === '--search') { /* the default */ }
    else if (flag === '--runs' && /^[1-5]$/.test(flags[i + 1] || '')) probeRuns = Number(flags[++i]);
    else probeFlagsOk = false;
  }
}
const searchFlag = command === 'probe' && !plainFlag;
const extraOk = command === 'trigger' ? triggerArgs.length <= 1 && rest.length - triggerArgs.length <= 1
  : command === 'probe' ? probeFlagsOk : rest.length === (byFlag ? 1 : 0);
const backfillOk = command === 'backfill' && (arg === undefined || arg === '--welcome') && rest.length === 0;
const reportCommand = ['report-list', 'report-preview', 'report-send'].includes(command);
const reportOk = reportCommand && rest.length === 0 && (command === 'report-list' ? arg === undefined || /^\d{4}-\d{2}$/.test(arg) : /^[1-9]\d*$/.test(arg || ''));
if (reportCommand && !reportOk) die(command === 'report-list' ? 'report-list takes an optional month, YYYY-MM.' : `${command} takes a report id (a whole number; see report-list).`);
if (!backfillOk && !reportOk && (!['setup', 'notes', 'show', 'probe', 'trigger'].includes(command) || !arg || !extraOk)) die(USAGE);
if (arg === '--account-id' && !/^[1-9]\d*$/.test(rest[0])) die('--account-id takes a whole number.');
if (command === 'trigger' && arg === 'monthly' && retryFlag) die('--retry is for trigger daily only.');

const token = process.env.ADMIN_API_TOKEN || '';
if (!token) die('ADMIN_API_TOKEN is not set in the environment.');
let base;
try {
  base = new URL(process.env.LEGIBLE_BASE_URL || '');
} catch {
  die('LEGIBLE_BASE_URL is not set to a URL (e.g. https://legibletechnologies.com).');
}
const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) {
  die('Refusing to send the admin token over plain http. Use an https LEGIBLE_BASE_URL (http is allowed for localhost only).');
}

let path;
let body;
if (command === 'setup' || command === 'notes') {
  let raw;
  try {
    raw = readFileSync(arg, 'utf8');
  } catch (e) {
    die(`Cannot read ${arg}: ${e.code || e.message}`);
  }
  try {
    body = JSON.parse(raw);
  } catch (e) {
    die(`${arg} is not valid JSON: ${e.message}`);
  }
  path = command === 'notes' ? '/api/admin/notes' : '/api/admin/accounts';
} else if (command === 'backfill') {
  if (arg === '--welcome' && (base.protocol !== 'https:' || local)) {
    die('backfill --welcome emails customers sign-in links on LEGIBLE_BASE_URL, so it must be the real https site, not localhost. Run backfill without --welcome locally.');
  }
  body = arg === '--welcome' ? { welcome: true } : {};
  path = '/api/admin/backfill-accounts';
} else if (command === 'probe') {
  body = { engine: arg, prompt: rest[0], search: !plainFlag };
  if (probeRuns !== undefined) body.runs = probeRuns;
  path = '/api/admin/probe';
} else if (reportCommand) {
  if (command === 'report-list') body = arg === undefined ? { action: 'list' } : { action: 'list', month: arg };
  else body = { action: command === 'report-send' ? 'send' : 'preview', id: Number(arg) };
  path = '/api/admin/reports';
} else if (command === 'trigger') {
  body = { job: arg };
  if (triggerArgs.length) body[arg === 'monthly' ? 'month' : 'day'] = triggerArgs[0];
  if (retryFlag) body.retry = true;
  path = '/api/admin/trigger';
} else {
  if (arg === '--account-id') body = { accountId: Number(rest[0]) };
  else if (arg === '--customer-id') body = { customerId: rest[0] };
  else body = { email: arg };
  path = '/api/admin/account';
}

let res;
try {
  res = await fetch(new URL(path, base.origin), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error', // a followed redirect would resend the request as a GET, and the token to another host
    signal: AbortSignal.timeout(searchFlag ? SEARCH_TIMEOUT_MS : TIMEOUT_MS),
  });
} catch (e) {
  if (e.name === 'TimeoutError' || e.name === 'AbortError') die(`No answer from ${base.origin}${path} within ${(searchFlag ? SEARCH_TIMEOUT_MS : TIMEOUT_MS) / 1000} seconds.`);
  if (/redirect/i.test(`${e.message} ${e.cause?.message || ''}`)) {
    die(`${base.origin} answered with a redirect, which this tool does not follow. Set LEGIBLE_BASE_URL to the final address (for example with or without "www.").`);
  }
  die(`Request to ${base.origin}${path} failed: ${e.cause?.code || e.message}`);
}
const text = await res.text();
let out;
try {
  out = JSON.stringify(JSON.parse(text), null, 2);
} catch {
  out = `HTTP ${res.status}: the server did not answer with JSON (${text.length} bytes).`;
}
console.log(out);
if (!res.ok) {
  console.error(`HTTP ${res.status}`);
  process.exit(1);
}
