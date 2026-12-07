"""Publish gate and deploy-set checks. Stdlib only.

The publish gate (class PublishGate) fails on anything that must not ship.
Run: python3 -m unittest discover -s tests
"""
import glob
import json
import os
import re
import unittest
from urllib.parse import unquote, urlsplit

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# IndexNow key (public by design: it is served as /<key>.txt so search engines can confirm pings). README: SEO.
INDEXNOW_KEY = '817594d3f525ba5b38edd6d05682195f'

# The deploy set: must match the `cp` line in README.md (Deploy).
DEPLOY_FILES = ['*.html', 'llms.txt', 'robots.txt', 'sitemap.xml', 'favicon.ico', '_headers', '_redirects', INDEXNOW_KEY + '.txt']
DEPLOY_DIRS = ['css', 'js', 'fonts', 'assets']
FORBIDDEN_IN_DIST = ['.agent', '.venv', 'tests', 'tools', 'README.md', 'worker', 'migrations']

# Real companies that must never be named in the deploy set. Kept here, not deployed.
KNOWN_COMPETITORS = [
    'Otterly', 'Peec AI', 'Scrunch', 'AthenaHQ', 'Profound AI', 'tryprofound', 'Semrush', 'Ahrefs',
    'BrightEdge', 'Rankscale', 'Evertune', 'Writesonic', 'Xfunnel', 'Bluefish AI', 'Gumshoe AI',
    'Hall AI', 'Goodie AI', 'Searchable AI', 'Yext',
]

# Key shapes that must never be committed. Each needs key material after the prefix.
SECRET_PATTERNS = [
    r'sk_live_[A-Za-z0-9]{10,}', r'sk_test_[A-Za-z0-9]{10,}', r'whsec_[A-Za-z0-9]{10,}',
    r'sk-ant-[A-Za-z0-9_-]{10,}', r'\bre_\w{20,}',
    # OpenAI project keys, Perplexity keys, and the two Gemini key shapes (AIza..., AQ. ...).
    r'sk-proj-[A-Za-z0-9_-]{20,}', r'pplx-[A-Za-z0-9]{20,}',
    r'AIza[0-9A-Za-z_-]{30,}', r'AQ\.[0-9A-Za-z_-]{30,}',
    # SerpApi keys (Phase 12D): 64 lowercase hex characters.
    r'(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])',
]
# Secret names that .dev.vars.example must list, each with an empty value.
DEV_VARS_SECRETS = [
    'ANTHROPIC_API_KEY', 'RESEND_API_KEY', 'TURNSTILE_SECRET', 'OWNER_NOTIFY_EMAIL', 'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET', 'OPENAI_API_KEY', 'PERPLEXITY_API_KEY', 'GEMINI_API_KEY', 'ADMIN_API_TOKEN',
    'SESSION_SECRET', 'OWNER_EMAILS', 'SERPAPI_API_KEY', 'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD',
]
SECRET_SKIP_DIRS = {'.venv', '.git', 'dist', 'node_modules', '.wrangler'}
SECRET_SKIP_FILES = {'.env', '.dev.vars'}
TEXT_EXT = ('.html', '.txt', '.xml', '.css', '.js', '.mjs', '')


def deploy_files():
    out = []
    for pat in DEPLOY_FILES:
        out += glob.glob(os.path.join(ROOT, pat))
    for d in DEPLOY_DIRS:
        for dirpath, _, names in os.walk(os.path.join(ROOT, d)):
            out += [os.path.join(dirpath, n) for n in names]
    return sorted(out)


def text_files():
    return [f for f in deploy_files() if os.path.splitext(f)[1] in TEXT_EXT or os.path.basename(f) in ('_headers', '_redirects')]


def rel(path):
    return os.path.relpath(path, ROOT)


def strip_jsonc(text):
    """Remove // and /* */ comments, leaving string contents alone."""
    out, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if c == '"':
            j = i + 1
            while text[j] != '"':
                j += 2 if text[j] == '\\' else 1
            out.append(text[i:j + 1])
            i = j + 1
        elif text.startswith('//', i):
            while i < n and text[i] != '\n':
                i += 1
        elif text.startswith('/*', i):
            i = text.index('*/', i) + 2
        else:
            out.append(c)
            i += 1
    return ''.join(out)


def read(path):
    with open(path, encoding='utf-8') as f:
        return f.read()


