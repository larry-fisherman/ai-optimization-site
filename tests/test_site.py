"""Static site checks. Stdlib only. Run: python3 -m unittest discover -s tests"""
import glob
import html
import json
import os
import re
import unittest
import xml.etree.ElementTree as ET

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = 'https://legibletechnologies.com'
TOKEN = re.compile(r'PLACEHOLDER_[A-Z0-9_]+')
NOINDEX_PAGES = {'pricing-thanks.html', 'login.html', 'dashboard.html', 'owner.html'}  # left out of the sitemap
NAV = ['/industries', '/packages', '/ai-visibility-audit', '/resources', '/about', '/contact']


def read(rel):
    with open(os.path.join(ROOT, rel), encoding='utf-8') as f:
        return f.read()


def pages():
    return sorted(os.path.basename(p) for p in glob.glob(os.path.join(ROOT, '*.html')))


def block(src, name):
    m = re.search(r'<!-- BEGIN shared:%s -->.*?<!-- END shared:%s -->' % (name, name), src, re.S)
    return m.group(0) if m else None


def normalise_404(b):
    # 404.html is served at any depth, so its links are root-absolute.
    # Documented normalisation: href="/#x" -> href="./#x", href="/file.ext" -> href="file.ext".
    # Extensionless page links (/packages) are root-absolute on every page and stay as they are.
    b = b.replace('href="/#', 'href="./#')
    return re.sub(r'href="/(?=[^"/#?]*\.[A-Za-z0-9]+["#?])', 'href="', b)


def ld_blocks(src):
    return re.findall(r'<script type="application/ld\+json">\n?(.*?)\n?\s*</script>', src, re.S)


def sitemap_locs():
    tree = ET.parse(os.path.join(ROOT, 'sitemap.xml'))
    ns = {'s': 'http://www.sitemaps.org/schemas/sitemap/0.9'}
    return {e.text.strip() for e in tree.getroot().findall('s:url/s:loc', ns)}


def page_url(name):
    # the extensionless URL is canonical: Cloudflare 307-redirects /x.html to /x
    return BASE + '/' if name == 'index.html' else BASE + '/' + name[:-len('.html')]


class SharedChrome(unittest.TestCase):
    def test_blocks_identical(self):
        index = read('index.html')
        for name in ('header', 'footer'):
            ref = block(index, name)
            self.assertIsNotNone(ref, f'index.html has no shared:{name} block')
            for p in pages():
                if p == 'index.html':
                    continue
                b = block(read(p), name)
                self.assertIsNotNone(b, f'{p} has no shared:{name} block')
                if p == '404.html':
                    b = normalise_404(b)
                self.assertEqual(b, ref, f'{p} shared:{name} differs from index.html')

    def test_footer_note(self):
        for p in pages():
            b = block(read(p), 'footer')
            with self.subTest(page=p):
                self.assertNotIn('guarantee results', b)
                self.assertIn('hard to use', b)

    def test_no_founder(self):
        for p in pages() + ['llms.txt']:
            src = read(p)
            with self.subTest(page=p):
                if p == 'about.html':
                    src = src.replace('Founded by Lucas', '')
                src = src.replace('calendly.com/lucas-legibletechnologies', '')
                self.assertNotRegex(src, r'(?i)founder|lucas')
                self.assertNotIn('"Person"', src)

    def test_no_founder_file_names(self):
        names = [n for n in os.listdir(ROOT) if os.path.isfile(os.path.join(ROOT, n))]
        self.assertEqual([n for n in names if 'founder' in n.lower()], [])

    def test_wordmark_technologies(self):
        index = read('index.html')
        for name in ('header', 'footer'):
            b = block(index, name)
            self.assertIn('aria-label="Legible Technologies, home"', b, name)
            self.assertIn('<span class="wordmark__text">Legible</span> <span class="wordmark__sub">Technologies</span>', b, name)

    def test_footer_year(self):
        self.assertIn('data-year', block(read('index.html'), 'footer'))

    def test_header_sign_in(self):
        header = block(read('index.html'), 'header')
        ctas = re.findall(r'<a class="[^"]*\bsite-header__cta\b[^"]*" href="([^"]+)"[^>]*>([^<]+)</a>', header)
        self.assertEqual(ctas, [('/login', 'Sign in')])
        items = re.findall(r'<li class="site-nav__cta-item"><a href="([^"]+)">([^<]+)</a></li>', header)
        self.assertEqual(items, [('/login', 'Sign in')])
        self.assertIn('data-track-label="Header: Sign in"', header)
        nav = re.search(r'<ul class="site-nav__list"[^>]*>(.*?)</ul>', header, re.S).group(1)
        self.assertIn(('/ai-visibility-audit', 'Free AI check'), re.findall(r'<li><a href="([^"]+)">([^<]+)</a></li>', nav))

    def test_footer_paths(self):
        footer = block(read('index.html'), 'footer')
        self.assertIn('href="/ai-visibility-audit#preview"', footer)
        self.assertIn('href="/packages"', footer)
        self.assertIn('href="/login"', footer)


class Booking(unittest.TestCase):
    URL = 'https://calendly.com/lucas-legibletechnologies'

    def test_only_one_calendly_url_and_it_is_https(self):
        found = set()
        for p, src in [(p, read(p)) for p in pages()] + [('llms.txt', read('llms.txt'))]:
            found |= set(re.findall(r'(?i)(?:https?:)?(?://)?calendly\.com[^\s"\'<>)]*', src))
        self.assertEqual(found, {self.URL})

    def test_booking_link_on_key_pages(self):
        for p in ('contact.html', 'packages.html'):
            with self.subTest(page=p):
                self.assertRegex(read(p), r'<a class="button button--pill" href="%s" rel="noopener" data-track="CTA Click"' % re.escape(self.URL))

    def test_cited_rule_date_in_three_places(self):
        # worker/lib/runs.js, js/app/views.js and methodology.html carry the same day; the owner sets all three.
        days = {re.search(r"CITED_RULE_FROM = '(\d{4})-(\d{2})-(\d{2})'", read(p)).groups() for p in ('worker/lib/runs.js', 'js/app/views.js')}
        self.assertEqual(len(days), 1)
        year, month, day = next(iter(days))
        names = 'January February March April May June July August September October November December'.split()
        self.assertIn(f'Before {int(day)} {names[int(month) - 1]} {year} it counted every source returned', read('methodology.html'))

    def test_about_lists_only_the_assistants_that_run(self):
        # The plans ask these four through their APIs; Google AI Overviews is a pilot on no plan, and nothing measures
        # referral traffic (12C-12G review).
        about = read('about.html')
        for name in ('ChatGPT', 'Claude', 'Perplexity', 'Gemini'):
            self.assertIn(name, about)
        for claim in ('AI Overviews', 'referral traffic', 'Grok'):
            self.assertNotIn(claim, about)
        self.assertNotIn('Grok', read('ai-visibility-audit.html'))

    def test_founded_by_line_only_on_about(self):
        for p in pages():
            self.assertEqual('Founded by Lucas' in read(p), p == 'about.html', p)


class NoMailtoButtonsNoBadge(unittest.TestCase):
    def test_no_mailto_buttons(self):
        for p in pages():
            self.assertIsNone(re.search(r'<a class="button[^"]*" href="mailto:', read(p)), p)

    def test_no_badge(self):
        files = pages() + [os.path.relpath(f, ROOT) for f in glob.glob(os.path.join(ROOT, 'css', '*.css'))]
        for f in files:
            src = read(f)
            self.assertNotIn('site-header__status', src, f)
            self.assertNotIn('status-dot', src, f)
            self.assertIsNone(re.search('indexed', src, re.I), f)
        self.assertIn('@keyframes pulse', read('css/main.css'))


class JsonLd(unittest.TestCase):
    def test_all_parse(self):
        for p in pages():
            for b in ld_blocks(read(p)):
                with self.subTest(page=p):
                    json.loads(b)

    def test_index_org(self):
        src = read('index.html')
        docs = [json.loads(b) for b in ld_blocks(src)]
        graph = next(d['@graph'] for d in docs if '@graph' in d)
        org = next(n for n in graph if n['@type'] == 'Organization')
        for key in ('logo', 'areaServed'):
            self.assertIn(key, org)
        # the FAQ lives on packages.html now
        self.assertNotIn('FAQPage', src)

    def test_faq(self):
        src = read('packages.html')
        docs = [json.loads(b) for b in ld_blocks(src)]
        faq = next(d for d in docs if d.get('@type') == 'FAQPage')
        # 6 since the lawyer's review (2026-12-06): "What happens if a check fails or is skipped?" (wording item 29-10).
        self.assertEqual(len(faq['mainEntity']), 6)
        section = re.search(r'<section[^>]*id="faq".*?</section>', src, re.S).group(0)
        visible = [html.unescape(s) for s in re.findall(r'<summary>(.*?)</summary>', section, re.S)]
        self.assertEqual(len(visible), len(faq['mainEntity']))
        for q in faq['mainEntity']:
            self.assertIn(q['name'], visible)

    def test_faq_answers_match_visible(self):
        src = read('packages.html')
        faq = next(json.loads(b) for b in ld_blocks(src) if '"FAQPage"' in b)
        section = re.search(r'<section[^>]*id="faq".*?</section>', src, re.S).group(0)
        visible = {html.unescape(q): html.unescape(re.sub(r'<[^>]+>', '', a))
                   for q, a in re.findall(r'<summary>(.*?)</summary>\s*<p>(.*?)</p>', section, re.S)}
        for q in faq['mainEntity']:
            self.assertEqual(q['acceptedAnswer']['text'], visible.get(q['name']), q['name'])

    def test_service_nodes_match_pages(self):
        graph = json.loads(ld_blocks(read('index.html'))[0])['@graph']
        on_index = {n['@id']: n for n in graph if n['@type'] == 'Service'}
        self.assertEqual(len(on_index), 5)
        for sid, node in on_index.items():
            page = node['url'][len(BASE) + 1:] + '.html'
            with self.subTest(page=page):
                sub = json.loads(ld_blocks(read(page))[0])['@graph']
                svc = [n for n in sub if n['@type'] == 'Service']
                self.assertEqual(len(svc), 1)
                for key in ('@id', 'url', 'name', 'serviceType', 'description', 'provider'):
                    self.assertEqual(svc[0][key], node[key], key)

    def test_mirror_identical(self):
        src = read('index.html')
        head = ld_blocks(src)[0]
        pre = re.search(r'<pre[^>]*id="src-jsonld"[^>]*>(.*?)</pre>', src, re.S).group(1)
        self.assertEqual(html.unescape(pre), head)


