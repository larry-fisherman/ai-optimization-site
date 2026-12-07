// "How billing works" (lawyer's review, 2026-12-06; wording item 29-08): five facts about price, renewal, cancelling and
// refunds, word for word the same in four places: the pricing page next to the plans, the thank-you page, the top of the
// terms, and the welcome email. The three pages carry them in an identical `<!-- BEGIN shared:billing -->` block (static
// HTML: no build step), and worker/test/billing.test.mjs pins every place to this list. Change the words here, then
// copy the rendered block (billingBlockHtml) into packages.html, pricing-thanks.html and terms.html.
// No price, plan or day count is named, so the block is the same for every plan.
import { FONT, C, link as emailLink } from './email-layout.js';
import { escapeHtml } from './report.js';

export const BILLING_HEADING = 'How billing works';
// The live Stripe customer portal login, as on every page's footer (STRIPE_PORTAL_URL in production).
export const PAGE_PORTAL_URL = 'https://billing.stripe.com/p/login/8x2aEW9sYaf0cYd6Q3gQE00';
export const TERMS_REFUNDS_PATH = '/terms#refunds';

// Each fact: `before`, then optionally a link (`link` text to `href`: 'portal' or 'refunds'), then `after`.
export const BILLING_FACTS = Object.freeze([
  Object.freeze({ before: 'You are billed monthly at your plan’s price, plus applicable tax.' }),
  Object.freeze({ before: 'Your plan renews automatically every month until you cancel.' }),
  Object.freeze({ before: 'You can cancel at any time online, in the Stripe customer portal: ', link: 'Manage or cancel your subscription', href: 'portal', after: '.' }),
  Object.freeze({ before: 'Cancelling stops the next renewal, and your plan stays active until the end of the month you have already paid for.' }),
  Object.freeze({ before: 'Refunds are prorated and given on request, as our ', link: 'terms and refunds', href: 'refunds', after: ' explain.' }),
]);

// A fact as plain words (the link's text in place).
export const factWords = f => `${f.before}${f.link || ''}${f.after || ''}`;
export const BILLING_WORDS = Object.freeze(BILLING_FACTS.map(factWords));

const hrefFor = (f, { portal, refunds }) => (f.href === 'portal' ? portal : refunds);

// The pages' block, exactly as it sits between the shared:billing markers.
export function billingBlockHtml({ portal = PAGE_PORTAL_URL, refunds = TERMS_REFUNDS_PATH } = {}) {
  const item = f => {
    if (!f.link) return `    <li>${escapeHtml(f.before)}</li>`;
    const rel = f.href === 'portal' ? ' rel="noopener"' : '';
    return `    <li>${escapeHtml(f.before)}<a href="${escapeHtml(hrefFor(f, { portal, refunds }))}"${rel}>${escapeHtml(f.link)}</a>${escapeHtml(f.after || '')}</li>`;
  };
  return [
    '<div class="billing">',
    `  <h2 class="billing__title" id="how-billing-works">${escapeHtml(BILLING_HEADING)}</h2>`,
    '  <ul class="billing__list">',
    ...BILLING_FACTS.map(item),
    '  </ul>',
    '</div>',
  ].join('\n');
}

// The welcome email's text part: the heading and one "- " line per fact, each link's address in brackets after its
// text. Without a portal address (STRIPE_PORTAL_URL unset) that fact keeps its words and has no address.
export function billingTextLines({ portal = '', refunds }) {
  return [BILLING_HEADING, ...BILLING_FACTS.map(f => {
    if (!f.link) return `- ${f.before}`;
    const href = hrefFor(f, { portal, refunds });
    return `- ${f.before}${f.link}${href ? ` (${href})` : ''}${f.after || ''}`;
  })];
}

// The welcome email's HTML part: an h2 and a bulleted table (the layout's list style), links in the layout's style.
export function billingEmailHtml({ portal = '', refunds }) {
  const cell = f => {
    if (!f.link) return escapeHtml(f.before);
    const href = hrefFor(f, { portal, refunds });
    return `${escapeHtml(f.before)}${href ? emailLink(href, f.link) : escapeHtml(f.link)}${escapeHtml(f.after || '')}`;
  };
  const rows = BILLING_FACTS.map(f => `<tr><td class="em-muted" valign="top" width="28" style="width:28px;padding:0 0 10px;font-family:${FONT};font-size:16px;line-height:25px;font-weight:600;color:${C.muted}">&bull;</td><td class="em-text" valign="top" style="padding:0 0 10px;font-family:${FONT};font-size:16px;line-height:25px;color:${C.charcoal}">${cell(f)}</td></tr>`).join('');
  return `<h2 class="em-text" style="margin:28px 0 12px;font-family:${FONT};font-size:19px;line-height:26px;font-weight:700;color:${C.charcoal};mso-line-height-rule:exactly">${escapeHtml(BILLING_HEADING)}</h2>\n`
    + `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 6px">${rows}</table>`;
}
