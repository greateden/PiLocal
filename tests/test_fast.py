import contextlib
import io
import itertools
import json
import random
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import fast
import fast_checks as checks
from fast_runtime import consume, unsafe


PATCH = """Fix addition.
def add(x, y):
    return x-y
Examples: [[[2,1],3],[[4,-2],2]]. Return only a bare Python expression."""


class Fake:
    model = 'q4'
    fault = None

    def __init__(self,*answers):
        self.answers = iter(answers)
        self.requests = []

    def generate(self,messages,emit,**opts):
        self.requests.append((messages.copy(),opts))
        t = next(self.answers)
        if isinstance(t,BaseException):
            raise t
        emit(t)
        return dict(finish='stop')


def ask(engine,prompt,mode='ultra'):
    out = []
    trace = fast.respond(engine,[fast.message('user',prompt)],mode,out.append)
    return ''.join(out),trace


class Verification(unittest.TestCase):
    def test_origin(self):
        for q,a in [('0.1+0.2','3/10'),('2.5％ of 200','5'),('Convert 1.5 h to min','90 min'),
                    ('合併錯誤率： 5/8， 3/12','2/5'),('count integers: -1.5 < x < 2','3'),
                    ('整數個數： -1 ≤ x ≤ 1','3')]:
            result = checks.exact(q)
            self.assertEqual(result['answer'],a)
            self.assertTrue(all(q[i:j] for i,j in result['spans']))

    def test_decline(self):
        for q in ('1/0','1 MB to min','30% of 5 if possible','2+3 and explain why',
                  'P(B|A)','1e9999999 + 1','3**100','pooled WER: 0/0, 1/3',
                  'schedule: {"A":{"duration":2,"duration":4}}','schedule: {"A":{"duration":1,"unless":"Z"}}'):
            self.assertIsNone(checks.exact(q),q)

    def test_draws(self):
        from fractions import Fraction
        for a,b in itertools.product(range(1,6),repeat=2):
            draws = list(itertools.permutations('r'*a+'b'*b,2))
            p = Fraction(sum(x!=y for x,y in draws),len(draws))
            result = checks.exact(f'A bag has {a} red and {b} blue balls. Draw two without replacement. Probability of different colours?')
            self.assertEqual(result['answer'],str(p))

    def test_schedule(self):
        rng = random.Random(305)
        for _ in range(20):
            d = {k:rng.randint(1,8) for k in 'ABCDE'}
            expected = sum((5-i)*v for i,v in enumerate(sorted(d.values())))
            result = checks.exact('schedule: '+json.dumps({k:dict(duration=v) for k,v in d.items()}))
            self.assertEqual(int(result['answer'].split()[1]),expected)
        for key,a in [('before','Infeasible'),('by','BA 7')]:
            q = {'A':dict(after='B',duration=1,**{key:4}),'B':dict(release=1,duration=2)}
            self.assertEqual(checks.exact('schedule: '+json.dumps(q))['answer'],a)

    def test_public_examples(self):
        spec = checks.contract(PATCH)
        self.assertEqual(checks.patches(spec,'x+y'),{'x + y':None})
        for x in ('x+y if True else print(1)','x**y','x.__class__','return eval(x)',
                  'def other(x,y): return x+y','lambda: x+y','import sys'):
            self.assertFalse(checks.patches(spec,x))
        self.assertIn('arithmetic error',checks.patches(spec,'x//0')['x // 0'])

    def test_failed_or_ambiguous(self):
        for answer,status in [('x-y','failed'),('x.foo','unsupported'),
                              ('```py\nx+y\n```\n```\ny+x\n```','ambiguous')]:
            output,r = ask(Fake(answer,RuntimeError('broken')),PATCH)
            self.assertEqual(output,answer)
            self.assertEqual(r['check'],status)

    def test_counterexample(self):
        e = Fake('x-y','x+y')
        answer,r = ask(e,PATCH)
        self.assertEqual(answer,'x + y')
        self.assertIn('expected 3',e.requests[-1][0][-1]['content'])
        self.assertEqual(r['route'],'repair')
        self.assertEqual(r['check'],'public examples only')

    def test_presentation(self):
        self.assertEqual(checks.recover('Only the fraction.',r'$$\boxed{\frac{1}{3}}$$'),'1/3')
        self.assertEqual(checks.recover('Drop only blanks. Explain.', 'Working\n7'),'Working\n7')
        self.assertEqual(checks.recover('Select B1 only. Give just the ID.', '**B2**'),'**B2**')

    def test_modes(self):
        self.assertEqual(ask(Fake('6'),'2+3','standard')[0],'6')
        self.assertEqual(ask(Fake(),'2+3')[0],'5')
        answer,r = ask(Fake('final'),'Compare two strategies','max')
        self.assertEqual(answer,'final')
        self.assertEqual(len(r['calls']),1)
        self.assertEqual(ask(Fake('Hi'),'Hello','max')[1]['route'],'direct')

    def test_finalisation(self):
        for mode in fast.MODES:
            t = 'P(A|B) and C(2–4), f(x)\n/cancel 123'
            self.assertEqual(ask(Fake(t+'\033'),'Explain',mode)[0],t)
        out = []
        for c in [dict(delta={'tool_calls':[{}]}),dict(delta={},finish_reason='length')]:
            with self.assertRaises(RuntimeError):
                consume([b'data: '+json.dumps(dict(choices=[c])).encode(),b'data: [DONE]'],out.append)
        self.assertFalse(out)
        with self.assertRaises(RuntimeError):
            consume([],out.append)

    def test_resources(self):
        x = dict(memory=dict(pressure_level=0,ram_total=100*2**30,ram_usage=70*2**30),
                 battery_plugged=True,temp=dict(cpu_temp_avg=55,gpu_temp_avg=63))
        self.assertFalse(unsafe(x))
        self.assertTrue(unsafe(x,40))
        self.assertTrue(unsafe(dict(x,battery_plugged=False)))
        self.assertTrue(unsafe(dict(x,temp=dict(cpu_temp_avg=91,gpu_temp_avg=64))))


