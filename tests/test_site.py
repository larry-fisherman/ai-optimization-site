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
NOINDEX_PAGES = {'pricing-thanks.html', 'login.html', 'dashboard.html'}  # left out of the sitemap
NAV = ['/industries', '/packages', '/resources', '/about', '/contact']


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

    def test_header_free_check(self):
        header = block(read('index.html'), 'header')
        ctas = re.findall(r'<a class="[^"]*\bsite-header__cta\b[^"]*" href="([^"]+)"[^>]*>([^<]+)</a>', header)
        self.assertEqual(ctas, [('/ai-visibility-audit#preview', 'Free AI check')])
        items = re.findall(r'<li class="site-nav__cta-item"><a href="([^"]+)">([^<]+)</a></li>', header)
        self.assertEqual(items, [('/ai-visibility-audit#preview', 'Free AI check')])

    def test_footer_paths(self):
        footer = block(read('index.html'), 'footer')
        self.assertIn('href="/ai-visibility-audit#preview"', footer)
        self.assertIn('href="/packages"', footer)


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
        self.assertEqual(len(faq['mainEntity']), 5)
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
PRICES_ALLOWED = {'$69', '$149', '$349'}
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


class Terms(unittest.TestCase):
    def test_terms_page(self):
        self.assertTrue(os.path.isfile(os.path.join(ROOT, 'terms.html')))
        self.assertIn(BASE + '/terms', sitemap_locs())
        src = read('terms.html')
        self.assertIn('cancel at any time in the Stripe customer portal', src)
        self.assertIn('Manage or cancel your subscription', src)
        self.assertIn('prorated by usage', src)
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
                for path in ('/api/', '/pricing-thanks', '/pricing-thanks.html', '/login', '/login.html', '/dashboard', '/dashboard.html'):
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
    APP_PAGES = {'login.html': 'login', 'dashboard.html': 'dashboard'}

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
        # The source with its comments removed: /* ... */ blocks, whole-line // comments and trailing // comments
        # (a // that starts the line or follows whitespace; the // inside 'https://...' follows a colon and stays).
        # The checks below are about what the code does, and the comments describe the #t= link and api() in prose.
        src = re.sub(r'/\*.*?\*/', '', src, flags=re.S)
        return '\n'.join(re.sub(r'(?:^|\s)//.*$', '', line) for line in src.splitlines())

    def test_app_code_never_inserts_html_or_evaluates_text(self):
        banned = ('innerHTML', 'insertAdjacentHTML', 'outerHTML', 'document.write', 'eval(', 'new Function', "setAttribute('style'",
                  'setAttribute("style"')
        for name, src in self.app_sources():
            for word in banned:
                with self.subTest(file=name, word=word):
                    self.assertNotIn(word, src)

    def test_sign_in_token_lives_only_in_the_holder(self):
        login, token = self.code_only(read('js/app/login.js')), read('js/app/token.js')
        # login.js gets the token from the holder and never reads the address itself (its comments may describe
        # the #t= link; its code may not touch it).
        self.assertIn("import { linkArrived, takeLinkToken } from './token.js';", login)
        for word in ('location.hash', 'location.href', '#t=', 'document.URL', 'URLSearchParams', 'new URL('):
            with self.subTest(word=word):
                self.assertNotIn(word, login)
        # Outside the holder, no app file's code reads the address or the #t= fragment at all.
        for name, src in self.app_sources():
            if name.endswith('token.js'):
                continue
            for word in ('location.hash', 'location.href', 'location.search', '#t=', 'document.URL'):
                with self.subTest(file=name, word=word):
                    self.assertNotIn(word, self.code_only(src))
        # No app file puts anything in storage, a cookie or a DOM attribute.
        for name, src in self.app_sources():
            for word in ('localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'setAttribute(', '.dataset.', 'pushState'):
                if word == '.dataset.' and name.endswith('boot.js'):
                    self.assertEqual(src.count('.dataset.'), src.count('root.dataset.app'), name)  # reading data-app only
                    continue
                with self.subTest(file=name, word=word):
                    self.assertNotIn(word, src)
        # Every request goes to a fixed path written as a plain string: no URL is ever built from a value.
        # (Comments are left out: boot.js's comment "api() sends the browser to /login" is prose, not a call.)
        for name, src in self.app_sources():
            if name.endswith('api.js'):
                continue
            src = self.code_only(src)
            calls = re.findall(r'\bapi\(([^,)]*)', src)
            self.assertTrue(calls or name.endswith('token.js'), name)
            for first in calls:
                with self.subTest(file=name, call=first):
                    self.assertRegex(first.strip(), r"^'/api/[a-z/-]+'$")
            self.assertNotIn('fetch(', src, name)
            for nav in re.findall(r'location\.(?:assign|replace)\(([^)]*)\)', src):
                self.assertRegex(nav, r"^'/[a-z]+'$", name)
        self.assertEqual(re.findall(r'fetch\(([^,)]*)', read('js/app/api.js')), ['path'])
        # The token is posted in a JSON body, on a click, and only to the verify endpoint.
        self.assertEqual(len(re.findall(r'\btoken\b(?=\s*})', login)), 1)
        self.assertIn("api('/api/auth/verify', { method: 'POST', body: { token } })", login)
        click = login.index("finishBtn.addEventListener('click'")
        self.assertGreater(login.index("api('/api/auth/verify'"), click)
        self.assertEqual(login.count("api('/api/auth/verify'"), 1)
        # After a 200 from verify the page checks the session took before it leaves.
        self.assertGreater(login.index("api('/api/auth/me', { stayOn401: true })"), login.index("api('/api/auth/verify'"))
        self.assertGreater(login.index("window.location.replace('/dashboard')"), login.index("api('/api/auth/me'"))
        # The holder removes the fragment with replaceState and only on the sign-in page.
        self.assertIn("history.replaceState(null, '', window.location.pathname + window.location.search);", token)
        self.assertIn("""document.querySelector('[data-app="login"]')""", token)
        self.assertLess(token.index('history.replaceState'), token.index('held.token ='))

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

    def test_finish_block_is_hidden_until_a_link_arrives(self):
        src = read('login.html')
        self.assertIn('<div data-login-finish hidden>', src)
        block_ = re.search(r'<div data-login-finish hidden>.*?\n          </div>', src, re.S).group(0)
        self.assertIn('<h2 class="page__h2">Finish signing in</h2>', block_)
        self.assertIn('<button class="button button--pill" type="button" data-login-finish-button>Finish signing in</button>', block_)
        self.assertNotIn('<form', block_)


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
