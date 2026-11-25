// The setup rules shared by the customer's guided setup and question editor (js/app/setup.js, Phase 11A-2) and the
// owner area's setup form (js/app/owner-data.js imports them from here), so both screens check the same rules: the
// limits, the model built from GET /api/dashboard/setup (or GET /api/owner/account), the domain and name as the
// Worker stores them, the client-side checks, the request bodies, the wizard's per-step checks, merging suggested
// questions, and the Worker's answers in words for customers.
//
// No request and no page access: each function takes values and returns values, so the Node tests in
// worker/test/setup-data.test.mjs and owner-app.test.mjs can run them. This file is in the `no_api` list of
// tests/test_site.py. The checks mirror worker/lib/validate.js, plans.js and self-serve.js for quick feedback only:
// the Worker checks everything again, and its answer is the one that counts.
import { cleanCheckDays, checkDaysWords, checkDayOr } from './chart.js';

export const PROMPT_KINDS = Object.freeze(['category', 'brand']);
export const MAX_NAME = 80;
export const MAX_PROMPT = 200;
export const MIN_ALIAS = 3;
export const MAX_ALIASES = 10;
export const MAX_HELP_MESSAGE = 1000;
export const HELP_TOPICS = Object.freeze(['setup', 'questions', 'website', 'other']);
// At most this many suggested questions are ticked for the customer at the start (D14).
export const MAX_PRESELECTED = 10;
export const WIZARD_STEPS = 4;
// What a customer calls each kind of question (D19).
export const CUSTOMER_KIND_LABELS = Object.freeze({ category: 'About your field', brand: 'About your business' });

// --- The model ---

const joinAliases = list => (Array.isArray(list) ? list.join(', ') : '');
export const splitAliases = text => String(text ?? '').split(',').map(s => s.trim()).filter(Boolean);

// The form's model from GET /api/owner/account or GET /api/dashboard/setup: brands with their prompts and
// competitors, aliases as typed text, and the brand's category and location ('' when none).
export function setupModel(data) {
  return (data && Array.isArray(data.brands) ? data.brands : []).map(b => ({
    name: b.name || '',
    domain: b.domain || '',
    aliases: joinAliases(b.aliases),
    category: b.category || '',
    location: b.location || '',
    prompts: (b.prompts || []).map(p => ({ kind: PROMPT_KINDS.includes(p.kind) ? p.kind : 'category', text: p.text || '' })),
    competitors: (b.competitors || []).map(c => ({ name: c.name || '', aliases: joinAliases(c.aliases) })),
  }));
}

// A question beyond the plan's question limit (Phase 12A): kept, but not checked until the account is within it.
export const PAUSED_TEXT = 'Paused: over your plan’s limit';

// The setup's words for when checks run (Phase 12A-3). `checkDays` is the overview's: null (every day: Growth, Pro
// and Enterprise) gives the approved every-day wording unchanged; a list of UTC weekdays (Starter, [1, 3, 5]) gives
// wording items 12A3-10 to 12A3-16, which name those days.
export function setupScheduleText(checkDays) {
  const days = cleanCheckDays(checkDays);
  if (!days) {
    return {
      lede: 'Tell us about your business and choose the questions to put to the AI assistants every day. It takes a few minutes.',
      questions: 'Choose the questions to put to the AI assistants every day. Edit any of them, or add your own. Questions about your field show whether the assistants name you; questions about your business show whether they recognise you.',
      tick: (kind, n) => `Check this question every day (${kind}, question ${n})`,
      start: 'Your first checks run at the next daily run (06:00 UTC), and results appear here after it.',
      rule: 'Changes apply from the next daily check (06:00 UTC). A question you remove stops being checked straight away; its past results stay in Results by question until they are 90 days old.',
      brandAdded: 'Brand added. Its questions are checked from the next daily check.',
      saved: 'Saved. Your changes apply from the next daily check.',
    };
  }
  const on = `on ${checkDaysWords(days)}`;
  const next = checkDayOr(days);
  return {
    lede: `Tell us about your business and choose the questions to put to the AI assistants ${on}. It takes a few minutes.`,
    questions: `Choose the questions to put to the AI assistants ${on}. Edit any of them, or add your own. Questions about your field show whether the assistants name you; questions about your business show whether they recognise you.`,
    tick: (kind, n) => `Check this question ${on} (${kind}, question ${n})`,
    start: `Your first checks run at 06:00 UTC on the next ${next}, and results appear here after them.`,
    rule: `Changes apply from the next check (06:00 UTC on the next ${next}). A question you remove stops being checked straight away; its past results stay in Results by question until they are 90 days old.`,
    brandAdded: `Brand added. Its questions are checked from the next check, on a ${next}.`,
    saved: `Saved. Your changes apply from the next check, on a ${next}.`,
  };
}

