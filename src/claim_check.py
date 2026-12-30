"""Read-only independent checks on supplied evidence. No study imports or generated code.

CLI: python3 -I src/claim_check.py '{"kind":"paired","unit":"id","x":"a","y":"b","metric":"mean","expected":"1"}' rows.csv
Pi passes the same request and a complete prior read on stdin. All values are exact.
"""
from collections import Counter, defaultdict
import csv
from fractions import Fraction as F
from hashlib import sha256
from io import StringIO
import json
import re
import sys


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unique(pairs):
    d = dict(pairs)
    require(len(d) == len(pairs), "Duplicate JSON key")
    return d


def parse(text):
    return json.loads(text, object_pairs_hook=unique, parse_float=str,
                      parse_constant=lambda s: require(False, "Non-finite number"))


def number(v):
    s = str(v).strip().replace("−", "-")
    require(len(s) <= 120 and re.fullmatch(
        r"[+-]?(?:[0-9]+/[0-9]+|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]{1,2})?)%?", s),
        "Use a finite decimal, fraction or percentage")
    return F(s.rstrip("%")) / (100 if s.endswith("%") else 1)


def at(obj, pointer):
    if not pointer:
        return obj
    require(pointer.startswith("/"), "Use a JSON pointer such as /rows")
    for key in pointer.split("/")[1:]:
        key = key.replace("~1", "/").replace("~0", "~")
        if isinstance(obj, list):
            require(re.fullmatch("0|[1-9][0-9]*", key), "Invalid array index")
            obj = obj[int(key)]
        else:
            require(isinstance(obj, dict), "Invalid JSON pointer")
            obj = obj[key]
    return obj


def mean(values):
    return sum(values, F(0)) / len(values)


def table(text, q):
    if text.lstrip().startswith(("[", "{")):
        rows = at(parse(text), q.get("pointer"))
    else:
        require(not q.get("pointer"), "A pointer needs JSON")
        header, *body = csv.reader(StringIO(text), delimiter="\t" if "\t" in text.splitlines()[0] else ",", strict=True)
        require(len(set(header)) == len(header) and all(header), "Missing or duplicate header")
        require(all(len(r) == len(header) for r in body), "Ragged table")
        rows = [dict(zip(header, r)) for r in body]
    require(isinstance(rows, list) and all(isinstance(r, dict) for r in rows), "Expected rows of objects")
    if "where" in q:
        k, sep, v = q["where"].partition("=")
        require(sep and k, "Use where=column=value")
        rows = [r for r in rows if str(r[k]) == v]
    require(rows, "No retained observations")
    return rows


def field(row, key):
    v = row[key]
    require(type(v) in (int, str) and str(v).strip() and str(v).strip() == str(v),
            "Missing, padded or non-scalar field")
    return str(v)


