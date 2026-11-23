// The shared layout of Legible's customer emails (the monthly summary, the welcome and the sign-in email).
// Built for email clients, not browsers: tables for layout, a single 600px column, every style inline, a system
// font stack, no web fonts, no images, no JavaScript, no external CSS and no tracking pixel. The two small
// <style> blocks only stack columns on narrow screens and give dark-mode clients readable colours; a client that
// drops them still gets the light layout. Every value from data goes through escapeHtml; the only URLs are
// SITE_URL-based, fixed constants, or a sign-in link built by the caller from a request origin and a token.
// The free preview email (report.js renderReport) does not use this layout.
import { escapeHtml } from './report.js';

export const CONTACT_EMAIL = 'contact@legibletechnologies.com';
// The postal address in every footer (owner decision O29, Q10, 2026-11-23; the same address as terms.html and
// privacy.html, which must change with it).
export const POSTAL_ADDRESS = '7920 Minnetonka Blvd, St. Louis Park, MN 55426, United States';
export const DEFAULT_SITE_URL = 'https://legibletechnologies.com';

// The site's address for this environment: SITE_URL (one per block in wrangler.jsonc), the production site when unset.
export const siteUrl = env => String((env && env.SITE_URL) || DEFAULT_SITE_URL).replace(/\/+$/, '');
export const dashboardUrl = env => `${siteUrl(env)}/dashboard`;

// The brand colours of css/tokens.css as hex (email clients do not read the site's tokens). Raw Blue is used for
// fills only (the wordmark bar, dots), never for text; links and the button use blue-700 (6.7:1 with white).
export const C = Object.freeze({
  midnight: '#0A2540',
  night: '#071A2E',
  blue: '#3B82F6',
  blue700: '#1D4ED8',
  blue400: '#60A5FA',
  mist: '#E5E7EB',
  charcoal: '#1F2937',
  slate: '#4B5563',
  white: '#FFFFFF',
  page: '#EEF0F3',    // the outer background: Mist lightened, so the white card stands out softly
  tint: '#F5F8FC',    // panels and table headings: a faint Blue tint over white
  positive: '#EAF1FE', // a cell whose answer named or recognised the brand every day: Blue at about .1 over white
  line: '#E5E7EB',
  muted: '#4B5563',   // slate: 7.6:1 on white
  softOnDark: '#A9B4C2', // the wordmark's "Technologies" on Midnight (Mist at about .66)
  emptyDot: '#B8C2CF',
});

export const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const esc = escapeHtml;

// Narrow screens: tighter padding, stacked columns (.em-col), and the results table stacked (.rt-*).
// Class selectors only, so Gmail keeps the block.
const RESPONSIVE_CSS = `@media only screen and (max-width: 520px) {
  .em-pad { padding-left: 20px !important; padding-right: 20px !important; }
  .em-col { display: block !important; width: 100% !important; box-sizing: border-box !important; padding-left: 0 !important; padding-right: 0 !important; }
  .em-col-gap { padding-top: 12px !important; }
  .em-h1 { font-size: 24px !important; line-height: 30px !important; }
  .rt, .rt tbody, .rt tr, .rt td { display: block !important; width: 100% !important; box-sizing: border-box !important; }
  .rt .rt-head { display: none !important; }
  .rt-q { border-bottom: 0 !important; padding-bottom: 6px !important; }
  .rt-c { border-top: 0 !important; padding-top: 4px !important; padding-bottom: 4px !important; }
  .rt-last { padding-bottom: 14px !important; }
  .rt-lbl { display: inline !important; max-height: none !important; overflow: visible !important; font-size: 14px !important; line-height: 20px !important; }
}`;

