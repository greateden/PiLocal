"""Exact arithmetic for a small notation and literal counts. No evaluation of code."""
import ast
from fractions import Fraction
import json
import math
import operator
import re
import sys

OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv}


def expression(text):
    def value(node):
        if isinstance(node, ast.Constant) and type(node.value) in (int, float):
            return Fraction(ast.get_source_segment(text, node))
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
            x = value(node.operand)
            return -x if isinstance(node.op, ast.USub) else x
        if isinstance(node, ast.BinOp) and type(node.op) in OPS:
            return OPS[type(node.op)](value(node.left), value(node.right))
        if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
                and node.func.id in ('ceil', 'floor') and len(node.args) == 1 and not node.keywords):
            rounded = math.ceil if node.func.id == 'ceil' else math.floor
            return Fraction(rounded(value(node.args[0])))
        raise ValueError

    return value(ast.parse(text, mode='eval').body)


def check(question):
    text = question.strip().removesuffix('?').strip().translate(str.maketrans('×÷−', '*/-'))
    if len(text) <= 200 and re.fullmatch(r'(?:[0-9 +*/().-]|ceil|floor)+', text) and re.search(r'[+*/-]|ceil|floor', text):
        try:
            return dict(exact=str(expression(text)))
        except (ValueError, ArithmeticError, SyntaxError, RecursionError):
            return None
    # Report the literal ratios, never silently choose a denominator, grouping
    # or causal interpretation. The source order is part of the receipt.
    matches = re.findall(r'(?<![\w.,/+-])([0-9]{1,9})\s*(?:/|(?:out )?of\b)\s*([0-9]{1,9})(?![\w/%]|[.,]\d)', text, re.I)
    if 2 <= len(matches) <= 16 and all(0 <= int(a) <= int(b) and int(b) for a, b in matches):
        return dict(ratios=[dict(count=a+'/'+b, percent=str(100*Fraction(int(a), int(b)))) for a, b in matches])


if __name__ == '__main__':
    print(json.dumps(check(sys.stdin.read(4097))))
