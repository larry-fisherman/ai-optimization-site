// Legible Worker: serves /api/* only. The site itself is static (see wrangler.jsonc).
import { jsonResponse } from './lib/http.js';
import { handleAudit } from './lib/audit.js';
import { handleCheckout, handleStripeWebhook } from './lib/checkout.js';
import { handleAdminAccounts, handleAdminAccount, handleAdminProbe } from './lib/admin.js';

export { jsonResponse };

const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

// POST endpoints must carry an Origin equal to this site's origin.
export function originAllowed(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  return origin === new URL(request.url).origin;
}

// Routes are filled in by later steps. Each entry: path -> { methods, handler, skipOrigin }.
export const routes = {
  '/api/audit': { methods: ['POST'], handler: (request, env, ctx) => handleAudit(request, env, ctx) },
  '/api/checkout': { methods: ['POST'], handler: (request, env, ctx) => handleCheckout(request, env, ctx) },
  // Authenticated by the Stripe-Signature header, not by Origin.
  '/api/stripe-webhook': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleStripeWebhook(request, env, ctx) },
  // Owner only (tools/admin.mjs): authenticated by the ADMIN_API_TOKEN bearer token, not by Origin.
  '/api/admin/accounts': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleAdminAccounts(request, env, ctx) },
  '/api/admin/account': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleAdminAccount(request, env, ctx) },
  '/api/admin/probe': { methods: ['POST'], skipOrigin: true, handler: (request, env, ctx) => handleAdminProbe(request, env, ctx) },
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
  return route.handler(request, env, ctx);
}

export async function cleanup(env, now = Date.now()) {
  const cutoff = now - RETENTION_MS;
  await env.DB.prepare('DELETE FROM audit_requests WHERE created_at < ?').bind(cutoff).run();
  await env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(now - 24 * 60 * 60 * 1000).run();
}

export default {
  fetch: handleRequest,
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(cleanup(env));
  },
};
