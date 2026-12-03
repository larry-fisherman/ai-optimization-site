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
// Domains. Each cited source's domain is folded to its registrable domain (m.yelp.com and www.yelp.com are yelp.com; the
// rule of findings.js registrableDomain, written in SQL below), except the brand's own domain and its subdomains, which
// stay the brand's domain and are reported apart (`ownSite`), never as a site to get onto. An answer counts once per
// domain however many of its sources are on it.
//
// Returns { brand, window: { from, to, clipped }, engines, answers, excluded, citedFrom, ownSite: { domain,
// answersCiting }, gapAnswers, gaps: [{ domain, answersCiting, examples }], names: [{ name, tracked, answers,
// alsoNamedYou, domains: [{ domain, answersCiting, alsoNamedYou, examples }] }] }:
//   answers       the answers counted (ok, web search, with their cited sources recorded);
//   names         the top TOP_NAMES other names by the answers that gave them, each with the domains cited in the answers
//                 that named it (top TOP_DOMAINS): answersCiting of `answers`, alsoNamedYou of those that also named the
//                 brand;
//   gaps          domains ranked by the answers that named another name but not the brand (gapAnswers of them);
//   examples      up to MAX_EXAMPLES { title, url } per domain, as text: the page never makes them links.
// With `name` (a name outside the top ten, chosen in Competitors and other names) it returns { brand, window, engines,
// names: [that name] } only, from the answers that gave the name: the whole period is not read again.
//
// All grouping and counting is done in SQL (a Growth brand's month is about 7,400 answers, 37,000 cited sources and up to
// 60,000 names), so the Worker receives at most MAX_ROWS short rows: the totals, the names, TOP_DOMAINS a name, the gaps
// and MAX_EXAMPLES a domain shown.
// D1 calls: the session lookup, the account's brands, one query. 3.
import { jsonResponse } from './http.js';
import { scope, rawWindow, planEngines } from './dashboard.js';

export const TOP_NAMES = 10;
export const TOP_DOMAINS = 10;
export const TOP_GAPS = 10;
export const MAX_EXAMPLES = 3;
export const MAX_NAME = 200;
export const MAX_ROWS = 1 + TOP_NAMES + TOP_NAMES * TOP_DOMAINS + TOP_GAPS + MAX_EXAMPLES * (TOP_NAMES * TOP_DOMAINS + TOP_GAPS);

const errorCode = e => String((e && e.message) || 'error').split(':')[0].slice(0, 60);
const fail = (error, status) => jsonResponse({ error }, status);
const BRANDS_SQL = 'SELECT id, name, domain FROM brands WHERE account_id = ? AND active = 1 ORDER BY id';

const bareDomain = d => String(d ?? '').trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');

// The SQL. Bound once each, by number: 1 brand id, 2 account id, 3 from, 4 to, 5 the brand's own bare domain, 6 the asked
// name (or NULL), then the engine ids.
const inScope = n => `c.brand_id = ?1 AND c.account_id = ?2 AND c.run_date >= ?3 AND c.run_date <= ?4
        AND c.engine IN (${Array.from({ length: n }, (_, i) => `?${7 + i}`).join(', ')}) AND c.mode = 'search' AND c.status = 'ok'`;

// The answers with their cited sources recorded: answer 1 from checks, ok answers 2..N from check_runs.
const answersSql = n => `SELECT c.id AS check_id, 1 AS run_no, c.run_date AS day, COALESCE(c.named, 0) = 1 AS named, c.cited_json AS cited_json FROM checks c
      WHERE ${inScope(n)}
    UNION ALL
    SELECT r.check_id, r.run_no, c.run_date, COALESCE(r.named, 0) = 1, r.cited_json
      FROM checks c JOIN check_runs r ON r.check_id = c.id WHERE ${inScope(n)} AND r.status = 'ok'`;

// The names of those answers, one row per answer and name (NULL run_no is answer 1).
const namesSql = (n, one) => `SELECT m.check_id AS check_id, COALESCE(m.run_no, 1) AS run_no, m.name AS name, MAX(m.tracked = 1) AS tracked,
      MAX(COALESCE(CASE WHEN COALESCE(m.run_no, 1) = 1 THEN c.named ELSE r.named END, 0) = 1) AS named
    FROM mentions m JOIN checks c ON c.id = m.check_id LEFT JOIN check_runs r ON r.check_id = m.check_id AND r.run_no = m.run_no
    WHERE m.brand_id = ?1 AND m.run_date >= ?3 AND m.run_date <= ?4 AND ${inScope(n)}${one ? ' AND m.name = ?6' : ''}
      AND CASE WHEN COALESCE(m.run_no, 1) = 1 THEN c.cited_json IS NOT NULL ELSE r.status = 'ok' AND r.cited_json IS NOT NULL END
    GROUP BY m.check_id, COALESCE(m.run_no, 1), m.name`;

