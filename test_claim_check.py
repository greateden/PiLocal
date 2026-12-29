import json
import unittest
from claim_check import check


class CheckTests(unittest.TestCase):
    def test_paired_reconstruction(self):
        text = "id,a,b,stage\n1,0,2,test\n1,0,2,test\n2,3,2,test\n3,0,99,practice\n"
        query = dict(kind="paired", x="a", y="b", where="stage=test", unit="id",
                     metric="mean", expected="1/2")
        receipt = check(query, text)
        self.assertEqual(receipt["status"], "verified")
        self.assertEqual(receipt["observed"]["negative"], "1")
        self.assertEqual(receipt["observed"]["units"], "2")
        self.assertEqual(check(dict(query, expected="1"), text)["status"], "contradicted")
        self.assertEqual(check(dict(query, x="b"), text)["status"], "unresolved")
        self.assertEqual(check(query, text + "4,,7,test\n")["status"], "unresolved")
        self.assertNotEqual(receipt["input_sha256"], check(query, text+"\n")["input_sha256"])

    def test_signs(self):
        text = "id,x,y\n" + "".join(f"{i},0,{int(i>1)}\n" for i in range(8))
        q = dict(kind="paired", unit="id", x="x", y="y", metric="sign_p", expected="1/32")
        self.assertEqual(check(q, text)["status"], "verified")
        self.assertEqual(check(q, text + "8,1,0")["observed"]["sign_p"], "1/8")

    def test_majority_and_overlap(self):
        rows = [dict(y=t, pred="a", id=i//2, split=i%2) for i, t in enumerate("aaab")]
        text = json.dumps({"data":rows})
        q = dict(kind="accuracy", pointer="/data", unit="id", x="y", y="pred",
                 metric="balanced", expected="75%")
        r = check(q, text)
        self.assertEqual(r["status"], "contradicted")
        self.assertEqual(r["observed"]["majority"], "3/4")
        self.assertEqual(check(dict(kind="overlap", x="split", unit="id", pointer="/data",
                                    metric="overlap", expected="2"), text)["status"], "verified")

    def test_source(self):
        r = check(dict(kind="source", expected="in favour", rival="opposed"),
                  "Some were reportedly in favour.\nThe author opposed this.")
        self.assertEqual(r["status"], "partial")
        self.assertIn("reportedly", r["passage"]["context"])
        self.assertEqual(r["rival"]["line"], 2)
        self.assertEqual(check(dict(kind="source", expected="Y"), "X")["status"], "unresolved")

    def test_circular_and_ambiguous(self):
        q = dict(kind="value", pointer="/flag", expected="1")
        self.assertEqual(check(q, '{"flag":1}')["status"], "partial")
        self.assertEqual(check(q, '{"flag":11}')["status"], "contradicted")
        self.assertEqual(check(q, '{"flag":0,"flag":1}')["status"], "unresolved")
        q = dict(kind="units", metric="units", unit="id", expected="1")
        for t in ["id,id\na,a", "id\n", "id\na,b", "id\n  ", '[{"id":null}]']:
            self.assertEqual(check(q, t)["status"], "unresolved")

    def test_probability(self):
        q = dict(kind="intersection", expected="0.7", metric="upper")
        self.assertEqual(check(q, '[0.7,"87%","4/5"]')["status"], "verified")
        self.assertEqual(check(q, '[0.7,0.87,0.8]')["observed"]["lower"], "37/100")
        self.assertEqual(check(q, '[0.7,87,80]')["status"], "unresolved")

    def test_both_envelopes_and_attainment(self):
        d = dict(states=[[0],[1],[2]], target=[0,1,4], prices=[2], offsets=[0,1])
        q = dict(kind="envelope", metric="width", expected="1")
        self.assertEqual(check(q, json.dumps(d))["status"], "partial")
        d.update(a=["1/2",0,"1/2"], b=[0,1,0])
        self.assertEqual(check(q, json.dumps(d))["status"], "verified")
        for change in [dict(prices=["3/2"]), dict(prices=["5/2"]), dict(b=[1,0,0]),
                       dict(a=[1,-1,1]), dict(a=[0,1,0])]:
            self.assertEqual(check(q, json.dumps({**d, **change}))["status"], "contradicted")
        self.assertEqual(check(q, json.dumps(dict(d, target=[1])))["status"], "unresolved")
