"""Closed calculations and public-example checks. Free prose is never a certificate."""
import ast
import csv
from fractions import Fraction
import itertools
import json
import math
import operator
import re

if __package__:
    from .arithmetic import check
else:
    from arithmetic import check

NUMBER = r'[+-]?\d{1,15}(?:\.\d{1,9})?'
UNITS = {'h': ('time', 3600), 'min': ('time', 60), 's': ('time', 1),
         'ms': ('time', Fraction(1, 1000)), 'kg': ('mass', 1000), 'g': ('mass', 1),
         'MB': ('bytes', 10**6), 'GB': ('bytes', 10**9), 'MiB': ('bytes', 2**20),
         'GiB': ('bytes', 2**30), 'B': ('bytes', 1)}


def exact(source):
    """Require the whole latest request to match. Keep original offsets in diagnostics."""
    if len(source) > 600:
        return
    s = source.translate(str.maketrans('％，？：×÷−', '%,?:*/-'))
    def receipt(answer, rule, *steps):
        spans = [m.span() for m in re.finditer(r'\d+(?:\.\d+)?', s)]
        return dict(answer=str(answer), rule=rule, spans=spans, derived=list(map(str, steps)))
    s = s.rstrip().removesuffix('?').rstrip()
    if re.fullmatch(r'\s*\d{4}-\d{2}-\d{2}\s*', s):
        return
    expr = re.fullmatch(r'\s*(?:(?:what is|calculate|compute|evaluate)\s+)?([0-9+*/(). -]+?)'
                        r'(?:[?.]\s*(?:return|give|output) (?:only |just )(?:the )?reduced fraction\.?)?', s, re.I)
    if expr and not re.search(r'\d\s*\(|\)\s*[\d(]', expr[1]):
        result = check(expr[1])
        if result and 'exact' in result:
            return receipt(result['exact'], 'rational arithmetic')
    m = re.fullmatch(fr'\s*({NUMBER})\s*%\s*(?:of|×|\*)\s*({NUMBER})', s, re.I)
    if m:
        rate = Fraction(m[1])/100
        return receipt(rate*Fraction(m[2]), 'percentage', rate)
    m = re.fullmatch(fr'\s*(?:[Cc]onvert )?({NUMBER})\s*([A-Za-z]+) (?:to|in) ([A-Za-z]+)', s)
    if m and m[2] in UNITS and m[3] in UNITS:
        a, b = UNITS[m[2]], UNITS[m[3]]
        if a[0] == b[0]:
            ratio = Fraction(a[1], b[1])
            return receipt(f'{Fraction(m[1])*ratio} {m[3]}', a[0], ratio)
    m = re.fullmatch(fr'\s*(?:count integers|整數個數)\s*:?\s*({NUMBER})\s*(<|<=|≤)\s*[a-z]\s*(<|<=|≤)\s*({NUMBER})', s, re.I)
    if m:
        a, b = Fraction(m[1]), Fraction(m[4])
        lo = math.floor(a)+1 if m[2]=='<' else math.ceil(a)
        hi = math.ceil(b)-1 if m[3]=='<' else math.floor(b)
        return receipt(max(0, hi-lo+1), 'inclusive integer range', lo, hi)
    m = re.fullmatch(r'\s*(?:pooled (?:wer|rate)|micro average|合併錯誤率)\s*:\s*'
                     r'(\d{1,9}/[1-9]\d{0,8}(?:\s*,\s*\d{1,9}/[1-9]\d{0,8})+)', s, re.I)
    if m:
        a, b = map(sum, zip(*(map(int, pair.split('/')) for pair in m[1].split(','))))
        return receipt(Fraction(a,b), 'pooled counts', a, b)
    m = re.fullmatch(r'\s*(?:a (?:bag|box) (?:contains|has) )?(\d{1,8}) ([a-z]+) and (\d{1,8}) ([a-z]+)'
                     r'(?: (?:tokens|balls|cards))?\. draw (?:two|2) without replacement\. '
                     r'(?:what is the )?probability of (?:the )?(same|different) colou?rs?'
                     r'(?:\? (?:return|give) only a reduced fraction\.?)?', s, re.I)
    if m and m[2].lower() != m[4].lower():
        a, b = int(m[1]), int(m[3])
        n = a+b
        if n >= 2:
            pairs = math.comb(n,2)
            different = Fraction(a*b, pairs)
            return receipt(different if m[5].lower()=='different' else 1-different,
                           'two groups, uniform draws', n, pairs, a*b)
    if s.strip().startswith('schedule:'):
        return schedule(s.split(':',1)[1], receipt)