// The customer's model: setupModel plus each brand's id (to match its removed questions) and whether its name and
// website are locked (only Legible changes them once the account is set up, D16 as amended). A question the
// Worker marks `checked: false` (over the plan's limit) carries `paused: true`; the flag is never sent back.
export function customerModel(data) {
  const list = data && Array.isArray(data.brands) ? data.brands : [];
  return setupModel(data).map((b, i) => {
    const fields = Array.isArray(list[i].lockedFields) ? list[i].lockedFields : [];
    const given = Array.isArray(list[i].prompts) ? list[i].prompts : [];
    const prompts = b.prompts.map((p, j) => (given[j] && given[j].checked === false ? { ...p, paused: true } : p));
    return { ...b, prompts, id: Number.isInteger(list[i].id) ? list[i].id : null, nameLocked: fields.includes('name'), domainLocked: fields.includes('domain') };
  });
}

export const emptyBrand = () => ({ name: '', domain: '', aliases: '', category: '', location: '', prompts: [], competitors: [] });
export const emptyPrompt = () => ({ kind: 'category', text: '' });
export const emptyCompetitor = () => ({ name: '', aliases: '' });

// Prompts counted across every brand, as the plan limit counts them.
export const promptCount = model => (model || []).reduce((n, b) => n + (b.prompts || []).length, 0);

// A deep copy of a model, for "Undo changes" and for comparing.
export const copyModel = model => (model || []).map(b => ({
  ...b, prompts: (b.prompts || []).map(p => ({ ...p })), competitors: (b.competitors || []).map(c => ({ ...c })),
}));

// One brand as the Worker takes it in `brands`. Category and location are always sent: '' clears one.
export function brandBody(b) {
  return {
    name: String(b.name ?? '').trim(),
    domain: String(b.domain ?? '').trim(),
    aliases: splitAliases(b.aliases),
    category: String(b.category ?? '').trim(),
    location: String(b.location ?? '').trim(),
    prompts: (b.prompts || []).map(p => ({ kind: p.kind, text: String(p.text ?? '').trim() })),
    competitors: (b.competitors || []).map(c => ({ name: String(c.name ?? '').trim(), aliases: splitAliases(c.aliases) })),
  };
}

// The body for POST /api/dashboard/setup: `version` (the setup's version as loaded, null before the first save) and
// `brands`, and nothing else (any other field is refused).
export function setupRequest(version, model) {
  return { version: version ?? null, brands: (model || []).map(brandBody) };
}

// Whether two models would save the same thing (so "Save changes" and "Undo changes" have something to do).
export const sameModel = (a, b) => JSON.stringify((a || []).map(brandBody)) === JSON.stringify((b || []).map(brandBody));

// --- Names and websites as the Worker stores them ---

const clean = v => String(v ?? '').replace(/\s+/g, ' ').trim();
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
// A brand name as the Worker stores it (whitespace collapsed and trimmed), or null when it is not 1 to 80 characters.
export function brandNameOf(v) {
  const name = clean(v);
  return name.length >= 1 && name.length <= MAX_NAME ? name : null;
}
// The domain as the Worker stores it: no scheme, path or leading "www.", lowercased. null when it is not one.
export function domainOf(v) {
  const host = String(v ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '').replace(/^www\./, '');
  return host.length >= 4 && host.length <= 253 && DOMAIN.test(host) ? host : null;
}
function aliasProblem(text) {
  const list = splitAliases(text);
  if (list.length > MAX_ALIASES) return `at most ${MAX_ALIASES} other spellings`;
  const short = list.find(a => clean(a).length < MIN_ALIAS || clean(a).length > MAX_NAME);
  return short ? `“${short}” must be ${MIN_ALIAS} to ${MAX_NAME} characters` : null;
}

