"""One-shot ranking for text supplied to Chat. No file tools, model hub or daemon."""
import hashlib
import re
from collections import Counter
from datetime import datetime, timezone
from math import log1p
from pathlib import Path

MODELS = {
    'embed': 'mlx-community--Qwen3-Embedding-8B-4bit-DWQ',
    'rerank': 'vserifsaglam--Qwen3-Reranker-4B-4bit-MLX',
}
TASK = 'Given a web search query, retrieve relevant passages that answer the query'


def neural(method, query, texts):
    import mlx.core as mx
    from mlx_lm.utils import load_model
    from tokenizers import Tokenizer
    root = Path.home() / 'Models' / MODELS[method]
    tok = Tokenizer.from_file(str(root / 'tokenizer.json'))
    model, _ = load_model(root, lazy=True)
    def encode(s):
        return tok.encode(s, add_special_tokens=False).ids
    if method == 'embed':
        rows = [encode(f'Instruct: {TASK}\nQuery: {query}')[:192]] + [encode(t)[:512] for t in texts]
    else:
        prefix = encode('<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n')
        suffix = encode('<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n')
        head = prefix + encode(f'<Instruct>: {TASK}\n<Query>: {query[:450]}\n<Document>: ')
        rows = [head + encode(t)[:512] + suffix for t in texts]
    outputs = []
    # Right padding cannot affect earlier positions in this causal model.
    for start in range(0, len(rows), 4):
        group = rows[start:start+4]
        n = max(map(len, group))
        ids = mx.array([r + [0]*(n-len(r)) for r in group])
        h = model.model(ids)[mx.arange(len(group)), mx.array([len(r)-1 for r in group])]
        if method == 'embed':
            h = h.astype(mx.float32)
            out = h / mx.linalg.norm(h, axis=1, keepdims=True)
        else:
            logits = model.model.embed_tokens.as_linear(h).astype(mx.float32)
            out = logits[:, tok.token_to_id('yes')] - logits[:, tok.token_to_id('no')]
        mx.eval(out)
        outputs.append(out)
    out = mx.concatenate(outputs)
    return (out[1:] @ out[0] if method == 'embed' else out).tolist()


def tokens(s):
    words = set(re.findall(r'[\w-]{2,}', s.casefold())) - set(
        'how what when where the a is in this which are can with for that and from to do on of answer only'.split())
    for run in re.findall(r'[一-鿿ぁ-ヿ]+', s):
        words.update(run[i:i+2] for i in range(len(run)-1))
    return words


def lexical(query, texts):
    want = tokens(query)
    hits = [tokens(s) & want for s in texts]
    df = Counter(t for hit in hits for t in hit)
    return [sum(log1p(len(texts)/df[t]) for t in sorted(hit)) for hit in hits]


def chunks(doc):
    text = doc['text']
    start = 0
    while start < len(text):
        end = min(start+900, len(text))
        if end < len(text):
            split = text.rfind('\n', start+400, end)
            if split > 0:
                end = split+1
        if text[start:end].strip():
            yield (doc['name'], text.count('\n', 0, start)+1, text[start:end].strip())
        if end == len(text):
            break
        start = end-100 if not text[end-1].isspace() else end


