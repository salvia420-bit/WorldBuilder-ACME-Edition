"""Offline execution receipts. No live accounts, model or write access."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1] / "rynth/cybernetic"))
import field_review
from review import ExecutionReview, summarize


def point(at, walk, wait, count, **fields):
    return dict(at=at, execution=dict(v=1, time=dict(moving=walk,ready=wait),
                counts=dict(handoffs=count,privateName=9),
                hist=dict(handoff=[count]+[0]*10)), **fields)


class ExecutionTests(unittest.TestCase):
    def test_existing_rows_and_coarse_decision_clock(self):
        e = ExecutionReview()
        e.add("decision", dict(at=15,key="A",kind="scout"))
        e.add("outcome", dict(at=1000,key="A",outcome="success"))
        e.add("decision", dict(at=1518,key="B",kind="scout"))
        e.add("outcome", dict(at=2500,key="B",outcome="success"))
        e.add("session", {})
        e.add("decision", dict(at=3100,key="C",kind="scout"))
        e.add("aura-result",dict(reason="interrupted",duration=35200))
        report=e.summary()
        self.assertEqual(report["scoutDecisionMs"],dict(n=1,median=518,in400to700=1,sum400to700=518))
        self.assertEqual(report["auras"]["longMs"],35200)
        self.assertEqual(report["observedMs"],0)
        self.assertNotIn("readyMsPerMinute",report)

    def test_sample_deltas_censor_holds_gaps_and_resets(self):
        e=ExecutionReview(point(0,500,300,3))
        for row in [point(5000,4500,1300,5),point(5500,5000,1300,6,held=True),
                    point(60500,60000,1300,10),point(80500,80000,1300,14),
                    point(81000,80500,1300,15,hold="portal"),point(82000,81500,1300,16)]:
            e.add("sample",row)
        e.add("session",{})
        e.add("sample",point(90000,100,0,0))
        e.add("sample",point(91000,1100,0,1))
        report=e.summary()
        self.assertEqual(report["observedMs"],6000)
        self.assertEqual(report["readyMsPerMinute"],10000)
        self.assertEqual(report["latencyUpperMs"]["handoff"],dict(n=3,p50=50,p95=50))
        self.assertEqual(report["counts"],dict(handoffs=3))
        self.assertNotIn("private",json.dumps(report))

    def test_field_and_interval_use_the_same_counters(self):
        prior={key:("",{}) for key in ("sample","activity session","xp","run","controller-build")}
        prior["sample"]=("sample",point(0,200,0,1))
        rows=[(3000,"sample",point(3000,3000,200,2)),(4000,"aura-result",dict(reason="family-park",duration=1000))]
        normal=summarize(prior,rows,4000)["execution"]
        replay=field_review.replay([(1,0,"sample",prior["sample"][1])]+
                                  [(i,*r) for i,r in enumerate(rows,2)],0,{})
        self.assertEqual(replay["execution"],normal)
        compact=field_review.compact(dict(replay,observer={"status":"absent"}))
        self.assertEqual(compact["execution"]["waitMs"],dict(ready=200))
        self.assertEqual(compact["execution"]["auras"]["family-park"],1)

    def test_corrupt_or_foreign_labels_do_not_escape(self):
        e=ExecutionReview(point(0,0,0,0))
        e.add("sample",dict(at=200,execution=dict(v=1,time={"secret":300},counts=[],hist={})))
        e.add("aura-result",dict(reason="secret",duration="bad"))
        self.assertNotIn("secret",json.dumps(e.summary()))


if __name__=="__main__":
    unittest.main()
