"""Offline tests for prospective outcomes and paired, non-overlapping forecasts."""

import json
from pathlib import Path
import sqlite3
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "rynth/cybernetic"))
from jev_outcomes import HORIZON_MS, baseline, outcome, scorecard


class OutcomeTest(unittest.TestCase):
    start = 1_800_000_000_000

    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE events(seq INTEGER PRIMARY KEY, time INTEGER, type TEXT, data TEXT)")

    def add(self, offset, kind, **fields):
        self.db.execute("INSERT INTO events(time,type,data) VALUES(?,?,?)",
                        (self.start + offset, kind, json.dumps(fields)))

    def samples(self, first=0, last=HORIZON_MS, step=5_000, **fields):
        for t in range(first, last + 1, step):
            self.add(t, "sample", **{"at": t + 20_000, "hp": 80, "maxHp": 100, "level": 10, **fields})

    def test_direct_receipts_use_level_at_kill_and_closed_right_boundary(self):
        self.samples()
        for t, level, creature in [(0, 10, 10), (1, 10, 8), (3000, 20, 24),
                                   (4000, 20, 12), (HORIZON_MS, 20, 25), (HORIZON_MS + 1, 10, 10)]:
            self.add(t, "combat-yield", gain=55, level=level, creatureLevel=creature,
                     name="SECRET", pose={"x": 10008}, wcid=9123456)
        for gain in [0, -50]:
            self.add(2000, "combat-yield", gain=gain, level=10, creatureLevel=10)
        self.add(5000, "xp", gain=10000)
        self.add(6000, "activity", kills=250)
        self.add(0, "death")
        self.add(HORIZON_MS, "death")
        self.add(HORIZON_MS + 1, "death")
        self.db.execute("PRAGMA query_only=ON")
        self.assertEqual(outcome(self.db, self.start), {
            "peer": "success", "risk": "loss", "progress": "gain", "near": 2, "matched": 4,
            "kills": 4, "death": 1, "lowHp": .8, "entries": 0, "xp": 220})
        self.assertEqual(self.db.execute("PRAGMA query_only").fetchone(), (1,))

    def test_bracketing_samples_prove_coverage_without_leaking_health_or_awards(self):
        self.samples(-2000, -2000, hp=1)
        self.samples(3000, 178000, hp=35)
        self.samples(183000, 183000, hp=0)
        self.add(180001, "combat-yield", gain=300, level=10, creatureLevel=10)
        self.add(180002, "death")
        self.add(4000, "xp", gain=3000)
        observed = outcome(self.db, self.start)
        self.assertEqual((observed["peer"], observed["progress"]), ("miss", "dry"))
        self.assertEqual((observed["risk"], observed["lowHp"]), ("safe", .35))

    def test_confirmed_dungeon_entry_survives_brief_portal_hold(self):
        self.samples(last=15000)
        self.add(18000, "clock-hold", reason="portal")
        self.add(19000, "dungeon-phase", phase="inside", reason="resume")
        self.add(20000, "sample", at=35000, hp=80, maxHp=100, hold="portal")
        self.add(24000, "dungeon-phase", phase="inside", reason="arrival")
        self.add(28000, "dungeon-phase", phase="return", reason="arrival")
        self.add(34000, "dungeon-result", entered=True)
        for t in range(25000, HORIZON_MS + 1, 5000):
            self.add(t, "sample", at=t + 15000, hp=80, maxHp=100)
        observed = outcome(self.db, self.start)
        self.assertEqual((observed["progress"], observed["entries"], observed["xp"]), ("gain", 1, 0))

    def test_missing_level_blocks_a_negative_but_cannot_hide_a_known_win(self):
        self.samples()
        self.add(1000, "combat-yield", gain=50, level=10, wcid=5)
        self.assertIsNone(outcome(self.db, self.start)["peer"])
        self.add(5000, "combat-yield", gain=10, level=10, creatureLevel=4, wcid=6)
        self.assertIsNone(outcome(self.db, self.start)["peer"])
        observed = outcome(self.db, self.start, levels={5: 13, 6: 10})
        self.assertEqual((observed["peer"], observed["matched"], observed["progress"]), ("miss", 2, "gain"))
        self.assertEqual(outcome(self.db, self.start, levels={5: 12})["peer"], "success")
        self.add(7000, "combat-yield", gain=70, level=10, creatureLevel=10)
        self.assertEqual(outcome(self.db, self.start)["peer"], "success")

    def test_invalid_levels_cannot_be_replaced_with_another_sample_or_identifier(self):
        self.samples()
        self.add(4000, "combat-yield", gain=10, creatureLevel=10)
        self.add(7000, "combat-yield", gain=60, level=10, wcid=True)
        self.add(8000, "combat-yield", gain=20, level=10, creatureLevel=False, wcid=1)
        observed = outcome(self.db, self.start, levels={1: 10})
        self.assertEqual((observed["matched"], observed["kills"], observed["peer"]), (0, 3, None))

    def test_uncertain_gain_cannot_be_counted_as_a_win_or_a_dry_window(self):
        self.samples()
        self.add(1000, "combat-yield", level=10, creatureLevel=10, gain=True)
        observed = outcome(self.db, self.start)
        self.assertEqual((observed["kills"], observed["xp"], observed["risk"]), (0, 0, "safe"))
        self.assertIsNone(observed["progress"])
        self.assertIsNone(observed["peer"])
        self.add(2000, "dungeon-phase", phase="inside", reason="arrival")
        self.assertEqual(outcome(self.db, self.start)["progress"], "gain")

    def test_incomplete_health_and_observed_losses(self):
        self.samples(last=5000, maxHp=None)
        self.samples(10_000, 10_000, hp=34)
        self.assertIsNone(outcome(self.db, self.start, horizon_ms=5000)["risk"])
        observed = outcome(self.db, self.start, horizon_ms=10_000)
        self.assertEqual((observed["risk"], observed["lowHp"]), ("loss", .34))
        self.add(3000, "death")
        self.assertEqual(outcome(self.db, self.start, horizon_ms=5000)["risk"], "loss")

    def test_missing_health_cannot_be_imputed_from_other_healthy_samples(self):
        self.samples(last=10_000, hp=None)
        self.samples(first=15_000)
        observed = outcome(self.db, self.start)
        self.assertIsNone(observed["risk"])
        self.assertEqual(observed["lowHp"], .8)

    def test_incomplete_horizon_missing_start_and_sample_gap(self):
        self.samples(5000, 180000)
        self.assertIsNone(outcome(self.db, self.start))
        self.db.execute("DELETE FROM events")
        self.samples(0, 175000)
        self.assertIsNone(outcome(self.db, self.start))
        self.samples(180000, 180000)
        self.assertIsNotNone(outcome(self.db, self.start))
        self.db.execute("DELETE FROM events WHERE time BETWEEN ? AND ?", (self.start + 5000, self.start + 10000))
        self.assertIsNone(outcome(self.db, self.start))

    def test_pause_restarts_and_inactive_clock_censor_whole_observation(self):
        for kind in ("run", "controller-build", "session", "disconnect", "end", "refresh", "clock-hold"):
            with self.subTest(kind=kind):
                self.db.execute("DELETE FROM events")
                self.samples()
                self.add(90000, kind, reason="operator", config={"name": "SECRET"})
                self.assertIsNone(outcome(self.db, self.start))
        for fields in ({"at": 100}, {"held": True}, {"hold": "operator"}, {"active": False}):
            with self.subTest(fields=fields):
                self.db.execute("DELETE FROM events")
                self.samples(**fields)
                self.assertIsNone(outcome(self.db, self.start))

    def test_unreported_restart_or_stalled_played_clock_cannot_pass_wall_coverage(self):
        for clock in (0, 49000, 100000):
            with self.subTest(clock=clock):
                self.db.execute("DELETE FROM events")
                self.samples(last=30000)
                self.samples(first=35000, last=55000, at=clock)
                self.samples(first=60000)
                self.assertIsNone(outcome(self.db, self.start))
        self.db.execute("DELETE FROM events")
        for t in range(0, HORIZON_MS + 1, 5000):
            lost = min(15000, max(0, t - 30000))
            self.add(t, "sample", at=t - lost, hp=80, maxHp=100)
        self.assertIsNone(outcome(self.db, self.start))