class Placeholders(unittest.TestCase):
    def test_tokens_match_readme(self):
        files = []
        for pat in ('*.html', '*.txt', '*.xml', 'js/*.js', 'assets/*.svg'):
            files += glob.glob(os.path.join(ROOT, pat))
        used = set()
        for f in files:
            with open(f, encoding='utf-8') as fh:
                used |= set(TOKEN.findall(fh.read()))
        readme = read('README.md')
        table = readme[readme.index('## Placeholders'):]
        listed = set(re.findall(r'^\| `(PLACEHOLDER_[A-Z0-9_]+)`', table, re.M))
        self.assertEqual(used - listed, set(), 'tokens in the source missing from the README table')
        self.assertEqual(listed - used, set(), 'README rows for tokens no longer in the source')


class SitemapAndCanonical(unittest.TestCase):
    def test_sitemap(self):
        expected = {page_url(p) for p in pages() if p != '404.html' and p not in NOINDEX_PAGES}
        self.assertEqual(sitemap_locs(), expected)

    def test_404(self):
        src = read('404.html')
        self.assertIn('noindex', src)
        self.assertNotIn(BASE + '/404.html', sitemap_locs())
        self.assertNotIn(BASE + '/404', sitemap_locs())
        self.assertNotIn('rel="canonical"', src)

    def test_canonicals(self):
        locs = sitemap_locs()
        for p in pages():
            if p == '404.html' or p in NOINDEX_PAGES:
                continue
            c = re.findall(r'<link rel="canonical" href="([^"]+)">', read(p))
            self.assertEqual(len(c), 1, p)
            self.assertEqual(c[0], page_url(p), p)
            self.assertIn(c[0], locs, p)


# page -> words allowed there (empty: no page may use them)
CLAIM_WORD_ALLOW = {}
PRICE_PAGES = {'packages.html', 'terms.html', 'pricing-thanks.html'}
PRICES_ALLOWED = {'$79', '$199', '$449'}  # Phase 12F (O-Q1, O-Q12)
LENS_PRICE = '$18'  # the fictional Lens demo on index.html


class Claims(unittest.TestCase):
    def sources(self):
        return [(p, read(p)) for p in pages()] + [('llms.txt', read('llms.txt'))]

    def test_no_review_markup(self):
        for p, src in self.sources():
            with self.subTest(page=p):
                self.assertNotIn('aggregateRating', src)
                self.assertNotIn('ratingValue', src)
                for b in ld_blocks(src):
                    self.assertNotIn('"Review"', b)

    def test_no_testimonial_or_verified(self):
        for p, src in self.sources():
            with self.subTest(page=p):
                for word in ('testimonial', 'verified'):
                    if word not in CLAIM_WORD_ALLOW.get(p, ()):
                        self.assertNotRegex(src, r'(?i)' + word)

    def test_percentages_only_in_the_aggarwal_sentence(self):
        for p, src in self.sources():
            # the one sourced statistic (README: Aggarwal et al.)
            src = re.sub(r'<p class="research__finding">.*?</p>', '', src, flags=re.S)
            with self.subTest(page=p):
                self.assertNotRegex(src, r'\d\s?(?:%|percent\b)')

    def test_price_allow_list(self):
        amount = re.compile(r'\$\d+(?:,\d{3})*(?:\.\d+)?')
        for p, src in self.sources():
            allowed = set(PRICES_ALLOWED) if p in PRICE_PAGES else set()
            if p == 'index.html':
                allowed.add(LENS_PRICE)
            with self.subTest(page=p):
                self.assertEqual(set(amount.findall(src)) - allowed, set())

    def test_no_first_month_offer(self):
        for p, src in self.sources():
            with self.subTest(page=p):
                self.assertNotRegex(src, r'(?i)first month')


class Pricing(unittest.TestCase):
    def test_included_items_explained(self):
        lists = re.findall(r'<ul class="checklist tier__list">(.*?)</ul>', read('packages.html'), re.S)
        self.assertEqual(len(lists), 4)
        for items in lists:
            for li in re.findall(r'<li>(.*?)</li>', items, re.S):
                if li.startswith('Everything in'):
                    continue
                with self.subTest(item=li[:40]):
                    self.assertIn('class="tier__desc"', li)

    def test_pro_items(self):
        # Phase 10A, rewritten in Phase 12F: site improvements done with the customer on the page, in the Pro Offer and
        # in llms.txt; "more in-depth AI searches" is gone (O-Q10). Pro is checked every day, so its copy never names
        # weekdays or a number of days a week (only Starter's does, O-Q12). Google AI Overviews is a pilot: no plan
        # lists it.
        src = read('packages.html')
        pro = re.search(r'<li class="tier" id="pro".*?</li>\s*<li class="tier" id="enterprise"', src, re.S).group(0)
        items = re.findall(r'<li>(.*?)</li>', re.search(r'<ul class="checklist tier__list">(.*?)</ul>', pro, re.S).group(1), re.S)
        li = next((i for i in items if i.startswith('Site improvements, done with you <span class="tier__desc">')), None)
        self.assertIsNotNone(li)
        self.assertRegex(li, r'<span class="tier__desc">[^<]+\.</span>$')
        offer = next(json.loads(b) for b in ld_blocks(src) if '#offer-pro' in b)
        offer = next(o for o in offer['@graph'] if o.get('@id', '').endswith('#offer-pro'))
        self.assertIn('adjusting your site for AI assistants', offer['description'])
        llms_pro = next(l for l in read('llms.txt').splitlines() if l.startswith('- Pro:'))
        self.assertIn('site improvements done with the customer', llms_pro)
        weekday = r'(?i)monday|tuesday|wednesday|thursday|friday|saturday|sunday|\b(?:mon|wed|fri)\b|(?:two|three|2|3) (?:days|times) a week|twice a week'
        for name, text in (('pro tier', pro), ('pro offer', offer['description']), ('llms pro', llms_pro)):
            with self.subTest(text=name):
                self.assertNotRegex(text, weekday)
        for p in ('packages.html', 'llms.txt', 'terms.html'):
            with self.subTest(page=p):
                self.assertNotRegex(read(p), r'(?i)more in-depth|AI Overview')


class Terms(unittest.TestCase):
    def test_terms_page(self):
        self.assertTrue(os.path.isfile(os.path.join(ROOT, 'terms.html')))
        self.assertIn(BASE + '/terms', sitemap_locs())
        src = read('terms.html')
        self.assertIn('cancel at any time in the Stripe customer portal', src)
        self.assertIn('Manage or cancel your subscription', src)
        self.assertIn('prorated for the unused part of the billing period', src)
        self.assertIn('not legal advice', src.lower())

    def test_linked_from_pricing_and_privacy(self):
        for p in ('packages.html', 'privacy.html'):
            with self.subTest(page=p):
                self.assertIn('href="/terms"', read(p))


INDUSTRIES = ['saas', 'ecommerce', 'professional-services', 'retail', 'hospitality', 'travel', 'finance', 'insurance']


