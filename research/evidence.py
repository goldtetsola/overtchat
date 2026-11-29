"""Readable-source and citation rules used by retrieval and the final gate."""
from html.parser import HTMLParser
from urllib.parse import urldefrag, urlsplit

import markdown


def usable_text(text):
    if not isinstance(text, str) or len(text.strip()) < 150:
        return False
    beginning = text[:3000].lower()
    return not any(marker in beginning for marker in (
        'enable javascript', 'checking your browser', 'verify you are human',
        'performing security verification', 'attention required! | cloudflare',
        'a required part of this site couldn', 'please verify you are a human',
        'researchgate - temporarily unavailable', 'sorry, you have been blocked',
    ))


def public_links(report):
    class Links(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=True)
            self.urls = set()

        def handle_starttag(self, tag, attrs):
            if tag == 'a':
                for key, value in attrs:
                    if key == 'href' and value and urlsplit(value).scheme.lower() in ('http', 'https'):
                        self.urls.add(urldefrag(value)[0])

    parser = Links()
    parser.feed(markdown.markdown(report, extensions=['extra', 'pymdownx.magiclink']))
    return parser.urls


def merge_discovery(primary, fallback, maximum, verification_gap=False):
    primary = list({row['href']: row for row in primary}.values())
    known = {row['href'] for row in primary}
    additional = list({row['href']: row for row in fallback if row['href'] not in known}.values())
    # A gap search must contribute a distinct fallback source even if the
    # free search filled its quota; otherwise the paid result is discarded.
    if verification_gap and additional:
        return (primary[:maximum - 1] + additional[:1] + primary[maximum - 1:] + additional[1:])[:maximum]
    return (primary + additional)[:maximum]
