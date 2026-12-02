// "Why them, not me?" (Phase 12E): GET /api/dashboard/sources?brand=&from=&to=[&name=], an `auth: true` route scoped
// by the session's account, like the other dashboard reads (worker/lib/dashboard.js).
//
// What it counts. Every ok web search answer of the brand in the raw window (the latest RAW_WINDOW_DAYS days of the
// period, as the other names): answer 1 from `checks`, answers 2..N from `check_runs`, for the plan's engines (Google
// AI Overviews included where the account has it), mode = 'search' only. For each answer: the other names it gave
// (mentions, matched on check_id and COALESCE(run_no, 1)), whether it named the brand, and the sources it actually
// cited: `cited_json` (migrations/0013, the engine's citedSources), never `citations_json` (every source returned with
// the answer, which for some engines includes search results the answer did not cite). An answer stored before
// cited_json existed (NULL) is left out of every count; `excluded` counts those, and `citedFrom` is the first day in
// the window whose answers carry their cited sources, so the page can say so. There is no fallback.
//
// Attribution. An answer's sources belong to the whole answer, not to one name in it: a site counted under a name was
// cited in an answer that named it, which does not mean the name came from that site. Nothing here claims more.
//
// Domains. Each cited source's domain is folded to its registrable domain (findings.js registrableDomain:
// m.yelp.com and www.yelp.com are yelp.com), except the brand's own domain and its subdomains, which stay the brand's
// domain and are reported apart (`ownSite`), never as a site to get onto. An answer counts once per domain however
// many of its sources are on it.
//
// Returns { brand, window: { from, to, clipped }, engines, answers, excluded, citedFrom, ownSite: { domain,
// answersCiting }, gapAnswers, gaps: [{ domain, answersCiting, examples }], names: [{ name, tracked, answers,
// alsoNamedYou, domains: [{ domain, answersCiting, alsoNamedYou, examples }] }] }:
//   answers       the answers counted (ok, web search, with their cited sources recorded);
//   names         the top TOP_NAMES other names by the answers that gave them (or, with `name`, that name only), each
//                 with the domains cited in the answers that named it (top TOP_DOMAINS): answersCiting of `answers`,
//                 alsoNamedYou of those that also named the brand;
//   gaps          domains ranked by the answers that named another name but not the brand (gapAnswers of them);
//   examples      up to MAX_EXAMPLES { title, url } per domain, as text: the page never makes them links.
// D1 calls: the session lookup, the account's brands, one batch of three reads. 3.
import { jsonResponse } from './http.js';
import { registrableDomain } from './findings.js';
import { scope, rawWindow, planEngines } from './dashboard.js';

export const TOP_NAMES = 10;
export const TOP_DOMAINS = 10;
export const TOP_GAPS = 10;
export const MAX_EXAMPLES = 3;
export const MAX_NAME = 200;

const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);
const fail = (error, status) => jsonResponse({ error }, status);
const marks = list => list.map(() => '?').join(', ');
const BRANDS_SQL = 'SELECT id, name, domain FROM brands WHERE account_id = ? AND active = 1 ORDER BY id';

const bareDomain = d => String(d ?? '').trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');

// The key a cited domain is counted under: the brand's own domain for it and its subdomains, else the registrable
// domain. '' for nothing usable.
export function domainKey(domain, brandDomain) {
  const d = bareDomain(domain);
  if (!d) return '';
  const own = bareDomain(brandDomain);
  if (own && (d === own || d.endsWith(`.${own}`))) return own;
  return registrableDomain(d);
}

// The answers of the brand in the window, one row each: answer 1 from checks, ok answers 2..N from check_runs.
// Bound: brand id, account id, from, to, engine ids; twice (once per half of the union).
const answersSql = engineIds => {
  const where = `c.brand_id = ? AND c.account_id = ? AND c.run_date >= ? AND c.run_date <= ? AND c.engine IN (${marks(engineIds)}) AND c.mode = 'search'`;
  return `SELECT c.id AS check_id, 1 AS run_no, c.run_date AS day, c.named AS named, c.cited_json AS cited_json FROM checks c
      WHERE ${where} AND c.status = 'ok'
    UNION ALL
    SELECT r.check_id AS check_id, r.run_no AS run_no, c.run_date AS day, r.named AS named, r.cited_json AS cited_json
      FROM check_runs r JOIN checks c ON c.id = r.check_id
      WHERE ${where} AND c.status = 'ok' AND r.status = 'ok'`;
};