class PublishGate(unittest.TestCase):
    def test_no_placeholder_tokens(self):
        hits = [rel(f) for f in text_files() if 'PLACEHOLDER_' in read(f)]
        self.assertEqual(hits, [], 'PLACEHOLDER_ found (comments count)')

    def test_no_example_com(self):
        hits = [rel(f) for f in text_files() if re.search(r'(?<![\w.-])example\.com', read(f))]
        self.assertEqual(hits, [], 'example.com found in the deploy set')

    def test_form_action_https(self):
        action = re.search(r'<form class="contact-form" action="([^"]*)"', read(os.path.join(ROOT, 'contact.html'))).group(1)
        self.assertTrue(action.startswith('https://'), action)

    def test_headers_have_no_plausible(self):
        p = os.path.join(ROOT, '_headers')
        self.assertTrue(os.path.exists(p), '_headers is missing')
        self.assertNotIn('plausible.io', read(p))

    def test_dist_is_clean(self):
        dist = os.path.join(ROOT, 'dist')
        if not os.path.isdir(dist):
            self.skipTest('no dist/ built')
        present = [n for n in FORBIDDEN_IN_DIST if os.path.exists(os.path.join(dist, n))]
        self.assertEqual(present, [])
        for n in ('favicon.ico', '_headers', 'index.html'):
            self.assertTrue(os.path.exists(os.path.join(dist, n)), f'dist/ lacks {n}')


