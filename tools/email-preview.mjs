// Renders Legible's customer emails from fictional fixtures into .agent/email-previews/ (gitignored), one .html
// and one .txt per email, for the owner to look at. Not deployed; no dependencies; sends nothing.
//
//   node tools/email-preview.mjs              # the .html and .txt files
//   node tools/email-preview.mjs --screens    # also PNG screenshots at 600px and 375px, when headless Chrome
//                                             # and puppeteer-core can be found (PUPPETEER_DIR, CHROME_PATH)
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { assembleReport, withNotes, renderMonthly } from '../worker/lib/monthly.js';
import { renderWelcomeEmail } from '../worker/lib/checkout.js';
import { renderLoginEmail } from '../worker/lib/auth.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, '.agent', 'email-previews');
const SITE = 'https://legibletechnologies.com';
const DASHBOARD = `${SITE}/dashboard`;
const TOKEN = 'Xq3vR8kLm2pN7sT1wYb4cD6eF9gH0jK5aZ_u-oiE2rQ'; // fictional, 43 characters like a real one

// A month of checks for a fictional brand: `prompts` with per-engine day counts [checked, positive, searchChecked,
// searchPositive, searchCited] (the last three: the live web search days and how many of them cited the brand's site).
// The totals' search counters are summed from the prompts, as daily_rollups would count them. `searchFailed` gives
// an engine's failed checks that were search ones; `names` has a list per kind of answer ({ search, plain }).
function snapshot({ brand, domain, month, engines, totals, prompts, names, first, last, days, searchDays, plainDays, searchFailed = {} }) {
  const cells = [];
  const sums = Object.fromEntries(engines.map(e => [e, { search_category_checks: 0, search_named: 0, search_brand_checks: 0, search_recognised: 0, cited: 0 }]));
  prompts.forEach((pr, i) => engines.forEach((e, k) => {
    const [checked, positive, sChecked = 0, sPositive = 0, sCited = 0] = pr.results[k];
    if (checked) cells.push({ prompt_id: i + 1, engine: e, checked, positive, search_checked: sChecked, search_positive: sPositive, search_cited: sCited });
    const t = sums[e];
    if (pr.kind === 'brand') { t.search_brand_checks += sChecked; t.search_recognised += sPositive; } else { t.search_category_checks += sChecked; t.search_named += sPositive; }
    t.cited += sCited;
  }));
  return assembleReport({
    context: { brand_id: 1, name: brand, domain, account_id: 1, email: 'owner@example.test' },
    engines, month,
    rollups: totals.map(([engine, category_checks, named, brand_checks, recognised, failed = 0, skipped = 0]) => ({ engine, category_checks, named, brand_checks, recognised, failed, skipped, ...sums[engine], search_failed: searchFailed[engine] || 0, search_skipped: 0 })),
    days: { first, last, days, search_days: searchDays, plain_days: plainDays },
    cells,
    prompts: prompts.map((pr, i) => ({ id: i + 1, kind: pr.kind, text: pr.text })),
    names: ['search', 'plain'].flatMap(mode => names[mode].map(([name, n, tracked]) => ({ mode, name, n, tracked: tracked ? 1 : 0 }))),
  });
}

