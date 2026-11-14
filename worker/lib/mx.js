// Does the email domain have a mail server? One DNS-over-HTTPS MX lookup, before any paid work.
// Answers true (can receive), false (no mail server: NXDOMAIN, no MX, or a null MX "0 ."),
// or null when the lookup itself failed, so a DNS hiccup never blocks a real visitor.
export const DOH_URL = 'https://cloudflare-dns.com/dns-query';
const TIMEOUT_MS = 3000;
const MX_TYPE = 15;

export async function hasMailServer(domain, fetchFn = fetch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchFn(`${DOH_URL}?name=${encodeURIComponent(domain)}&type=MX`, {
      headers: { Accept: 'application/dns-json' },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.Status === 3) return false; // NXDOMAIN: the domain does not exist
    if (data.Status !== 0) return null;  // SERVFAIL and friends: unknown, let it through
    const hosts = (data.Answer || [])
      .filter(a => a.type === MX_TYPE)
      .map(a => String(a.data || '').trim().split(/\s+/).pop().replace(/\.$/, ''));
    return hosts.some(h => h.length > 0);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