class Guardrails(unittest.TestCase):
    def test_no_competitor_names(self):
        pats = [(n, re.compile(r'\b' + re.escape(n) + r'\b', re.I)) for n in KNOWN_COMPETITORS]
        hits = [(rel(f), n) for f in text_files() for n, pat in pats if pat.search(read(f))]
        self.assertEqual(hits, [], 'competitor name in the deploy set')

    def test_no_secrets_in_repo(self):
        pats = [re.compile(p) for p in SECRET_PATTERNS]
        hits = []
        for dirpath, dirs, names in os.walk(ROOT):
            dirs[:] = [d for d in dirs if d not in SECRET_SKIP_DIRS]
            for n in names:
                if n in SECRET_SKIP_FILES:
                    continue
                path = os.path.join(dirpath, n)
                try:
                    src = read(path)
                except (UnicodeDecodeError, OSError):
                    continue
                hits += [rel(path) for p in pats if p.search(src)]
        self.assertEqual(hits, [], 'key-shaped string committed')
        for name in ('wrangler.jsonc', 'README.md'):
            src = read(os.path.join(ROOT, name))
            for p in pats:
                self.assertIsNone(p.search(src), name)

    def test_dev_vars_example_lists_secret_names_empty(self):
        lines = [l.strip() for l in read(os.path.join(ROOT, '.dev.vars.example')).splitlines()]
        assigned = dict(l.split('=', 1) for l in lines if l and not l.startswith('#'))
        for name in DEV_VARS_SECRETS:
            self.assertIn(name, assigned, f'.dev.vars.example lacks {name}')
        filled = [k for k, v in assigned.items() if v.strip()]
        self.assertEqual(filled, [], '.dev.vars.example must hold names only')

    def test_checkout_js_has_no_stripe_ids_or_keys(self):
        src = read(os.path.join(ROOT, 'js', 'checkout.js'))
        self.assertIsNone(re.search(r'\b(?:price|prod|coupon|cs|pk|sk|rk|whsec)_[A-Za-z0-9]', src))
        self.assertIn("fetch('/api/checkout'", src)

    def test_no_stripe_keys_in_deploy_set(self):
        pat = re.compile(r'\b(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9]+')
        hits = [rel(f) for f in text_files() if pat.search(read(f))]
        self.assertEqual(hits, [], 'Stripe key-shaped value in the deploy set')

    def test_wrangler_config(self):
        cfg = json.loads(strip_jsonc(read(os.path.join(ROOT, 'wrangler.jsonc'))))
        self.assertEqual(cfg['main'], 'worker/index.js')
        self.assertTrue(os.path.exists(os.path.join(ROOT, cfg['main'])))
        self.check_worker_env(cfg, 'ai-optimization-site', 'legible-prod')
        staging = cfg['env']['staging']
        self.check_worker_env(staging, 'ai-optimization-site-staging', 'legible-staging')
        self.assertEqual(cfg['vars']['ENVIRONMENT'], 'production')
        self.assertEqual(staging['vars']['ENVIRONMENT'], 'staging')
        self.assertNotEqual(cfg['name'], staging['name'])
        prod_db, stage_db = cfg['d1_databases'][0], staging['d1_databases'][0]
        self.assertNotEqual(prod_db['database_id'], stage_db['database_id'])
        self.assertNotEqual(prod_db['database_name'], stage_db['database_name'])
        # Queues: the run queue and (Phase 12A-2) the free preview's own queue, each with a consumer and a consumer for
        # its dead-letter queue, different names per environment, and the same two crons.
        self.check_queues(cfg, 'legible-runs', 'legible-runs-dlq', 'legible-audits', 'legible-audits-dlq')
        self.check_queues(staging, 'legible-runs-staging', 'legible-runs-dlq-staging', 'legible-audits-staging', 'legible-audits-dlq-staging')
        self.assertEqual(cfg['triggers']['crons'], ['0 3 * * *', '0 6 * * *'])
        self.assertEqual(staging['triggers']['crons'], cfg['triggers']['crons'])
        self.assertEqual(cfg['vars']['TRACKING_ENABLED'], 'true')
        self.assertEqual(staging['vars']['TRACKING_ENABLED'], 'true')
        # Stripe Checkout requires ticking the terms in both environments (needs each Stripe account's terms URL).
        self.assertEqual(cfg['vars']['STRIPE_TOS_CONSENT'], 'true')
        self.assertEqual(staging['vars']['STRIPE_TOS_CONSENT'], 'true')
        for env_vars in (cfg['vars'], staging['vars']):
            for k in ('DAILY_CHECK_CAP', 'COST_CAP_USD_STARTER', 'COST_CAP_USD_GROWTH', 'COST_CAP_USD_PRO', 'DAILY_SPEND_CAP_USD',
                      'RAW_RETENTION_DAYS', 'ROLLUP_RETENTION_DAYS', 'CANCELLED_RETENTION_DAYS', 'SUBSCRIPTION_RETENTION_DAYS'):
                self.assertTrue(str(env_vars[k]).isdigit(), k)

    def check_queues(self, cfg, queue, dlq, audits, audits_dlq):
        q = cfg['queues']
        self.assertEqual(q['producers'], [{'binding': 'RUN_QUEUE', 'queue': queue}, {'binding': 'AUDIT_QUEUE', 'queue': audits}])
        consumers = {c['queue']: c for c in q['consumers']}
        self.assertEqual(sorted(consumers), sorted([queue, dlq, audits, audits_dlq]))
        self.assertEqual(len(q['consumers']), 4)
        audit = consumers[audits]
        self.assertEqual((audit['max_batch_size'], audit['max_retries'], audit['dead_letter_queue']), (1, 3, audits_dlq))
        self.assertTrue(audit['dead_letter_queue'].endswith(('-dlq', '-dlq-staging')))
        run = consumers[queue]
        self.assertEqual(run['max_batch_size'], 1)
        self.assertEqual(run['max_retries'], 3)
        self.assertEqual(run['max_concurrency'], 2)
        self.assertEqual(run['dead_letter_queue'], dlq)
        self.assertEqual(consumers[dlq]['max_batch_size'], 1)
        # A thrown error must not be redelivered at once (a short D1 outage would use up every delivery).
        for c in q['consumers']:
            self.assertEqual(c['retry_delay'], 60, c['queue'])
        self.assertNotIn('dead_letter_queue', consumers[dlq])

    def check_worker_env(self, cfg, name, db_name):
        self.assertEqual(cfg['name'], name)
        self.assertEqual(cfg['assets']['directory'], './dist')
        self.assertEqual(cfg['assets']['not_found_handling'], '404-page')
        self.assertIn('/api/*', cfg['assets']['run_worker_first'])
        self.assertEqual([d['binding'] for d in cfg['d1_databases']], ['DB'])
        db = cfg['d1_databases'][0]
        self.assertEqual(db['database_name'], db_name)
        self.assertEqual(db['migrations_dir'], 'migrations')
        self.assertTrue(re.fullmatch(r'[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', db['database_id']))
        self.assertTrue(cfg['triggers']['crons'])

    def test_worker_disclaimer_and_no_competitors(self):
        files = [os.path.join(d, n) for d, _, names in os.walk(os.path.join(ROOT, 'worker')) for n in names if n.endswith(('.js', '.mjs'))]
        src = {f: read(f) for f in files}
        report = next(v for f, v in src.items() if f.endswith('report.js'))
        self.assertIn('This is an automated preview, not a measurement.', report)
        self.assertIn('one AI assistant', report)
        self.assertIn('answers with live web search', report)  # Phase 12A-2: the preview's questions search the web
        for f, text in src.items():
            if f.endswith('.test.mjs'):
                continue  # tests may mention names only to assert on them; none do today
            for name in KNOWN_COMPETITORS:
                self.assertIsNone(re.search(r'\b' + re.escape(name) + r'\b', text, re.I), f'{name} in {f}')

    def test_wrangler_audit_vars(self):
        cfg = json.loads(strip_jsonc(read(os.path.join(ROOT, 'wrangler.jsonc'))))
        for env_cfg in (cfg, cfg['env']['staging']):
            v = env_cfg['vars']
            self.assertEqual(v['ANTHROPIC_MODEL'], 'claude-sonnet-5-5')
            self.assertIn('@', v['EMAIL_FROM'])
            for k in ('DAILY_AUDIT_CAP', 'PER_EMAIL_LIMIT', 'PER_IP_LIMIT'):
                self.assertTrue(str(v[k]).isdigit(), k)
            self.assertNotIn('TURNSTILE_SECRET', v)

    def test_wrangler_var_parity(self):
        cfg = json.loads(strip_jsonc(read(os.path.join(ROOT, 'wrangler.jsonc'))))
        prod, staging = cfg['vars'], cfg['env']['staging']['vars']
        self.assertEqual(sorted(prod), sorted(staging), 'production and staging must define the same var names')
        for name in prod:
            self.assertFalse(name.endswith(('_KEY', '_SECRET', '_TOKEN')), f'{name} looks like a secret; use wrangler secret put')
        # The owner area's addresses are a secret (wrangler secret put OWNER_EMAILS), never a var: a var would put
        # addresses in the repo, be reset by every deploy, and clash with the secret of the same name.
        for env_vars in (prod, staging):
            self.assertNotIn('OWNER_EMAILS', env_vars)
        for env_vars in (prod, staging):
            self.assertEqual(env_vars['ENGINES_STARTER'], 'anthropic,openai,gemini')
            for name in ('ENGINES_GROWTH', 'ENGINES_PRO'):
                self.assertEqual(env_vars[name], 'anthropic,openai,perplexity,gemini')
        # Links in emails sent without a request (the monthly report) use SITE_URL: each environment its own site.
        self.assertEqual(prod['SITE_URL'], 'https://legibletechnologies.com')
        self.assertEqual(staging['SITE_URL'], 'https://ai-optimization-site-staging.kmaehren.workers.dev')
        # One SerpApi plan (250 searches a month) serves both environments, each counting in its own database: the limit is
        # the one Google var that differs on purpose, and the two together leave room for probes and concurrency.
        self.assertEqual((prod['GOOGLE_MONTHLY_CALL_LIMIT'], staging['GOOGLE_MONTHLY_CALL_LIMIT']), ('180', '40'))
        for env_vars in (prod, staging):
            self.assertEqual(env_vars['NAMES_MODEL'], 'claude-haiku-5-5')
            # Every check uses live web search (Phase 12A-2): no search-days schedule var of any kind remains.
            self.assertEqual([k for k in env_vars if k.startswith('SEARCH_DAYS')], [])
            # Starter is checked on Mondays, Wednesdays and Fridays only (Phase 12A-3, O-Q12); no other tier has a
            # check-days var (Growth, Pro and Enterprise are checked every day).
            self.assertEqual(env_vars['CHECK_DAYS_STARTER'], '1,3,5')
            self.assertEqual([k for k in env_vars if k.startswith('CHECK_DAYS')], ['CHECK_DAYS_STARTER'])
            # Three answers per check on every plan (Phase 12B, O-Q2); one var, no per-tier value.
            self.assertEqual(env_vars['RUNS_PER_CHECK'], '3')
            self.assertEqual([k for k in env_vars if k.startswith('RUNS_PER_CHECK')], ['RUNS_PER_CHECK'])
            # Google AI Overviews (Phase 12D): SerpApi's free plan, so no cost a call; in no plan's ENGINES_*
            # list while in pilot (accounts get it through limits_json.extraEngines).
            self.assertEqual(env_vars['GOOGLE_AI_PROVIDER'], 'serpapi')
            self.assertEqual(env_vars['SERPAPI_COST_USD_PER_CALL'], '0')
            for name in ('ENGINES_STARTER', 'ENGINES_GROWTH', 'ENGINES_PRO'):
                self.assertNotIn('aioverview', env_vars[name])
            for secret in ('SERPAPI_API_KEY', 'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD'):
                self.assertNotIn(secret, env_vars)
            # Spend caps per account per month by plan (Phase 12A-3: Starter 15 questions with web search on three days
            # a week; about 1.3 times the estimated spend; raised 2026-12-03 for Gemini on gemini-3.6-flash).
            self.assertEqual([env_vars[k] for k in ('COST_CAP_USD_STARTER', 'COST_CAP_USD_GROWTH', 'COST_CAP_USD_PRO')], ['49', '162', '364'])
        # The daily spend cap across all accounts: each environment its own.
        self.assertEqual(prod['DAILY_SPEND_CAP_USD'], '100')
        self.assertEqual(staging['DAILY_SPEND_CAP_USD'], '8')

    def test_no_coupon_vars(self):
        cfg = json.loads(strip_jsonc(read(os.path.join(ROOT, 'wrangler.jsonc'))))
        for env_cfg in (cfg, cfg['env']['staging']):
            self.assertEqual([k for k in env_cfg['vars'] if k.startswith('STRIPE_COUPON_')], [])

    def test_csp_expectations(self):
        line = next(l for l in read(os.path.join(ROOT, '_headers')).splitlines() if 'Content-Security-Policy:' in l)
        csp = {}
        for part in line.split('Content-Security-Policy:', 1)[1].split(';'):
            tokens = part.split()
            if tokens:
                csp[tokens[0]] = tokens[1:]
        self.assertEqual(csp['script-src'], ["'self'", 'https://challenges.cloudflare.com'])
        self.assertEqual(csp['frame-src'], ['https://challenges.cloudflare.com'])
        self.assertEqual(csp['connect-src'], ["'self'", 'https://formspree.io'])
        self.assertEqual(csp['form-action'], ["'self'", 'https://formspree.io'])
        self.assertEqual(csp['frame-ancestors'], ["'none'"])
        self.assertNotIn('unsafe-inline', line)
        self.assertNotIn('unsafe-eval', line)


