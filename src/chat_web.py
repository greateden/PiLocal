"""Public HTTPS evidence for Chat. Never receives the conversation or runs page code."""
import hashlib
import math
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from time import monotonic
from datetime import datetime, timezone
from html.parser import HTMLParser
from http.client import HTTPSConnection, HTTPException
import ipaddress
import json
import re
import socket
import subprocess
import sys
from urllib.parse import urlsplit, urljoin, parse_qs, urlencode, quote, unquote
from chat_rank import tokens

MAX_BYTES = 2_500_000
AGENT = "PiLocalChat/1.0 (interactive reading on macOS)"
ERRORS = (OSError, ValueError, HTTPException, subprocess.SubprocessError, UnicodeError)


def public_url(url):
    if len(url) > 2048 or re.search(r'[\x00-\x20\\\x7f]', url):
        raise ValueError("Unsafe URL")
    u = urlsplit(url)
    host = u.hostname or ''
    if (u.scheme != 'https' or u.netloc.lower() not in (host, host + ':443') or
            not re.fullmatch(r'(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}', host)
            or host.endswith(('.local', '.localhost', '.internal', '.home', '.lan', '.onion'))):
        raise ValueError("Use a public HTTPS hostname without credentials")
    return u._replace(fragment='')


def addresses(host):
    try:
        return [row[4][0] for row in socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM)]
    except socket.gaierror:
        # A detached macOS session can lose access to the system lookup service.
        # Use only the machine's configured resolver, never a hard-coded public DNS service.
        r = subprocess.run(['/usr/bin/dig', '+short', '+time=2', '+tries=1', host+'.', 'A'],
                           capture_output=True, text=True, check=True, timeout=4)
        return [ip for ip in r.stdout.splitlines() if re.fullmatch(r'[0-9.]+', ip)]


class PublicHTTPS(HTTPSConnection):
    def connect(self):
        ips = [ipaddress.IPv4Address(x) for x in addresses(self.host)]
        if not ips or any(not ip.is_global or ip.is_multicast or ip.is_reserved for ip in ips):
            raise ValueError("No public address")
        # Pin the checked numeric address, retaining the original name for TLS and Host.
        sock = socket.create_connection((str(ips[0]), 443), timeout=self.timeout)
        try:
            self.sock = self._context.wrap_socket(sock, server_hostname=self.host)
        except Exception:
            sock.close()
            raise


def fetch(url):
    deadline = monotonic() + 9
    for _ in range(4):
        u = public_url(url)
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError('Page deadline')
        c = PublicHTTPS(u.hostname, timeout=min(5, remaining))
        try:
            path = quote(u.path or '/', safe="/%:@!$&'()*+,;=-._~")
            if u.query:
                path += '?' + quote(u.query, safe="/%?:@!$&'()*+,;=-._~")
            c.request('GET', path, headers={'User-Agent': AGENT, 'Accept-Encoding': 'identity'})
            r = c.getresponse()
            if r.status in (301, 302, 303, 307, 308) and r.getheader('Location'):
                url = urljoin(url, r.getheader('Location'))
                continue
            mime = r.headers.get_content_type()
            if r.status != 200 or mime not in ('text/html', 'text/plain', 'application/xhtml+xml', 'application/json'):
                raise ValueError('Page unavailable or unsupported')
            if r.getheader('Content-Encoding', 'identity') != 'identity' or (r.length or 0) > MAX_BYTES:
                raise ValueError('Unsupported size or encoding')
            b = bytearray()
            while True:
                if monotonic() >= deadline:
                    raise TimeoutError('Page deadline')
                chunk = r.read1(min(65536, MAX_BYTES + 1 - len(b)))
                if not chunk:
                    if r.length:
                        raise ValueError('Incomplete page')
                    break
                b.extend(chunk)
                if len(b) > MAX_BYTES:
                    raise ValueError('Page too large')
            return u.geturl(), b.decode('utf-8', 'replace'), mime
        finally:
            c.close()
    raise ValueError('Too many redirects')