class Industries(unittest.TestCase):
    def test_page_set(self):
        found = sorted(p for p in pages() if p.startswith('industry-'))
        self.assertEqual(found, sorted('industry-%s.html' % s for s in INDUSTRIES))

    def test_hub_and_home_list_in_market_fit_order(self):
        want = ['/industry-%s' % s for s in INDUSTRIES]
        hub = read('industries.html')
        self.assertEqual([h for h in re.findall(r'href="(/industry-[^"]+)"', hub)], want)
        home = re.search(r'<section[^>]*id="industries".*?</section>', read('index.html'), re.S).group(0)
        self.assertEqual(re.findall(r'href="(/industry-[^"]+)"', home), want)
        self.assertIn('href="/industries"', home)

    def test_industry_pages(self):
        for s in INDUSTRIES:
            p = 'industry-%s.html' % s
            src = read(p)
            with self.subTest(page=p):
                self.assertIn('href="/industries"', src)
                self.assertRegex(src, r'<h1[^>]*>AI visibility for [^<]+</h1>')
                graph = json.loads(ld_blocks(src)[0])['@graph']
                types = [n['@type'] for n in graph]
                self.assertIn('WebPage', types)
                crumbs = next(n for n in graph if n['@type'] == 'BreadcrumbList')['itemListElement']
                self.assertEqual([c['item'] for c in crumbs], [BASE + '/', BASE + '/industries', page_url(p)])
                # example questions are labelled as examples
                self.assertIn('Example questions customers ask assistants', src)
                self.assertIn('Illustrative examples written by Legible', src)
                # CTAs: the free preview, the booking link, pricing
                self.assertIn('href="/ai-visibility-audit#preview"', src)
                self.assertRegex(src, r'<a class="button button--pill" href="%s" rel="noopener" data-track="CTA Click"' % re.escape(Booking.URL))
                self.assertIn('href="/packages"', src)
                # no digits in the visible copy: no numbers or statistics unless sourced
                main = re.search(r'<main.*?</main>', src, re.S).group(0)
                self.assertNotRegex(re.sub(r'<[^>]+>', '', main), r'\d')

    def test_regulated_industries_keep_compliance_with_client(self):
        for s in ('finance', 'insurance'):
            src = read('industry-%s.html' % s)
            with self.subTest(page=s):
                self.assertIn('general information', src)
                self.assertIn('that review stays with you', src)


PAGE_TYPES = ('WebPage', 'AboutPage', 'ContactPage')
# Decorative images: alt="" on purpose, inside an aria-hidden container. Every other <img> needs real alt text.
DECORATIVE_IMAGES = {('index.html', 'hero__poster')}


def sitemap_lastmods():
    tree = ET.parse(os.path.join(ROOT, 'sitemap.xml'))
    ns = {'s': 'http://www.sitemaps.org/schemas/sitemap/0.9'}
    return {u.find('s:loc', ns).text.strip(): u.find('s:lastmod', ns).text.strip()
            for u in tree.getroot().findall('s:url', ns)}


def indexable_pages():
    return [p for p in pages() if p != '404.html' and p not in NOINDEX_PAGES]


def page_graph(p):
    out = []
    for b in ld_blocks(read(p)):
        d = json.loads(b)
        out += d.get('@graph', [d])
    return out


class Seo(unittest.TestCase):
    def test_unique_titles_and_descriptions(self):
        for tag in (r'<title>([^<]+)</title>', r'<meta name="description" content="([^"]+)">'):
            seen = {}
            for p in pages():
                v = re.search(tag, read(p)).group(1)
                with self.subTest(page=p, tag=tag):
                    self.assertNotIn(v, seen, f'{p} repeats {seen.get(v)}')
                seen[v] = p

    def test_every_sitemap_entry_has_lastmod(self):
        mods = sitemap_lastmods()
        self.assertEqual(set(mods), sitemap_locs())
        for loc, mod in mods.items():
            self.assertRegex(mod, r'^\d{4}-\d{2}-\d{2}$', loc)

    def test_webpage_and_breadcrumbs(self):
        for p in indexable_pages():
            graph = page_graph(p)
            with self.subTest(page=p):
                nodes = [n for n in graph if n.get('@type') in PAGE_TYPES and n.get('url') == page_url(p)]
                self.assertEqual(len(nodes), 1)
                if p != 'index.html':
                    crumbs = next(n for n in graph if n.get('@type') == 'BreadcrumbList')['itemListElement']
                    self.assertEqual(crumbs[0]['item'], BASE + '/')
                    self.assertEqual(crumbs[-1]['item'], page_url(p))

    def test_date_modified_matches_sitemap_lastmod(self):
        mods = sitemap_lastmods()
        for p in indexable_pages():
            node = next(n for n in page_graph(p) if n.get('@type') in PAGE_TYPES and n.get('url') == page_url(p))
            with self.subTest(page=p):
                self.assertEqual(node.get('dateModified'), mods[page_url(p)])

    def test_images_have_size_and_alt(self):
        for p in pages():
            for img in re.findall(r'<img\b[^>]*>', read(p)):
                with self.subTest(page=p, img=img[:60]):
                    self.assertRegex(img, r'\swidth="\d+"')
                    self.assertRegex(img, r'\sheight="\d+"')
                    alt = re.search(r'\salt="([^"]*)"', img)
                    self.assertIsNotNone(alt, 'missing alt')
                    cls = re.search(r'\sclass="([^"]*)"', img)
                    if (p, cls.group(1) if cls else '') in DECORATIVE_IMAGES:
                        self.assertEqual(alt.group(1), '')
                        continue
                    text = alt.group(1).strip()
                    self.assertGreaterEqual(len(text.split()), 2, 'alt text should describe the image')
                    self.assertNotRegex(text, r'(?i)\.(png|jpe?g|webp|svg|gif)\b|^(image|photo|picture|img)\b')

    def test_decorative_images_are_hidden(self):
        src = read('index.html')
        media = re.search(r'<div class="hero__media" aria-hidden="true">.*?</div>', src, re.S).group(0)
        self.assertIn('class="hero__poster"', media)

    def test_robots(self):
        src = read('robots.txt')
        groups = [g for g in src.split('\n\n') if 'User-agent:' in g]
        self.assertTrue(groups)
        for g in groups:
            with self.subTest(group=g.splitlines()[-1]):
                for path in ('/api/', '/pricing-thanks', '/pricing-thanks.html', '/login', '/login.html', '/dashboard', '/dashboard.html', '/owner', '/owner.html'):
                    self.assertIn('Disallow: %s\n' % path, g + '\n')
        self.assertIn('Sitemap: %s/sitemap.xml' % BASE, src)


class EveryPage(unittest.TestCase):
    def test_basics(self):
        for p in pages():
            src = read(p)
            with self.subTest(page=p):
                header = block(src, 'header')
                if p == '404.html':
                    header = normalise_404(header)
                hrefs = re.findall(r'<li><a href="([^"]+)">', header)
                self.assertEqual(hrefs, NAV)
                self.assertEqual(len(re.findall(r'<h1[\s>]', src)), 1)
                self.assertRegex(src, r'<title>[^<]+</title>')
                self.assertRegex(src, r'<meta name="description" content="[^"]+">')
                self.assertRegex(src, r'<script type="module" src="/?js/main\.js"></script>')
                # ICO first (Safari, older browsers), then the SVG (Chrome/Firefox prefer it), then iOS
                self.assertRegex(src, r'<link rel="icon" href="/?favicon\.ico" sizes="32x32">\s*'
                                      r'<link rel="icon" href="/?assets/favicon\.svg" type="image/svg\+xml">\s*'
                                      r'<link rel="apple-touch-icon" href="/?assets/apple-touch-icon\.png">')


RETIRED = {'contact', 'packages', 'about', 'measure'}  # home anchors that moved to their own pages


def page_links(p):
    """(href, target page or None, fragment) for every relative href in page p."""
    src = read(p)
    if p == '404.html':
        src = normalise_404(src.replace('href="/"', 'href="./"'))
    out = []
    for href in re.findall(r'\shref="([^"]*)"', src):
        if re.match(r'(https?:|mailto:)', href):
            continue
        path, _, frag = href.partition('#')
        path = path.split('?')[0]
        if path in ('', '.'):
            target = p if href.startswith('#') else 'index.html'
        elif path in ('./', '/'):
            target = 'index.html'
        else:
            target = path[2:] if path.startswith('./') else path.lstrip('/')
            if not os.path.splitext(target)[1]:
                target += '.html'  # extensionless public URL -> file on disk
        out.append((href, target, frag))
    return out


def ids(p):
    return set(re.findall(r'\sid="([^"]+)"', read(p)))


class Links(unittest.TestCase):
    def test_files_exist(self):
        for p in pages():
            for href, target, _ in page_links(p):
                with self.subTest(page=p, href=href):
                    self.assertTrue(os.path.isfile(os.path.join(ROOT, target)), f'{p}: {href} -> {target} missing')

    def test_fragments_exist(self):
        for p in pages():
            for href, target, frag in page_links(p):
                if not frag or not target.endswith('.html'):
                    continue
                with self.subTest(page=p, href=href):
                    self.assertIn(frag, ids(target), f'{p}: {href} -> no id="{frag}" in {target}')

    def test_no_html_extension_in_page_links(self):
        for p in pages():
            for href, _, _ in page_links(p):
                with self.subTest(page=p, href=href):
                    self.assertNotRegex(href.split('#')[0].split('?')[0], r'\.html$')

    def test_no_html_extension_in_public_urls(self):
        for f in pages() + ['sitemap.xml', 'llms.txt', 'robots.txt']:
            with self.subTest(file=f):
                self.assertNotRegex(read(f), re.escape(BASE) + r'/[^\s"<>#]*\.html')

    def test_no_retired_anchors(self):
        for p in pages():
            for href, target, frag in page_links(p):
                with self.subTest(page=p, href=href):
                    self.assertNotIn(frag, RETIRED, f'{p}: {href} points at a retired home anchor')
                    self.assertFalse(target == 'index.html' and frag == 'faq', f'{p}: {href} (the FAQ is on packages.html)')


