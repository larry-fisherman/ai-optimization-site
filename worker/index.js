// Legible Worker: serves /api/* only. The site itself is static (see wrangler.jsonc).
import { jsonResponse } from './lib/http.js';
import { handleAudit } from './lib/audit.js';
import { handleCheckout, handleStripeWebhook, handleAdminBackfill } from './lib/checkout.js';
import { handleAdminAccounts, handleAdminAccount, handleAdminProbe, handleAdminTrigger, handleAdminNotes, handleAdminReports } from './lib/admin.js';
import { enqueueMonthly } from './lib/monthly.js';
import { enqueueDaily, handleQueue, sendDigest, CRON_CLEANUP, CRON_DAILY } from './lib/pipeline.js';
import { cleanupTracking } from './lib/retention.js';
import {
  handleAuthRequest, handleAuthVerify, handleAuthLogout, handleAuthMe, requireSession,
  handleOwnerRequest, handleOwnerVerify, handleOwnerLogout, requireOwner,
} from './lib/auth.js';
import { handleOverview, handlePrompts, handleReports } from './lib/dashboard.js';
import { handleSources } from './lib/sources.js';
import { handleCrawlers, enqueueCrawlers } from './lib/crawlers.js';
import { handleSetupRead, handleSetupSave, handleSuggest, handleHelp } from './lib/self-serve.js';
import {
  handleOwnerMe, handleOwnerAccounts, handleOwnerAccount, handleOwnerSetup, handleOwnerViewAs, handleOwnerNotesRead,
  handleOwnerNotesSave, handleOwnerReports, handleOwnerReport, handleOwnerReportSend, handleOwnerToday,
  handleOwnerHelp, handleOwnerHelpResolve, handleOwnerBrandDomain, handleOwnerBrandName, handleOwnerAccountEngines,
  handleOwnerAccountChecks,
} from './lib/owner.js';

export { jsonResponse };

const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

// POST endpoints must carry an Origin equal to this site's origin.
export function originAllowed(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  return origin === new URL(request.url).origin;
}