// --- The owner's setup form: every problem, in the order of the form ---

// Problems the owner's form can see before it saves, in the order of the form: [{ where, message }], [] when none.
// `limits` is the account's { prompts, brands, competitors }.
export function setupProblems(model, limits) {
  const out = [];
  const add = (where, message) => out.push({ where, message });
  const list = model || [];
  if (limits && list.length > limits.brands) add('Brands', `${list.length} brands; the plan allows ${limits.brands}.`);
  const total = promptCount(list);
  if (limits && total > limits.prompts) add('Questions', `${total} questions; the plan allows ${limits.prompts} across all brands.`);
  const domains = new Set();
  list.forEach((b, i) => {
    const where = `Brand ${i + 1}${clean(b.name) ? ` (${clean(b.name)})` : ''}`;
    const name = clean(b.name);
    if (name.length < 1 || name.length > MAX_NAME) add(where, `The name must be 1 to ${MAX_NAME} characters.`);
    const domain = domainOf(b.domain);
    if (!domain) add(where, 'The domain must be a site address such as brand.com.');
    else if (domains.has(domain)) add(where, `Another brand already has the domain ${domain}.`);
    else domains.add(domain);
    const aliases = aliasProblem(b.aliases);
    if (aliases) add(where, `Other spellings: ${aliases}.`);
    if (clean(b.category).length > MAX_NAME) add(where, `What the business does must be at most ${MAX_NAME} characters.`);
    if (clean(b.location).length > MAX_NAME) add(where, `Where its customers are must be at most ${MAX_NAME} characters.`);
    const seen = new Set();
    b.prompts.forEach((p, j) => {
      const text = clean(p.text);
      if (!PROMPT_KINDS.includes(p.kind)) add(`${where}, question ${j + 1}`, 'Choose what the question is about.');
      if (text.length < 1 || text.length > MAX_PROMPT) add(`${where}, question ${j + 1}`, `The question must be 1 to ${MAX_PROMPT} characters.`);
      else if (seen.has(`${p.kind}\n${text}`)) add(`${where}, question ${j + 1}`, 'The same question is listed twice.');
      seen.add(`${p.kind}\n${text}`);
    });
    if (limits && b.competitors.length > limits.competitors) add(where, `${b.competitors.length} competitors; the plan allows ${limits.competitors} per brand.`);
    const names = new Set();
    b.competitors.forEach((c, j) => {
      const cname = clean(c.name);
      if (cname.length < 1 || cname.length > MAX_NAME) add(`${where}, competitor ${j + 1}`, `The name must be 1 to ${MAX_NAME} characters.`);
      else if (names.has(cname.toLowerCase())) add(`${where}, competitor ${j + 1}`, 'The same competitor is listed twice.');
      names.add(cname.toLowerCase());
      const ca = aliasProblem(c.aliases);
      if (ca) add(`${where}, competitor ${j + 1}`, `Other spellings: ${ca}.`);
    });
  });
  return out;
}

// --- The customer's screens: problems by field, so each shows beside its field ---
// Each check returns [{ field, message }]. Fields: 'name', 'domain', 'category', 'location', 'aliases' for the
// business; 'questions' (the list as a whole) and 'question:<i>' for questions; 'competitors' and
// 'competitor:<i>:name' / 'competitor:<i>:aliases' for competitors.

const ALIASES_MESSAGE = `Separate other names with commas. Each needs ${MIN_ALIAS} to ${MAX_NAME} characters, and you can list up to ${MAX_ALIASES}.`;

// A brand's details. `requireCategory`: the guided setup asks for what the business does (it fills the suggested
// questions); in the editor it may be left empty. `otherDomains`: the websites of the account's other brands.
export function businessProblems(b, { requireCategory = false, otherDomains = [] } = {}) {
  const out = [];
  const add = (field, message) => out.push({ field, message });
  if (!brandNameOf(b && b.name)) add('name', `Enter the business name, up to ${MAX_NAME} characters.`);
  const domain = domainOf(b && b.domain);
  if (!domain) add('domain', 'Enter the website address, for example yourbusiness.com.');
  else if (otherDomains.map(domainOf).includes(domain)) add('domain', 'Another of your brands already uses this website.');
  const category = clean(b && b.category);
  if (requireCategory && !category) add('category', 'Say what the business does, in a few words.');
  else if (category.length > MAX_NAME) add('category', `Keep this to ${MAX_NAME} characters or fewer.`);
  if (clean(b && b.location).length > MAX_NAME) add('location', `Keep this to ${MAX_NAME} characters or fewer.`);
  if (aliasProblem(b && b.aliases)) add('aliases', ALIASES_MESSAGE);
  return out;
}

