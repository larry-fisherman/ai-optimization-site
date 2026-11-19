// Resend REST client. The From address must be on a domain verified in Resend.
export const RESEND_URL = 'https://api.resend.com/emails';
export const DEFAULT_FROM = 'Legible <lucas@legibletechnologies.com>';

// `headers` (optional) adds request headers, for example Resend's Idempotency-Key, which makes Resend send a
// repeated request once (for 24 hours).
export async function sendEmail(env, { to, subject, html, text, headers }, fetchFn = fetch) {
  const res = await fetchFn(RESEND_URL, {
    method: 'POST',
    headers: { ...(headers || {}), Authorization: `Bearer ${env.RESEND_API_KEY || ''}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM || DEFAULT_FROM, to: [to], subject, html, text }),
  });
  if (!res.ok) throw new Error('resend_' + res.status);
}