class ForecastTest(unittest.TestCase):
    def test_baseline_uses_predecision_summary_only(self):
        state = dict(near=0, matched=0, death=0, likelyGapDeaths=0, hp=35, maxHp=100, xpPerPlayedMinute=0,
                     dungeonEntries=0, answers={"risk": "loss"}, observed={"peer": "success"}, name="SECRET")
        self.assertEqual(baseline(state), {"peer": "miss", "risk": "safe", "progress": "dry"})
        self.assertEqual(baseline(dict(state, near=1, matched=1, hp=34)),
                         {"peer": "success", "risk": "loss", "progress": "gain"})
        for key in ("death", "likelyGapDeaths"):
            self.assertEqual(baseline({**state, key: 1})["risk"], "loss")
        for key in ("dungeonEntries", "xpPerPlayedMinute"):
            self.assertEqual(baseline({**state, key: 1})["progress"], "gain")

    @staticmethod
    def row(at, risk, reference, pilot="SECRET"):
        return {"at": at, "pilot": pilot, "answers": {"risk": "safe", "peer": "miss"},
                "baseline": {"risk": reference, "peer": "success"},
                "observed": {"risk": risk, "peer": None}}

    def test_paired_accuracy_balances_rare_losses_and_skips_overlap_per_pilot(self):
        rows = [self.row(1, "safe", "safe"), self.row(0, "loss", "loss"),
                self.row(HORIZON_MS, "safe", "loss"), self.row(2 * HORIZON_MS, "safe", "loss"),
                self.row(0, "safe", "safe", pilot="SECOND")]
        result = scorecard(rows)
        self.assertNotIn("SECRET", json.dumps(result))
        self.assertEqual((result["rows"], result["scored"], result["overlap"]), (5, 4, 1))
        self.assertEqual(result["peer"]["n"], 0)
        risk = result["risk"]
        self.assertEqual(risk["classes"], {"loss": 1, "safe": 3})
        self.assertEqual(risk["correct"], {"loss": 0, "safe": 3})
        self.assertEqual(risk["baselineCorrect"], {"loss": 1, "safe": 1})
        self.assertEqual((risk["accuracy"], risk["baselineAccuracy"]), (.75, .5))
        self.assertEqual(risk["balancedAccuracy"], .5)
        self.assertAlmostEqual(risk["baselineBalancedAccuracy"], 2 / 3)

    def test_missing_or_invalid_labels_never_add_hits_or_block_a_valid_forecast(self):
        valid = self.row(1, "loss", "safe")
        valid["observed"]["peer"] = "success"
        valid["answers"]["peer"] = "SECRET"
        rows = [None, {}, dict(valid, at=0, observed=None), dict(valid, at=0, baseline={}),
                dict(valid, at=0, answers={"peer": []}), dict(valid, at=True), valid]
        result = scorecard(rows)
        self.assertEqual((result["scored"], result["unavailable"]), (1, 6))
        self.assertEqual(result["risk"]["accuracy"], 0)
        self.assertIsNone(result["risk"]["balancedAccuracy"])
        self.assertIsNone(result["risk"]["baselineBalancedAccuracy"])
        self.assertIsNone(result["peer"]["accuracy"])
        self.assertIsNone(scorecard([])["progress"]["baselineAccuracy"])

    def test_custom_horizon_uses_the_same_half_open_intervals(self):
        rows = [self.row(at, "safe", "loss") for at in (0, 1, 4999, 5000, 9000, 10000)]
        result = scorecard(rows, horizon_ms=5000)
        self.assertEqual((result["scored"], result["overlap"]), (3, 3))
        with self.assertRaises(ValueError):
            scorecard(rows, horizon_ms=0)

    def test_probability_scores_use_only_the_same_paired_nonoverlapping_subset(self):
        rows = []
        for i, (risk, reference, chance) in enumerate([
                ("loss", "safe", .9), ("safe", "safe", .8), ("loss", "loss", .2),
                ("safe", "loss", 0), ("loss", "loss", 1)]):
            row = self.row(i * HORIZON_MS, risk, reference)
            row["probabilities"] = {"risk": {"loss": chance, "safe": 1 - chance}}
            rows.append(row)
        rows.append(self.row(5 * HORIZON_MS, "safe", "loss"))  # No distribution.
        rows.append(dict(rows[0], at=1))  # Overlap.
        risk = scorecard(rows)["risk"]
        self.assertEqual((risk["n"], risk["probabilityN"], risk["probabilityOf"]), (6, 5, "loss"))
        self.assertAlmostEqual(risk["brier"], (.01 + .64 + .64) / 5)
        self.assertAlmostEqual(risk["baselineBrier"], 2 / 5)
        bins = risk["calibration"]
        self.assertEqual([(b["lower"], b["n"]) for b in bins], [(0, 1), (.2, 1), (.8, 3)])
        self.assertAlmostEqual(bins[-1]["meanForecast"], .9)
        self.assertAlmostEqual(bins[-1]["observedRate"], 2 / 3)

    def test_bad_distributions_leave_hard_labels_intact_and_never_escape(self):
        distributions = [None, [], {"loss": True, "safe": 0}, {"loss": .6, "safe": .1},
                         {"loss": float("nan"), "safe": .5}, {"loss": 1.5, "safe": -.5},
                         {"loss": .6}, {"loss": .6, "safe": .4, "SECRET": 0}]
        rows = [dict(self.row(i * HORIZON_MS, "safe", "loss"), probabilities={"risk": dist})
                for i, dist in enumerate(distributions)]
        risk = scorecard(rows)["risk"]
        self.assertEqual((risk["accuracy"], risk["probabilityN"]), (1, 0))
        self.assertIsNone(risk["brier"])
        self.assertIsNone(risk["baselineBrier"])
        self.assertEqual(risk["calibration"], [])
        self.assertNotIn("SECRET", json.dumps(risk, allow_nan=False))

    def test_normalizes_rounded_distributions_and_scores_tasks_separately(self):
        row = self.row(0, "safe", "safe")
        row["observed"].update(peer="success", progress="dry")
        row["answers"].update(progress="dry")
        row["baseline"].update(progress="gain")
        row["probabilities"] = {"peer": {"success": .69, "miss": .30},
                                "progress": {"gain": .4, "dry": .6}}
        report = scorecard([row])
        self.assertAlmostEqual(report["peer"]["brier"], (1 - .69 / .99) ** 2)
        self.assertAlmostEqual(report["progress"]["brier"], .16)
        self.assertEqual(report["progress"]["probabilityOf"], "gain")
        self.assertIsNone(report["risk"]["brier"])


if __name__ == "__main__":
    unittest.main()