// Routes are filled in by later steps. Each entry: path -> { methods, handler, skipOrigin, auth, owner }.
// `auth: true` means signed-in customers only: the router resolves the session cookie first, answers JSON 401
// without one (503 while SESSION_SECRET is unset) and passes the account to the handler as a fourth argument.
// The owner's "View as customer" session is a customer session marked read-only: an `auth: true` route that is
// not a GET answers it 403 owner_view_read_only.
// `owner: true` means the signed-in owner only (worker/lib/owner.js): the owner cookie and an owner session, 401
// without one (a customer session included), 503 while OWNER_EMAILS or SESSION_SECRET is empty; the handler gets
// { email } as its fourth argument. A route never has both flags.
export const routes = {
  '/api/audit': { methods: ['POST'], handler: (request, env, ctx) => handleAudit(request, env, ctx) },
  '/api/checkout': { methods: ['POST'], handler: (request, env, ctx) => handleCheckout(request, env, ctx) },
  // Authenticated by the Stripe-Signature header, not by Origin.
  '/api/stripe-webhook': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleStripeWebhook(request, env, ctx) },
  // Owner only (tools/admin.mjs): authenticated by the ADMIN_API_TOKEN bearer token, not by Origin.
  '/api/admin/accounts': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleAdminAccounts(request, env, ctx) },
  '/api/admin/account': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleAdminAccount(request, env, ctx) },
  '/api/admin/probe': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleAdminProbe(request, env, ctx) },
  '/api/admin/backfill-accounts': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleAdminBackfill(request, env, ctx) },
  '/api/admin/trigger': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleAdminTrigger(request, env, ctx, { cleanup }) },
  '/api/admin/notes': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleAdminNotes(request, env, ctx) },
  '/api/admin/reports': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleAdminReports(request, env, ctx) },
  // Customer sign-in (worker/lib/auth.js). The three POSTs are Origin-checked like every other POST.
  '/api/auth/request': { methods: ['POST'], handler: (request, env, ctx) => handleAuthRequest(request, env, ctx) },
  '/api/auth/verify': { methods: ['POST'], handler: (request, env, ctx) => handleAuthVerify(request, env, ctx) },
  '/api/auth/logout': { methods: ['POST'], handler: (request, env, ctx) => handleAuthLogout(request, env, ctx) },
  '/api/auth/me': { methods: ['GET'], auth: true, handler: (request, env, ctx, account) => handleAuthMe(request, env, ctx, { account }) },
  // The customer dashboard's read API (worker/lib/dashboard.js): signed-in customers only, scoped to their account.
  '/api/dashboard/overview': { methods: ['GET'], auth: true, handler: (request, env, ctx, account) => handleOverview(request, env, ctx, account) },
  '/api/dashboard/prompts': { methods: ['GET'], auth: true, handler: (request, env, ctx, account) => handlePrompts(request, env, ctx, account) },
  '/api/dashboard/reports': { methods: ['GET'], auth: true, handler: (request, env, ctx, account) => handleReports(request, env, ctx, account) },
  // "Why them, not me?" (worker/lib/sources.js, Phase 12E): the sources cited in answers that named others.
  '/api/dashboard/sources': { methods: ['GET'], auth: true, handler: (request, env, ctx, account) => handleSources(request, env, ctx, account) },
  // "Can AI crawlers read your site?" (worker/lib/crawlers.js, Phase 12G): the brand's latest weekly robots.txt result.
  '/api/dashboard/crawlers': { methods: ['GET'], auth: true, handler: (request, env, ctx, account) => handleCrawlers(request, env, ctx, account) },
  // The customer's own setup (worker/lib/self-serve.js, Phase 11A): signed-in customers only, scoped to their account.
  // Every POST is Origin-checked, and refused (403 owner_view_read_only) in the owner's "View as customer" session.
  '/api/dashboard/setup': {
    methods: ['GET', 'POST'],
    auth: true,
    handler: (request, env, ctx, account) => (request.method === 'POST' ? handleSetupSave : handleSetupRead)(request, env, ctx, account),
  },
  '/api/dashboard/suggest': { methods: ['POST'], auth: true, handler: (request, env, ctx, account) => handleSuggest(request, env, ctx, account) },
  '/api/dashboard/help': { methods: ['POST'], auth: true, handler: (request, env, ctx, account) => handleHelp(request, env, ctx, account) },
  // Owner sign-in (worker/lib/auth.js): the customer flow on its own endpoints, for OWNER_EMAILS only. Origin-checked.
  '/api/owner/auth/request': { methods: ['POST'], handler: (request, env, ctx) => handleOwnerRequest(request, env, ctx) },
  '/api/owner/auth/verify': { methods: ['POST'], handler: (request, env, ctx) => handleOwnerVerify(request, env, ctx) },
  '/api/owner/auth/logout': { methods: ['POST'], handler: (request, env, ctx) => handleOwnerLogout(request, env, ctx) },
  // The owner area's API (worker/lib/owner.js): the owner session only; every POST Origin-checked.
  '/api/owner/me': { methods: ['GET'], owner: true, handler: (request, env, ctx, owner) => handleOwnerMe(request, env, ctx, owner) },
  '/api/owner/accounts': { methods: ['GET'], owner: true, handler: (request, env, ctx, owner) => handleOwnerAccounts(request, env, ctx, owner) },
  '/api/owner/account': { methods: ['GET'], owner: true, handler: (request, env, ctx, owner) => handleOwnerAccount(request, env, ctx, owner) },
  '/api/owner/account/setup': { methods: ['POST'], owner: true, handler: (request, env, ctx, owner) => handleOwnerSetup(request, env, ctx, owner) },
  '/api/owner/account/engines': { methods: ['POST'], owner: true, handler: (request, env, ctx, owner) => handleOwnerAccountEngines(request, env, ctx, owner) },
  '/api/owner/account/checks': { methods: ['POST'], owner: true, handler: (request, env, ctx, owner) => handleOwnerAccountChecks(request, env, ctx, owner) },
  '/api/owner/view-as': { methods: ['POST'], owner: true, handler: (request, env, ctx, owner) => handleOwnerViewAs(request, env, ctx, owner) },
  '/api/owner/notes': {
    methods: ['GET', 'POST'],
    owner: true,
    handler: (request, env, ctx, owner) => (request.method === 'POST' ? handleOwnerNotesSave : handleOwnerNotesRead)(request, env, ctx, owner),
  },
  '/api/owner/reports': { methods: ['GET'], owner: true, handler: (request, env, ctx, owner) => handleOwnerReports(request, env, ctx, owner) },
  '/api/owner/report': { methods: ['GET'], owner: true, handler: (request, env, ctx, owner) => handleOwnerReport(request, env, ctx, owner) },
  '/api/owner/report/send': { methods: ['POST'], owner: true, handler: (request, env, ctx, owner) => handleOwnerReportSend(request, env, ctx, owner) },
  '/api/owner/today': { methods: ['GET'], owner: true, handler: (request, env, ctx, owner) => handleOwnerToday(request, env, ctx, owner) },
  // Help requests and "Change website" (Phase 11A-1).
  '/api/owner/help': { methods: ['GET'], owner: true, handler: (request, env, ctx, owner) => handleOwnerHelp(request, env, ctx, owner) },
  '/api/owner/help/resolve': { methods: ['POST'], owner: true, handler: (request, env, ctx, owner) => handleOwnerHelpResolve(request, env, ctx, owner) },
  '/api/owner/brand/domain': { methods: ['POST'], owner: true, handler: (request, env, ctx, owner) => handleOwnerBrandDomain(request, env, ctx, owner) },
  '/api/owner/brand/name': { methods: ['POST'], owner: true, handler: (request, env, ctx, owner) => handleOwnerBrandName(request, env, ctx, owner) },
};
// The endpoints registered in the Stripe dashboard use this spelling.
routes['/api/stripe/webhook'] = routes['/api/stripe-webhook'];