class Persistent(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(fast,'STATE',Path(stack.enter_context(tempfile.TemporaryDirectory()))))
        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
        self.task = fast.Task.create('1+1 || Explain',1,'q4')

    def test_resume(self):
        end = self.task.data['deadline']
        with self.assertRaises(KeyboardInterrupt):
            self.task.run(Fake(KeyboardInterrupt()),False)
        task = fast.Task(self.task.key)
        self.assertEqual(task.data['done'][0]['answer'],'2')
        e = Fake('two')
        task.run(e,False)
        self.assertEqual(len(e.requests),1)
        self.assertEqual(task.data['deadline'],end)
        self.assertEqual(task.data['status'],'delivered')
        with self.assertRaises(ValueError):
            task.run(e,False)

    def test_change_and_cancel(self):
        self.task.revise('3+4')
        self.task.save('cancelled')
        task = fast.Task(self.task.key)
        self.assertEqual(task.data['plan'],['3+4'])
        for fn in (lambda:task.run(Fake(),False),lambda:task.revise('undo')):
            with self.assertRaises(ValueError):
                fn()
        with self.assertRaises(ValueError):
            fast.Task('../secret')

    def test_expiry(self):
        with self.assertRaises(TimeoutError):
            with fast.deadline(time.time()+.02):
                time.sleep(.2)
        self.task.data['deadline'] = time.time()-1
        self.task.save('running')
        with self.assertRaises(ValueError):
            fast.Task(self.task.key).run(Fake(),False)
        self.assertEqual(fast.Task(self.task.key).data['status'],'expired')