// Dark-mode hints: Apple Mail and iOS Mail apply prefers-color-scheme; Outlook.com marks its dark mode with
// data-ogsc / data-ogsb. Kept in their own block, so a client that rejects one of these selectors still keeps
// the responsive block above.
const DARK_CSS = `@media (prefers-color-scheme: dark) {
  .em-body, .em-outer { background-color: ${C.night} !important; }
  .em-card { background-color: ${C.midnight} !important; }
  .em-tint, .em-pos { background-color: #10304F !important; }
  .em-text { color: ${C.mist} !important; }
  .em-muted { color: ${C.softOnDark} !important; }
  .em-link { color: ${C.blue400} !important; }
  .em-line { border-color: #24476B !important; }
  .em-mark { color: ${C.blue400} !important; }
}
[data-ogsc] .em-text { color: ${C.mist} !important; }
[data-ogsc] .em-muted { color: ${C.softOnDark} !important; }
[data-ogsc] .em-link, [data-ogsc] .em-mark { color: ${C.blue400} !important; }
[data-ogsb] .em-card { background-color: ${C.midnight} !important; }
[data-ogsb] .em-tint, [data-ogsb] .em-pos { background-color: #10304F !important; }`;

// --- Body pieces. Each takes plain text and escapes it. ---

export const h1 = text => `<h1 class="em-h1 em-text" style="margin:0 0 8px;font-family:${FONT};font-size:28px;line-height:34px;font-weight:700;color:${C.charcoal};mso-line-height-rule:exactly">${esc(text)}</h1>`;

export const h2 = text => `<h2 class="em-text" style="margin:32px 0 12px;font-family:${FONT};font-size:19px;line-height:26px;font-weight:700;color:${C.charcoal};mso-line-height-rule:exactly">${esc(text)}</h2>`;

export const eyebrow = text => `<p class="em-muted" style="margin:0 0 10px;font-family:${FONT};font-size:13px;line-height:18px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:${C.muted}">${esc(text)}</p>`;

export function p(text, { muted = false, small = false, strong = false, margin = '0 0 14px' } = {}) {
  const size = small ? 'font-size:14px;line-height:21px' : 'font-size:16px;line-height:25px';
  const cls = muted ? 'em-muted' : 'em-text';
  const color = muted ? C.muted : C.charcoal;
  return `<p class="${cls}" style="margin:${margin};font-family:${FONT};${size};${strong ? 'font-weight:600;' : ''}color:${color}">${esc(text)}</p>`;
}

// A list: ordered (1. 2. 3.) or not. The numbers are part of the text in a two-column table, so every client
// shows them the same way.
export function list(items, ordered = false) {
  const rows = items.map((item, i) => `<tr><td class="em-muted" valign="top" width="28" style="width:28px;padding:0 0 10px;font-family:${FONT};font-size:16px;line-height:25px;font-weight:600;color:${C.muted}">${ordered ? `${i + 1}.` : '&bull;'}</td><td class="em-text" valign="top" style="padding:0 0 10px;font-family:${FONT};font-size:16px;line-height:25px;color:${C.charcoal}">${esc(item)}</td></tr>`).join('');
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 6px">${rows}</table>`;
}

export const link = (href, text) => `<a class="em-link" href="${esc(href)}" target="_blank" style="color:${C.blue700};text-decoration:underline">${esc(text)}</a>`;