const starter = snapshot({
  brand: 'Harbourside Bookkeeping', domain: 'harboursidebooks.example', month: '2026-10',
  engines: ['anthropic', 'openai', 'gemini'], first: '2026-10-01', last: '2026-10-31', days: 31, searchDays: 9, plainDays: 22, searchFailed: { openai: 1 },
  totals: [['anthropic', 93, 62, 31, 31], ['openai', 92, 19, 31, 24, 1], ['gemini', 93, 2, 31, 9]],
  prompts: [
    { kind: 'category', text: 'Which bookkeepers would you recommend for a small business in Bristol?', results: [[31, 31, 9, 9, 5], [31, 12, 9, 6, 2], [31, 2, 9, 2, 1]] },
    { kind: 'category', text: 'Who can help a café with monthly bookkeeping and VAT returns?', results: [[31, 31, 9, 9, 3], [30, 6, 8, 4, 0], [31, 0, 9, 0, 0]] },
    { kind: 'category', text: 'Best accountants for freelancers near Bristol harbour', results: [[31, 0, 9, 0, 0], [31, 1, 9, 1, 0], [31, 0, 9, 0, 0]] },
    { kind: 'brand', text: 'What do you know about Harbourside Bookkeeping?', results: [[31, 31, 9, 9, 6], [31, 24, 9, 9, 4], [31, 9, 9, 7, 3]] },
  ],
  names: {
    search: [['Clifton Ledger Co.', 19, true], ['Bristol Bookkeeping Directory', 11, false], ['Redcliffe Accounts', 9, false], ['Harbourside Bookkeeping Ltd', 4, false]],
    plain: [['Clifton Ledger Co.', 35, true], ['Redcliffe Accounts', 32, false], ['Avon Tax Partners', 29, false], ['Brightside Bookkeeping', 12, false], ['Xero', 7, false]],
  },
});

const growth = snapshot({
  brand: 'Northwind Physio', domain: 'northwindphysio.example', month: '2026-10',
  engines: ['anthropic', 'openai', 'perplexity', 'gemini'], first: '2026-10-14', last: '2026-10-31', days: 18, searchDays: 5, plainDays: 13,
  totals: [['anthropic', 36, 19, 18, 18], ['openai', 36, 3, 18, 18], ['perplexity', 35, 16, 18, 12, 0, 1], ['gemini', 36, 1, 18, 2]],
  prompts: [
    { kind: 'category', text: 'Recommend a sports physiotherapist in Leeds', results: [[18, 18, 5, 5, 4], [18, 3, 5, 2, 1], [18, 14, 5, 5, 5], [18, 1, 5, 1, 0]] },
    { kind: 'category', text: 'Where can I get help for a running injury in Headingley?', results: [[18, 1, 5, 1, 0], [18, 0, 5, 0, 0], [17, 2, 5, 2, 1], [18, 0, 5, 0, 0]] },
    { kind: 'brand', text: 'Is Northwind Physio a good clinic?', results: [[18, 18, 5, 5, 3], [18, 18, 5, 5, 2], [18, 12, 5, 5, 4], [18, 2, 5, 2, 0]] },
  ],
  names: {
    search: [],
    plain: [['Leeds Sports Clinic', 21, true], ['Kirkstall Physiotherapy', 16, false], ['Active Recovery Leeds', 9, false]],
  },
});

const starterNotes = [
  { kind: 'readability', position: 1, text: 'Your services are listed in an image, so assistants cannot read them. Add them as text on the homepage.' },
  { kind: 'readability', position: 2, text: 'The homepage does not say which area you serve until the footer.' },
  { kind: 'recommendation', position: 1, text: 'Open the homepage with one sentence that names the service, who it is for and the area: “Bookkeeping and VAT returns for small businesses in Bristol.”' },
  { kind: 'recommendation', position: 2, text: 'Add a short page for freelancers, since none of the assistants named you for that question.' },
  { kind: 'recommendation', position: 3, text: 'List your opening hours and address as text, the same way on every page.' },
  { kind: 'description', position: 1, engine: 'anthropic', status: 'correct', text: 'Describes a Bristol bookkeeping firm for small businesses.' },
  { kind: 'description', position: 2, engine: 'gemini', status: 'outdated', text: 'Still mentions payroll, which you stopped offering this year.' },
];
const growthNotes = [
  { kind: 'readability', position: 1, text: 'The clinic’s name and “sports physiotherapy” appear only in the logo image.' },
  { kind: 'recommendation', position: 1, text: 'Add a page about running injuries that names Headingley and the treatments you offer.' },
  { kind: 'recommendation', position: 2, text: 'Update your clinic’s name and address in the directories that still list the old ones.' },
  { kind: 'description', position: 1, engine: 'anthropic', status: 'correct', text: 'A sports physiotherapy clinic in Leeds.' },
  { kind: 'description', position: 2, engine: 'perplexity', status: 'incorrect', text: 'Gives the address of your previous clinic.' },
];

