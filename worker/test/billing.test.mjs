// "How billing works" (lawyer's review, 2026-12-06; wording item 29-08): the same five facts, word for word, on the
// pricing page next to the plans, the thank-you page, the top of the terms and in the welcome email (both parts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BILLING_HEADING, BILLING_FACTS, BILLING_WORDS, PAGE_PORTAL_URL, billingBlockHtml,
} from '../lib/billing.js';
import { renderWelcomeEmail } from '../lib/checkout.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const block = html => {
  const m = html.match(/<!-- BEGIN shared:billing -->\n([\s\S]*?)\n\s*<!-- END shared:billing -->/);
  return m ? m[1] : null;
};
const lines = s => s.split('\n').map(l => l.trim()).filter(Boolean);
const words = html => html.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

test('the five facts are the ones the lawyer asked for', () => {
  assert.equal(BILLING_HEADING, 'How billing works');
  assert.deepEqual(BILLING_WORDS, [
    'You are billed monthly at your plan’s price, plus applicable tax.',
    'Your plan renews automatically every month until you cancel.',
    'You can cancel at any time online, in the Stripe customer portal: Manage or cancel your subscription.',
    'Cancelling stops the next renewal, and your plan stays active until the end of the month you have already paid for.',
    'Refunds are prorated and given on request, as our terms and refunds explain.',
  ]);
});

test('the pricing page, the thank-you page and the terms carry the same block, from billing.js', () => {
  const expected = lines(billingBlockHtml());
  for (const page of ['packages.html', 'pricing-thanks.html', 'terms.html']) {
    const b = block(read(page));
    assert.ok(b, `${page} has a shared:billing block`);
    assert.deepEqual(lines(b), expected, page);
    for (const w of [BILLING_HEADING, ...BILLING_WORDS]) assert.ok(words(b).includes(w), `${page}: ${w}`);
    assert.ok(b.includes(`href="${PAGE_PORTAL_URL}"`), `${page}: the live portal link`);
    assert.ok(b.includes('href="/terms#refunds"'), `${page}: the refunds link`);
  }
  // The portal link is the one in every page's footer.
  const footer = read('index.html').match(/href="(https:\/\/billing\.stripe\.com\/[^"]+)"/)[1];
  assert.equal(PAGE_PORTAL_URL, footer);
});

test('where each page has it: next to the plans, at the top of the terms, on the thank-you page', () => {
  const packages = read('packages.html');
  assert.ok(packages.indexOf('<!-- BEGIN shared:billing -->') > packages.indexOf('id="enterprise"'), 'after the plans');
  assert.ok(packages.indexOf('<!-- BEGIN shared:billing -->') < packages.indexOf('class="pricing__aside"'), 'before the notes under them');
  const terms = read('terms.html');
  assert.ok(terms.indexOf('<!-- BEGIN shared:billing -->') < terms.indexOf('Business customers in the United States'), 'at the top of the terms');
  assert.ok(terms.indexOf('<!-- BEGIN shared:billing -->') > terms.indexOf('Last updated:'));
});

test('the welcome email carries the same five facts in both parts', () => {
  const portal = 'https://billing.stripe.com/p/login/test_fake';
  const mail = renderWelcomeEmail('https://site.test/login#t=x', 'https://site.test/login', 'growth', { portal, site: 'https://site.test' });
  const text = mail.text.split('\n');
  const at = text.indexOf(BILLING_HEADING);
  assert.ok(at > 0, 'the heading');
  const items = text.slice(at + 1, at + 1 + BILLING_FACTS.length);
  assert.deepEqual(items.map(l => l.replace(/^- /, '').replace(/ \(https?:[^)]+\)/, '')), [...BILLING_WORDS]);
  assert.ok(items[2].includes(`(${portal})`) && items[4].includes('(https://site.test/terms#refunds)'));
  const html = words(mail.html);
  for (const w of [BILLING_HEADING, ...BILLING_WORDS]) assert.ok(html.includes(w), w);
  assert.ok(mail.html.includes(`href="${portal}"`) && mail.html.includes('href="https://site.test/terms#refunds"'));
  // No portal address configured: the words stay, without a link.
  const bare = renderWelcomeEmail('https://site.test/login#t=x', 'https://site.test/login', 'growth', { site: 'https://site.test' });
  assert.ok(bare.text.includes('- You can cancel at any time online, in the Stripe customer portal: Manage or cancel your subscription.'));
  assert.ok(!bare.html.includes('billing.stripe.com'));
});