// A bulletproof button: a table cell carries the colour (Outlook pads it through mso-padding-alt); the link
// inside has the padding everywhere else, so the whole button is clickable.
export function button(href, label) {
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:8px 0 12px"><tr>
<td align="center" bgcolor="${C.blue700}" style="border-radius:8px;background-color:${C.blue700};mso-padding-alt:14px 28px">
<a href="${esc(href)}" target="_blank" style="display:inline-block;padding:14px 28px;font-family:${FONT};font-size:16px;line-height:20px;font-weight:700;color:${C.white};text-decoration:none;border-radius:8px">${esc(label)}</a>
</td></tr></table>`;
}

// The plain address under a button, for a client that blocks or breaks the button.
export const fallbackLink = (href, lead = 'If the button doesn’t work, copy this address into your browser:') =>
  `<p class="em-muted" style="margin:0 0 18px;font-family:${FONT};font-size:13px;line-height:20px;color:${C.muted}">${esc(lead)}<br><a class="em-link" href="${esc(href)}" target="_blank" style="color:${C.blue700};text-decoration:underline;word-break:break-all">${esc(href)}</a></p>`;

// A soft panel (the "How these results are made" box).
export const panel = inner => `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="em-tint em-line" bgcolor="${C.tint}" style="background-color:${C.tint};border:1px solid ${C.line};border-radius:10px;margin:0 0 8px"><tr><td style="padding:18px 20px">${inner}</td></tr></table>`;

export const divider = () => `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:28px 0 0"><tr><td class="em-line" style="border-top:1px solid ${C.line};font-size:0;line-height:0">&nbsp;</td></tr></table>`;

// --- The page ---

// The "Legible" wordmark as text (remote images are often blocked), with the brand's Blue bar for the mark.
function header(tag) {
  const right = tag
    ? `<td align="right" valign="middle" style="font-family:${FONT};font-size:13px;line-height:18px;color:${C.softOnDark}">${esc(tag)}</td>`
    : '';
  return `<tr><td class="em-pad" bgcolor="${C.midnight}" style="background-color:${C.midnight};padding:22px 36px;border-radius:12px 12px 0 0">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
<td valign="middle"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
<td width="6" bgcolor="${C.blue}" style="width:6px;background-color:${C.blue};border-radius:2px;font-size:0;line-height:0">&nbsp;</td>
<td width="10" style="width:10px;font-size:0;line-height:0">&nbsp;</td>
<td valign="middle" style="font-family:${FONT};font-size:22px;line-height:28px;font-weight:700;letter-spacing:-.01em;color:${C.white};mso-line-height-rule:exactly">Legible <span style="font-size:13px;font-weight:500;letter-spacing:.02em;color:${C.softOnDark}">Technologies</span></td>
</tr></table></td>
${right}
</tr></table>
</td></tr>`;
}

function footer({ why, dashboard }) {
  const line = (inner, last) => `<p class="em-muted" style="margin:0 0 ${last ? 0 : 6}px;font-family:${FONT};font-size:13px;line-height:20px;color:${C.muted}">${inner}</p>`;
  return `<tr><td class="em-pad" style="padding:22px 36px 8px">
${line(`<strong>Legible Technologies</strong> &middot; ${link(`mailto:${CONTACT_EMAIL}`, CONTACT_EMAIL)}`)}
${line(esc(POSTAL_ADDRESS))}
${line(`Your dashboard: ${link(dashboard, dashboard)}`)}
${line(esc(why), true)}
</td></tr>`;
}

// The whole HTML document. `body` is HTML built from the pieces above (already escaped); `title`, `preheader`,
// `tag` and `why` are plain text; `dashboard` is a SITE_URL-based address.
export function emailHtml({ title, preheader, tag = '', body, why, dashboard }) {
  // The preheader shows in the inbox list and nowhere in the message. Filler after it keeps the client from
  // pulling body text into the preview line.
  const filler = '&#847;&zwnj;&nbsp;'.repeat(40);
  return `<!doctype html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${esc(title)}</title>
<!--[if mso]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->
<style>
${RESPONSIVE_CSS}
</style>
<style>
${DARK_CSS}
</style>
</head>
<body class="em-body" style="margin:0;padding:0;width:100%;background-color:${C.page};-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${C.page};opacity:0">${esc(preheader)}${filler}</div>
<table role="presentation" class="em-outer" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${C.page}" style="background-color:${C.page}">
<tr><td align="center" style="padding:28px 10px">
<!--[if mso]><table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" align="center"><tr><td><![endif]-->
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;margin:0 auto">
${header(tag)}
<tr><td class="em-card em-pad" bgcolor="${C.white}" style="background-color:${C.white};padding:36px 36px 32px;border-radius:0 0 12px 12px">
${body}
</td></tr>
${footer({ why, dashboard })}
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
}

// The plain-text footer, matching the HTML one.
export const textFooter = ({ why, dashboard }) => ['--', 'Legible Technologies', POSTAL_ADDRESS, `Your dashboard: ${dashboard}`, `Questions: ${CONTACT_EMAIL}`, why];