// A brand's questions. `room`: how many questions this list may hold (the plan's limit less the other brands'
// questions); `required`: at least one is needed (a first setup, or a new brand).
export function questionProblems(prompts, { room = Infinity, required = false } = {}) {
  const out = [];
  const list = prompts || [];
  if (required && !list.length) out.push({ field: 'questions', message: 'Choose or add at least one question.' });
  if (list.length > room) {
    const over = list.length - room;
    out.push({ field: 'questions', message: `Your plan has room for ${Math.max(0, room)} more ${room === 1 ? 'question' : 'questions'} across all your brands. Remove ${over} to continue.` });
  }
  const seen = new Set();
  list.forEach((p, i) => {
    const text = clean(p.text);
    if (!PROMPT_KINDS.includes(p.kind)) out.push({ field: `question:${i}`, message: 'Choose what the question is about.' });
    else if (text.length < 1 || text.length > MAX_PROMPT) out.push({ field: `question:${i}`, message: `Write the question in 1 to ${MAX_PROMPT} characters.` });
    else if (seen.has(`${p.kind}\n${text}`)) out.push({ field: `question:${i}`, message: 'This question is already in the list.' });
    seen.add(`${p.kind}\n${text}`);
  });
  return out;
}

// A brand's competitors, at most `max` (the plan's limit per brand).
export function competitorProblems(competitors, max = Infinity) {
  const out = [];
  const list = competitors || [];
  if (list.length > max) out.push({ field: 'competitors', message: `Your plan allows up to ${max} competitors for each brand.` });
  const names = new Set();
  list.forEach((c, i) => {
    const name = clean(c.name);
    if (name.length < 1 || name.length > MAX_NAME) out.push({ field: `competitor:${i}:name`, message: `Enter the competitor’s name, up to ${MAX_NAME} characters.` });
    else if (names.has(name.toLowerCase())) out.push({ field: `competitor:${i}:name`, message: 'This competitor is already listed.' });
    names.add(name.toLowerCase());
    if (aliasProblem(c.aliases)) out.push({ field: `competitor:${i}:aliases`, message: ALIASES_MESSAGE });
  });
  return out;
}

// The guided setup's draft: { brand (a model brand whose prompts are the chosen questions), choices: [{ kind, text,
// source, selected }] }. The questions sent are the chosen ones.
export const chosenPrompts = choices => (choices || []).filter(c => c.selected).map(c => ({ kind: c.kind, text: c.text }));

// Whether a wizard step may move on: its problems ([] when it can). `ctx`: { room (questions the plan has room
// for), competitors (the plan's limit per brand), otherDomains }. Step 4 checks everything again.
export function wizardStepProblems(step, draft, ctx = {}) {
  const brand = (draft && draft.brand) || emptyBrand();
  const business = () => businessProblems(brand, { requireCategory: true, otherDomains: ctx.otherDomains || [] });
  const questions = () => questionProblems(chosenPrompts(draft && draft.choices), { room: ctx.room ?? Infinity, required: true });
  const competitors = () => competitorProblems(brand.competitors, ctx.competitors ?? Infinity);
  if (step === 1) return business();
  if (step === 2) return questions();
  if (step === 3) return competitors();
  return [...business(), ...questions(), ...competitors()];
}

// The editor's problems for every brand: [{ brand (index), field, message }], with the plan's limits.
export function editorProblems(model, limits) {
  const out = [];
  const list = model || [];
  const total = promptCount(list);
  list.forEach((b, i) => {
    const others = list.filter((_, j) => j !== i).map(x => x.domain);
    for (const p of businessProblems(b, { otherDomains: others })) out.push({ brand: i, ...p });
    for (const p of questionProblems(b.prompts)) out.push({ brand: i, ...p });
    for (const p of competitorProblems(b.competitors, limits ? limits.competitors : Infinity)) out.push({ brand: i, ...p });
  });
  if (limits && total > limits.prompts) {
    out.push({ brand: null, field: 'questions', message: `Your plan allows ${limits.prompts} questions across all your brands, and this list has ${total}. Remove ${total - limits.prompts} to save.` });
  }
  if (limits && list.length > limits.brands) out.push({ brand: null, field: 'brands', message: `Your plan allows ${limits.brands} ${limits.brands === 1 ? 'brand' : 'brands'}.` });
  return out;
}