def measurements(text, q):
    rows = table(text, q)
    require("unit" in q, "Table checks require unit = the ID column name")
    unit = q["unit"]
    groups = defaultdict(list)
    kind = q["kind"]
    for r in rows:
        groups[field(r, unit)].append(r)
    counts = list(map(len, groups.values()))
    result = dict(rows=len(rows), units=len(groups), min_repeats=min(counts), max_repeats=max(counts))
    if kind == "units":
        return result, "Distinct IDs only. Repeats are not independent by default."
    x = q["x"]
    if kind == "overlap":
        require(x != unit, "Split and identity must be different columns")
        sets = [{field(r, x) for r in g} for g in groups.values()]
        result.update(overlap=sum(len(s) > 1 for s in sets), splits=len(set.union(*sets)))
        require(result["splits"] >= 2, "Need at least two observed partitions to check leakage")
        return result, "IDs in multiple partitions. Check grouping level and unseen relatives."
    y = q["y"]
    require(x != y and unit not in (x, y), "Use distinct fields, not a self-comparison")
    if kind == "accuracy":
        pairs = [(field(r, x), field(r, y)) for r in rows]
        totals = Counter(a for a, _ in pairs)
        right = Counter(a for a, b in pairs if a == b)
        result.update(accuracy=F(sum(right.values()), len(rows)), classes=len(totals),
                      balanced=mean([F(right[a], n) for a, n in totals.items()]),
                      majority=F(max(totals.values()), len(rows)))
        return result, "Row accuracy, mean recall over observed gold labels and majority baseline. No generalisation test."
    require(kind == "paired", "Unknown check")
    ds = [mean([number(field(r, y)) - number(field(r, x)) for r in g]) for g in groups.values()]
    result.update(mean=mean(ds), minimum=min(ds), maximum=max(ds),
                  positive=sum(d > 0 for d in ds), negative=sum(d < 0 for d in ds),
                  ties=ds.count(0))
    # Linear time, with no resampling. Dropping the largest gain leaves the
    # smallest mean and vice versa. This is sensitivity, not uncertainty.
    if len(ds) > 1:
        total = sum(ds)
        result.update(drop_one_min=(total-max(ds))/(len(ds)-1),
                      drop_one_max=(total-min(ds))/(len(ds)-1))
    # Under the explicit independent fair-sign null, conditional on non-ties.
    n = len(ds) - ds.count(0)
    if 0 < n <= 1000:
        tail = term = 1
        for i in range(1, min(result["positive"], result["negative"]) + 1):
            term = term * (n - i + 1) // i
            tail += term
        result["sign_p"] = min(F(1), F(2 * tail, 2**n))
    return result, (f"Mean y-x within {unit} then equal ID weights. First minimum at distinct ID #{ds.index(min(ds))+1} "
                    "in retained order. sign_p assumes independent fair signs, "
                    "two-sided excluding ties. No design, multiplicity, CI or causal validation.")


def intersection(values):
    require(isinstance(values, list) and len(values) >= 2, "Need marginal probabilities")
    p = [number(a) for a in values]
    require(all(0 <= a <= 1 for a in p), "Probability outside [0,1]")
    return dict(lower=max(0, sum(p) - len(p) + 1), upper=min(p))


class Violation(ValueError):
    """An explicit counterexample to the supplied certificate."""


def dot(a, b):
    require(len(a) == len(b), "Dimension mismatch")
    return sum((x * y for x, y in zip(a, b)), F(0))


def envelope(d):
    """Check both sides of a finite equal-moment width certificate and optional attainment."""
    rows = d["states"]
    require(isinstance(rows, list) and rows and all(isinstance(r, list) for r in rows),
            "Expected a non-empty feature matrix")
    def vector(k):
        require(isinstance(d[k], list), "Expected vector " + k)
        return list(map(number, d[k]))
    target, prices = vector("target"), vector("prices")
    upper, lower = vector("offsets")
    require(len(target) == len(rows), "One target per state")
    matrix = [list(map(number, row)) for row in rows]
    residuals = [t - dot(row, prices) for row, t in zip(matrix, target)]
    for i, v in enumerate(residuals):
        if not -lower <= v <= upper:
            raise Violation(f"state index {i}: residual {v} outside [{-lower},{upper}]")
    width = lower + upper
    result = dict(bound=width, states=len(rows), min_residual=min(residuals), max_residual=max(residuals))
    if "a" in d or "b" in d:
        a, b = vector("a"), vector("b")
        require(len(a) == len(b) == len(rows), "One mass per state")
        if min(a + b) < 0 or sum(a) != 1 or sum(b) != 1:
            raise Violation("Witness masses must be non-negative and sum to one")
        for j, column in enumerate(zip(*matrix)):
            if dot(a, column) != dot(b, column):
                raise Violation(f"Unequal witness moments at feature {j}")
        gap = abs(dot(a, target) - dot(b, target))
        if gap != width:
            raise Violation(f"Witness gap {gap} does not attain {width}")
        result["width"] = gap
    return result


COMMON = {"path", "kind", "metric", "expected"}
COLUMNS = {"unit", "where", "pointer"}
OPTIONS = {"units": COLUMNS, "paired": COLUMNS | {"x", "y"}, "accuracy": COLUMNS | {"x", "y"},
           "overlap": COLUMNS | {"x"}, "intersection": {"pointer"}, "envelope": {"pointer"},
           "source": {"rival"}, "value": {"pointer"}}