// Turns the three reads into the response's counts. `answerRows`: { check_id, run_no, day, named, has };
// `sourceRows`: { check_id, run_no, domain, url, title } (one per answer and stored domain); `nameRows`: { check_id,
// run_no, name, tracked }. Exported for the tests.
export function sourcesFrom(brand, answerRows, sourceRows, nameRows, { name = null } = {}) {
  const key = (c, r) => `${c}:${r}`;
  const answers = Object.create(null);
  let excluded = 0;
  let citedFrom = null;
  for (const r of answerRows) {
    if (!r.has) { excluded += 1; continue; }
    answers[key(r.check_id, r.run_no)] = { named: r.named === 1, domains: Object.create(null), names: Object.create(null) };
    if (citedFrom === null || r.day < citedFrom) citedFrom = r.day;
  }
  const own = bareDomain(brand.domain);
  // Examples per domain, over every answer counted: the first MAX_EXAMPLES distinct URLs met.
  const examples = Object.create(null);
  for (const s of sourceRows) {
    const a = answers[key(s.check_id, s.run_no)];
    if (!a) continue;
    const d = domainKey(s.domain, brand.domain);
    if (!d) continue;
    a.domains[d] = true;
    const list = examples[d] || (examples[d] = []);
    const url = typeof s.url === 'string' ? s.url : '';
    if (list.length < MAX_EXAMPLES && url && !list.some(e => e.url === url)) list.push({ title: typeof s.title === 'string' ? s.title : '', url });
  }
  const tracked = Object.create(null);
  for (const m of nameRows) {
    const a = answers[key(m.check_id, m.run_no)];
    if (!a || typeof m.name !== 'string') continue;
    a.names[m.name] = true;
    if (m.tracked === 1) tracked[m.name] = true;
  }
  const list = Object.values(answers);
  const rank = (counts, n) => Object.keys(counts)
    .map(d => ({ domain: d, ...counts[d] }))
    .sort((x, y) => y.answersCiting - x.answersCiting || (x.domain < y.domain ? -1 : x.domain > y.domain ? 1 : 0))
    .slice(0, n)
    .map(x => ({ ...x, examples: examples[x.domain] || [] }));

  // Per name: the answers that gave it, and the domains those answers cited.
  const perName = Object.create(null);
  for (const a of list) {
    for (const n of Object.keys(a.names)) {
      const p = perName[n] || (perName[n] = { answers: 0, alsoNamedYou: 0, domains: Object.create(null) });
      p.answers += 1;
      if (a.named) p.alsoNamedYou += 1;
      for (const d of Object.keys(a.domains)) {
        if (d === own) continue;
        const c = p.domains[d] || (p.domains[d] = { answersCiting: 0, alsoNamedYou: 0 });
        c.answersCiting += 1;
        if (a.named) c.alsoNamedYou += 1;
      }
    }
  }
  const nameEntry = n => {
    const p = perName[n] || { answers: 0, alsoNamedYou: 0, domains: Object.create(null) };
    return { name: n, tracked: tracked[n] === true, answers: p.answers, alsoNamedYou: p.alsoNamedYou, domains: rank(p.domains, TOP_DOMAINS) };
  };
  const names = name !== null
    ? [nameEntry(name)]
    : Object.keys(perName)
      .sort((x, y) => perName[y].answers - perName[x].answers || (x < y ? -1 : x > y ? 1 : 0))
      .slice(0, TOP_NAMES).map(nameEntry);

  // Gaps: the answers that named another name but not the brand, and the domains they cited.
  const gapCounts = Object.create(null);
  let gapAnswers = 0;
  for (const a of list) {
    if (a.named || !Object.keys(a.names).length) continue;
    gapAnswers += 1;
    for (const d of Object.keys(a.domains)) {
      if (d === own) continue;
      const c = gapCounts[d] || (gapCounts[d] = { answersCiting: 0 });
      c.answersCiting += 1;
    }
  }
  const gaps = rank(gapCounts, TOP_GAPS);

  return {
    answers: list.length,
    excluded,
    citedFrom,
    ownSite: { domain: own, answersCiting: own ? list.filter(a => a.domains[own]).length : 0 },
    gapAnswers,
    gaps,
    names,
  };
}