// --- Suggested questions ---

const key = p => `${clean(p.text).toLowerCase()}`;

// The suggested questions as one list for the page: the templates, then the model's suggestions, each kept once
// (repeats dropped ignoring case, and any already in `existing`), only valid ones. The first ones, up to the smaller
// of MAX_PRESELECTED and `limitLeft` (the room left in the plan), start ticked, the templates first.
// [{ kind, text, source: 'template' | 'ai', selected }].
export function mergeSuggestions(templates, ai, limitLeft, existing = []) {
  const seen = new Set((existing || []).map(key));
  const out = [];
  const take = (list, source) => {
    for (const p of Array.isArray(list) ? list : []) {
      if (!p || !PROMPT_KINDS.includes(p.kind) || typeof p.text !== 'string') continue;
      const text = clean(p.text);
      if (!text || text.length > MAX_PROMPT || seen.has(text.toLowerCase())) continue;
      seen.add(text.toLowerCase());
      out.push({ kind: p.kind, text, source, selected: false });
    }
  };
  take(templates, 'template');
  take(ai, 'ai');
  const room = Math.max(0, Math.min(MAX_PRESELECTED, Number.isFinite(limitLeft) ? Math.floor(limitLeft) : MAX_PRESELECTED));
  for (let i = 0; i < out.length && i < room; i++) out[i].selected = true;
  return out;
}

// A new suggestion list that keeps what the person already did: a question they ticked, unticked or edited (by its
// text) keeps its tick, and the questions they added stay. `previous` and the result are choice lists.
export function keepChoices(previous, fresh) {
  const before = new Map((previous || []).map(c => [key(c), c]));
  const out = (fresh || []).map(c => (before.has(key(c)) ? { ...c, selected: before.get(key(c)).selected } : c));
  const have = new Set(out.map(key));
  for (const c of previous || []) if (c.source === 'own' && !have.has(key(c))) out.push(c);
  return out;
}

// --- Words for customers ---

