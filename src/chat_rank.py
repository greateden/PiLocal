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
    sources = []
    for i in order[:3]:
        name, line, passage = parts[i]
        sources.append(dict(title=f'{name} · line {line}', local=True, passage=passage,
                            sha256=hashlib.sha256(passage.encode()).hexdigest(),
                            retrieved=datetime.now(timezone.utc).isoformat(timespec='seconds')))
    return dict(provider='Local · '+method, sources=sources, coverageWarning=warning)


def table_check(text):
    """Recognise only explicit column conventions. Never infer an ID or a filter."""
    from claim_check import check
    names = text.splitlines()[0].replace("\t", ",").split(",")
    if {"id", "before", "after"} <= set(names):
        request = dict(kind="paired", unit="id", x="before", y="after")
    elif {"id", "split"} <= set(names):
        request = dict(kind="overlap", unit="id", x="split")
    else:
        return None
    return check(request, text)


if __name__ == '__main__':
    import json
    import sys
    data = json.load(sys.stdin)
    docs = data['documents']
    result = rank(data['question'], docs, data['device'], data.get('diverse'))
    if data.get('audit') and len(docs) == 1:
        result['audit'] = table_check(docs[0]['text'])
    print(json.dumps(result, ensure_ascii=False))
