// Rate limits and caps on D1. Only a salted hash of the IP is ever stored.

export async function hashIp(ip, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(`legible-ip-salt:${secret || ''}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(String(ip || 'unknown')));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Counts this attempt and returns true while the IP is within `limit` per hour.
export async function ipWithinLimit(db, ipHash, limit, now = Date.now()) {
  const hour = 3600 * 1000;
  const windowStart = Math.floor(now / hour) * hour;
  const row = await db.prepare(
    'INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1 RETURNING count'
  ).bind(`ip:${ipHash}`, windowStart).first();
  return (row?.count ?? 1) <= limit;
}

// Accepted requests for this normalised email. A request that failed to send does not count.
export async function emailCount(db, normalised) {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM audit_requests WHERE normalised_email = ? AND status != 'failed'").bind(normalised).first();
  return row?.n ?? 0;
}

// Accepted requests since the start of the current UTC day (protects the Anthropic budget).
export async function dailyCount(db, now = Date.now()) {
  const day = 24 * 3600 * 1000;
  const start = Math.floor(now / day) * day;
  const row = await db.prepare("SELECT COUNT(*) AS n FROM audit_requests WHERE created_at >= ? AND status != 'failed'").bind(start).first();
  return row?.n ?? 0;
}

export function intVar(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