// "6 of 125 questions used across all your brands".
export function questionsUsedText(used, allowed) {
  const n = Number(used) || 0;
  return Number.isInteger(allowed) && allowed > 0
    ? `${n} of ${allowed} questions used across all your brands`
    : `${n} ${n === 1 ? 'question' : 'questions'} used`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// "Last changed on 21 Nov 2026 by you" (the customer), "… by Legible" (the owner area or the admin tool), or
// without "by" when it is not known; '' before the first save.
export function lastChangedText(setupAt, setupBy) {
  const d = new Date(setupAt ?? '');
  if (setupAt === null || setupAt === undefined || setupAt === '' || Number.isNaN(d.getTime())) return '';
  const when = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  if (setupBy === 'customer') return `Last changed on ${when} by you`;
  if (setupBy === 'owner' || setupBy === 'token') return `Last changed on ${when} by Legible`;
  return `Last changed on ${when}`;
}

// The help request's prefilled message when a customer asks Legible to change a locked field.
export function changeRequestText(field, brand) {
  const name = clean(brand && brand.name);
  const domain = clean(brand && brand.domain);
  if (field === 'domain') return `Please change the website of ${name} (${domain}) to: `;
  return `Please change the name of ${name} (${domain}) to: `;
}

const CUSTOMER_ERRORS = Object.freeze({
  invalid_brand_name: 'a business name is missing or longer than 80 characters',
  invalid_brand_domain: 'a website address is not valid',
  invalid_brand_aliases: 'some other names are not valid (each needs 3 to 80 characters, and up to 10 are allowed)',
  invalid_brand_category: 'what the business does is longer than 80 characters',
  invalid_brand_location: 'where its customers are is longer than 80 characters',
  invalid_prompt_kind: 'a question has no type (about your field or about your business)',
  invalid_prompt_text: 'a question is empty or longer than 200 characters',
  invalid_prompt: 'a question is not valid',
  duplicate_prompt: 'a question is listed twice',
  invalid_competitor_name: 'a competitor’s name is missing or longer than 80 characters',
  invalid_competitor_aliases: 'a competitor’s other names are not valid',
  invalid_competitor: 'a competitor is not valid',
  duplicate_competitor: 'a competitor is listed twice',
  duplicate_brand: 'two brands have the same website',
  duplicate_brand_name: 'two brands have the same name',
});
const OVER_WORDS = Object.freeze({ prompts: ['questions', 'across all your brands'], brands: ['brands', ''], competitors: ['competitors', 'for one brand'] });

// The Worker's answer to a customer's save that failed, in words. `body` is its JSON; `model` (optional) names the
// brand at fault. The Worker's own message is used for the refusals it explains (read_only, edit_limit, …).
export function saveErrorText(body, model) {
  const b = body || {};
  switch (b.error) {
    case 'setup_changed':
      return 'This setup was changed in another window or by Legible. Reload to see the latest version.';
    case 'edit_limit':
      return b.message || 'You have saved changes the most times allowed today. You can save again after midnight UTC.';
    case 'read_only':
      return b.message || 'Your subscription is not active at the moment, so your questions cannot be changed. Your past results stay readable.';
    case 'setup_incomplete':
      return 'Add your business and at least one question before you start your checks.';
    case 'owner_view_read_only':
      return 'Owner view: to change this account, use the owner area.';
    case 'brand_locked':
      return b.field === 'name'
        ? 'Not saved: only Legible can change a brand’s name. Use “Ask Legible to change this” beside the name.'
        : 'Not saved: only Legible can change a brand’s website or remove a brand. Use “Ask Legible to change this” beside the website.';
    case 'over_limit': {
      const [what, scope] = OVER_WORDS[b.limit] || ['items', ''];
      return `Not saved: ${b.got} ${what}${scope ? ` ${scope}` : ''} is more than your plan allows (${b.allowed}).`;
    }
    default: break;
  }
  const words = CUSTOMER_ERRORS[b.error];
  if (!words) return 'Sorry, your changes were not saved. Please try again, or use Get help from Legible if it keeps happening.';
  const where = [];
  const brand = Number.isInteger(b.brand) && model && model[b.brand] ? clean(model[b.brand].name) : '';
  if (brand) where.push(brand);
  else if (Number.isInteger(b.brand)) where.push(`brand ${b.brand + 1}`);
  if (Number.isInteger(b.prompt)) where.push(`question ${b.prompt + 1}`);
  if (Number.isInteger(b.competitor)) where.push(`competitor ${b.competitor + 1}`);
  return `Not saved: ${words}${where.length ? ` (${where.join(', ')})` : ''}.`;
}

// --- Help requests ---

// The body for POST /api/dashboard/help: { topic, message } (the message left out when empty).
export function helpRequest(topic, message) {
  const text = String(message ?? '').trim();
  return text ? { topic, message: text } : { topic };
}

// What is wrong with a help request before it is sent: '' when nothing.
export function helpProblem(topic, message) {
  if (!HELP_TOPICS.includes(topic)) return 'Choose what your request is about.';
  if (clean(message).length > MAX_HELP_MESSAGE) return `Keep your message to ${MAX_HELP_MESSAGE.toLocaleString('en-US')} characters or fewer.`;
  return '';
}

// "250 of 1,000 characters".
export const helpCountText = message => `${String(message ?? '').length.toLocaleString('en-US')} of ${MAX_HELP_MESSAGE.toLocaleString('en-US')} characters`;

// The Worker's answer to a help request that failed, in words.
export function helpErrorText(body) {
  const b = body || {};
  if (b.error === 'help_limit') return b.message || 'You have sent the most help requests allowed today. Please email contact@legibletechnologies.com instead.';
  if (b.error === 'owner_view_read_only') return 'Owner view: help requests cannot be sent from here.';
  if (b.error === 'invalid_message') return `Keep your message to ${MAX_HELP_MESSAGE.toLocaleString('en-US')} characters or fewer.`;
  if (b.error === 'invalid_topic') return 'Choose what your request is about.';
  return 'Sorry, your request was not sent. Please try again, or email contact@legibletechnologies.com.';
}
