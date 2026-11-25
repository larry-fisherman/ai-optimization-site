// Renders the preview email. Model output is escaped and never injected as HTML.
export const BOOKING_URL = 'https://calendly.com/lucas-legibletechnologies';
// Phase 12A-2 (wording item 12A2-06): the two questions are asked with live web search.
export const DISCLAIMER = 'This is an automated preview, not a measurement. It shows how Claude, one AI assistant, answers with live web search. Other assistants may answer differently, and answers can be incomplete or wrong. It is not our full AI Visibility Audit.';
// The sources each answer listed (wording items 12A2-07 to 12A2-09), as text, never links: they come from model output.
export const SOURCES_HEADING = 'Sources Claude listed for this answer (shown as text, not links):';
export const NO_SOURCES = 'Claude listed no sources for this answer.';
export const siteAmongSources = yes => `Your website was among these sources: ${yes ? 'Yes' : 'No'}.`;
export const MAX_SOURCES = 10;
export const SUBJECT = 'Your automated AI visibility preview from Legible';
export const UNAVAILABLE = 'This part was unavailable this time.';

export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function truncateWords(s, max) {
  const words = String(s ?? '').trim().split(/\s+/).filter(Boolean);
  return words.length > max ? words.slice(0, max).join(' ') + ' …' : words.join(' ');
}

// Keep line breaks and bullets, drop markdown emphasis; still plain text (escaped later).
const cleanLines = (s, maxWords) => {
  const lines = String(s ?? '').replace(/\r/g, '').split('\n').map(l => l.replace(/^#+\s*/, '').replace(/\*\*/g, '').trim()).filter(Boolean);
  let left = maxWords;
  const out = [];
  for (const l of lines) {
    if (left <= 0) break;
    const t = truncateWords(l, left);
    left -= l.split(/\s+/).length;
    out.push(t);
  }
  return out;
};

// Splits the homepage note into a short paragraph and up to three "- " steps.
export function parseNote(text) {
  const para = [];
  const steps = [];
  for (const l of cleanLines(text, 200)) {
    const m = l.match(/^[-•*]\s+(.*)$/);
    if (m) steps.push(m[1]); else para.push(l);
  }
  return { summary: truncateWords(para.join(' '), 60), steps: steps.slice(0, 3) };
}

// d: { url, name, category, location, questionA, questionB, answerA, answerB, recognised, mentioned, listed, note,
// sourcesA, sourcesB, citedA, citedB } (sources: [{ url, domain, title }] of each answer, cited: whether the site is
// among them). answerA / answerB / note are null when that part failed; questionB is null when no category was found.
export function renderReport(d) {
  const H = t => ({ h: `<h2 style="font-size:16px;margin:20px 0 6px">${escapeHtml(t)}</h2>`, t: ['', t.toUpperCase()] });
  const html = [];
  const text = [];
  const heading = t => { const x = H(t); html.push(x.h); text.push(...x.t); };
  const para = s => { html.push(`<p style="margin:0 0 8px">${escapeHtml(s)}</p>`); text.push(s); };
  const quote = s => { html.push(`<p style="margin:0 0 8px;padding-left:10px;border-left:3px solid #ccc">${escapeHtml(s)}</p>`); text.push(`  ${s}`); };
  // An answer's sources: "domain: title" lines (the title left out when empty or the same as the domain), at most
  // MAX_SOURCES, as escaped text, then whether the site was among them.
  const sources = (list, cited) => {
    const items = (Array.isArray(list) ? list : []).filter(c => c && (c.domain || c.title)).slice(0, MAX_SOURCES).map(c => {
      const domain = typeof c.domain === 'string' ? c.domain : '';
      const title = typeof c.title === 'string' ? c.title.replace(/[\r\n]+/g, ' ').trim() : '';
      return domain && title && title !== domain ? `${domain}: ${title}` : domain || title;
    });
    if (!items.length) { para(NO_SOURCES); return; }
    para(SOURCES_HEADING);
    html.push('<ul style="margin:0 0 8px;padding-left:20px">' + items.map(i => `<li>${escapeHtml(i)}</li>`).join('') + '</ul>');
    text.push(...items.map(i => `- ${i}`));
    para(siteAmongSources(!!cited));
  };

  heading('What we asked Claude');
  para(`1. ${d.questionA}`);
  para(`2. ${d.questionB || 'We could not tell your business category from the homepage, so we did not ask this question.'}`);

  heading('What Claude said about you');
  if (d.answerA) {
    para(`Did Claude seem to recognise the business? ${d.recognised ? 'Yes' : 'No'} (a simple text check, not a verified fact).`);
    for (const l of cleanLines(d.answerA, 150)) quote(l);
    sources(d.sourcesA, d.citedA);
  } else para(UNAVAILABLE);

  heading(d.category ? `Does Claude recommend you for ${d.category}?` : 'Does Claude recommend you for your category?');
  if (!d.questionB) para('Skipped: no clear category was found on the homepage.');
  else if (!d.answerB) para(UNAVAILABLE);
  else {
    para(`Named in Claude's answer: ${d.mentioned ? 'Yes' : 'No'} (a simple text check).`);
    for (const l of cleanLines(d.answerB, 250)) quote(l);
    if (d.listed && d.listed.length) para(`Other names Claude listed. As listed by Claude, may be inaccurate: ${d.listed.join('; ')}`);
    sources(d.sourcesB, d.citedB);
  }

  heading('A short note on your homepage');
  const note = d.note ? parseNote(d.note) : null;
  if (!note) para(UNAVAILABLE);
  else {
    if (note.summary) para(note.summary);
    if (note.steps.length) {
      html.push('<ul style="margin:0 0 8px;padding-left:20px">' + note.steps.map(s => `<li>${escapeHtml(s)}</li>`).join('') + '</ul>');
      text.push(...note.steps.map(s => `- ${s}`));
    }
  }

  const site = escapeHtml(d.url);
  const out = [
    '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#111;max-width:600px">',
    `<p style="padding:10px 12px;background:#f3f4f6;border-radius:6px"><strong>${escapeHtml(DISCLAIMER)}</strong></p>`,
    `<p>Website reviewed: ${site}</p>`,
    ...html,
    `<p style="margin-top:24px">Want a proper look? <a href="${BOOKING_URL}">Book a consultation</a> with Legible.</p>`,
    '<p style="color:#555;font-size:13px">Legible Technologies. You received this because you requested a preview on our website. Questions or deletion requests: contact@legibletechnologies.com</p>',
    '</div>',
  ].join('\n');
  const plain = [DISCLAIMER, '', `Website reviewed: ${d.url}`, ...text, '', `Want a proper look? Book a consultation: ${BOOKING_URL}`, '',
    'Legible Technologies. You received this because you requested a preview on our website. Questions or deletion requests: contact@legibletechnologies.com'].join('\n');
  return { subject: SUBJECT, html: out, text: plain };
}