def schedule(raw, receipt):
    """One machine, all tasks, integer times, minimise total completion time."""
    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise ValueError
        return dict(pairs)
    try:
        jobs = json.loads(raw, object_pairs_hook=unique)
        if type(jobs) is not dict or not 1 <= len(jobs) <= 8:
            return
        for key, j in jobs.items():
            if not re.fullmatch('[A-Z]', key) or type(j) is not dict:
                return
            if j.keys() - {'duration','release','by','before','after'} or {'by','before'} <= j.keys():
                return
            if any(type(v) is not int or v < 0 for k,v in j.items() if k != 'after') or j['duration'] < 1:
                return
            if type(j.get('after','')) is not str or set(j.get('after','')) - jobs.keys():
                return
    except (ValueError, KeyError, RecursionError):
        return
    best = None
    for order in itertools.permutations(sorted(jobs)):
        t = cost = 0
        ends = {}
        for k in order:
            j = jobs[k]
            t = max(t,j.get('release',0))+j['duration']
            if (not set(j.get('after','')) <= ends.keys() or
                    t > j.get('by',math.inf) or t >= j.get('before',math.inf)):
                break
            ends[k] = t
            cost += t
        else:
            if best is None or cost < best[0]:
                best = cost, ''.join(order), ends
    if best is None:
        return receipt('Infeasible', 'exhaustive schedule')
    return receipt(f'{best[1]} {best[0]}', 'minimum total completion time', best[2])


# Interpret only bounded integer expressions. Reject unsupported nodes even in dead branches.
OPS = {ast.Add:operator.add, ast.Sub:operator.sub, ast.Mult:operator.mul,
       ast.Mod:operator.mod, ast.FloorDiv:operator.floordiv,
       ast.Lt:operator.lt, ast.LtE:operator.le, ast.Gt:operator.gt,
       ast.GtE:operator.ge, ast.Eq:operator.eq, ast.NotEq:operator.ne}
ALLOWED = {ast.Name, ast.Load, ast.Constant, ast.BinOp, ast.Compare, ast.IfExp,
           ast.BoolOp, ast.UnaryOp, ast.USub, ast.Not, ast.And, ast.Or, *OPS}


def integer(x):
    return type(x) in (int,bool) and abs(x) < 2**40


def value(n, env):
    def sub(node):
        return value(node, env)
    if isinstance(n, ast.Name):
        return env[n.id]
    if isinstance(n, ast.Constant):
        return n.value
    if isinstance(n, ast.UnaryOp):
        return -sub(n.operand) if isinstance(n.op, ast.USub) else not sub(n.operand)
    if isinstance(n, ast.BinOp):
        return OPS[type(n.op)](sub(n.left), sub(n.right))
    if isinstance(n, ast.IfExp):
        return sub(n.body if sub(n.test) else n.orelse)
    if isinstance(n, ast.Compare):
        a = sub(n.left)
        for op,b in zip(n.ops,n.comparators):
            b = sub(b)
            if not OPS[type(op)](a,b):
                return False
            a = b
        return True
    if isinstance(n, ast.BoolOp):
        for item in n.values:
            x = sub(item)
            if bool(x) == isinstance(n.op,ast.Or):
                break
        return x
    raise ValueError


