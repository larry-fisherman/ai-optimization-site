// Legible Worker: serves /api/* only. The site itself is static (see wrangler.jsonc).
import { jsonResponse } from './lib/http.js';
import { handleAudit } from './lib/audit.js';
import { handleCheckout, handleStripeWebhook, handleAdminBackfill } from './lib/checkout.js';
import { handleAdminAccounts, handleAdminAccount, handleAdminProbe, handleAdminTrigger, handleAdminNotes, handleAdminReports } from './lib/admin.js';
import { enqueueMonthly } from './lib/monthly.js';
import { enqueueDaily, handleQueue, sendDigest, CRON_CLEANUP, CRON_DAILY } from './lib/pipeline.js';
import { cleanupTracking } from './lib/retention.js';
import { handleAuthRequest, handleAuthVerify, handleAuthLogout, handleAuthMe, requireSession } from './lib/auth.js';
import { handleOverview, handlePrompts, handleReports } from './lib/dashboard.js';

export { jsonResponse };

const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

// POST endpoints must carry an Origin equal to this site's origin.
export function originAllowed(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  return origin === new URL(request.url).origin;
}

// Routes are filled in by later steps. Each entry: path -> { methods, handler, skipOrigin, auth }.
// `auth: true` means signed-in customers only: the router resolves the session cookie first, answers JSON 401
// without one (503 while SESSION_SECRET is unset) and passes the account to the handler as a fourth argument.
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
  if (!route.auth) return route.handler(request, env, ctx);
  const session = await requireSession(request, env, Date.now());
  if (session.response) return session.response;
  return route.handler(request, env, ctx, session.account);
}

export async function cleanup(env, now = Date.now()) {
  const cutoff = now - RETENTION_MS;
  await env.DB.prepare('DELETE FROM audit_requests WHERE created_at < ?').bind(cutoff).run();
  await env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(now - 24 * 60 * 60 * 1000).run();
}

// The cron strings live in lib/pipeline.js: the Workers runtime refuses a named export from this entry file
// that is not a function or a handler object, so no string constant may be exported here.

// What each cron does. 06:00 UTC enqueues the day's checks. 03:00 UTC runs the audit cleanup, then the tracking
// retention, then the owner's digest (not sent while tracking is off and the day has no checks), and on the 2nd of
// the month (UTC) enqueues the monthly reports for the month before (one D1 query; the queue builds them); one of
// them failing does not stop the next. Returns the steps that ran.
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