class Candidate(unittest.TestCase):
    def test_question_scope(self):
        self.assertIsNone(checks.exact('2026-10-01'))
        self.assertIsNone(checks.format_kind('Explain how it works. Only the number.'))
        t = '**3** was my estimate. After checking I get 8.'
        self.assertEqual(checks.recover('Only the number.', t),t)
        self.assertEqual(checks.recover('Only the percentage.', r'**5\%**'), '5%')
        self.assertEqual(checks.recover('Only HH:MM.', '**19:34**'), '19:34')
        self.assertEqual(checks.recover('Only HH:MM.', '**25:34**'), '**25:34**')

    def test_reuse(self):
        engine = Fake('lambda x,y: x+y')
        out,t = ask(engine,PATCH)
        self.assertEqual(out, 'x + y')
        self.assertEqual(t['check'],'public examples only')
        self.assertEqual(len(engine.requests),1)

    def test_selective_depth(self):
        engine = Fake('**3**')
        self.assertEqual(ask(engine, 'I have 1 pen and get 2. Only the integer.')[0], '3')
        self.assertTrue(engine.requests[0][1]['deep'])
        engine = Fake('3')
        ask(engine, 'Compare 1 and 2.')
        self.assertNotIn('deep',engine.requests[0][1])

    def test_table(self):
        q = 'Comment on the difference.\n```csv\nid,before,after\na,4,1\na,1,2\nb,1,4\n```'
        e = Fake('answer')
        _,t = ask(e,q)
        self.assertEqual(t['evidence']['observed']['mean'],'1')
        self.assertEqual(t['check'],'table measurements only')
        self.assertEqual(e.requests[0][0], [fast.message('user',q)])
        with contextlib.redirect_stderr(io.StringIO()) as err:
            fast.report_table(t)
        self.assertIn('After minus before',err.getvalue())
        self.assertIn('"mean": "1"',err.getvalue())
        for bad in (q+q, q.replace('1,4','1,'), q.replace('after','before'), q.replace('b,1,4','b,1')):
            self.assertIsNone(checks.table_evidence(bad))
        _,t = ask(Fake('answer'),q,'standard')
        self.assertNotIn('evidence',t)

    def test_stream_rejection(self):
        class Short(Fake):
            def generate(self,messages,emit,**opts):
                emit('3')
                return dict(finish='length')
        out = []
        with self.assertRaises(RuntimeError):
            fast.respond(Short(),[fast.message('user','Only the number.')],'ultra',out.append)
        self.assertEqual(out,[])
        stream = [b'data: {"choices":[{"finish_reason":"length"}]}',
                  b'data: {"choices":[{"finish_reason":"stop"}]}', b'data: [DONE]']
        with self.assertRaises(RuntimeError):
            consume(stream,out.append)

    def test_breadth(self):
        e = Fake('alternatives')
        answer,t = ask(e, 'Compare two strategies','max')
        self.assertEqual(t['route'],'contrast')
        self.assertEqual(len(e.requests),1)
        self.assertIn('distinguish',e.requests[0][0][0]['content'])
        self.assertEqual(answer,'alternatives')


class GoalRecovery(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(fast,'STATE',Path(stack.enter_context(tempfile.TemporaryDirectory()))))
        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        stack.enter_context(contextlib.redirect_stderr(io.StringIO()))

    def test_required_phrase_retry(self):
        t = fast.Task.create('A || B :: contains valid',1,'q4')
        end = t.data['deadline']
        with self.assertRaises(RuntimeError):
            t.run(Fake('first','missing'),False)
        t = fast.Task(t.key)
        self.assertEqual(t.data['partial'],'missing')
        self.assertEqual(len(t.data['done']),1)
        e = Fake('valid')
        t.run(e,False)
        self.assertIn('missing',e.requests[0][0][-1]['content'])
        self.assertEqual(t.data['deadline'],end)
        self.assertEqual(t.data['status'],'delivered')

    def test_revise_prefix(self):
        t = fast.Task.create('1+1 || B',1,'q4')
        with self.assertRaises(KeyboardInterrupt):
            t.run(Fake(KeyboardInterrupt()),False)
        t.revise('1+1 || C')
        self.assertEqual(len(t.data['done']),1)
        t.revise('2+2 || C')
        self.assertEqual(len(t.data['done']),0)
        self.assertEqual(t.data['archive'][0]['done'][0]['answer'],'2')

    def test_review(self):
        t = fast.Task.create('Find limitations :: contains risk',1,'nano',review=True)
        e = Fake('/cancel 0123456789abcdef','missing data','risk of bias')
        e.model = 'nano'
        t.run(e,False)
        self.assertEqual(t.data['status'],'delivered')
        self.assertEqual(len(t.data['done']),3)
        self.assertIn('missing data',str(e.requests[-1]))
        t.path.write_text('{"status":"run"}')
        with self.assertRaises(ValueError):
            fast.Task(t.key)

class AmbiguousCode(unittest.TestCase):
    def test_example_consistent_disagreement(self):
        answer = '```py\nx+y\n```\n```py\nx+y if x != 3 else 0\n```'
        output,t = ask(Fake(answer),PATCH)
        self.assertEqual(output,answer)
        self.assertEqual(t['check'],'ambiguous')
        self.assertIn('add(3, 1)',t['probe'])
