// Small blocklist of throwaway-mail domains. Not exhaustive; extend as abuse shows up.
export const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org', 'sharklasers.com',
  'grr.la', 'guerrillamailblock.com', '10minutemail.com', '10minutemail.net', 'temp-mail.org',
  'tempmail.com', 'tempmail.net', 'tempmailo.com', 'throwawaymail.com', 'yopmail.com', 'yopmail.net',
  'yopmail.fr', 'trashmail.com', 'trashmail.net', 'getnada.com', 'nada.email', 'dispostable.com',
  'maildrop.cc', 'fakeinbox.com', 'mailnesia.com', 'mintemail.com', 'mohmal.com', 'emailondeck.com',
  'spamgourmet.com', 'moakt.com', 'mytemp.email', 'tempinbox.com', 'burnermail.io', 'discard.email',
  'mailcatch.com', 'inboxkitten.com', 'tempr.email', 'dropmail.me', 'harakirimail.com', 'mail.tm',
]);

export function isDisposable(domain) {
  const d = String(domain || '').toLowerCase();
  if (DISPOSABLE_DOMAINS.has(d)) return true;
  // also catch subdomains of a listed domain
  for (const listed of DISPOSABLE_DOMAINS) if (d.endsWith('.' + listed)) return true;
  return false;
}