class ContactAndLens(unittest.TestCase):
    def test_contact_form_single_home(self):
        homes = {p: read(p).count('class="contact-form"') for p in pages()}
        self.assertEqual({p: n for p, n in homes.items() if n}, {'contact.html': 1})
        action = re.search(r'<form class="contact-form" action="([^"]*)"', read('contact.html')).group(1)
        self.assertEqual(action, 'https://formspree.io/f/mqpegpzr')

    def test_lens_on_home(self):
        src = read('index.html')
        hero = re.search(r'<section[^>]*class="hero[^"]*"[^>]*>.*?</section>', src, re.S).group(0)
        self.assertNotIn('id="lens"', hero)
        shift = re.search(r'<section[^>]*id="shift".*?</section>', src, re.S).group(0)
        self.assertIn('id="lens"', shift)
        self.assertIn('<link rel="stylesheet" href="css/hero.css">', src)


class HomeOrder(unittest.TestCase):
    def test_no_marquee(self):
        files = ['index.html'] + [os.path.relpath(f, ROOT) for f in glob.glob(os.path.join(ROOT, 'css', '*.css'))]
        for f in files:
            self.assertNotIn('marquee', read(f), f)

    def test_shift_follows_hero(self):
        src = read('index.html')
        hero = re.search(r'<section[^>]*class="hero[^"]*"[^>]*>.*?</section>', src, re.S)
        rest = src[hero.end():]
        rest = re.sub(r'\A(?:\s+|<!--.*?-->)*', '', rest, flags=re.S)
        tag = re.match(r'<[^>]+>', rest).group(0)
        self.assertTrue(tag.startswith('<section'), tag)
        self.assertIn('id="shift"', tag)


def hero_section():
    return re.search(r'<section[^>]*class="hero[^"]*"[^>]*>.*?</section>', read('index.html'), re.S).group(0)


class HeroCta(unittest.TestCase):
    def test_hero_cta(self):
        hero = hero_section()
        buttons = re.findall(r'<a class="button[^"]*" href="([^"]+)"', hero)
        self.assertEqual(buttons, ['/ai-visibility-audit#preview'])
        self.assertNotIn('calendly', hero.lower())


class HeroMedia(unittest.TestCase):
    def test_hero_media_markup(self):
        hero = hero_section()
        video = re.search(r'<video\b[^>]*>', hero).group(0)
        for attr in ('muted', 'playsinline', 'loop'):
            self.assertRegex(video, r'\s%s[\s>=]' % attr)
        for attr in ('autoplay', 'controls', 'poster', 'src='):
            self.assertIsNone(re.search(r'\s%s' % attr, video), attr)
        img = re.search(r'<img class="hero__poster"[^>]*>', hero).group(0)
        self.assertIn('alt=""', img)
        self.assertRegex(img, r'\swidth="\d+"')
        self.assertRegex(img, r'\sheight="\d+"')
        btn = re.search(r'<button type="button" class="hero__media-toggle"[^>]*>', hero).group(0)
        self.assertRegex(btn, r'\shidden[\s>]')

    def test_hero_assets_exist_and_budget(self):
        hero = hero_section()
        paths = re.findall(r'\s(?:src|data-src-[a-z]+)="([^"]+)"', hero)
        for srcset in re.findall(r'\ssrcset="([^"]+)"', hero):
            paths += [part.strip().split()[0] for part in srcset.split(',')]
        self.assertTrue(paths)
        for rel in paths:
            with self.subTest(path=rel):
                self.assertTrue(rel.startswith('assets/hero/'), rel)
                full = os.path.join(ROOT, rel)
                self.assertTrue(os.path.isfile(full), rel)
                size = os.path.getsize(full)
                if rel.endswith('.mp4'):
                    # SD: Pexels' smallest usable rendition of the clip is 2.81 MB; no re-encode
                    self.assertLessEqual(size, 3000000 if rel in re.findall(r'data-src-sd="([^"]+)"', hero) else 5000000)
                elif rel.endswith('-960.webp'):
                    self.assertLessEqual(size, 80000)  # the mobile LCP image
                elif rel.endswith('.webp'):
                    self.assertLessEqual(size, 200000)

    def test_hero_media_credited(self):
        readme = read('README.md')
        media = readme[readme.index('### Third-party media'):]
        media = media[:media.index('\n## ')]
        for f in os.listdir(os.path.join(ROOT, 'assets', 'hero')):
            if f.endswith(('.mp4', '.webp')):
                self.assertIn(f, media)
        self.assertIn('https://www.pexels.com/video/a-drone-footage-of-ocean-waves-6981292/', media)
        self.assertIn('Mikhail Nilov', media)
        self.assertIn('Pexels License', media)
        self.assertIn('https://www.pexels.com/license/', media)

    def test_hero_media_wiring(self):
        self.assertTrue(os.path.isfile(os.path.join(ROOT, 'js', 'hero-media.js')))
        main = read('js/main.js')
        self.assertIn("import { initHeroMedia } from './hero-media.js';", main)
        self.assertRegex(main, r"run\(\(\) => initHeroMedia\(heroMedia, mq\), \(\) => heroMedia\.classList\.add\('is-static'\)\)")
        mod = read('js/hero-media.js')
        self.assertIn('export function initHeroMedia(', mod)
        self.assertIn("addEventListener('error'", mod)

    def test_hero_media_css(self):
        css = read('css/main.css')
        self.assertIn('.hero__media-toggle[hidden] { display: none; }', css)
        self.assertIn('.hero__media.is-static .hero__video { display: none; }', css)
        prints = css[css.index('@media print'):]
        rule = re.search(r'([^{}]*)\{ display: none !important; \}', prints).group(1)
        for sel in ('.hero__media', '.hero__media-toggle'):
            self.assertIn(sel, rule)


class LensAnswerCard(unittest.TestCase):
    def test_answer_and_cue_share_a_cell(self):
        css = read('css/hero.css')
        self.assertRegex(css, r'\.answer__a > span:last-child \{ grid-area: 1 / 2;')
        cue = re.search(r'\.lens\[data-answer="pending"\] \.answer__a::after \{([^}]*)\}', css).group(1)
        self.assertIn('grid-area: 1 / 2;', cue)
        phone = css[css.index('@media (max-width: 29.99em)'):]
        phone = phone[:phone.index('\n}\n')]
        self.assertRegex(phone, r'\.answer__a > span:last-child,\s*\.lens\[data-answer="pending"\] \.answer__a::after \{ grid-area: 2 / 1; \}')

    def test_reserved_heights_wired(self):
        css, js = read('css/hero.css'), read('js/lens.js')
        for var in ('--lens-q-min', '--lens-a-min', '--lens-s-min', '--lens-mock-min'):
            with self.subTest(var=var):
                self.assertIn('var(%s' % var, css)
                self.assertIn("'%s'" % var, js)


class SampleReport(unittest.TestCase):
    def test_illustrative_label(self):
        src = read('sample-report.html')
        main = re.search(r'<main.*?</main>', src, re.S).group(0)
        # every mock report block carries the label; the business lives on a .example domain
        reports = re.findall(r'<article class="report".*?</article>', main, re.S)
        self.assertTrue(reports)
        for r in reports:
            self.assertIn('Illustrative example, fictional data', r)
        self.assertIn('sampleledger.example', main)


class Blog(unittest.TestCase):
    def test_posts(self):
        posts = [p for p in pages() if p.startswith('blog-')]
        self.assertTrue(posts)
        index = read('blog.html')
        for p in posts:
            src = read(p)
            with self.subTest(page=p):
                post = next(n for n in page_graph(p) if n.get('@type') == 'BlogPosting')
                self.assertRegex(post.get('datePublished', ''), r'^\d{4}-\d{2}-\d{2}$')
                self.assertEqual(post['author']['@type'], 'Organization')
                self.assertEqual(len(re.findall(r'<h1[\s>]', src)), 1)
                self.assertIn('<time datetime="%s">' % post['datePublished'], src)
                self.assertIn('href="/%s"' % p[:-len('.html')], index)