def contract(q):
    if len(q)>12000 or not re.search(r'\b(?:bare|only (?:a|the)) (?:python )?expression\b',q,re.I):
        return
    sig = re.findall(r'^def (\w+)\(([\w, ]+)\):', q, re.M)
    examples = re.findall(r'(?i)examples(?: \(arguments, expected\))?:\s*(\[\[.*?\]\])(?=[.\s]|$)', q)
    if len(sig)!=1 or len(examples)!=1:
        return
    name, args = sig[0]
    args = [x.strip() for x in args.split(',')]
    try:
        cases = json.loads(examples[0])
        if not 1<=len(args)<=12 or len(set(args))!=len(args) or not all(a.isidentifier() for a in args):
            return
        if not 2<=len(cases)<=64 or any(type(xs)!=list or len(xs)!=len(args)
                or not all(map(integer, [*xs,y])) for xs,y in cases):
            return
        return name, args, cases
    except (ValueError, TypeError, RecursionError):
        return


def expression(block, name, args):
    if len(block)>700:
        raise ValueError
    stmt, = ast.parse(block.strip()).body
    if isinstance(stmt,ast.FunctionDef):
        signature = ast.parse(f'def {name}({",".join(args)}): pass').body[0]
        if stmt.name!=name or stmt.decorator_list or ast.dump(stmt.args)!=ast.dump(signature.args):
            raise ValueError
        stmt, = stmt.body
        if not isinstance(stmt,ast.Return):
            raise ValueError
    if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Lambda):
        signature = ast.parse(f'def {name}({",".join(args)}): pass').body[0]
        if ast.dump(stmt.value.args) != ast.dump(signature.args):
            raise ValueError
        stmt = ast.Expr(value=stmt.value.body)
    if not isinstance(stmt,(ast.Expr,ast.Return)) or not stmt.value:
        raise ValueError
    nodes = list(ast.walk(stmt.value))
    if len(nodes)>90 or any(type(n) not in ALLOWED or
            isinstance(n,ast.Name) and n.id not in args or
            isinstance(n,ast.Constant) and not integer(n.value) for n in nodes):
        raise ValueError
    return stmt.value


def patches(spec, text):
    name,args,cases = spec
    records = {}
    blocks = re.findall(r'^\x60{3}(?:py(?:thon)?)?[ \t]*\n(.*?)^\x60{3}[ \t]*$',text,re.M|re.S)
    for block in (blocks or [text.strip().strip(chr(96))])[:10]:
        try:
            tree = expression(block,name,args)
            code = ast.unparse(tree)
            for xs,y in cases:
                try:
                    result = value(tree,dict(zip(args,xs)))
                except ArithmeticError:
                    result = 'arithmetic error'
                if type(y)!=type(result) or y!=result:
                    records[code] = f'{name}{tuple(xs)} gave {result}, expected {y}'
                    break
            else:
                records[code] = None
        except (SyntaxError,ValueError,TypeError,RecursionError,KeyError):
            continue
    return records


FORM = {
    'fraction': r'-?[0-9]{1,30}/[1-9][0-9]{0,29}',
    'number': NUMBER,
    'percent': NUMBER + '%',
    'clock': r'(?:[01][0-9]|2[0-3]):[0-5][0-9]',
    'id': r'[A-Za-z]+[0-9]+',
}


def format_kind(q):
    """Require an output restriction. Never infer it from the presence of numbers alone."""
    tail = q.strip()[-140:]
    if re.search(r'(?i)\b(?:explain|justify|reasoning|and why|do not|except)\b|解釋', tail):
        return
    constraint = re.search(
        r'(?i)\b(?:only|just) (?:with )?(?:a |an |the )?(?:reduced |bare |current |corrected )?'
        r'(fraction|integer|number|percentage|HH:MM|[\w -]{0,25} ID|ID)\b'
        r'|\b(fraction|integer|number|percentage|HH:MM) (?:only|alone)\b', tail)
    if constraint:
        noun = (constraint[1] or constraint[2]).lower()
        if noun.endswith('id'):
            return 'id'
        return {'hh:mm':'clock', 'percentage':'percent', 'fraction':'fraction'}.get(noun,'number')
    if re.search(r'(?i)uniquement HH:MM', tail):
        return 'clock'
    if re.search(r'(?i)(?:uniquement|seulement) le nombre|nur die zahl|只(?:回答|輸出|給).*(?:數字|整數)', tail):
        return 'number'