// A stored value that is not a JSON array reads as no sources.
const eachSource = json => `json_each(CASE WHEN json_valid(${json}) AND json_type(${json}) = 'array' THEN ${json} ELSE '[]' END)`;

// One row per answer and stored domain: the first of its sources on that domain, by position in the list (SQLite takes
// the bare url and title from the row MIN picks).
const rawSql = from => `SELECT a.check_id AS check_id, a.run_no AS run_no, j.value ->> '$.domain' AS stored,
      a.check_id * 1000 + a.run_no * 100 + MIN(CAST(j.key AS INTEGER)) AS ord, j.value ->> '$.url' AS url, j.value ->> '$.title' AS title
    FROM (${from}) a, ${eachSource('a.cited_json')} j
    WHERE a.cited_json IS NOT NULL AND j.type = 'object' AND json_type(j.value, '$.domain') = 'text'
    GROUP BY a.check_id, a.run_no, stored`;

// Each stored domain folded, once. The fold peels labels off the end: rtrim(x, <x without its dots>) is x without its last
// label. Step by step: d the bare domain, b1 and r1 without its last label, b2 without its last two. A two-letter ending
// after co, com, org, net, gov, ac or edu keeps three labels, anything else two.
const foldCtes = `f0 AS MATERIALIZED (SELECT stored, rtrim(lower(trim(stored)), '.') AS t FROM (SELECT DISTINCT stored FROM raw)),
    f1 AS MATERIALIZED (SELECT stored, CASE WHEN substr(t, 1, 4) = 'www.' THEN substr(t, 5) ELSE t END AS d FROM f0),
    f2 AS MATERIALIZED (SELECT stored, d, rtrim(d, replace(d, '.', '')) AS b1, rtrim(rtrim(d, replace(d, '.', '')), '.') AS r1 FROM f1 WHERE d <> ''),
    f3 AS MATERIALIZED (SELECT stored, d, b1, r1, rtrim(r1, replace(r1, '.', '')) AS b2 FROM f2),
    fold AS MATERIALIZED (SELECT stored, CASE
        WHEN ?5 <> '' AND (d = ?5 OR substr(d, -length(?5) - 1) = '.' || ?5) THEN ?5
        WHEN length(d) - length(b1) = 2 AND substr(r1, length(b2) + 1) IN ('co', 'com', 'org', 'net', 'gov', 'ac', 'edu')
          THEN substr(d, length(rtrim(rtrim(b2, '.'), replace(b2, '.', ''))) + 1)
        ELSE substr(d, length(b2) + 1) END AS domain FROM f3)`;