export async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) {
    return jsonResponse({ error: 'not_found' }, 404);
  }
  const route = routes[url.pathname];
  if (!route) return jsonResponse({ error: 'not_found' }, 404);
  if (!route.methods.includes(request.method)) {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: route.methods.join(', ') });
  }
  if (request.method === 'POST' && !route.skipOrigin && !originAllowed(request)) {
    return jsonResponse({ error: 'forbidden' }, 403);
  }
  if (route.owner) {
    const signedIn = await requireOwner(request, env, Date.now());
    if (signedIn.response) return signedIn.response;
    return route.handler(request, env, ctx, signedIn.owner);
  }
  if (!route.auth) return route.handler(request, env, ctx);
  const session = await requireSession(request, env, Date.now());
  if (session.response) return session.response;
  // The owner's "View as customer" session reads only: no customer write goes through it.
  if (request.method !== 'GET' && session.account.owner_view === 1) return jsonResponse({ error: 'owner_view_read_only' }, 403);
  return route.handler(request, env, ctx, session.account);
}

// Free preview rows left unfinished (Phase 12A-2, the preview queue, worker/lib/audit.js): still processing an hour
// after the request, or still pending a day after it, they are marked stale. A stale row still counts toward the
// requester's limits (only failed rows do not: an email may have gone out), the digest counts them for the owner,
// and a late final update still lands it as sent or failed. In the same batch as the old-row delete, so the cleanup
// is still two D1 calls. Phase 12B (migrations/0012_runs.sql): the hour is measured from claimed_at, the last claim
// (a redelivery may reclaim a row after 10 minutes, worker/lib/audit.js), or from the request on a row claimed before
// that migration.
const STALE_PROCESSING_MS = 60 * 60 * 1000;
const STALE_PENDING_MS = 24 * 60 * 60 * 1000;

export async function cleanup(env, now = Date.now()) {
  const cutoff = now - RETENTION_MS;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM audit_requests WHERE created_at < ?').bind(cutoff),
    env.DB.prepare(`UPDATE audit_requests SET status = 'stale'
      WHERE (status = 'processing' AND COALESCE(claimed_at, created_at) < ?) OR (status = 'pending' AND created_at < ?)`).bind(now - STALE_PROCESSING_MS, now - STALE_PENDING_MS),
  ]);
  await env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(now - 24 * 60 * 60 * 1000).run();
}

// The cron strings live in lib/pipeline.js: the Workers runtime refuses a named export from this entry file
// that is not a function or a handler object, so no string constant may be exported here.

// What each cron does. 06:00 UTC enqueues the day's checks. 03:00 UTC runs the audit cleanup, then the tracking
// retention, then the owner's digest (not sent while tracking is off and the day has no checks), and on the 2nd of
// the month (UTC) enqueues the monthly reports for the month before (one D1 query; the queue builds them); one of
// them failing does not stop the next. On Sundays (UTC) it then enqueues the week's AI crawler access checks, one
// message per brand (worker/lib/crawlers.js, Phase 12G; no cron trigger of its own). Returns the steps that ran.
export async function runScheduled(cron, env, now = Date.now(), deps = {}) {
  const ran = [];
  const step = async (name, fn) => {
    try {
      await fn();
      ran.push(name);
    } catch (e) {
      console.error('scheduled_failed', name, String((e && e.message) || 'error').split(':')[0].slice(0, 60));
    }
  };
  if (cron === CRON_DAILY) {
    await step('daily', () => enqueueDaily(env, now));
  } else if (cron === CRON_CLEANUP) {
    await step('cleanup', () => cleanup(env, now));
    await step('cleanupTracking', () => cleanupTracking(env, now));
    await step('digest', () => sendDigest(env, now, deps.fetch || fetch, undefined, { quietWhenOff: true }));
    if (new Date(now).getUTCDate() === 2) await step('monthly', () => enqueueMonthly(env, now));
    if (new Date(now).getUTCDay() === 0) await step('crawlers', () => enqueueCrawlers(env));
  } else {
    console.error('scheduled_unknown_cron');
  }
  return ran;
}

export default {
  fetch: handleRequest,
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(event.cron, env, event.scheduledTime || Date.now()));
  },
  // Queue consumer for the run queue and its dead-letter queue (worker/lib/pipeline.js).
  async queue(batch, env, ctx) {
    await handleQueue(batch, env, ctx);
  },
};
