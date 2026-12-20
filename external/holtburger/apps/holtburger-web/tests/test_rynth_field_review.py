"""Small, synthetic campaign replays. No network, browser, account or live data."""
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "rynth/cybernetic"))
import field_review as field


def sample(x, y=0, z=0, **overrides):
    cell = (int(x // 192) << 24) + (int(y // 192) << 16) + 1
    return dict(pose=dict(objCellId=cell, x=x % 192, y=y % 192, z=z),
                hp=90, maxHp=100, stamina=70, maxStamina=100, level=10,
                pack=dict(kitUses=12, burdenPercent=60)) | overrides


def journey(x=260):
    return dict(key="secret destination", center=[x, 0], metres=x)


def replay(items, start=0, levels=None):
    # One row per sequence number even when two events arrive together.
    rows = ((i, t, kind, dict(payload, at=t)) for i, (t, kind, payload) in enumerate(items, 1))
    return field.replay(rows, start, levels or {})


def trial(points, goal=260, finish="stalled", **state):
    data = [(1, "journey", journey(goal))]
    for i, x in enumerate(points, 1):
        data.append((i*5000, "sample", sample(x, **state)))
    end = (len(points) + 1)*5000
    if finish == "measured":
        data.append((end-1, "journey-arrival", {"key": "secret destination"}))
    data.append((end, "journey-result", dict(key="secret destination", duration=end-1,
                 remaining=goal-points[-1], reason=finish, xp=0)))
    return data


class JourneyTests(unittest.TestCase):
    def test_cycles_despite_successful_legs(self):
        data = trial([0, 20, 0, 20, 0, 20, 0, 20, 0, 20, 0, 20, 0, 20])
        for i in range(1, 13):
            data += [(5000*i, "outcome", dict(key=str(i%2), outcome="success")),
                     (5000*i, "experiment-result", dict(name="journey", outcome="success", reward=-1))]
        report = replay(sorted(data, key=lambda r:r[0]))["trips"][0]
        self.assertEqual((report["steps"], report["negative"], report["repeats"]), (12, 12, 9))
        self.assertEqual(report["signal"], "repeat")
        self.assertGreater(report["leadSec"], 0)
        self.assertEqual(report["pathSamples"], 0)
        self.assertEqual(report["near"], 0)

    def test_drift_and_safety(self):
        points = [110, 130, 120, 110, 90, 80, 70, 60, 50, 40, 30, 20]
        drift = replay(trial(points))["trips"][0]
        self.assertEqual(drift["signal"], "drift")
        self.assertIsNone(drift["pathGainM"])
        for state in [dict(combat=dict(locked=True)), dict(hp=20)]:
            self.assertIsNone(replay(trial(points, **state))["trips"][0]["signal"])

    def test_successful_detour_on_a_previously_walked_directed_path(self):
        # Walking west is the only witnessed way around a long ridge to the east.
        points = ([(x, 0) for x in range(120, 0, -12)] +
                  [(12, 20), (12, 40)] + [(x, 40) for x in range(24, 229, 12)])
        data = [(i*5000, "sample", sample(*p)) for i, p in enumerate(points, 1)]
        t = data[-1][0] + 5000
        data += [(t, "journey", dict(journey(280), metres=160))]
        data += [(t+i*5000, "sample", sample(*p)) for i, p in enumerate(points, 1)]
        end = data[-1][0]
        data += [(end, "journey-arrival", dict(key="secret destination")),
                 (end+10, "combat-yield", dict(level=10, wcid=1, gain=80)),
                 (end+20, "combat-yield", dict(level=10, wcid=2, gain=80, creatureLevel=10)),
                 (end+30, "combat-yield", dict(level=10, wcid=1, gain=0)),
                 (end+1000, "journey-result", dict(key="secret destination", duration=end+1000-t,
                    travelMs=end-t, remaining=65, reason="measured", xp=160))]
        result = replay(data, t+1000, {1:12})["trips"][0]
        self.assertIsNone(result["signal"])
        self.assertGreater(result["pathGainM"], 200)
        self.assertEqual((result["near"], result["unmatched"], result["postArrivalSec"]), (1, 1, 1))
        self.assertTrue(result["arrived"])

    def test_no_join_across_gaps_teleports_floor_changes_or_reverse_edges(self):
        for start, end, seconds in [(0, 24, 20), (0, 180, 4), (24, 0, 4)]:
            g = field.Tracks()
            g.observe(0, 0, sample(start))
            g.observe(seconds*1000, seconds*1000, sample(end))
            self.assertNotIn(field.node(sample(0)), g.remaining([end+72 if end else 96, 0]))
        g = field.Tracks()
        g.observe(0, 0, sample(0))
        g.observe(4000, 4000, sample(24))
        self.assertIn(field.node(sample(0)), g.remaining([96, 0]))
        self.assertNotIn(field.node(sample(0, z=12)), g.remaining([96, 0]))

    def test_interrupted_mismatched_and_incomplete(self):
        data = trial([0, 20, 40])
        self.assertEqual(replay(data[:-1])["open"], 1)
        self.assertFalse(replay(data[:-1]+[(15300,"disconnect",{})]+data[-1:])["trips"])
        data[-1][2]["key"] = "unrelated"
        self.assertFalse(replay(data)["trips"])

    def test_transient_failure_requires_same_goal_receipt(self):
        data = trial([130, 155, 130, 160])
        data += [(5500, "outcome", dict(key="private A", outcome="blocked")),
                 (6500, "outcome", dict(key="private B", outcome="success")),
                 (7500, "outcome", dict(key="private A", outcome="success"))]
        result = replay(sorted(data, key=lambda r:r[0]))
        self.assertNotIn("private", json.dumps(result))
        self.assertEqual(result["trips"][0]["obstacles"], {"blocked":1, "successfulRetry":1})
        self.assertEqual(result["trips"][0]["distinctExits"], 2)

    def test_stop_movement_clock_during_rest_withdrawal_and_shopping(self):
        for kind, details in [("journey-rest", {}), ("retreat", {}), ("decision", {"kind":"shop"})]:
            data = trial([110, 130, 120, 110, 90, 80, 70, 60, 50, 40, 30, 20])
            data.insert(2, (6500,kind,details))
            self.assertIsNone(replay(data)["trips"][0]["signal"])


def scout():
    return dict(scope="scout", level=10, mode="shadow", here="field:0,0",
                baseline="field:0,0", actual="field:0,0", suggested="field:0,0",
                reason="insufficient-evidence",
                options=[dict(key="field:0,0", safe=True, resolved=2, attempts=2, productive=0),
                         dict(key="field:0,1", safe=True, attempts=0, estimatedMs=9600),
                         dict(key="field:1,1", safe=True, attempts=0, estimatedMs=4800)])


def returned(second=None, middle=None):
    return [(1, "sample", sample(132,132)), (100, "route-choice", scout()),
            (5000, "sample", middle or sample(156,132)), (10000, "sample", sample(132,132)),
            (10200, "route-choice", second or scout())]


class ExplorationTests(unittest.TestCase):
    def test_shadow_only_after_real_return_with_untested_exit(self):
        data = returned()
        before = json.dumps(data)
        self.assertFalse(replay(data[:2])["probes"])
        self.assertFalse(replay(returned(middle=sample(130,132)))["probes"])
        result = replay(data, start=5100)
        self.assertEqual(result["routes"]["scouts"], 1)
        self.assertEqual(result["probes"][0]["optionIndex"], 2)
        self.assertNotIn("field:", json.dumps(result))
        self.assertEqual(before, json.dumps(data))

    def test_existing_guard_and_evidence_win(self):
        for change in ({"guard":"reserve"}, {"guard":"stale"}, {"guard":"protected"},
                       {"mode":"scout"}, {"suggested":"field:1,1"}, {"reason":"trial-cooldown"}):
            self.assertFalse(replay(returned(scout() | change))["probes"])
        for flag in ({"safe":False}, {"loop":{"near":0}}, {"excluded":True}, {"attempts":1},
                     {"eligibleTrial":False}):
            r = scout()
            for row in r["options"][1:]:
                row.update(flag)
            self.assertFalse(replay(returned(r))["probes"])
        r = scout()
        r["options"][0]["productive"] = 1
        self.assertFalse(replay(returned(r))["probes"])
        for state in (dict(hp=60),dict(stamina=25),dict(pack=dict(kitUses=2,burdenPercent=90)),
                      dict(pack=dict(kitUses=9,burdenPercent=101)),dict(combat={"locked":True})):
            data = returned()
            data[3][2].update(state)
            self.assertFalse(replay(data)["probes"])

    def test_personal_crossing_and_trial_cooldown(self):
        data = returned(middle=sample(150,150))
        self.assertEqual(replay(data)["probes"][0]["optionIndex"], 1)
        data += [(11000,"route-choice",scout())]
        self.assertEqual(len(replay(data)["probes"]), 1)
        data.insert(3,(6000,"session",{}))
        self.assertFalse(replay(data)["probes"])

    def test_breaks_and_committed_trial_cooldown(self):
        for kind in ("clock-hold", "arrival", "disconnect", "controller-build"):
            data = returned()
            data.insert(3,(6000,kind,{}))
            self.assertFalse(replay(data)["probes"])
        data = [(1,"route-choice",dict(scope="buyer", applied=True, trial=True)),
                (2,"session",{})] + [(t+10,k,r) for t,k,r in returned()]
        self.assertFalse(replay(data)["probes"])


class ReceiptTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        (self.home/"pilot").mkdir()
        self.events = sqlite3.connect(self.home/"pilot"/"campaign.sqlite")
        self.addCleanup(self.events.close)
        self.events.execute("CREATE TABLE events(seq INTEGER PRIMARY KEY,time INTEGER,type TEXT,data TEXT)")
        for i, route in [(1,scout() | {"guard":"protected","suggestedVia":"other"}),
                         (2,scout() | {"scope":"buyer"})]:
            self.events.execute("INSERT INTO events VALUES (?,?,?,?)", (i,100*i,"route-choice",
                                json.dumps(route | {"at":100*i})))
        self.events.commit()
        world = sqlite3.connect(self.home/"world.sqlite")
        world.executescript("CREATE TABLE entity(wcid,level,kind);CREATE TABLE conflict(wcid);")
        world.close()
        self.ledger = sqlite3.connect(self.home/"jev-usage.sqlite")
        self.addCleanup(self.ledger.close)
        self.ledger.executescript("""
        CREATE TABLE study(digest,pilot,point,source,signature,receipt,features,baseline,safeguards,observed);
        CREATE TABLE spend(digest,usd,result);
        """)
        for seq, t, source in ((1,300,"live"),(2,1000,"live"),(3,210000,"live"),(4,220000,"delayed")):
            signature = hashlib.sha256(f"route/{seq}".encode()).hexdigest()[:24]
            self.ledger.execute("INSERT INTO study VALUES(?,?,?,?,?,?,?,?,?,?)",
                                (seq,field.pilot_id("pilot"),t,source,signature,t+50,
                                 '{"routeReview":1}', '{"peer":"miss"}','["local"]','{"peer":"success"}'))
            payload = dict(choices={"priority":"resupply","peer":"success"},tokens=10)
            self.ledger.execute("INSERT INTO spend VALUES (?,?,?)",(seq,"0.000111",json.dumps(payload)))
        self.ledger.commit()

    def test_risk_counts_misses_and_false_alarms_only_on_disjoint_live_outcomes(self):
        self.events.execute("""UPDATE events SET data=json_set(data,'$.continuation',json('true'))
                            WHERE seq IN (1,2)""")
        self.events.commit()
        for seq, actual, model, baseline in ((1,"loss","safe","loss"), (2,"loss","safe","safe"),
                                              (3,"safe","loss","safe"), (4,"safe","loss","loss")):
            self.ledger.execute("UPDATE study SET observed=?,baseline=? WHERE digest=?",
                                (json.dumps({"risk":actual}),json.dumps({"risk":baseline}),seq))
            self.ledger.execute("UPDATE spend SET result=? WHERE digest=?",
                                (json.dumps({"choices":{"risk":model}, "tokens":10}),seq))
        self.ledger.commit()
        review = field.report(self.home, "pilot", 0, 400000)
        candidates = field.compact(review)["observer"]["continuations"]
        self.assertEqual(candidates["reviewed"], 2)
        self.assertEqual(candidates["losses"], 1)
        self.assertEqual(candidates["riskObserved"], 1)
        risk = field.compact(review)["observer"]["risk"]
        self.assertEqual(risk, {"n":2, "jevCorrect":0, "localCorrect":2, "losses":1,
                                "jevMissed":1, "localMissed":0, "jevFalseAlarms":1, "localFalseAlarms":0})

    def test_exact_signature_via_cutoff_and_duplicate_horizons(self):
        result = field.report(self.home, "pilot", 0, 400000)
        self.assertNotIn("field:", json.dumps(result))
        o = result["observer"]
        self.assertEqual(o["receipts"], 3)
        self.assertEqual(o["unlinked"], 1)
        self.assertEqual(o["liveUsd"], "0.000333")
        self.assertEqual(o["overlap"], 1)
        self.assertEqual(o["peer"], {"n":2, "jevCorrect":2, "localCorrect":0})
        self.assertEqual([link["scope"] for link in o["links"]], ["scout","buyer"])
        first = o["links"][0]
        self.assertTrue(first["guarded"] and first["safeguard"] and first["suggestedChange"])
        self.assertFalse(first["actualChange"])
        self.assertEqual([x["paired"] for x in o["links"]], [True,False])
        earlier = field.report(self.home, "pilot", 0, 800)
        self.assertEqual(earlier["observer"]["pending"], 1)
        self.assertEqual(earlier["observer"]["peer"]["n"], 0)
        self.assertIsNone(earlier["observer"]["links"][0]["observedWin"])

    def test_ledger_read_only_no_missing_file_created(self):
        self.ledger.close()
        path = self.home/"jev-usage.sqlite"
        path.unlink()
        result = field.report(self.home, "pilot", 0, 600000)
        self.assertEqual(result["observer"], {"status":"absent"})
        self.assertFalse(path.exists())
        self.assertEqual(field.compact(result)["completed"], 0)
        self.assertEqual(self.events.execute("SELECT count(*) FROM events").fetchone()[0], 2)

    def test_bad_ledger_leaves_regular_replay_available(self):
        self.ledger.execute("UPDATE spend SET result='broken'")
        self.ledger.commit()
        result = field.report(self.home, "pilot", 0, 600000)
        self.assertEqual(result["observer"], {"status":"unavailable"})
        self.assertEqual(result["routes"]["choices"], 2)


if __name__ == "__main__":
    unittest.main()
