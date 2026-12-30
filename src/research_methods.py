"""Reusable research checks. These functions do not infer a population or normalisation."""
import math
from collections import defaultdict
from statistics import fmean


def errors(reference, hypothesis):
    """Unit-cost Levenshtein distance over the supplied sequences."""
    previous = list(range(len(hypothesis) + 1))
    for i, a in enumerate(reference, 1):
        row = [i]
        for j, b in enumerate(hypothesis, 1):
            row.append(min(row[-1] + 1, previous[j] + 1, previous[j-1] + (a != b)))
        previous = row
    return previous[-1]


def paired(rows, direction):
    """Mean repeated measurements within ID, then weight IDs equally."""
    if direction not in ('lower', 'higher'):
        raise ValueError('Specify lower or higher as better')
    groups = defaultdict(list)
    for r in rows:
        key = r['id'].strip()
        x = float(r['after']) - float(r['before'])
        if not key or not math.isfinite(x):
            raise ValueError('Missing ID or non-finite change')
        groups[key].append(x)
    if not groups:
        raise ValueError('No pairs')
    changes = {k: fmean(v) for k, v in groups.items()}
    better = -1 if direction == 'lower' else 1
    return dict(after_minus_before=fmean(changes.values()), n=len(groups),
                improved=sum(better*x > 0 for x in changes.values()),
                worsened=sum(better*x < 0 for x in changes.values()),
                unchanged=sum(x == 0 for x in changes.values()), by_id=changes)