def recover(q, text):
    """Use a marked conclusion, never a majority vote over intermediate numbers."""
    kind = format_kind(q)
    if not kind or not text.strip():
        return text
    pattern = FORM[kind]
    normal = re.sub(r'\\d?frac\{(-?\d+)\}\{(\d+)\}', r'\1/\2', text.strip())
    normal = normal.replace(r'\%', '%')
    line = normal.splitlines()[-1].strip()
    bare = line.removeprefix('\\(').removesuffix('\\)').strip('$* ' + chr(96))
    final = re.fullmatch(fr'({pattern})\.?', bare)
    if not final:
        final = re.search(fr'(?:=\s*|\\boxed\{{|\*\*)({pattern})(?:\}}|\*\*)?[.$ ]*$', line)
    if final:
        answer = final[1]
    else:
        unique = set(re.findall(fr'\*\*({pattern})\*\*', normal))
        if len(unique) != 1 or re.search(r'(?i)\b(?:incorrect|wrong|instead|correction|not)\b', normal):
            return text
        answer = unique.pop()
        # A later, different result can overturn an early highlighted guess.
        tail = normal.rsplit('**' + answer + '**', 1)[-1]
        if any(token != answer for token in re.findall(pattern, tail)):
            return text
    if kind=='id' and not re.search(r'(?<!\w)' + re.escape(answer) + r'(?!\w)', q):
        return text
    if kind=='fraction' and 'reduced' in q.lower():
        return str(Fraction(answer))
    return answer


def table_evidence(prompt):
    """Reconstruct one complete fenced table. Never certify the model's interpretation."""
    if len(prompt) > 48000 or prompt.count('```') != 2:
        return
    block = re.search(r'^```(?:csv|tsv)[ \t]*\n(.+?)\n^```[ \t]*$', prompt, re.M | re.S | re.I)
    if not block:
        return
    if __package__:
        from . import chat_rank, claim_check
    else:
        import chat_rank, claim_check
    text = block[1]
    if not text.strip() or text.lstrip().startswith(('[', '{')):
        return
    question = prompt[:block.start()] + prompt[block.end():]
    try:
        header = set(claim_check.table(text, {})[0])
        if {'id', 'split'} <= header and not {'before','after'} <= header:
            audit = claim_check.check(dict(kind='overlap', unit='id', x='split'), text)
        else:
            audit = chat_rank.table_check(text, question)
    except (ValueError, LookupError, TypeError, ArithmeticError, RecursionError, csv.Error):
        return
    if audit and audit.get('observed') and len(json.dumps(audit)) <= 5000:
        return audit


def disagreement(spec, passing):
    """Find an unlabelled input on which two example-compatible patches disagree."""
    name, args, cases = spec
    trees = [ast.parse(code, mode='eval').body for code in passing[:2]]
    # Probe immediate neighbours of actual examples. No guessed ground truth.
    for xs, _ in cases[:8]:
        for j, x in enumerate(xs):
            if type(x) is not int:
                continue
            for delta in (-1, 1):
                trial = xs.copy()
                trial[j] += delta
                results = []
                for tree in trees:
                    try:
                        results.append(value(tree, dict(zip(args, trial))))
                    except ArithmeticError:
                        results.append('arithmetic error')
                if type(results[0]) != type(results[1]) or results[0] != results[1]:
                    return f'{name}{tuple(trial)} gives {results[0]} or {results[1]}. Check domain and expected value.'