class Text(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ignore = 0
        self.title = []
        self.in_title = False
        self.in_pre = False
        self.links = []
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style', 'svg', 'noscript', 'nav', 'footer', 'template'):
            self.ignore += 1
        if self.ignore:
            return
        if tag == 'title':
            self.in_title = True
        if tag == 'pre':
            self.in_pre = True
            self.parts.append('\n')
        if tag == 'a' and 'result__a' in (dict(attrs).get('class') or '').split():
            self.links.append(dict(attrs).get('href') or '')
        if tag in ('p', 'br', 'li', 'article', 'tr', 'dt', 'dd', 'h1', 'h2', 'h3', 'div'):
            self.parts.append('\n')

    def handle_endtag(self, tag):
        if tag in ('script', 'style', 'svg', 'noscript', 'nav', 'footer', 'template'):
            self.ignore = max(0, self.ignore - 1)
        if tag == 'title':
            self.in_title = False
        if tag == 'pre':
            self.in_pre = False
            self.parts.append('\n')

    def handle_data(self, data):
        if not self.ignore:
            # HTML source wrapping can split a condition from its consequence.
            # Keep rendered paragraphs together but preserve preformatted code.
            if self.in_title:
                self.title.append(data)
            else:
                self.parts.append(data if self.in_pre else re.sub(r'\s+', ' ', data))


def bing(query):
    # Decode only the destination field. Each candidate still passes the
    # public HTTPS and pinned DNS checks, including on redirects.
    import base64
    from html import unescape
    _, html, _ = fetch('https://www.bing.com/search?' + urlencode({'q': query}))
    want = tokens(query)
    candidates = []
    for a, title in re.findall(r'<h2[^>]*>\s*<a ([^>]+)>(.*?)</a>', html, re.I | re.S):
        match = re.search(r'\bhref="([^"]+)"', a)
        if not match:
            continue
        try:
            link = unescape(match[1])
            u = public_url(link)
            if u.hostname.endswith('.bing.com'):
                dest = parse_qs(u.query).get('u', [''])[0]
                if not dest.startswith('a1'):
                    continue
                link = base64.urlsafe_b64decode(dest[2:]+'===').decode()
                public_url(link)
            label = unescape(re.sub('<[^>]*>', '', title)) + ' ' + unquote(link)
            score = len(want & tokens(label))
            if score:
                candidates.append((score, link))
        except ERRORS:
            continue
    candidates.sort(key=lambda x: -x[0])
    return [url for _, url in candidates[:5]], 'Bing'


def uzh_calendar(season, year):
    # Use one complete section. The same year appears in adjacent tables,
    # so keyword ranking on the whole page can mix semesters.
    german = 'Frühjahrssemester' if season == 'Spring' else 'Herbstsemester'
    for address, heading in [
            ('https://uzh.ch/en/studies/dates/dates.html', f'{season} Semester {year}'),
            ('https://www.students.uzh.ch/de/dates/dates.html', f'{german} {year}')]:
        try:
            url, html, _ = fetch(address)
            if urlsplit(url).hostname not in ('uzh.ch', 'www.uzh.ch', 'www.students.uzh.ch'):
                continue
            section = re.search(r'<h2\b([^>]*)>\s*' + re.escape(heading) + r'\s*</h2>', html, re.I)
            if not section:
                continue
            block = re.split(r'<h[12]\b', html[section.end():], 1, flags=re.I)[0]
            table = re.search(r'<table\b.*?</table>', block, re.I | re.S)
            if not table:
                continue
            page = Text()
            page.feed(table[0])
            rows = [' '.join(row.split()) for row in ' '.join(page.parts).splitlines() if row.strip()]
            if not any(re.match(r'^(Lecture period|Lehrveranstaltungen) ', r) and year in r for r in rows):
                continue
            passage = (heading + '\n' + '\n'.join(rows))[:2400]
            anchor = re.search(r'\bid="([^"]+)"', section[1])
            if anchor:
                url += '#' + quote(anchor[1])
            return dict(provider='UZH calendar', sources=[dict(
                title='University of Zurich · ' + heading, url=url, passage=passage,
                sha256=hashlib.sha256(passage.encode()).hexdigest(),
                retrieved=datetime.now(timezone.utc).isoformat(timespec='seconds'))])
        except ERRORS:
            continue
    raise ValueError('Requested term missing from UZH calendars')


def structured(query, question):
    # A small set of typed requests. The planner cannot supply a host or URL.
    calendar = re.fullmatch(r'UZH (Spring|Fall) Semester (20\d\d)', query)
    if calendar:
        return uzh_calendar(*calendar.groups())
    kind, _, arg = query.partition(' ')
    if kind == 'PYDOC' and re.fullmatch(r'[a-z][a-z0-9_.]{0,48}', arg):
        url = 'https://docs.python.org/3/library/' + arg + '.html'
        return dict(provider='Python documentation', sources=[extract(url, question)])
    if kind == 'PYPI' and re.fullmatch(r'[\w.-]{1,70}', arg, re.ASCII):
        url, body, _ = fetch('https://pypi.org/pypi/'+arg+'/json')
        data = json.loads(body)
        info = data['info']
        title = 'PyPI · ' + info['name']
        passage = {k: info.get(k) for k in ('name', 'version', 'requires_python', 'summary')}
        passage['upload_time_utc'] = [u.get('upload_time_iso_8601') for u in data['urls'][:1]]
    elif kind == 'WEATHER' and re.fullmatch(r"[\w .,'’-]{2,60}", arg):
        geo, body, _ = fetch('https://geocoding-api.open-meteo.com/v1/search?' +
                             urlencode({'name': arg, 'count': 1}))
        place = json.loads(body)['results'][0]
        url, body, _ = fetch('https://api.open-meteo.com/v1/forecast?' + urlencode(dict(
            latitude=float(place['latitude']), longitude=float(place['longitude']),
            current='temperature_2m,apparent_temperature,precipitation,wind_speed_10m,cloud_cover',
            timezone='auto')))
        title = f"Open-Meteo · {place['name']}, {place['country']}"
        data = json.loads(body)
        passage = dict(location=title, timezone=data['timezone'], current=data['current'],
                       units=data['current_units'], type='Model estimate', geocoding=geo)
    else:
        return None
    text = json.dumps(passage, ensure_ascii=False)[:1800]
    return dict(provider=title.split(' · ')[0], sources=[dict(title=title, url=url, passage=text,
                sha256=hashlib.sha256(text.encode()).hexdigest(),
                retrieved=datetime.now(timezone.utc).isoformat(timespec='seconds'))])


def exa(query):
    """One anonymous search. Ask for indexed page text, never generated answers."""
    request = dict(jsonrpc='2.0', id=1, method='tools/call', params=dict(
        name='web_search_advanced_exa', arguments=dict(
            query=query, numResults=5, textMaxCharacters=12000,
            enableSummary=False, enableHighlights=False)))
    c = PublicHTTPS('mcp.exa.ai', timeout=5)
    try:
        c.request('POST', '/mcp?tools=web_search_advanced_exa', body=json.dumps(request), headers={
            'Content-Type': 'application/json', 'User-Agent': AGENT,
            'Accept': 'application/json, text/event-stream', 'Accept-Encoding': 'identity'})
        response = c.getresponse()
        mime = response.headers.get_content_type()
        if response.status != 200 or mime not in ('application/json', 'text/event-stream'):
            return {}
        raw = response.read(384001)
        if len(raw) > 384000:
            return {}
    finally:
        c.close()
    data = raw.decode('utf-8')
    lines = [s[5:] for s in data.splitlines() if s.startswith('data:')] if mime == 'text/event-stream' else [data]
    pages = {}
    for line in lines:
        msg = json.loads(line)
        result = msg.get('result') if isinstance(msg, dict) and msg.get('id') == 1 else None
        if not isinstance(result, dict) or result.get('isError') or not isinstance(result.get('content'), list):
            continue
        for item in result['content']:
            if not isinstance(item, dict) or not isinstance(item.get('text'), str):
                continue
            data = json.loads(item['text'])
            if not isinstance(data, dict) or not isinstance(data.get('results'), list):
                continue
            for hit in data['results'][:5]:
                if not isinstance(hit, dict) or not isinstance(hit.get('url'), str):
                    continue
                try:
                    url = public_url(hit['url']).geturl()
                except ValueError:
                    continue
                title = hit.get('title')
                body = hit.get('text')
                pages.setdefault(url, (title[:180] if isinstance(title, str) else '',
                                       body[:12000] if isinstance(body, str) else ''))
                if len(pages) == 5:
                    return pages
    return pages


def search(query):
    try:
        urls = exa(query)
        if urls:
            return urls, 'Exa'
    except ERRORS:
        pass
    return fallback_search(query)


def fallback_search(query):
    try:
        urls, provider = bing(query)
        if urls:
            return urls, provider
    except ERRORS:
        pass
    try:
        _, html, _ = fetch('https://html.duckduckgo.com/html/?' + urlencode({'q': query}))
        page = Text()
        page.feed(html)
        urls = []
        for link in page.links:
            link = urljoin('https://html.duckduckgo.com/', link)
            u = urlsplit(link)
            if u.hostname in ('duckduckgo.com', 'html.duckduckgo.com'):
                link = parse_qs(u.query).get('uddg', [''])[0]
            if link.startswith('https://') and link not in urls:
                urls.append(link)
        if urls:
            return urls[:6], 'DuckDuckGo'
    except ERRORS:
        pass
    return wikipedia(query)


def wikipedia(query, lang=None):
    if not lang:
        lang = ('ja' if re.search('[ぁ-ヿ]', query) else 'zh' if re.search('[一-鿿]', query)
                else 'de' if re.search('[äöüß]', query, re.I) else 'en')
    base = f'https://{lang}.wikipedia.org'
    _, body, _ = fetch(base + '/w/api.php?' + urlencode(
        dict(action='query', list='search', srsearch=query, srnamespace=0, srlimit=5, format='json')))
    result = json.loads(body)
    if not isinstance(result, dict) or 'query' not in result:
        raise ValueError('Search unavailable')
    pages = result['query'].get('search', []) if isinstance(result['query'], dict) else []
    if not isinstance(pages, list):
        raise ValueError('Search unavailable')
    if pages and isinstance(pages[0], dict) and str(pages[0].get('title')).casefold() == query.casefold():
        pages = pages[:1]
    return [base + '/wiki/' + quote(p['title'].replace(' ', '_'))
            for p in pages if isinstance(p, dict) and isinstance(p.get('title'), str)], 'Wikipedia'


def extract(url, question):
    url, html, mime = fetch(url)
    return excerpt(url, question, html, mime)


def excerpt(url, question, html, mime, title=''):
    if mime == 'application/json':
        raise ValueError('Expected a readable webpage')
    page = Text()
    if mime == 'text/plain':
        page.title.append(title)
        page.parts.append(html)
    else:
        page.feed(html)
    lines = [s for x in ' '.join(page.parts).splitlines() if (s := ' '.join(x.split()))]
    # A heading, weekdays and hours or a release table often occupy many
    # short rows. Score the rows together so the values stay with their labels.
    blocks = []
    run = []
    for line in lines:
        if len(line) > 115 or len(run) == 10:
            if run:
                blocks.append('\n'.join(run))
                run = []
        if len(line) <= 115:
            run.append(line)
        else:
            blocks.append(line)
    if run:
        blocks.append('\n'.join(run))
    lines = blocks
    # Formatting instructions used to outrank the subject ("return only
    # number" retrieved unrelated functions from an API reference).
    topic = re.split(r'(?<=[?？])\s*(?:(?:answer|return|give|reply)\s+(?:with\s+)?only\b|只(?:回|寫|写|輸出|输出))',
                     question, maxsplit=1, flags=re.I)[0]
    terms = set(re.findall(r'[\w-]{3,}', topic.lower())) - {
        'from', 'this', 'the', 'how', 'for', 'and', 'what', 'which', 'with', 'only',
        'answer', 'citation', 'citations', 'cite', 'inline', 'supporting', 'please',
        'one', 'sentence', 'short', 'source', 'sources', 'give', 'its', 'does', 'are',
        'der', 'die', 'das', 'den', 'wie', 'ist', 'und', 'mit', 'kurz', 'quelle', 'des',
        'pour', 'qui', 'les', 'une', 'avec', 'réponse', 'courte'}
    # Chinese and Japanese queries frequently have no word boundaries.
    for token in re.findall(r'[一-鿿ぁ-ヿ]+', topic):
        terms.update(token[i:i+2] for i in range(len(token)-1))
    # A short row, heading or exception can reverse the meaning of the best hit.
    # Recover its immediate context and avoid splitting conditions at fixed offsets.
    passages = [s[i:i+750] for s in lines for i in range(0, max(1, len(s)-100), 650)]
    # Reward distinguishing terms within this page. Bound the search cost
    # even when a long private question accompanies a large public document.
    def matches(s):
        words = set(re.findall(r'[\w-]{3,}', s.lower()))
        for token in re.findall(r'[一-鿿ぁ-ヿ]+', s):
            words.update(token[i:i+2] for i in range(len(token)-1))
        return terms & words
    hits = [matches(s) for s in passages]
    frequency = Counter(t for hit in hits for t in hit)
    scores = [sum(math.log1p(len(passages)/frequency[t]) for t in sorted(hit)) for hit in hits]
    # Prefer actual schedules over menus and pages advertising a visit.
    if re.search(r'opening|hours|open|clos(?:e|ing)|öffnungs|geöffnet|horaires|開放|開館|閉館', topic, re.I):
        for i, passage in enumerate(passages):
            if re.search(r'\d{1,2}(?:[:.]\d{2}|[–-]\d{1,2}\s*(?:Uhr|h)|\s*[ap]\.?m)', passage, re.I):
                scores[i] += 6 if hits[i] else 2
    indices = sorted(range(len(passages)), key=lambda i: -scores[i])
    kept, remaining = set(), 2400
    def keep(i):
        nonlocal remaining
        if 0 <= i < len(passages) and i not in kept:
            cost = len(passages[i]) + bool(kept)
            if cost <= remaining:
                kept.add(i)
                remaining -= cost
    # Cover the strongest distinct hits before neighbouring boilerplate
    # consumes the line allowance. Preserve original order in the excerpt.
    for i in indices[:6]:
        if scores[i] and remaining > 750:
            keep(i)
    for i in indices:
        if len(kept) >= 16 or remaining < 10 or (not scores[i] and remaining < 2150):
            break
        keep(i)
        if i in kept:
            for j in (i+1, i-1, i+2):
                if 0 <= j < len(passages) and len(passages[j]) <= 180:
                    keep(j)
    text = '\n'.join(passages[i] for i in sorted(kept))
    # Sphinx places version notes after the examples. Keep the definition
    # together when a single qualified API is requested in any language.
    if mime != 'text/plain' and urlsplit(url).hostname == 'docs.python.org':
        symbols = set(re.findall(r'(?<![a-zA-Z0-9_])[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)+', question, re.ASCII))
        matches = [s for s in symbols if f'id="{s}"' in html]
        if len(matches) == 1:
            symbol = matches[0]
            start = html.index(f'id="{symbol}"')
            end = html.find('</dl>', start)
            section = Text()
            section.feed(html[html.rfind('<', 0, start):end])
            block = '\n'.join(' '.join(line.split()) for line in ' '.join(section.parts).splitlines() if line.strip())
            if 80 <= len(block) <= 2400:
                text = block
                url += '#' + symbol
    if len(text) < 80:
        raise ValueError('No readable passage')
    return dict(title=' '.join(' '.join(page.title).split())[:180] or urlsplit(url).hostname,
                url=url, passage=text, sha256=hashlib.sha256(text.encode()).hexdigest(),
                retrieved=datetime.now(timezone.utc).isoformat(timespec='seconds'))


def collect(urls, question):
    # Read at most three pages at once. Keep input order for stable citations.
    # One slow or unreadable page must not consume the budget for its siblings.
    def page(url):
        try:
            return extract(url, question)
        except ERRORS:
            return None
    pending = list(dict.fromkeys(urls))
    sources = []
    with ThreadPoolExecutor(max_workers=3) as pool:
        while pending and len(sources) < 3:
            n = 3 - len(sources)
            group, pending = pending[:n], pending[n:]
            for doc in pool.map(page, group):
                if doc and not any(d['url'] == doc['url'] or d['sha256'] == doc['sha256'] for d in sources):
                    sources.append(doc)
    return sources


def search_pages(pages, topic):
    # Read a small diverse set directly. If hosts fail, rank locally from
    # source text in the search index and mark the different provenance.
    first = {}
    for url in pages:
        u = urlsplit(url)
        if not u.path.lower().endswith('.pdf'):
            first.setdefault(u.hostname, url)
    direct = list(dict.fromkeys([*first.values(), *pages]))[:3]
    sources = collect([url for url in direct if not urlsplit(url).path.lower().endswith('.pdf')], topic)
    # Keep the highest-ranked publisher if its site is inaccessible, and
    # consider indexed documents for dates absent from dynamic pages.
    years = set(re.findall(r'\b20\d\d\b', topic))
    def has_date(source):
        return any(re.search(r'\b\d{1,2}[./-]\d{1,2}[./-]' + year +
                             r'\b|\b' + year + r'-\d\d-\d\d\b', source['passage']) for year in years)
    candidates = []
    for i, (url, (title, body)) in enumerate(pages.items()):
        if not body or any(s['url'] == url or (title and s['title'] == title) for s in sources):
            continue
        try:
            source = excerpt(url, topic, body, 'text/plain', title)
        except ERRORS:
            continue
        if any(s['sha256'] == source['sha256'] for s in sources + candidates):
            continue
        source['indexed'] = True
        if i == 0 or (has_date(source) and not any(map(has_date, sources))):
            sources.insert(0, source)
        else:
            candidates.append(source)
    if len(sources) < 2:
        sources.extend(candidates)
    return sources[:3]

def read(query, question=''):
    special = structured(query, question or query)
    if special:
        return special
    wiki = re.fullmatch(r'WIKI (en|de|zh|ja|fr|it|es|pt|nl|ru|ko|rm) (.{1,160})', query)
    if wiki:
        lang, query = wiki.groups()
        urls, provider = wikipedia(query, lang)
    elif query.startswith('https://'):
        urls, provider = query.split(), 'Direct'
        if len(urls) > 3:
            raise ValueError('Provide up to three pages')
        for url in urls:
            public_url(url)
    elif '://' in query or len(query) > 300 or not query.strip():
        raise ValueError('Enter public HTTPS URLs or a search phrase')
    elif re.search(r'\b(?:python|stdlib)\b',query,re.I) and (
            match := re.search(r'\b(itertools|functools|asyncio|pathlib|collections|datetime|subprocess|sqlite3|argparse|urllib|typing|dataclasses|multiprocessing|json|os|shutil|socket|time|csv|statistics)\.', query)):
        return structured('PYDOC '+match[1], query+' '+question)
    else:
        urls, provider = search(query)
    topic = question or query
    if provider != 'Direct':
        topic = query + ' ' + topic
    if provider == 'Exa':
        sources = search_pages(urls, topic)
    else:
        sources = collect(urls, topic)
    if provider == 'Exa' and not sources:
        urls, provider = fallback_search(query)
        sources = collect(urls[:3], topic)
    if provider in ('Bing', 'DuckDuckGo'):
        want = tokens(query)
        def overlap(doc):
            return len(want & tokens(doc.get('title', '') + ' ' + doc.get('passage', '')))
        sources = sorted((doc for doc in sources if overlap(doc) >= min(len(want), 2)),
                         key=overlap, reverse=True)
    if not sources and provider in ('DuckDuckGo', 'Bing'):
        urls, provider = wikipedia(query)
        sources = collect(urls[:3], question or query)
    if provider == 'Wikipedia' and all('title' in s for s in sources):
        # Results whose body merely mentions the topic (e.g. in a footnote)
        # are weak evidence. Require a subject match in the article title.
        want = tokens(query)
        if want:
            sources = [s for s in sources if want & tokens(s['title'].split(' - Wikipedia')[0])]
    if not sources:
        raise ValueError('No readable pages')
    result = dict(provider=provider, sources=sources)
    if any(s.get('indexed') for s in sources):
        result['coverageWarning'] = 'Some passages are from the search index. Their capture dates are unknown. Verify time-sensitive details.'
    if provider == 'Direct' and len(sources) < len(urls):
        result['coverageWarning'] = (f'Only {len(sources)} of {len(urls)} requested pages supplied distinct readable evidence. '
                                     'A page was unavailable or duplicated. Check which sources are present.')
    elif provider == 'Wikipedia':
        result['coverageWarning'] = 'Only Wikipedia pages were available. They are a single reference work.'
    return result


if __name__ == '__main__':
    try:
        args = json.load(sys.stdin)
        print(json.dumps(read(args['query'], args.get('question', '')), ensure_ascii=False))
    except ERRORS + (KeyError, IndexError, TypeError):
        sys.exit('No verifiable pages. Try a public HTTPS page or clear Web to answer offline.')