export async function handleSources(request, env, ctx, account, deps = {}) {
  const now = deps.now || Date.now();
  const s = scope(request, account, now);
  if (s.response) return s.response;
  const q = new URL(request.url).searchParams;
  let name = null;
  if (q.has('name')) {
    name = q.get('name').trim();
    if (!name || name.length > MAX_NAME) return fail('invalid_name', 400);
  }
  const w = rawWindow(s);
  const db = env.DB;
  const engines = planEngines(env, account);
  const engineIds = engines.map(e => e.id);
  try {
    const brands = (await db.prepare(BRANDS_SQL).bind(account.id).all()).results;
    const brand = s.brandId === null ? brands[0] || null : brands.find(b => b.id === s.brandId);
    if (s.brandId !== null && !brand) return fail('not_found', 404);
    const empty = { answers: 0, excluded: 0, citedFrom: null, ownSite: { domain: brand ? bareDomain(brand.domain) : '', answersCiting: 0 }, gapAnswers: 0, gaps: [], names: name === null ? [] : [{ name, tracked: false, answers: 0, alsoNamedYou: 0, domains: [] }] };
    const base = { brand: brand ? brand.id : null, window: w, engines };
    if (!brand || !engineIds.length) return jsonResponse({ ...base, ...empty }, 200);
    const args = [brand.id, account.id, w.from, w.to, ...engineIds];
    const answers = answersSql(engineIds);
    const [a, src, m] = await db.batch([
      // Every ok answer, and whether its cited sources were recorded (cited_json not NULL).
      db.prepare(`SELECT check_id, run_no, day, named, cited_json IS NOT NULL AS has FROM (${answers})`).bind(...args, ...args),
      // The cited sources, one row per answer and stored domain (the first of its sources on that domain, by position
      // in the list: SQLite takes the bare url and title from the row MIN picks). A malformed value reads as none.
      db.prepare(`SELECT a.check_id, a.run_no, json_extract(j.value, '$.domain') AS domain, MIN(CAST(j.key AS INTEGER)) AS k,
            json_extract(j.value, '$.url') AS url, json_extract(j.value, '$.title') AS title
          FROM (${answers}) a, json_each(CASE WHEN json_valid(a.cited_json) AND json_type(a.cited_json) = 'array' THEN a.cited_json ELSE '[]' END) j
          WHERE a.cited_json IS NOT NULL AND json_type(j.value) = 'object'
          GROUP BY a.check_id, a.run_no, json_extract(j.value, '$.domain')`).bind(...args, ...args),
      // The other names of every answer of the brand's web search checks in the window (NULL run_no is answer 1).
      db.prepare(`SELECT m.check_id, COALESCE(m.run_no, 1) AS run_no, m.name, m.tracked
          FROM mentions m JOIN checks c ON c.id = m.check_id
          WHERE m.brand_id = ? AND m.run_date >= ? AND m.run_date <= ? AND c.account_id = ? AND c.engine IN (${marks(engineIds)}) AND c.mode = 'search'`)
        .bind(brand.id, w.from, w.to, account.id, ...engineIds),
    ]);
    return jsonResponse({ ...base, ...sourcesFrom(brand, a.results, src.results, m.results, { name }) }, 200);
  } catch (e) {
    console.error('dashboard_sources_failed', errorCode(e));
    return fail('server_error', 500);
  }
}
