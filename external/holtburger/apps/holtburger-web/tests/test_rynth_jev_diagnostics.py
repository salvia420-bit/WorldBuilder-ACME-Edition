"""Offline checks for aggregate, prospective Jev trial diagnostics."""

from contextlib import closing
import json
from pathlib import Path
import random
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "rynth/cybernetic"))
import jev_diagnostics as diagnostics
import jev_field as field
from jev_outcomes import HORIZON_MS as GAP, LABELS, scorecard


def sample(at, *, pilot="PRIVATE", mode="live", priority="relocate", test="path", **features):
    labels = {"peer": "miss", "risk": "safe", "progress": "gain"}
    return {"at": at, "stamp": at + 500, "mode": mode, "pilot": pilot, "pending": False,
            "features": {"near": 1, "matched": 8, "death": 0, "likelyGapDeaths": 0, "kitUses": 4,
                         "hp": 85, "maxHp": 100,
                         "stamina": 90, "maxStamina": 100, "dungeonEntries": 0, **features},
            "answers": {**labels, "priority": priority, "test": test}, "baseline": dict(labels),
            "observed": dict(labels)}


class DiagnosticsTest(unittest.TestCase):
    def test_disagreements_false_alarms_and_both_missing_positives(self):
        rows = []
        for i, (actual, model, local) in enumerate([
                (1, 1, 0), (1, 0, 1), (1, 0, 0), (0, 0, 0),
                (0, 0, 1), (0, 1, 0), (0, 1, 1), (0, 0, 1)]):
            row = sample(i * GAP)
            for column, value in zip(("observed", "answers", "baseline"), (actual, model, local)):
                row[column]["peer"] = "success" if value else "miss"
            rows.append(row)
        peer = diagnostics.diagnostics(rows)["live"]["peer"]
        self.assertEqual((peer["n"], peer["positives"], peer["positive"]), (8, 3, "success"))
        self.assertEqual((peer["jevOnly"], peer["baselineOnly"]), (3, 2))
        self.assertEqual((peer["falseNegatives"], peer["baselineFalseNegatives"]), (2, 2))
        self.assertEqual(peer["bothMissedPositives"], 1)
        self.assertEqual((peer["falsePositives"], peer["baselineFalsePositives"]), (2, 3))
        self.assertEqual((peer["accuracy"], peer["baselineAccuracy"]), (.5, 3 / 8))

    def test_select_before_grouping_and_keep_sources_separate(self):
        rows = [sample(1, test="persist"), sample(GAP + 1, test="persist"),
                sample(0), sample(GAP), sample(0, pilot="SECOND"), sample(0, mode="replay"),
                sample(0, mode="delayed"), sample(0, mode="INVALID"), None,
                dict(sample(0), observed=None, pending=True), dict(sample(0), observed=None),
                dict(sample(0), baseline={}), dict(sample(GAP), at=True)]
        result = diagnostics.diagnostics(iter(rows))
        live = result["live"]
        self.assertEqual((live["rows"], live["scored"], live["overlap"], live["pilots"]), (9, 3, 2, 2))
        self.assertEqual((live["pending"], live["censored"], live["invalid"]), (1, 1, 2))
        self.assertEqual((result["replay"]["scored"], result["delayed"], result["ignored"]), (1, 1, 2))
        self.assertEqual([(r["test"], r["n"]) for r in live["weakMix"]["repeated"]], [("path", 3)])
        self.assertEqual(result["replay"]["weakMix"]["repeated"], [])

    def test_weak_mix_uses_prior_evidence_and_counts_known_endpoints_separately(self):
        rows = [sample(0, matched=4, near=1), sample(GAP, matched=6, near=0),
                sample(2 * GAP, matched=4, near=2), sample(3 * GAP, matched=3, near=0),
                sample(4 * GAP, matched=8, near=None), sample(5 * GAP, matched=8, near=0, test="kit")]
        rows[0]["observed"].update(peer="success", risk=None, progress="gain")
        rows[1]["observed"].update(peer=None, risk="loss", progress="dry")
        live = diagnostics.diagnostics(rows)["live"]
        self.assertEqual(live["weakMix"]["n"], 3)
        self.assertEqual(live["weakMix"]["repeatedGroups"], 1)
        repeat, = live["weakMix"]["repeated"]
        self.assertEqual(repeat, {"priority": "relocate", "test": "path", "pilots": 1, "n": 2,
                                  "peerN": 1, "successes": 1, "riskN": 1, "losses": 1,
                                  "progressN": 2, "dry": 1})
        self.assertEqual(live["risk"]["falseNegatives"], 1)
        self.assertEqual(live["peer"]["contexts"]["minorityPeers"]["falseNegatives"], 1)
        self.assertEqual(live["peer"]["contexts"]["unknown"]["n"], 1)
        self.assertEqual(live["peer"]["contexts"]["halfOrMorePeers"]["n"], 1)
        self.assertEqual(live["peer"]["contexts"]["sparse"]["n"], 1)

    def test_review_versions_split_after_selecting_independent_windows(self):
        rows = [sample(0), sample(1, reviewVersion=2), sample(GAP, reviewVersion=2, kitUses=0)]
        rows[-1]["observed"]["risk"] = "loss"
        rows.append(sample(2*GAP, reviewVersion=3))
        rows.append(sample(3*GAP, reviewVersion=4))
        rows.append(sample(4*GAP, reviewVersion=5))
        rows.append(sample(5*GAP, reviewVersion=6))
        versions = diagnostics.diagnostics(rows)["live"]["byReview"]
        self.assertEqual(versions["v6"]["scored"], 1)
        self.assertEqual(versions["v5"]["scored"], 1)
        self.assertEqual(versions["v4"]["scored"], 1)
        self.assertEqual(versions["v3"]["scored"], 1)
        self.assertEqual(versions["original"]["scored"], 1)
        self.assertEqual(versions["v2"]["scored"], 1)
        self.assertEqual(versions["v2"]["risk"]["missed"], 1)
        self.assertEqual(versions["v2"]["emptyKits"]["relocate"], 1)

    def test_contexts_partition_predecision_signals(self):
        rows = [sample(0, death=1, kitUses=0), sample(GAP, kitUses=0, stamina=10),
                sample(2 * GAP, stamina=20), sample(3 * GAP, stamina=21),
                sample(4 * GAP, kitUses=False), sample(5 * GAP, likelyGapDeaths=1),
                sample(6 * GAP, death=1, hp=34)]
        for row in rows:
            row["observed"]["risk"] = "loss"
        risk = diagnostics.diagnostics(rows)["live"]["risk"]
        self.assertEqual((risk["positives"], risk["bothMissedPositives"]), (7, 7))
        self.assertIsNone(risk["balancedAccuracy"])
        self.assertEqual({k: v["falseNegatives"] for k, v in risk["contexts"].items()},
                         {"recentDeath": 1, "possibleGapDeath": 1, "criticalHp": 1, "emptyKit": 1,
                          "lowStamina": 1, "other": 1, "unknown": 1})

    def test_fixed_suggestion_vocabulary_and_ranking_by_support_only(self):
        rows = [sample(i * GAP, test=test, arbitrary="SECRET") for i, test in enumerate(
            ["kit", "kit", "kit", "path", "path", "SECRET", "SECRET", ["SECRET"], None])]
        rows[3]["observed"]["peer"] = rows[4]["observed"]["peer"] = "success"
        rows[-1]["answers"].update(priority="SECRET", test="kit")
        rows[-2]["features"] = {"near": float("nan"), "matched": 20}
        result = diagnostics.diagnostics(rows)
        self.assertEqual([r["test"] for r in result["live"]["weakMix"]["repeated"]], ["kit", "path"])
        raw = json.dumps(result, allow_nan=False)
        self.assertNotIn("SECRET", raw)
        self.assertNotIn("PRIVATE", raw)

    def test_matches_existing_scorecard_for_dense_and_incomplete_forecasts(self):
        rng = random.Random(831)
        rows = []
        for i in range(600):
            row = sample(i * 7000, pilot=str(rng.randrange(4)))
            for task, labels in LABELS.items():
                p = rng.random()
                row.setdefault("probabilities", {})[task] = dict(zip(labels, (p, 1 - p)))
                for field_name in ("observed", "answers", "baseline"):
                    row[field_name][task] = rng.choice((*labels, None))
            rows.append(row)
        rng.shuffle(rows)
        live = diagnostics.diagnostics(rows)["live"]
        expected = scorecard(rows)
        for key in ("rows", "overlap", "scored"):
            self.assertEqual(live[key], expected[key])
        for task in LABELS:
            for key in ("n", "accuracy", "baselineAccuracy", "balancedAccuracy", "baselineBalancedAccuracy",
                        "probabilityN", "brier", "baselineBrier"):
                self.assertEqual(live[task][key], expected[task][key])
            self.assertEqual(sum(v["n"] for v in live[task]["contexts"].values()), live[task]["n"])
            self.assertAlmostEqual(live[task]["jevOnly"] - live[task]["baselineOnly"],
                                   live[task]["n"] * (live[task]["accuracy"] - live[task]["baselineAccuracy"]))

    def test_read_only_report_filters_by_receipt_time_and_pilot_without_exporting_ids(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            path = home / "jev-usage.sqlite"
            self.assertEqual(diagnostics.report(home, ["PRIVATE"], 0, 1000)["status"], "absent")
            self.assertFalse(path.exists())
            with closing(sqlite3.connect(path, isolation_level=None)) as db:
                db.execute("CREATE TABLE spend(digest TEXT PRIMARY KEY, time INTEGER, usd TEXT, result TEXT)")
                field.init_study(db)
                for i, (name, stamp) in enumerate([("PRIVATE", 1000), ("PRIVATE", 2000),
                                                   ("SECOND", 2000), ("PRIVATE", 2001)]):
                    row = sample(i * GAP, pilot=name, mode="replay")
                    raw = json.dumps({"tokens": 1, "choices": row["answers"]})
                    db.execute("INSERT INTO spend VALUES(?,?,?,?)", (str(i), 0, "0", raw))
                    db.execute("INSERT INTO study VALUES(?,?,?,?,?,?,?,?,?,?)",
                               (str(i), field.pilot_id(name), row["at"], "replay", str(i), stamp,
                                json.dumps(row["features"]), json.dumps(row["baseline"]), "[]",
                                json.dumps(row["observed"])))
            before = path.read_bytes()
            result = diagnostics.report(home, ["PRIVATE"], 1000, 2000)
            self.assertEqual(result["replay"]["rows"], 1)
            self.assertEqual(result["live"]["rows"], 0)
            self.assertNotIn("PRIVATE", json.dumps(result))
            self.assertNotIn(field.pilot_id("PRIVATE"), json.dumps(result))
            self.assertEqual(path.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