class Dashboard(unittest.TestCase):
    APP_PAGES = {'login.html': 'login', 'dashboard.html': 'dashboard', 'owner.html': 'owner'}

    def test_app_pages_are_noindex_with_data_app(self):
        for p, app in self.APP_PAGES.items():
            src = read(p)
            with self.subTest(page=p):
                self.assertIn(p, NOINDEX_PAGES)
                self.assertIn('<meta name="robots" content="noindex">', src)
                self.assertNotIn('rel="canonical"', src)
                self.assertNotIn(page_url(p), sitemap_locs())
                self.assertEqual(re.findall(r'<main\b[^>]*\sdata-app="([^"]+)"', src), [app])


    def app_sources(self):
        files = sorted(glob.glob(os.path.join(ROOT, 'js', 'app', '*.js')))
        self.assertTrue(files)
        return [(os.path.relpath(f, ROOT), read(os.path.relpath(f, ROOT))) for f in files]

    @staticmethod
    def code_only(src):
        # The source with its comments removed, and nothing else. The checks below are about what the code does,
        # and the comments describe the #t= link and api() in prose. String-aware: a // or /* inside a '...', "..."
        # or `...` string (template expressions included) or inside a regex literal is code and stays, so a string
        # such as ' //' cannot hide the rest of its line from these checks. Line breaks are kept.
        out, i, n = [], 0, len(src)
        prev = ''  # the last significant character of code, to tell a regex literal from a division
        while i < n:
            c, nxt = src[i], src[i + 1] if i + 1 < n else ''
            if c == '/' and nxt == '/':
                while i < n and src[i] != '\n':
                    i += 1
                continue
            if c == '/' and nxt == '*':
                end = src.find('*/', i + 2)
                end = n if end < 0 else end + 2
                out.append('\n' * src.count('\n', i, end))
                i = end
                continue
            if c in '\'"`':
                j = i + 1
                while j < n and src[j] != c:
                    j += 2 if src[j] == '\\' else 1
                out.append(src[i:j + 1])
                i, prev = j + 1, c
                continue
            if c == '/' and (prev == '' or prev in '(,=:[!&|?{};+-*%<>~^'):
                j, in_class = i + 1, False
                while j < n and src[j] != '\n':
                    if src[j] == '\\':
                        j += 2
                        continue
                    if src[j] == '[':
                        in_class = True
                    elif src[j] == ']':
                        in_class = False
                    elif src[j] == '/' and not in_class:
                        break
                    j += 1
                out.append(src[i:j + 1])
                i, prev = j + 1, '/'
                continue
            out.append(c)
            if not c.isspace():
                prev = c
            i += 1
        return ''.join(out)

    def test_code_only_keeps_strings_and_regexes(self):
        # The comment stripper the checks rely on: comments go, strings and regex literals stay whole.
        src = "const s = ' //'; el.setAttribute('onclick', x); // gone\nconst r = /\\/\\//; /* gone */ a('https://x')"
        code = self.code_only(src)
        self.assertIn("setAttribute('onclick', x)", code)
        self.assertIn("' //'", code)
        self.assertIn("a('https://x')", code)
        self.assertNotIn('gone', code)

    def test_app_code_never_inserts_html_or_evaluates_text(self):
        banned = ('innerHTML', 'insertAdjacentHTML', 'outerHTML', 'document.write', 'eval(', 'new Function', "setAttribute('style'",
                  'setAttribute("style"', '.style.', '.style =', 'cssText')
        for name, src in self.app_sources():
            for word in banned:
                with self.subTest(file=name, word=word):
                    self.assertNotIn(word, src)

    def test_app_pages_load_only_their_own_scripts(self):
        # js/boot.js and js/main.js on both pages, plus Turnstile on the sign-in page; the dashboard code is loaded
        # by main.js with a dynamic import, never by a script tag, and no page carries inline script.
        expected = {'login.html': ['js/boot.js', 'js/main.js', 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'],
                    'dashboard.html': ['js/boot.js', 'js/main.js'],
                    'owner.html': ['js/boot.js', 'js/main.js', 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit']}
        for p, srcs in expected.items():
            src = read(p)
            with self.subTest(page=p):
                self.assertEqual(re.findall(r'<script\b[^>]*\ssrc="([^"]+)"', src), srcs)
                self.assertEqual(len(re.findall(r'<script\b', src)), len(srcs))

    def test_dashboard_css(self):
        # Tokens only: no colour is defined outside css/tokens.css. Linked only from the two app pages.
        css = read('css/dashboard.css')
        self.assertNotRegex(css, r'#[0-9A-Fa-f]{3,8}\b')
        self.assertNotRegex(css, r'(?i)\b(?:rgb|rgba|hsl|hsla)\(')
        self.assertNotIn('@import', css)
        for p in pages():
            linked = '<link rel="stylesheet" href="css/dashboard.css">' in read(p)
            with self.subTest(page=p):
                self.assertEqual(linked, p in self.APP_PAGES)

    def test_dashboard_page_copy(self):
        # The fixed notes are static copy, so the Claims tests scan them: the D1a footnote under the grid, the
        # note at the foot with the methodology link, the contact line for changes, the portal link from the footer.
        src = read('dashboard.html')
        self.assertIn('ChatGPT results come from OpenAI’s API, which can answer differently from the ChatGPT app.', src)
        foot = re.search(r'<div class="dash__foot">(.*?)</div>', src, re.S).group(1)
        # Phase 12A-2: one kind of result, every check with live web search; no schedule, no built-in knowledge,
        # and what "cited" means (wording item 12A2-05).
        self.assertIn('each AI assistant is asked through its API with live web search', foot)
        for gone in ('“With live web search”', 'built-in knowledge', 'Mondays', 'Fridays', 'more often on Pro', 'other days'):
            self.assertNotIn(gone, foot)
        self.assertIn('“Your site cited as a source”', foot)
        self.assertNotIn('without live web search', foot)
        # No view toggle, no search-day triangle, no "From built-in knowledge" anywhere on the page.
        self.assertNotIn('data-app-view', src)
        self.assertNotIn('chart__search', src)
        self.assertNotIn('built-in knowledge', src)
        self.assertNotIn('Kind of check', src)
        self.assertIn('simple text checks', foot)
        self.assertIn('href="/methodology#plans"', foot)
        # Phase 11A-2: changes are made by the customer in Your questions (the editor's fixed rule line) or asked of
        # Legible through the help dialog; no "email Legible at" line for changes.
        self.assertNotIn('email Legible at', src)
        self.assertIn('<p class="editor__rule">Changes apply from the next daily check (06:00 UTC). A question you remove stops being checked straight away; its past results stay in Results by question until they are 90 days old.</p>', src)
        self.assertIn('Your first checks run at the next daily run (06:00 UTC), and results appear here after it.', src)
        self.assertIn('lost.', re.search(r'<div class="wizard__foot">(.*?)</div>', src, re.S).group(1))  # unsaved input is lost if the page is left
        help_dialog = re.search(r'<dialog class="sheet sheet--help" aria-labelledby="help-title" data-help>(.*?)</dialog>', src, re.S).group(1)
        self.assertEqual(re.findall(r'<option value="([a-z]+)">', help_dialog), ['setup', 'questions', 'website', 'other'])  # HELP_TOPICS
        self.assertIn('maxlength="1000"', help_dialog)
        self.assertIn('Thanks. We’ve let the Legible team know and will reply by email.', help_dialog)
        # "Get help from Legible" opens the dialog from the sidebar, the Help section and the wizard
        self.assertGreaterEqual(len(re.findall(r'<button [^>]*data-help-open[^>]*>Get help from Legible</button>', src)), 3)
        self.assertNotIn('Email Legible</a>', src)
        # the quiet link row in the app (the shared footer is not shown on the dashboard when JS runs)
        links = re.search(r'<nav class="app-links" aria-label="Legal and contact">(.*?)</nav>', src, re.S).group(1)
        self.assertEqual(re.findall(r'href="([^"]+)"', links), ['/privacy', '/terms', '/contact'])
        self.assertIn('.js body:has(main[data-app="dashboard"]) .site-footer { display: none; }', read('css/dashboard.css'))
        # The cost-cap banner blames no one: the cap may be the account's monthly one or Legible's shared daily one.
        self.assertIn('Some checks in this period were paused by a spending limit on our side. Your results for those checks are missing; Legible has been notified and will be in touch.', src)
        self.assertIn('role="alert" data-app-error hidden', src)
        self.assertEqual(src.count('role="status" aria-live="polite" data-section-state'), 5)
        # Phase 11B (D20): the eight sections, as static links in the sidebar and the phone drawer (the tab bar holds
        # four of them and "More"), each to /dashboard?section=…, with these labels; the sidebar is a nav named Dashboard.
        labels = {'overview': 'Overview', 'results': 'Results by question', 'sources': 'Sources and citations',
                  'competitors': 'Competitors and other names', 'questions': 'Your questions', 'reports': 'Findings and reports',
                  'account': 'Account', 'help': 'Help'}
        self.assertIn('<nav class="shell__nav nav" aria-label="Dashboard" data-shell-nav>', src)
        for key, label in labels.items():
            with self.subTest(section=key):
                self.assertEqual(len(re.findall(r'<a class="nav__link" href="/dashboard\?section=%s" data-nav-section="%s">.*?<span class="nav__label">%s</span></a>' % (key, key, re.escape(label)), src)), 2)
                self.assertEqual(src.count('data-view="%s"' % key), 1)
        footer_portal = re.search(r'href="(https://billing\.stripe\.com/[^"]+)"', block(read('index.html'), 'footer')).group(1)
        # The portal link is static markup in the account menu's two templates (header menu and phone menu), cloned
        # by js/app/account.js, never an href set from data.
        self.assertIn('<a class="account__item" href="%s" rel="noopener" data-app-portal>Manage subscription</a>' % footer_portal, src)
        self.assertIn('<a class="account-nav__link" href="%s" rel="noopener" data-app-portal>Manage subscription</a>' % footer_portal, src)
        self.assertEqual(len(re.findall(r'<h1[\s>]', src)), 1)

    def test_sign_in_token_lives_only_in_the_holder(self):
        login, token = self.code_only(read('js/app/login.js')), read('js/app/token.js')
        # login.js gets the token from the holder and never reads the address itself (its comments may describe
        # the #t= link; its code may not touch it).
        self.assertIn("import { linkArrived, takeLinkToken, showRequestForm } from './token.js';", login)
        for word in ('location.hash', 'location.href', '#t=', 'document.URL', 'URLSearchParams', 'new URL('):
            with self.subTest(word=word):
                self.assertNotIn(word, login)
        # Outside the holder, no app file's code reads the sign-in fragment or the whole address. This keeps the #t=
        # token out of every file but token.js: the only part of the address another file may read is the query
        # string, in views.js only (the dashboard's brand, range and section; see test_dashboard_address_holds_only_brand_range_and_section).
        for name, src in self.app_sources():
            if name.endswith('token.js'):
                continue
            code = self.code_only(src)
            for word in ('location.hash', 'location.href', '#t=', 'document.URL'):
                with self.subTest(file=name, word=word):
                    self.assertNotIn(word, code)
            if not name.endswith('views.js'):
                with self.subTest(file=name, word='location.search'):
                    self.assertNotIn('location.search', code)
        # No app file puts anything in storage or a cookie, and only views.js adds a history entry (a section change,
        # Phase 11B; see test_dashboard_address_holds_only_brand_range_and_section): the token cannot be kept
        # anywhere that outlives the page.
        for name, src in self.app_sources():
            for word in ('localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', '.dataset.', 'pushState'):
                if word == '.dataset.' and name.endswith('boot.js'):
                    self.assertEqual(src.count('.dataset.'), src.count('root.dataset.app'), name)  # reading data-app only
                    continue
                if word == 'pushState' and name.endswith('views.js'):
                    continue
                with self.subTest(file=name, word=word):
                    self.assertNotIn(word, src)
        # Attributes: only the chart (chart.js), the dashboard views (views.js) and the account menu (account.js) set
        # them, each by a literal name,
        # and never one that styles the page, runs code or loads or links anything (style, on..., href, src,
        # action, formaction, srcdoc). Links are set through the .href property, checked below.
        unsafe = lambda attr: attr.lower() in ('style', 'src', 'action', 'formaction', 'srcdoc') or attr.lower().startswith('on') \
            or attr.lower().endswith('href')
        for name, src in self.app_sources():
            code = self.code_only(src)
            calls = re.findall(r'setAttribute(?:NS)?\(', code)
            if not name.endswith(('chart.js', 'views.js', 'account.js')):
                with self.subTest(file=name, word='setAttribute'):
                    self.assertEqual(calls, [])
                continue
            names = re.findall(r"setAttribute\(\s*'([^']*)'\s*,", code) + re.findall(r"setAttributeNS\(\s*[^,]+,\s*'([^']*)'\s*,", code)
            with self.subTest(file=name, word='setAttribute names are literals'):
                self.assertEqual(len(names), len(calls))
            for attr in names:
                with self.subTest(file=name, attribute=attr):
                    self.assertFalse(unsafe(attr), attr)
        # Links set from code go only to a fixed same-site path or the Stripe portal constant, and nothing sets a src.
        footer_portal = re.search(r'href="(https://billing\.stripe\.com/[^"]+)"', block(read('index.html'), 'footer')).group(1)
        for name, src in self.app_sources():
            code = self.code_only(src)
            with self.subTest(file=name, word='.src ='):
                self.assertNotRegex(code, r'\.src\s*=[^=]')
            # The other properties that load, link or run something are never written from code: not as a property,
            # not with a bracket ('href' included), and no Object.assign onto anything (it could set them in bulk).
            for pattern in (r'\.(?:srcdoc|action|formAction)\s*=[^=]',
                            r"""\[\s*['"`](?:href|src|srcdoc|action|formAction)['"`]\s*\]\s*=[^=]""",
                            r'Object\.assign\('):
                with self.subTest(file=name, pattern=pattern):
                    self.assertNotRegex(code, pattern)
            for target in re.findall(r'\.href\s*=(?!=)\s*([^;\n]+)', code):
                with self.subTest(file=name, href=target):
                    self.assertRegex(target.strip(), r"^(?:'/[a-z0-9/#-]*'|STRIPE_PORTAL_URL)$")
            for value in re.findall(r"STRIPE_PORTAL_URL\s*=\s*'([^']*)'", code):
                self.assertEqual(value, footer_portal, name)
        # The token never reaches an attribute or a URL: only login.js takes values from token.js, and in no app
        # file but the holder does a variable named token, or a token.js export, appear in an attribute, a link, a
        # history entry, a query string or a navigation.
        for name, src in self.app_sources():
            if name.endswith('token.js'):
                continue
            code = self.code_only(src)
            if not name.endswith('login.js'):
                with self.subTest(file=name, word='token.js import'):
                    self.assertNotIn('token.js', code)
            sinks = (re.findall(r'setAttribute(?:NS)?\(([^)]*)\)', code) + re.findall(r'\.href\s*=(?!=)\s*([^;\n]+)', code)
                     + re.findall(r'replaceState\(([^)]*)\)', code) + re.findall(r'URLSearchParams\(([^)]*)\)', code)
                     + re.findall(r'\.(?:set|append)\(([^)]*)\)', code) + re.findall(r'location\.(?:assign|replace)\(([^)]*)\)', code)
                     + re.findall(r'query:\s*(\{[^}]*\}|[^,}]+)', code))
            for sink in sinks:
                with self.subTest(file=name, sink=sink):
                    self.assertNotRegex(sink, r'\btoken\b|takeLinkToken|linkArrived|captureLinkToken|\bheld\b')
        # Every request goes to a fixed path written as a plain string; values travel only in api()'s `query`
        # option (encoded by api.js with URLSearchParams) or a JSON body, so no value can change which endpoint
        # is called. fetch is called only from api.js. (Comments are left out: they describe calls in prose.)
        # the holder, the pure chart, the page starter, the account menu, the app shell's navigation, the owner area's
        # pure helpers and the setup rules shared by owner and customer make no requests
        no_api = ('token.js', 'chart.js', 'boot.js', 'account.js', 'shell.js', 'owner-data.js', 'setup-data.js')
        for name, src in self.app_sources():
            if name.endswith('api.js'):
                continue
            src = self.code_only(src)
            calls = re.findall(r'\bapi\(([^,)]*)', src)
            if name.endswith(no_api):
                self.assertEqual(calls, [], name)
            else:
                self.assertTrue(calls, name)
            for first in calls:
                with self.subTest(file=name, call=first):
                    self.assertRegex(first.strip(), r"^'/api/[a-z/-]+'$")
            for query in re.findall(r'query:\s*([^\s])', src):
                self.assertEqual(query, '{', name)  # an object literal, so the sink check above sees its values
            self.assertNotIn('fetch(', src, name)
            for nav in re.findall(r'location\.(?:assign|replace)\(([^)]*)\)', src):
                self.assertRegex(nav, r"^'/[a-z]+'$", name)
        api_code = self.code_only(read('js/app/api.js'))
        self.assertEqual(re.findall(r'fetch\(([^,)]*)', api_code), ['path'])
        self.assertIn("'?' + new URLSearchParams(", api_code)
        views = self.code_only(read('js/app/views.js'))
        for path in ('/api/dashboard/overview', '/api/dashboard/prompts', '/api/dashboard/sources', '/api/dashboard/crawlers', '/api/auth/logout'):
            self.assertIn("api('%s'" % path, views)
        # Phase 11A-2: the setup, suggestion and help endpoints are called from setup.js only, and setup.js calls
        # nothing else.
        self_serve = ('/api/dashboard/setup', '/api/dashboard/suggest', '/api/dashboard/help')
        for name, src in self.app_sources():
            calls = set(re.findall(r"\bapi\('([^']*)'", self.code_only(src)))
            with self.subTest(file=name, check='self-serve calls'):
                if name.endswith('/setup.js'):
                    self.assertEqual(calls, set(self_serve))
                else:
                    self.assertFalse(calls & set(self_serve), calls)
        # The token is posted in a JSON body, once, on load, and only to the verify endpoint (Phase 10B: no
        # "Finish signing in" click). It goes from the holder straight into signInFromLink and nowhere else.
        self.assertEqual(len(re.findall(r'\btoken\b(?=\s*})', login)), 1)
        self.assertIn("api('/api/auth/verify', { method: 'POST', body: { token } })", login)
        self.assertEqual(login.count("api('/api/auth/verify'"), 1)
        self.assertEqual(re.findall(r'takeLinkToken\(\)', login), ['takeLinkToken()'])
        self.assertIn("const linkToken = takeLinkToken();\n    if (linkToken) signInFromLink(linkToken);", login)
        verify_fn = re.search(r'async function signInFromLink\(token\) \{\n(.*?)\n  \}\n', login, re.S).group(1)
        self.assertIn("api('/api/auth/verify'", verify_fn)
        for word in ('addEventListener', 'finish', 'Finish'):
            with self.subTest(word=word):
                self.assertNotIn(word, verify_fn)
        self.assertNotIn('finishBtn', login)
        # After a 200 from verify the page checks the session took before it leaves.
        self.assertGreater(verify_fn.index("api('/api/auth/me', { stayOn401: true })"), verify_fn.index("api('/api/auth/verify'"))
        self.assertGreater(verify_fn.index("window.location.replace('/dashboard')"), verify_fn.index("api('/api/auth/me'"))
        # The holder removes the fragment with replaceState and only on the sign-in page.
        self.assertIn("history.replaceState(null, '', window.location.pathname + window.location.search);", token)
        self.assertIn("""document.querySelector('[data-app="login"]')""", token)
        self.assertLess(token.index('history.replaceState'), token.index('held.token ='))

    def test_dashboard_address_holds_only_brand_range_and_section(self):
        # The dashboard keeps its view in the query string so a reload keeps it. Only three keys, brand, range and
        # section (Phase 11B, D20), are ever read or written there (Phase 12A-2 removed `view`); the
        # address is read in one place (readState, on load and on popstate), through URLSearchParams, and written only
        # with history.replaceState (a filter) or history.pushState (a section change, so Back returns to the
        # previous section): no navigation, no page reload carrying a query.
        views = self.code_only(read('js/app/views.js'))
        self.assertEqual(views.count('location.search'), 1)
        self.assertEqual(views.count('new URLSearchParams(window.location.search)'), 1)
        # The parsed address goes straight into stateFromParams, which reads exactly brand, range and section from it.
        self.assertIn('stateFromParams(new URLSearchParams(window.location.search))', views)
        body = re.search(r'export function stateFromParams\(params\) \{\n(.*?)\n\}', views, re.S).group(1)
        self.assertEqual(re.findall(r'\bparams\b[^\s;]*', body), ["params.get('brand')", "params.get('range')", "params.get('section')"])
        # The query string is never copied in bulk: no spread of a URLSearchParams and no Object.fromEntries in any
        # app file, so no key other than brand, range and section can be passed on (to the API or anywhere else).
        for name, src in self.app_sources():
            code = self.code_only(src)
            with self.subTest(file=name):
                self.assertNotIn('Object.fromEntries', code)
                self.assertNotRegex(code, r'\.\.\.\s*(?:new\s+URLSearchParams|params\b|query\b)')
        keys = re.findall(r"\.(?:get|set|has|delete|append)\(\s*'([^']*)'", views)
        self.assertTrue(keys)
        self.assertEqual(set(keys), {'brand', 'range', 'section'})
        # No `view` key any more (Phase 12A-2: web search is the only kind of result): an old view= is ignored.
        self.assertNotIn("'view'", views)
        self.assertNotIn('VIEWS', views)
        self.assertNotIn("'all'", views)
        # every get/set/has/delete/append call in views.js names its key literally, so the list above is complete
        self.assertEqual(re.findall(r"\.(?:get|set|has|delete|append)\(\s*(?!')\S", views), [])
        self.assertEqual(views.count('history.replaceState('), 1)
        # the path is normalised to one leading slash (stateUrl), so the URL can never be read as another origin
        self.assertIn("history.replaceState(null, '', stateUrl(window.location.pathname, stateQuery(state)));", views)
        # one history entry per section change, with the same normalised URL; Back re-reads the address in readState
        self.assertEqual(views.count('history.pushState('), 1)
        self.assertIn("history.pushState(null, '', stateUrl(window.location.pathname, stateQuery(state)));", views)
        self.assertEqual(views.count("addEventListener('popstate'"), 1)
        self.assertIn("export const SECTIONS = Object.freeze(['overview', 'results', 'sources', 'competitors', 'questions', 'reports', 'account', 'help']);", views)
        self.assertIn("section: SECTIONS.includes(section) ? section : DEFAULT_SECTION,", views)
        for name, src in self.app_sources():
            if name.endswith(('token.js', 'views.js')):
                continue
            with self.subTest(file=name):
                self.assertNotIn('replaceState', self.code_only(src))

    def test_main_clears_the_fragment_before_analytics_or_any_dynamic_import(self):
        main = read('js/main.js')
        first_import = re.search(r"^import .*$", main, re.M).group(0)
        self.assertEqual(first_import, "import { captureLinkToken } from './app/token.js';")
        code = '\n'.join(l for l in main.splitlines() if not l.lstrip().startswith('//'))
        clear = code.index('captureLinkToken();')
        self.assertLess(clear, code.index('import('))
        self.assertLess(clear, code.index('analytics'))
        for line in code[:clear].splitlines():
            self.assertTrue(not line.strip() or line.startswith('import '), line)

    def test_turnstile_renders_explicitly_on_login_only_after_the_token_is_captured(self):
        page = read('login.html')
        self.assertIn('<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer data-turnstile-script></script>', page)
        self.assertEqual(page.count('challenges.cloudflare.com'), 1)
        login = self.code_only(read('js/app/login.js'))
        self.assertIn('window.turnstile.render(widget,', login)
        # login.js is loaded only through boot.js, which main.js imports after captureLinkToken() has run.
        self.assertNotIn('login.js', read('js/main.js'))
        # The free preview keeps its implicit widget.
        self.assertIn('<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>', read('ai-visibility-audit.html'))

    def test_dashboard_has_no_account_bar_and_the_account_menu_is_safe(self):
        # Phase 10C: the account bar under the title is gone; the account menu in the header replaces it. The menu is
        # built at runtime by js/app/account.js from static templates in dashboard.html; the shared header stays
        # byte-identical (EveryPage and the header tests), and the code finds the header's pill and phone-menu item
        # by class, so it works with the "Free AI check" header and with the "Sign in" one.
        src = read('dashboard.html')
        main = re.search(r'<main\b.*?</main>', src, re.S).group(0)
        outside_templates = re.sub(r'<template\b.*?</template>', '', main, flags=re.S)
        for gone in ('dash__account', 'dash__who', 'dash__actions', 'data-app-email', 'data-app-plan', 'Signed in as', 'data-app-portal', 'data-app-signout'):
            with self.subTest(gone=gone):
                self.assertNotIn(gone, outside_templates)
        self.assertEqual(re.findall(r'<template (data-app-account-[a-z-]+)>', main), ['data-app-account-template', 'data-app-account-menu-item'])
        self.assertIn('aria-expanded="false" aria-controls="account-menu" data-account-button', main)
        self.assertIn('<div class="account__menu" id="account-menu" hidden data-account-menu>', main)
        code = self.code_only(read('js/app/account.js'))
        self.assertIn("doc.querySelector('.site-header__cta')", code)
        self.assertIn("doc.querySelector('.site-nav__cta-item')", code)
        self.assertIn("if (!doc.querySelector('[data-app=\"dashboard\"]')) return false;", code)
        for word in ('Free AI check', 'Sign in', 'textContent ===', 'innerText', 'href', 'api(', 'location', 'replaceState', 'fetch('):
            with self.subTest(word=word):
                self.assertNotIn(word, code)
        self.assertEqual(re.findall(r"setAttribute\(\s*'([^']*)'", code), ['aria-expanded'])
        self.assertIn('template.content.cloneNode(true)', code)
        self.assertIn('itemTemplate.content.cloneNode(true)', code)
        # Escape, a click outside and focus leaving all close it.
        for event in ("'keydown'", "'pointerdown'", "'focusout'"):
            with self.subTest(event=event):
                self.assertIn(event, code)
        # Only the dashboard mounts it, after GET /api/auth/me answers; the sign-out call stays in views.js.
        views = self.code_only(read('js/app/views.js'))
        self.assertIn("const res = await api('/api/auth/me');", views)
        self.assertIn('mountAccountMenu(document, res.data, planLabel(res.data.tier), signOut)', views)
        self.assertNotIn('mountAccountMenu', self.code_only(read('js/app/login.js')))

    def test_sign_in_link_shows_only_signing_in(self):
        # Phase 10B: a page opened from a sign-in link shows only "Signing you in…" (the request form and the rest
        # of the copy hidden by the login-link class that token.js sets), posts the token on load, and brings the
        # form back with a message only when the link fails. The "Finish signing in" step is gone.
        src = read('login.html')
        for gone in ('data-login-finish', 'Finish signing in', 'works once'):
            with self.subTest(gone=gone):
                self.assertNotIn(gone, src)
        self.assertIn('<p role="status" aria-live="polite">Signing you in…</p>', src)
        main = re.search(r'<main\b.*?</main>', src, re.S).group(0)
        request = re.search(r'<div data-login-request>.*?\n          </div>\n', main, re.S).group(0)
        self.assertIn('<form', request)
        self.assertIn('There is no password. The link expires 15 minutes after it is sent', request)
        self.assertIn('data-login-request>For Legible customers.', main)  # the lede hides too
        css = read('css/dashboard.css')
        self.assertIn('.js.login-link [data-app="login"] [data-login-request] { display: none; }', css)
        self.assertIn('.login__signing { display: none; }', css)
        token = read('js/app/token.js')
        self.assertIn("export const LINK_CLASS = 'login-link';", token)
        self.assertLess(token.index('held.arrived = true;'), token.index('classList.add(LINK_CLASS)'))
        login = self.code_only(read('js/app/login.js'))
        self.assertIn("const BAD_LINK = 'This sign-in link has expired or is no longer valid. Ask for a new one below.';", login)
        self.assertIn('else showForm(BAD_LINK);', login)
        self.assertIn('showForm(NO_COOKIE)', login)  # the cookies-blocked message stays
        self.assertIn("html.classList.remove('login-link');", self.code_only(read('js/main.js')))  # a failed load shows the form

    def test_signed_in_visitor_goes_from_login_to_the_dashboard(self):
        # /login without a link asks /api/auth/me (staying on the page on a 401) and goes to /dashboard when signed in.
        login = self.code_only(read('js/app/login.js'))
        self.assertIn('} else {\n    goIfSignedIn();\n  }', login)
        fn = re.search(r'async function goIfSignedIn\(\) \{\n(.*?)\n  \}\n', login, re.S).group(1)
        self.assertIn("await api('/api/auth/me', { stayOn401: true })", fn)
        self.assertIn("window.location.replace('/dashboard')", fn)
        self.assertNotIn('token', fn)


    def test_owner_area(self):
        # Phase 10D: the owner area (owner.html) keeps every app-page rule above (noindex, robots, the shared header
        # and footer, no HTML insertion, literal API paths, no attribute writes outside chart/views/account), and these.
        self.assertIn('/owner\n  X-Robots-Tag: noindex', read('_headers'))
        page = read('owner.html')
        self.assertEqual(page.count('challenges.cloudflare.com'), 1)
        self.assertIn('<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer data-turnstile-script></script>', page)
        self.assertNotIn('<iframe', page)
        self.assertNotIn('srcdoc', page)
        # The menu has no portal link: the owner has no subscription. Sign out only.
        main = re.search(r'<main\b.*?</main>', page, re.S).group(0)
        self.assertNotIn('data-app-portal', main)
        self.assertNotIn('billing.stripe.com', main)
        self.assertEqual(re.findall(r'<template (data-app-account-[a-z-]+)>', main), ['data-app-account-template', 'data-app-account-menu-item'])
        self.assertEqual(main.count('data-app-signout'), 2)
        # Only the two sign-in pages' code takes values from the token holder, which captures on those two pages only.
        for name, src in self.app_sources():
            if name.endswith('/token.js'):
                continue
            with self.subTest(file=name):
                if 'token.js' in self.code_only(src):
                    self.assertIn(os.path.basename(name), ('login.js', 'owner-login.js'))
        token = read('js/app/token.js')
        self.assertIn("""if (!document.querySelector('[data-app="login"]') && !document.querySelector('[data-app="owner"]')) return;""", token)
        # The owner sign-in follows login.js's rules: the token from the holder, posted once on load in a JSON body to
        # the owner verify endpoint, then /api/owner/me, then a reload of /owner; nothing else reads the address.
        owner_login = self.code_only(read('js/app/owner-login.js'))
        self.assertIn("import { linkArrived, takeLinkToken, showRequestForm } from './token.js';", owner_login)
        for word in ('location.hash', 'location.href', '#t=', 'document.URL', 'URLSearchParams', 'new URL(', 'location.search'):
            with self.subTest(word=word):
                self.assertNotIn(word, owner_login)
        self.assertEqual(len(re.findall(r'\btoken\b(?=\s*})', owner_login)), 1)
        self.assertEqual(owner_login.count("api('/api/owner/auth/verify', { method: 'POST', body: { token }, stayOn401: true })"), 1)
        self.assertEqual(re.findall(r'takeLinkToken\(\)', owner_login), ['takeLinkToken()'])
        self.assertIn("const linkToken = takeLinkToken();\n    if (linkToken) signInFromLink(linkToken);", owner_login)
        verify_fn = re.search(r'async function signInFromLink\(token\) \{\n(.*?)\n  \}\n', owner_login, re.S).group(1)
        self.assertGreater(verify_fn.index("api('/api/owner/me', { stayOn401: true })"), verify_fn.index("api('/api/owner/auth/verify'"))
        self.assertGreater(verify_fn.index("window.location.replace('/owner')"), verify_fn.index("api('/api/owner/me'"))
        self.assertNotIn('addEventListener', verify_fn)
        # Owner code calls only /api/owner/*, always staying on the page on a 401 (no jump to the customer sign-in);
        # no other app file calls /api/owner/*.
        for name, src in self.app_sources():
            code = self.code_only(src)
            calls = re.findall(r"\bapi\('([^']*)'", code)
            with self.subTest(file=name):
                if os.path.basename(name).startswith('owner'):
                    self.assertTrue(all(c.startswith('/api/owner/') for c in calls), calls)
                    self.assertEqual(len(calls), code.count('stayOn401: true'))
                else:
                    self.assertFalse(any(c.startswith('/api/owner/') for c in calls), calls)
        # The report preview is the email's text in a <pre>, through textContent; the HTML version never reaches the page.
        reports = self.code_only(read('js/app/owner-reports.js'))
        self.assertIn('text.textContent = shown.text;', reports)
        self.assertIn('<pre class="owner__pre" tabindex="0" data-or-preview-text></pre>', page)
        for name, src in self.app_sources():
            if os.path.basename(name).startswith('owner'):
                with self.subTest(file=name):
                    self.assertNotRegex(self.code_only(src), r'\.html\b(?!\')')
        # The menu: account.js mounts the owner's only on the owner page, from owner.html's own templates.
        account = self.code_only(read('js/app/account.js'))
        self.assertIn("""if (!doc.querySelector('[data-app="owner"]')) return false;""", account)
        self.assertIn('mountOwnerMenu(document, me, signOut)', self.code_only(read('js/app/owner.js')))
        # The dashboard's owner-view banner: static copy, shown only when /api/auth/me says ownerView, with the way back.
        dash = read('dashboard.html')
        self.assertIn('<p class="dash__banner dash__banner--owner" data-app-owner-view hidden>Viewing as <strong data-app-owner-view-email></strong> (owner view). Nothing here can be changed. <a href="/owner">Back to the owner area</a></p>', dash)
        views = self.code_only(read('js/app/views.js'))
        self.assertIn('if (res.ok && res.data && res.data.ownerView === true) {', views)
        self.assertIn("$('[data-app-owner-view-email]').textContent = res.data.email;", views)
        # Phase 11C (D23): the owner area on the dashboard's shell. Four sections, as static links in the sidebar and
        # the phone tab bar, each to /owner (the section is held in memory, never in the address), with these labels;
        # both hidden until the owner is signed in. The sign-in card is not part of the signed-in area, the page keeps
        # one <h1>, "Help requests" carries the open count as text, and one account has its way back.
        self.assertIn('<nav class="shell__nav nav" aria-label="Owner area" data-shell-nav data-owner-nav hidden>', page)
        self.assertIn('<nav class="tabbar tabbar--four" aria-label="Owner area, sections" data-shell-tabbar data-owner-tabbar hidden>', page)
        labels = {'accounts': 'Accounts', 'help': 'Help requests', 'reports': 'Reports', 'today': 'Today'}
        for key, label in labels.items():
            with self.subTest(section=key):
                self.assertEqual(len(re.findall(r'<a class="nav__link" href="/owner" data-nav-section="%s">.*?<span class="nav__label">%s</span>' % (key, re.escape(label)), page)), 1)
                self.assertEqual(len(re.findall(r'<a class="tabbar__link" href="/owner" data-nav-section="%s">' % key, page)), 1)
                self.assertEqual(page.count('data-owner-view="%s"' % key), 1)
        self.assertEqual(re.findall(r'data-nav-section="([a-z]+)"', page), list(labels) * 2)
        self.assertEqual(page.count('data-owner-help-count hidden'), 2)
        self.assertEqual(len(re.findall(r'<h1[\s>]', page)), 1)
        area = re.search(r'<div class="owner" data-owner-area hidden>.*?\n        </div>\n', page, re.S).group(0)
        self.assertNotIn('data-owner-signin', area)
        self.assertNotIn('data-owner-form', area)
        self.assertIn('<a class="owner__back" href="/owner" data-owner-back><span aria-hidden="true">←</span> Back to accounts</a>', page)
        self.assertNotIn('role="tablist"', page)
        owner = self.code_only(read('js/app/owner.js'))
        self.assertIn("import { initShell } from './shell.js';", owner)
        self.assertIn("export const OWNER_SECTIONS = Object.freeze(['accounts', 'help', 'reports', 'today']);", owner)
        self.assertNotIn('tabIndexFor', owner)
        for name, src in self.app_sources():
            if os.path.basename(name).startswith('owner'):
                with self.subTest(file=name, check='no address reads'):
                    for word in ('location.search', 'URLSearchParams', 'pushState', 'popstate'):
                        self.assertNotIn(word, self.code_only(src))
        help_code = self.code_only(read('js/app/owner-help.js'))
        self.assertIn("api('/api/owner/help', { stayOn401: true })", help_code)
        self.assertIn("api('/api/owner/help/resolve', { method: 'POST', body: { id: r.id }, stayOn401: true })", help_code)
        # the same quiet link row as the dashboard; the shared footer stays in the markup but is not shown with JS
        links = re.search(r'<nav class="app-links" aria-label="Legal and contact">(.*?)</nav>', page, re.S).group(1)
        self.assertEqual(re.findall(r'href="([^"]+)"', links), ['/privacy', '/terms', '/contact'])
        self.assertIn('.js body:has(main[data-app="owner"]) .site-footer { display: none; }', read('css/dashboard.css'))


class Research(unittest.TestCase):
    def test_research_block(self):
        src = read('index.html')
        proof = re.search(r'<section[^>]*id="proof".*?</section>', src, re.S).group(0)
        start = proof.index('<figure class="research"')
        rest = proof[start:]
        self.assertIn('https://arxiv.org/abs/2311.09735', rest[:rest.index('</figure>')])
        self.assertNotIn('Pilot results', rest)  # no pilot results exist; the plan removed the line


if __name__ == '__main__':
    unittest.main()