def rank(question, docs, device, diverse=False):
    parts = [part for d in docs for part in chunks(d)]
    texts = [p[2] for p in parts]
    scores = lexical(question, texts)
    order = sorted(range(len(parts)), key=scores.__getitem__, reverse=True)
    method = 'keyword'
    warning = None
    if not order:
        raise ValueError('No readable text')
    if len(order) <= 3:
        order.sort()
        method = 'full text'
    elif diverse and scores[order[0]]:
        # Greedy coverage. Keep the best hit, then prefer complementary
        # passages and new documents over near copies of the same excerpt.
        seen, files, selected = set(), set(), []
        features = [tokens(t) for t in texts]
        for _ in range(3):
            def gain(i):
                novelty = len(features[i] - seen) / max(1, len(features[i]))
                return scores[i] ** .5 * (.1 + novelty + .5 * (parts[i][0] not in files))
            i = max(order, key=gain)
            selected.append(i)
            order.remove(i)
            seen.update(features[i])
            files.add(parts[i][0])
        order = selected
        method = 'keyword coverage'
    elif device and (scores[order[0]] < 2 or scores[order[1]] >= scores[order[0]] * .75):
        try:
            # No embedding index on disk. Bound GPU work even for large uploads.
            if len(order) > 12 and device == 'ac':
                dense = neural('embed', question, texts)
                top = sorted(order, key=dense.__getitem__, reverse=True)
                order = list(dict.fromkeys(top[:9] + order[:2] + top[9:]))
                method = 'Qwen3 Embedding'
            limit = 11 if device == 'ac' else 4
            if len(order) <= limit or method != 'keyword' or scores[order[0]] > 0:
                short = order[:limit]
                values = neural('rerank', question, [texts[i] for i in short])
                order = [short[i] for i in sorted(range(len(short)), key=values.__getitem__, reverse=True)]
                method = ('Qwen3 Embedding + ' if method != 'keyword' else '') + 'Qwen3 Reranker'
        except Exception:
            warning = 'Semantic ranking unavailable. Check the selected passages.'
    if method == 'keyword' and not scores[order[0]]:
        warning = 'No matching terms. Only the opening passages are shown.'
    if len(parts) > 3:
        warning = (warning + ' ' if warning else '') + 'Only selected passages are shown. Do not infer totals or absence from excerpts.'
    sources = []
    for i in order[:3]:
        name, line, passage = parts[i]
        sources.append(dict(title=f'{name} · line {line}', local=True, passage=passage,
                            sha256=hashlib.sha256(passage.encode()).hexdigest(),
                            retrieved=datetime.now(timezone.utc).isoformat(timespec='seconds')))
    return dict(provider='Local · '+method, sources=sources, coverageWarning=warning)


def table_check(text, question=''):
    """Offer labelled measurements. Do not decide which population the user meant."""
    from claim_check import check, field, table
    import csv
    if not text.strip() or text.lstrip().startswith(("[", "{")):
        return None
    try:
        rows = table(text, {})
        names = list(rows[0])
        if any(len(name) > 80 for name in names):
            return None
        if {"id", "before", "after"} <= set(names):
            return check(dict(kind="paired", unit="id", x="before", y="after"), text)
        if len(names) != 2:
            if {"id", "split"} <= set(names):
                return check(dict(kind="overlap", unit="id", x="split"), text)
            return None
        # Profile both directions. A column's position does not identify its role.
        values = [(field(row, names[0]), field(row, names[1])) for row in rows]
    except (ValueError, LookupError, TypeError, csv.Error, RecursionError):
        return None

    def counts(pairs):
        left, right = {}, {}
        for a, b in pairs:
            left.setdefault(a, set()).add(b)
            right.setdefault(b, set()).add(a)
        return dict(rows=len(pairs), distinct=[len(left), len(right)],
                    with_multiple_partners=[sum(len(v) > 1 for v in d.values()) for d in (left, right)])

    # Materialise a small set of possible boundaries, never guess an operator.
    observed = {'all': counts(values)}
    limits = set(re.findall(r'(?<![\d.])[+-]?[0-9]{1,16}(?!\d|\.\d)', question))
    if len(limits) <= 2:
        for i in range(2):
            if not all(re.fullmatch(r'[+-]?[0-9]{1,16}', pair[i]) for pair in values):
                continue
            for limit in sorted(limits):
                for op, compare in [('<', int.__lt__), ('<=', int.__le__), ('>', int.__gt__), ('>=', int.__ge__)]:
                    observed[f'column {i+1} {op} {limit}'] = counts(
                        [pair for pair in values if compare(int(pair[i]), int(limit))])
    return dict(columns=names, observed=observed, input_sha256=hashlib.sha256(text.encode()).hexdigest(),
                scope='Counts in column order. Each with_multiple_partners count is the number of distinct values in that column linked to more than one distinct value in the other. Filters apply before grouping. Values are grouped as text.')


if __name__ == '__main__':
    import json
    import sys
    data = json.load(sys.stdin)
    docs = data['documents']
    result = rank(data['question'], docs, data['device'], data.get('diverse'))
    if data.get('audit') and len(docs) == 1:
        text = docs[0]['text']
        result['audit'] = table_check(text, data['question'])
        if not result['audit'] and docs[0]['name'].lower().endswith(('.csv', '.tsv')):
            result['coverageWarning'] = (result.get('coverageWarning') or '') + ' No complete measurement. Check for missing or malformed fields. State the limitation if the population or statistic is uncertain.'
    print(json.dumps(result, ensure_ascii=False))
