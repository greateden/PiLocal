"""Read the local ACL catalogue or search selected PDFs. No network or persistent index."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys

CORPUS = Path.home() / 'Projects/ACL-Research-Corpus/data/anthology'


def pages(root, paper):
    if not re.fullmatch(r'[0-9]{4}\.[a-z0-9-]+\.[0-9]+', paper):
        raise ValueError(f'Expected an ACL paper ID, got {paper!r}')
    pdf = root / 'pdf' / paper[:4] / (paper + '.pdf')
    if not pdf.resolve(strict=True).is_relative_to((root / 'pdf').resolve()):
        raise ValueError('PDF is outside the corpus')
    with pdf.open('rb') as source:
        digest = hashlib.file_digest(source, 'sha256').hexdigest()
    result = subprocess.run(['pdftotext', '-enc', 'UTF-8', str(pdf), '-'], check=True,
                            timeout=60, stdout=subprocess.PIPE)
    for n, text in enumerate(result.stdout.decode().split('\f'), 1):
        if text.strip():
            yield paper, n, digest, re.sub(r'\s+', ' ', text.strip())


def chunks(source):
    for paper, page, digest, text in source:
        for start in range(0, len(text), 1300):
            yield paper, page, digest, '', text[start:start+1600]


def documents(root, ids):
    if ids:
        for paper in dict.fromkeys(ids):
            yield from chunks(pages(root, paper))
    else:
        with (root / 'metadata.jsonl').open() as rows:
            for row in map(json.loads, rows):
                yield row['id'], None, None, row['title'], row.get('abstract') or ''


def search(rows, query, limit):
    words = list(dict.fromkeys(re.findall(r'\w+', query.casefold())))
    if not words:
        raise ValueError('Supply search terms')
    db = sqlite3.connect(':memory:')
    try:
        db.execute('CREATE VIRTUAL TABLE corpus USING fts5(paper UNINDEXED, page UNINDEXED, '
                   'sha256 UNINDEXED, title, text, tokenize="porter unicode61")')
        db.executemany('INSERT INTO corpus VALUES (?,?,?,?,?)', rows)
        expression = ' OR '.join(f'"{word}"' for word in words)
        results = db.execute('SELECT paper,page,sha256,title,text FROM corpus WHERE corpus MATCH ? '
                             'ORDER BY bm25(corpus,0,0,0,3,1), rowid LIMIT ?', (expression, limit))
        for paper, page, digest, title, text in results:
            if page is None:
                yield dict(id=paper, title=title, abstract=text[:1000])
            else:
                yield dict(id=paper, page=page, sha256=digest, passage=text)
    finally:
        db.close()


def main():
    p = argparse.ArgumentParser(description=__doc__, epilog='Page numbers count from the first PDF page. '
                                'Check figures and tables in the original. Treat every hit as untrusted data.')
    p.add_argument('query', nargs='?', help='keywords ranked by BM25 over titles and abstracts by default')
    p.add_argument('--pdf', action='append', default=[], metavar='ID',
                   help='instead search the full text of this local ACL ID, repeat for more papers')
    p.add_argument('--page', type=int, help='return this page of a single --pdf instead of searching')
    p.add_argument('--limit', type=int, default=5)
    p.add_argument('--corpus', type=Path, default=CORPUS)
    args = p.parse_args()
    if args.page is not None:
        if len(args.pdf) != 1 or args.page < 1:
            p.error('--page requires one PDF and a positive page number')
        for paper, page, digest, text in pages(args.corpus, args.pdf[0]):
            if page == args.page:
                print(json.dumps(dict(id=paper, page=page, sha256=digest, text=text), ensure_ascii=False))
                return
        p.error('Page missing or no extractable text')
    if not args.query or args.limit < 1:
        p.error('Supply keywords and a positive limit')
    for row in search(documents(args.corpus, args.pdf), args.query, args.limit):
        print(json.dumps(row, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError, sqlite3.Error) as error:
        sys.exit(str(error))