class IndexNow(unittest.TestCase):
    def test_key_file(self):
        self.assertRegex(INDEXNOW_KEY, r'^[0-9a-f]{32}$')
        path = os.path.join(ROOT, INDEXNOW_KEY + '.txt')
        self.assertEqual(read(path), INDEXNOW_KEY)
        self.assertIn(path, deploy_files())
        # exactly one key file at the root, and it is the one the README documents
        keys = [n for n in os.listdir(ROOT) if re.fullmatch(r'[0-9a-f]{32}\.txt', n)]
        self.assertEqual(keys, [INDEXNOW_KEY + '.txt'])
        readme = read(os.path.join(ROOT, 'README.md'))
        self.assertIn('https://api.indexnow.org/indexnow', readme)
        self.assertIn(INDEXNOW_KEY, readme)


class DeployCompleteness(unittest.TestCase):
    def test_local_references_resolve_in_deploy_set(self):
        shipped = {os.path.abspath(f) for f in deploy_files()}
        attr = re.compile(r'\b(?:href|src)="([^"]*)"')
        srcset = re.compile(r'\bsrcset="([^"]*)"')
        bad = []
        for page in sorted(glob.glob(os.path.join(ROOT, '*.html'))):
            src = read(page)
            refs = attr.findall(src)
            for s in srcset.findall(src):
                refs += [part.strip().split()[0] for part in s.split(',') if part.strip()]
            for ref in refs:
                u = urlsplit(ref)
                if u.scheme or u.netloc or not u.path or ref.startswith(('#', 'mailto:', 'data:')):
                    continue
                path = unquote(u.path)
                target = os.path.join(ROOT, path.lstrip('/')) if path.startswith('/') else os.path.join(os.path.dirname(page), path)
                target = os.path.abspath(target)
                if os.path.isdir(target):
                    target = os.path.join(target, 'index.html')
                elif not os.path.splitext(target)[1]:
                    target += '.html'  # extensionless public URL (/packages) -> packages.html on disk
                if target not in shipped:
                    bad.append((rel(page), ref))
        self.assertEqual(bad, [], 'references that resolve outside the deploy set')

    def test_readme_cp_line_covers_deploy_set(self):
        line = next(l for l in read(os.path.join(ROOT, 'README.md')).splitlines() if l.startswith('mkdir -p dist'))
        for name in ('*.html', 'llms.txt', 'robots.txt', 'sitemap.xml', 'favicon.ico', '_headers', 'css', 'js', 'fonts', 'assets',
                     INDEXNOW_KEY + '.txt'):
            self.assertIn(name, line)
        for name in ('tests', 'tools', '.agent', '.venv', 'README.md'):
            self.assertNotIn(name, line)


if __name__ == '__main__':
    unittest.main()