// Every row: kind, name, domain, n (answers), also (of them, those that named the brand), x and y by kind.
// 'total': n counted answers, also excluded ones, x the first counted day, y answers citing the own site, name gap answers.
export function sourcesSql(engines, one = false) {
  // For one name: only the answers that gave it, by primary key.
  const from = one
    ? `SELECT nm.check_id, nm.run_no, CASE WHEN nm.run_no = 1 THEN c.cited_json ELSE r.cited_json END AS cited_json
        FROM nm JOIN checks c ON c.id = nm.check_id LEFT JOIN check_runs r ON r.check_id = nm.check_id AND r.run_no = nm.run_no`
    : answersSql(engines);
  return `WITH nm AS MATERIALIZED (${namesSql(engines, one)}),
    raw AS MATERIALIZED (${rawSql(from)}),
    ${foldCtes},
    doms AS MATERIALIZED (SELECT DISTINCT raw.check_id AS check_id, raw.run_no AS run_no, fold.domain AS domain FROM raw JOIN fold ON fold.stored = raw.stored),
    top AS MATERIALIZED (SELECT name, COUNT(*) AS n, SUM(named) AS also, MAX(tracked) AS tracked FROM nm GROUP BY name ORDER BY n DESC, name LIMIT ${TOP_NAMES}),
    per AS MATERIALIZED (SELECT name, domain, n, also FROM (
      SELECT name, domain, n, also, ROW_NUMBER() OVER (PARTITION BY name ORDER BY n DESC, domain) AS place FROM (
        SELECT nm.name AS name, d.domain AS domain, COUNT(*) AS n, SUM(nm.named) AS also
        FROM nm JOIN doms d ON d.check_id = nm.check_id AND d.run_no = nm.run_no
        WHERE nm.name IN (SELECT name FROM top) AND d.domain <> ?5 GROUP BY nm.name, d.domain))
      WHERE place <= ${TOP_DOMAINS}),
    gapped AS MATERIALIZED (SELECT DISTINCT check_id, run_no FROM nm WHERE named = 0${one ? ' AND 0' : ''}),
    gap AS MATERIALIZED (SELECT d.domain AS domain, COUNT(*) AS n FROM gapped g JOIN doms d ON d.check_id = g.check_id AND d.run_no = g.run_no
      WHERE d.domain <> ?5 GROUP BY d.domain ORDER BY n DESC, d.domain LIMIT ${TOP_GAPS}),
    ex AS (SELECT domain, url, title, ROW_NUMBER() OVER (PARTITION BY domain ORDER BY first) AS place FROM (
      SELECT fold.domain AS domain, url, title, MIN(ord) AS first FROM fold JOIN raw ON raw.stored = fold.stored
      WHERE typeof(url) = 'text' AND url <> '' AND (fold.domain IN (SELECT domain FROM per) OR fold.domain IN (SELECT domain FROM gap)) GROUP BY fold.domain, url))
  ${one ? '' : `SELECT 'total' AS kind, (SELECT COUNT(*) FROM gapped) AS name, NULL AS domain, COALESCE(SUM(has), 0) AS n, COALESCE(SUM(NOT has), 0) AS also,
      MIN(CASE WHEN has THEN day END) AS x, (SELECT COUNT(*) FROM doms WHERE domain = ?5) AS y
    FROM (SELECT day, cited_json IS NOT NULL AS has FROM (${answersSql(engines)}))
  UNION ALL `}SELECT 'name' AS kind, name, NULL AS domain, n, also, tracked AS x, NULL AS y FROM top
  UNION ALL SELECT 'per', name, domain, n, also, NULL, NULL FROM per
  UNION ALL SELECT 'gap', NULL, domain, n, NULL, NULL, NULL FROM gap
  UNION ALL SELECT 'ex', NULL, domain, place, NULL, url, CASE WHEN typeof(title) = 'text' THEN title ELSE '' END FROM ex WHERE place <= ${MAX_EXAMPLES}`;
}

// The response's counts from the query's rows (sourcesSql), in the order they are shown.
function countsFrom(rows) {
  const of = kind => rows.filter(r => r.kind === kind);
  const byCount = (a, b) => b.n - a.n || (a.domain < b.domain ? -1 : 1);
  const examples = domain => of('ex').filter(r => r.domain === domain).sort((a, b) => a.n - b.n).map(r => ({ title: r.y, url: r.x }));
  return {
    total: of('total')[0] || null,
    gaps: of('gap').sort(byCount).map(r => ({ domain: r.domain, answersCiting: r.n, examples: examples(r.domain) })),
    names: of('name').sort((a, b) => b.n - a.n || (a.name < b.name ? -1 : 1)).map(r => ({
      name: r.name, tracked: r.x === 1, answers: r.n, alsoNamedYou: r.also,
      domains: of('per').filter(p => p.name === r.name).sort(byCount)
        .map(p => ({ domain: p.domain, answersCiting: p.n, alsoNamedYou: p.also, examples: examples(p.domain) })),
    })),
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
    const base = { brand: brand ? brand.id : null, window: w, engines };
    const noAnswers = name === null ? [] : [{ name, tracked: false, answers: 0, alsoNamedYou: 0, domains: [] }];
    const own = brand ? bareDomain(brand.domain) : '';
    const nothing = { answers: 0, excluded: 0, citedFrom: null, ownSite: { domain: own, answersCiting: 0 }, gapAnswers: 0, gaps: [] };
    if (!brand || !engineIds.length) return jsonResponse({ ...base, ...(name === null ? nothing : {}), names: noAnswers }, 200);
    const rows = (await db.prepare(sourcesSql(engineIds.length, name !== null))
      .bind(brand.id, account.id, w.from, w.to, own, name, ...engineIds).all()).results;
    const { total, gaps, names } = countsFrom(rows);
    if (name !== null) return jsonResponse({ ...base, names: names.length ? names : noAnswers }, 200);
    return jsonResponse({
      ...base,
      answers: total.n, excluded: total.also, citedFrom: total.x,
      ownSite: { domain: own, answersCiting: own ? total.y : 0 },
      gapAnswers: total.name, gaps, names,
    }, 200);
  } catch (e) {
    console.error('dashboard_sources_failed', errorCode(e));
    return fail('server_error', 500);
  }
}