def check(q, text):
    receipt = dict(request=q, input_sha256=sha256(text.encode()).hexdigest(),
                   checker_sha256=sha256(open_bytes()).hexdigest(), status="unresolved",
                   independence="Separate computation on supplied data. Input origin and specification unverified.")
    try:
        kind = q["kind"]
        require(kind in OPTIONS and not (set(q) - COMMON - OPTIONS[kind]), "Unknown check or irrelevant fields")
        require(text.strip() and len(text) <= 2_000_000, "Empty or oversized evidence")
        require(all(isinstance(v, str) and 0 < len(v) <= 600 for v in q.values()), "Use short strings")
        expected = q.get("expected")
        metric = q.get("metric")
        if kind == "source":
            require(expected and not metric, "Supply an exact passage as expected, without metric")
            receipt.update(independence="Literal location only. Read the surrounding argument and rival evidence.",
                           scope="Occurrence does not establish endorsement, authenticity, priority or absence.")
            for label, fragment in [("passage", expected), ("rival", q.get("rival"))]:
                if not fragment:
                    continue
                pos = text.find(fragment)
                receipt[label] = None if pos < 0 else dict(
                    line=text.count("\n", 0, pos) + 1, count=text.count(fragment),
                    context=text[max(0, pos-140):pos+len(fragment)+140])
            if receipt["passage"]:
                receipt["status"] = "partial"
            return receipt
        if kind in ("value", "intersection", "envelope"):
            d = at(parse(text), q.get("pointer"))
            if kind == "value":
                require(type(d) in (str, int, bool), "Select a scalar")
                receipt.update(independence="Transcription only. A copied value or pass flag is circular evidence.",
                               observed=str(d)[:200], scope="Literal scalar match only.")
                if expected is not None:
                    receipt["status"] = "partial" if str(d) == expected else "contradicted"
                require(not metric, "Omit metric for value")
                return receipt
            if kind == "intersection":
                result = intersection(d)
                scope = "Sharp intersection limits given exact margins alone. Check population, rounding and labels."
            else:
                receipt["scope"] = "Supplied finite certificate only. Check coverage, feature construction and assumptions separately."
                result = envelope(d)
                scope = receipt["scope"] + (" No attaining witnesses." if "width" not in result else "")
        else:
            result, scope = measurements(text, q)
        if kind == "paired":
            failures = result["negative"] + result["ties"]
            receipt["strict_improvement"] = {
                "claim": "Every retained ID has positive mean y-x",
                "counterexamples": failures,
                "status": "contradicted" if failures else "verified on these IDs only",
            }
            scope += " drop_one is sensitivity to removing one ID, not a confidence interval."
        receipt.update(observed={k: str(v) for k, v in result.items()}, scope=scope)
        if metric == "width" and kind == "envelope" and "width" not in result:
            if expected is not None:
                v = number(expected)
                receipt["status"] = ("contradicted" if v > result["bound"] or v < 0 else
                                     "partial" if v == result["bound"] else "unresolved")
        elif metric is not None and expected is not None:
            require(metric in result, "Metric unavailable. See observed fields.")
            receipt["status"] = "verified" if number(expected) == result[metric] else "contradicted"
        else:
            receipt["reason"] = "Reconstruction only. Compare a specified metric and expected value."
    except Violation as exc:
        receipt.update(status="contradicted", reason=str(exc)[:300])
    except (ValueError, TypeError, LookupError, ArithmeticError, AttributeError, RecursionError, csv.Error) as exc:
        receipt.update(status="unresolved", reason=f"Check input or specification: {str(exc)[:180]}")
    return receipt


def open_bytes():
    with open(__file__, "rb") as stream:
        return stream.read()


if __name__ == "__main__":
    if len(sys.argv) == 3:
        request = parse(sys.argv[1])
        with open(sys.argv[2], encoding="utf8", newline="") as source:
            evidence = source.read(2_000_001)
    elif len(sys.argv) == 1:
        request, evidence = json.load(sys.stdin)
    else:
        sys.exit(__doc__)
    print(json.dumps(check(request, evidence), ensure_ascii=False))
