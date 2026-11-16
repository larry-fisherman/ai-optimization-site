#!/usr/bin/env node
// Owner CLI for the Worker's /api/admin/* endpoints. Not deployed. No dependencies (Node 22+).
//
// Reads two values from the shell environment only, never from a file:
//   ADMIN_API_TOKEN    the bearer token set on that environment with `wrangler secret put ADMIN_API_TOKEN`
//   LEGIBLE_BASE_URL   the site to talk to: https://legibletechnologies.com, or http://localhost:8787 for
//                      `npx wrangler dev` (staging sits behind Cloudflare Access, which this tool cannot pass)
//
//   node tools/admin.mjs setup <file.json>   # create or update an account from a setup file (see tools/seed.example.json)
//   node tools/admin.mjs show <email>        # print that account's current setup
//   node tools/admin.mjs show --account-id <id>     # the same, by account id (when an address has several accounts)
//   node tools/admin.mjs show --customer-id <id>    # the same, by Stripe customer id
//   node tools/admin.mjs probe <engine> "<prompt>"  # ask one engine once (anthropic, openai, perplexity, gemini); stores nothing
//   node tools/admin.mjs trigger daily [YYYY-MM-DD]   # enqueue the day's checks now (only when TRACKING_ENABLED is "true");
//                                                     # the day is today (default) or yesterday, UTC
//   node tools/admin.mjs trigger daily [YYYY-MM-DD] --retry   # the same, and re-run that day's failed and skipped checks
//   node tools/admin.mjs trigger cleanup              # run the 03:00 cleanup and retention now
//   node tools/admin.mjs trigger digest [YYYY-MM-DD]  # send the owner's digest for that day (yesterday unless given; not a future day)
//
// Prints the server's JSON and exits 0 on a 2xx answer, 1 otherwise. Never prints the token.
import { readFileSync } from 'node:fs';

const TIMEOUT_MS = 30000;
const USAGE = [
  'Usage:',
  '  node tools/admin.mjs setup <file.json>',
  '  node tools/admin.mjs show <email>',
  '  node tools/admin.mjs show --account-id <id>',
  '  node tools/admin.mjs show --customer-id <id>',
  '  node tools/admin.mjs probe <engine> "<prompt>"',
  '  node tools/admin.mjs trigger daily [YYYY-MM-DD] [--retry]',
  '  node tools/admin.mjs trigger cleanup',
  '  node tools/admin.mjs trigger digest [YYYY-MM-DD]',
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
const extraOk = command === 'trigger' ? triggerArgs.length <= 1 && rest.length - triggerArgs.length <= 1 : rest.length === (byFlag || command === 'probe' ? 1 : 0);
if (!['setup', 'show', 'probe', 'trigger'].includes(command) || !arg || !extraOk) die(USAGE);
if (arg === '--account-id' && !/^[1-9]\d*$/.test(rest[0])) die('--account-id takes a whole number.');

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
if (command === 'setup') {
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
  path = '/api/admin/accounts';
} else if (command === 'probe') {
  body = { engine: arg, prompt: rest[0] };
  path = '/api/admin/probe';
} else if (command === 'trigger') {
  body = { job: arg };
  if (triggerArgs.length) body.day = triggerArgs[0];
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
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
} catch (e) {
  if (e.name === 'TimeoutError' || e.name === 'AbortError') die(`No answer from ${base.origin}${path} within ${TIMEOUT_MS / 1000} seconds.`);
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