// A draft stored before web search days: the same month without the search fields, as data_json held it then,
// with its one flat list of names.
const beforeSearch = JSON.parse(JSON.stringify(starter));
for (const t of beforeSearch.totals) for (const k of ['searchCategoryChecks', 'searchNamed', 'searchBrandChecks', 'searchRecognised', 'cited', 'searchFailed', 'searchSkipped']) delete t[k];
for (const r of beforeSearch.rows) for (const c of r.cells) delete c.search;
delete beforeSearch.period.searchDays;
delete beforeSearch.period.plainDays;
beforeSearch.otherNames = [['Clifton Ledger Co.', 54, true], ['Redcliffe Accounts', 41, false], ['Avon Tax Partners', 29, false], ['Brightside Bookkeeping', 12, false], ['Xero', 7, false]]
  .map(([name, count, tracked]) => ({ name, count, tracked }));

const emails = {
  'monthly-starter': renderMonthly(withNotes(starter, starterNotes), DASHBOARD),
  'monthly-before-search': renderMonthly(withNotes(beforeSearch, starterNotes), DASHBOARD),
  'monthly-growth': renderMonthly(withNotes(growth, growthNotes), DASHBOARD),
  'monthly-no-notes': renderMonthly(withNotes(starter, []), DASHBOARD),
  welcome: renderWelcomeEmail(`${SITE}/login#t=${TOKEN}`, `${SITE}/login`, 'growth', { days: 30, dashboard: DASHBOARD }),
  'sign-in': renderLoginEmail(`${SITE}/login#t=${TOKEN}`, 15, { days: 30, dashboard: DASHBOARD }),
};

await mkdir(OUT, { recursive: true });
for (const [name, mail] of Object.entries(emails)) {
  await writeFile(join(OUT, `${name}.html`), mail.html);
  await writeFile(join(OUT, `${name}.txt`), `Subject: ${mail.subject}\n\n${mail.text}\n`);
}
console.log(`Wrote ${Object.keys(emails).length * 2} files to ${OUT}`);

if (process.argv.includes('--screens')) await screens();

// PNG screenshots at 600px and 375px wide, full page. Needs puppeteer-core (PUPPETEER_DIR, or found in the npx
// cache) and a Chrome (CHROME_PATH, or the usual macOS location). Skipped with a message when either is missing.
async function screens() {
  const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  let dir = process.env.PUPPETEER_DIR;
  if (!dir) {
    const cache = join(homedir(), '.npm', '_npx');
    for (const d of existsSync(cache) ? await readdir(cache) : []) {
      const candidate = join(cache, d, 'node_modules', 'puppeteer-core');
      if (existsSync(candidate)) { dir = candidate; break; }
    }
  }
  if (!dir || !existsSync(chrome)) {
    console.log('Screenshots skipped: puppeteer-core or Chrome not found (set PUPPETEER_DIR and CHROME_PATH).');
    return;
  }
  const entry = existsSync(join(dir, 'lib', 'esm', 'puppeteer', 'puppeteer-core.js')) ? join(dir, 'lib', 'esm', 'puppeteer', 'puppeteer-core.js') : dir;
  const puppeteer = (await import(pathToFileURL(entry).href)).default;
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    for (const name of Object.keys(emails)) {
      for (const width of [600, 375]) {
        for (const scheme of ['light', 'dark']) {
          await page.setViewport({ width, height: 800, deviceScaleFactor: 1 });
          await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
          await page.goto(pathToFileURL(join(OUT, `${name}.html`)).href, { waitUntil: 'load' });
          await page.screenshot({ path: join(OUT, `${name}-${width}${scheme === 'dark' ? '-dark' : ''}.png`), fullPage: true });
        }
      }
    }
  } finally {
    await browser.close();
  }
  console.log('Screenshots written (light and dark, 600px and 375px).');
}
