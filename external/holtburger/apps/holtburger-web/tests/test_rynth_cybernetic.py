"""Offline campaign fixtures. Run with python3 tests/test_rynth_cybernetic.py."""
import json
import importlib.util
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

COMPILER = Path(__file__).resolve().parents[1] / "rynth/cybernetic/compile_world.py"
spec = importlib.util.spec_from_file_location("campaign_visits", COMPILER.with_name("visits.py"))
study = importlib.util.module_from_spec(spec)
spec.loader.exec_module(study)
spec = importlib.util.spec_from_file_location("research", COMPILER.with_name("research.py"))
research = importlib.util.module_from_spec(spec)
spec.loader.exec_module(research)
spec = importlib.util.spec_from_file_location("review", COMPILER.with_name("review.py"))
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)


class ReviewTest(unittest.TestCase):
    def test_monitor_counts_receipts_and_unique_buyers_separately_from_counters_opened(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(1,"confirmed",dict(kind="shop",key="shop:3:3")),
                (2,"confirmed",dict(kind="sell",key="shop:1:1",sold=[5,6],received=120)),
                (3,"confirmed",dict(kind="sell",key="shop:1:1",received=60)),
                (4,"confirmed",dict(kind="sell",key="shop:2:2",received=20)),
                (5,"confirmed",dict(kind="buy",wcid=628,spent=187,amount=11)),
                (6,"unconfirmed",dict(kind="buy",wcid=628,amount=2)),
                (7,"confirmed",dict(kind="buy",wcid=2470,spent=2805,amount=11,stamina=True)),
                (8,"confirmed",dict(kind="buy",wcid=1588,spent=50,amount=1)),
                (9,"confirmed",dict(kind="study",wcid=1588,spell=35))]
        counts = review.summarize(prior, rows, 100)["events"]
        self.assertEqual(counts["sell"],4)
        self.assertEqual(counts["saleProceeds"],200)
        self.assertEqual(counts["distinctBuyers"],2)
        self.assertEqual(counts["handyKitsBought"],11)
        self.assertEqual(counts["elixirsBought"],11)
        self.assertEqual(counts["tierOneAurasLearned"],1)

    def test_burden_exhaustion_and_supplies_are_observed_apart_from_downtime(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        sample = dict(hp=82, stamina=0, maxStamina=213, pack=dict(burdenPercent=141))
        rows = [(1, "sample", dict(at=0, **sample)),
                (2501, "sample", dict(at=2500, **sample)), (3000, "disconnect", {}),
                (90000, "session", {}), (90001, "sample", dict(at=3000, **sample)),
                (90002, "item-magic", dict(training=2, tier=1, current=42, private="PRIVATE",
                                        conversion=dict(training=2, current=25, private="PRIVATE"))),
                (90003, "skill-trained", dict(id=16, spent=6)),
                (90004, "confirmed", dict(kind="buy", stamina=True, wcid=2470, amount=1)),
                (90005, "supply-outcome", dict(kind="StaminaPotion", reduced=False, restored=65)),
                (90006, "supply-outcome", dict(kind="StaminaPotion", reduced=True, restored=65)),
                (90007, "supply-outcome", dict(kind="StaminaFood", reduced=True, delta=55)),
                (90008, "revitalize-result", dict(sent=True, ok=False, gain=15))]
        report = review.summarize(prior, rows, 92000)
        self.assertNotIn("PRIVATE",json.dumps(report))
        self.assertEqual(report["magic"]["conversion"]["current"],25)
        for field in ("exhausted","overCapacity"):
            self.assertEqual(report["seconds"][field],2.5)
        for field in ("conversionLearned","bottlesBought","bottlesUsed","staminaFoodUsed","disconnect"):
            self.assertEqual(report["events"][field],1)
        self.assertEqual(report["events"]["reportedStamina"],65)

    def test_new_penalty_after_reconnect_is_separate_from_observed_death_and_spell_credit(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(100, "health-review", dict(at=100)),
                (110, "session", dict(at=102)),
                (120, "health-review", dict(at=110, vitae=dict(multiplier=.95))),
                (140, "death", dict(at=130)), (150, "session", dict(at=140)),
                (160, "health-review", dict(at=150, vitae=dict(multiplier=.90))),
                (180, "magic-link", dict(slot="primary", ok=True)),
                (190, "magic-recall", dict(slot="primary", ok=False)),
                (200, "magic-recall", dict(ok=True)), (210, "aura-result", dict(reason="active"))]
        counts = review.summarize(prior, rows, 220)["events"]
        self.assertEqual(counts["death"], 1)
        self.assertEqual(counts["likelyGapDeaths"], 1)
        self.assertEqual(counts["portalTies"], 1)
        self.assertNotIn("portalRecalls", counts)
        self.assertEqual(counts["lifestoneSpellRecalls"], 1)
        self.assertEqual(counts["aurasActive"], 1)

    def test_encounters_use_level_at_award_and_disjoint_windows(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            (home / "player").mkdir()
            db = sqlite3.connect(home / "world.sqlite")
            db.executescript("""
                CREATE TABLE entity(wcid, kind, level);
                CREATE TABLE conflict(wcid);
                INSERT INTO entity VALUES (1,'creature',8),(2,'creature',12),
                    (3,'creature',10),(4,'vendor',10),(5,'creature',20);
                INSERT INTO conflict VALUES (3);
            """)
            db.close()
            db = sqlite3.connect(home / "player" / "campaign.sqlite")
            db.execute("CREATE TABLE events(seq INTEGER PRIMARY KEY, time, type, data)")
            for wall, wcid, level, claimed in [(0, 1, 10, None), (60000, 1, 20, None),
                    (60001, 1, 10, 8), (61000, 2, 10, None), (62000, 3, 10, None),
                    (63000, 4, 10, None), (64000, 2, 10, 11), (65000, 99, 10, None),
                    (120000, 5, 12, 20), (120001, 1, 10, 8)]:
                data = dict(at=wall, wcid=wcid, level=level, name="PRIVATE")
                if claimed:
                    data["creatureLevel"] = claimed
                db.execute("INSERT INTO events(time,type,data) VALUES(?,'combat-yield',?)",
                           (wall, json.dumps(data)))
            db.commit()
            db.close()
            result = review.encounter_monitor(home, ["player"], 120000, minutes=1)
            self.assertNotIn("PRIVATE", json.dumps(result))
            self.assertEqual(result["baseline"]["total"]["below60"], 0)
            self.assertEqual(result["baseline"]["total"]["matched"], 0)
            now = result["current"]["total"]
            self.assertEqual((now["directAwards"], now["matched"], now["near"]), (7, 3, 2))
            self.assertEqual((now["nearPercent"], now["above120"]), (66.7, 1))
            self.assertEqual(now["unmatched"], 4)
            # Conflicting template data cannot override or fill a receipt.
            (home/"world.sqlite").unlink()
            self.assertEqual(result, review.encounter_monitor(home, ["player"], 120000, minutes=1))
            self.assertIsNone(now["nearPerMinute"])
            self.assertIsNone(now["xpPerMinute"])
            with sqlite3.connect(home / "player" / "campaign.sqlite") as db:
                for wall in (60000, 120000):
                    db.execute("INSERT INTO events(time,type,data) VALUES(?,'sample',?)",
                               (wall, json.dumps(dict(at=wall))))
                # Journals are ordered by receipt, including at the exact window boundary.
                rows = db.execute("SELECT time,type,data FROM events ORDER BY time,seq").fetchall()
                db.execute("DELETE FROM events")
                db.executemany("INSERT INTO events(time,type,data) VALUES(?,?,?)", rows)
            live = review.encounter_monitor(home, ["player", "player"], 120000, minutes=1)["current"]
            self.assertEqual((live["total"]["playedSec"], live["total"]["nearPerMinute"]), (60, 2))
            self.assertEqual(live["campaigns"]["player"]["nearPerMinute"], 2)
            with self.assertRaises(ValueError):
                review.encounter_monitor(home, ["player"], 120000, 1, 60001)

    def test_rates_from_the_two_four_pilot_route_windows(self):
        for seconds, near, xp, rate, xp_rate in [
                (5710.8, 35, 216451, .368, 2274), (5455.1, 31, 312392, .341, 3436)]:
            self.assertEqual(review.encounter_rates(dict(playedSec=seconds, near=near, xp=xp)),
                             dict(nearPerMinute=rate, xpPerMinute=xp_rate))

    def test_split_launches_with_identical_wall_clock_boundaries(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            (home / "player").mkdir()
            db = sqlite3.connect(home / "player" / "campaign.sqlite")
            db.execute("CREATE TABLE events(seq INTEGER PRIMARY KEY, time, type, data)")
            for wall, kind, fields in [
                    (10, "run", {}), (11, "sample", dict(at=1000)),
                    (12, "run", dict(autonomous=False, credentials="PRIVATE")),
                    (13, "xp", dict(at=1500, gain=10)), (13, "sample", dict(at=2000)),
                    (13, "end", {"name": "PRIVATE"}), (13, "run", dict(autonomous=True)),
                    (14, "xp", dict(at=3000, gain=12)), (14, "sample", dict(at=4000)),
                    (15, "end", {})]:
                db.execute("INSERT INTO events(time,type,data) VALUES(?,?,?)", (wall, kind, json.dumps(fields)))
            db.commit()
            db.close()
            runs = review.review(home, "player", 10, 14, by_run=True)
            self.assertNotIn("PRIVATE", json.dumps(runs))
            self.assertEqual([r["finished"] for r in runs], [True, False])
            self.assertEqual([r["playedSec"] for r in runs], [1, 2])
            self.assertEqual([r["events"]["xp"] for r in runs], [10, 12])
            self.assertEqual([r["lastRun"]["autonomous"] for r in runs], [False, True])
            self.assertEqual(review.review(home, "player", 13, 15, by_run=True), [])

    def test_interval_receipts_session_resets_and_redaction(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            (home / "player").mkdir()
            db = sqlite3.connect(home / "player" / "campaign.sqlite")
            db.execute("CREATE TABLE events(seq INTEGER PRIMARY KEY, time, type, data)")

            def add(wall, event, at, **fields):
                db.execute("INSERT INTO events(time,type,data) VALUES(?,?,?)",
                           (wall, event, json.dumps(dict(fields, at=at))))

            pose = dict(x=40, y=50, objCellId=0x80120003)
            add(10, "session", 0)
            add(11, "run", 0, config={"name": "PRIVATE"}, autonomous=True)
            add(20, "activity", 3000, kills=10, loot=15)
            add(25, "sample", 3000, hp=50, pose=pose, action="Loot", xp=40)
            add(30, "xp", 3000, gain=40)
            add(31, "outcome", 3500, key="hunt:22:PRIVATE", outcome="dry")
            add(32, "xp", 4000, gain=60)
            add(32, "combat-yield", 4000, wcid=22)
            add(33, "activity", 4000, kills=11, loot=16)
            add(34, "sample", 4000, hp=50, pose=dict(pose, x=45), action="Combat", xp=100)
            add(35, "session", 4000)
            add(36, "sample", 9000, hp=50, pose=dict(pose, x=95), xp=100, pack={"free": 2, "name": "PRIVATE"})
            add(40, "activity", 9000, kills=1, loot=0)
            add(41, "death", 10000)
            db.commit()
            db.close()
            row = review.review(home, "player", 30, 40)
            self.assertNotIn("PRIVATE", json.dumps(row))
            self.assertEqual(row["events"], {"xp": 60, "kills": 2, "loot": 1, "session": 1,
                                               "dryThenKill": 1, "dryThenSameType": 1})
            self.assertEqual(row["playedSec"], 6)
            self.assertEqual(row["seconds"]["Loot"], 1)
            self.assertEqual(row["movement"]["walkedM"], 5)
            self.assertEqual(row["pack"], {"free": 2})
            self.assertEqual(review.review(home, "player", 50, 60)["playedSec"], 0)
            with self.assertRaises(ValueError):
                review.review(home, "../player", 50, 60)

    def test_health_samples_and_mode_stalls_are_distinct_from_decision_counts(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(0, "run", dict(autonomous=False)), (0, "sample", dict(at=0, hp=12, maxHp=100,
                       combat={"incapable": "combat mode will not establish"})),
                (0, "shop-quote", dict(at=0, spares=3, accepted=0, kitCost=70)),
                (0, "shop-quote", dict(at=0, spares=2)),
                (1, "retreat", dict(at=0)), (2, "decision", dict(at=1, kind="scout", retreat=True)),
                (1000, "sample", dict(at=1000, hp=26, maxHp=100)), (2000, "retreat-end", dict(at=2000)),
                (2200, "run", dict(autonomous=True)), (2300, "session", dict(at=2300)),
                (3000, "sample", dict(at=3000, hp=50, maxHp=100))]
        report = review.summarize(prior, rows, 3000)
        self.assertEqual(report["seconds"]["critical"], 1)
        self.assertEqual(report["seconds"]["modeBlocked"], 1)
        self.assertEqual(report["events"]["retreatDecisions"], 1)
        self.assertEqual(report["events"]["quotes"], 2)
        self.assertEqual(report["events"]["kitOffers"], 1)
        self.assertEqual(report["events"]["noBuyer"], 1)
        self.assertNotIn("retreatHunts", report["events"])
        self.assertEqual(report["modes"], [{"autonomous": False}, {"autonomous": True}])

    def test_returns_use_old_outdoor_path_and_ignore_transitions(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        def sample(at, x):
            return (at, "sample", dict(at=at, pose=dict(objCellId=0x80120004, x=x, y=10), hp=50))
        def decision(at, source, distance):
            return (at, "decision", dict(at=at, source=source, kind="hunt", key="hunt:1:area",
                                         objCellId=0x80120004, distance=distance))
        rows = [sample(0, 20), decision(100, "live", 44), decision(200, "memory", 54),
                decision(300, "memory", 28), (2800, "outcome", dict(at=2800, key="hunt:1:area", outcome="dry")),
                sample(5000, 50), sample(299000, 30), sample(305000, 160), sample(310000, 15),
                (311000, "arrival", dict(at=311000)), sample(320000, 40)]
        report = review.summarize(prior, rows, 320000)
        self.assertEqual(report["events"]["shortMemoryWalks"], 1)
        self.assertEqual(report["seconds"]["shortMemory"], 2.5)
        self.assertEqual(report["events"]["memoryHunts"], 2)
        self.assertEqual(report["events"]["memoryFinished"], 1)
        self.assertEqual(report["events"]["memoryDry"], 1)
        self.assertEqual(report["seconds"]["memoryHunts"], 2.5)
        self.assertEqual(report["events"]["pathChecks"], 2)
        self.assertEqual(report["movement"]["returnPercent"], 50)

    def test_scout_returns_measure_short_loops_separately_from_journeys_and_recovery(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        def sample(at, x):
            return (at, "sample", dict(at=at, pose=dict(objCellId=0x80120004, x=x, y=10), hp=50,
                                        action="Progression", goal="scout::test"))
        def leg(at, **fields):
            return (at, "decision", dict(at=at, key="scout::test", kind="scout", **fields))
        rows = [sample(0, 20), leg(10), sample(5000, 50), sample(29000, 30), sample(34000, 10),
                leg(35000, journey="a"), sample(40000, 20), leg(41000, retreat=True), sample(45000, 30),
                leg(46000), (47000, "arrival", dict(at=47000)), sample(48000, 60), sample(52000, 20)]
        movement = review.summarize(prior, rows, 52000)["movement"]
        self.assertEqual((movement["scoutM"],movement["scoutRepeatM"]),(20,20))
        self.assertEqual((movement["journeyM"],movement["journeyRepeatM"]),(10,10))
        self.assertIsNone(movement["returnPercent"])
        # The same 18-second turn is a return only if the pilot left
        # that patch. The ten-minute column wins overlapping evidence.
        for start,turn,quick,long in [(150,70,20,0),(150,32,0,0),(20,70,0,20)]:
            rows=[sample(0,start),sample(20000,20),sample(27000,turn),sample(33000,30),
                  leg(33500),sample(38000,10)]
            met=review.summarize(prior,rows,38000)["movement"]
            self.assertEqual((met["scoutM"],met["scoutTurnM"],met["scoutRepeatM"]),(20,quick,long))

    def test_indoor_rescues_are_distinct_from_dungeon_entries_and_attempts(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(1, "sample", dict(at=1, hp=80, pack={"kitUses": 0})),
                (5, "field-lock", dict(at=5, metres=2, level=8, playerLevel=27, attacking=True)),
                (6, "field-lock", dict(at=6, metres=3, level=30, playerLevel=27, selected=True)),
                (7, "field-lock", dict(at=7, metres=3, level=8)),
                (10, "interior-contact", dict(at=10, residents=25)),
                (5001, "sample", dict(at=5001, hp=75, pack={"kitUses": 1})),
                (5002, "interior-reserve", dict(at=5002, reason="withdrawal")),
                (5003, "field-rescue", dict(at=5003, interior=0x7f66)),
                (5004, "confirmed", dict(at=5004, kind="recall", rescue=True, interior=True)),
                (9001, "sample", dict(at=9001, hp=70)),
                (12001, "sample", dict(at=12001, hp=70))]
        result = review.summarize(prior, rows, 12001)
        self.assertEqual(result["seconds"]["kitless"], 5)
        self.assertEqual(result["seconds"]["kitsObserved"], 9)
        events = result["events"]
        self.assertEqual(events["ratedLocks"], 2)
        for metric in ["peerLocks", "weakLocks", "weakLocksUnderAttack", "interiorContacts",
                       "interiorReserves", "interiorAttempts", "interiorReturns"]:
            self.assertEqual(events[metric], 1)
        for metric in ["weakLocksSelected", "dungeonEntries", "fieldRescues"]:
            self.assertNotIn(metric, events)

    def test_report_separates_stamina_rest_from_health_and_held_kits_from_spent_charges(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(1, "kit-reserve", dict(at=1, reason="stamina")),
                (1, "kit-reserve", dict(at=1, reason="small-heal")),
                (2, "kit-exhausted", dict(at=2)),
                (9002, "stamina-rest", dict(at=9002, outcome="superseded", change=2, elapsedMs=9000)),
                (20902, "stamina-rest", dict(at=20902, outcome="success", change=8, elapsedMs=11900)),
                (21002, "rest-result", dict(at=21002, outcome="success", change=1, elapsedMs=100))]
        r = review.summarize(prior, rows, 21002)
        self.assertEqual(r["seconds"]["staminaRest"], 20.9)
        self.assertEqual(r["events"]["staminaRests"], 2)
        self.assertEqual(r["events"]["staminaRestsImproved"], 1)
        self.assertEqual(r["events"]["restStaminaChange"], 8)
        self.assertEqual(r["events"]["restHpChange"], 1)
        self.assertEqual(r["events"]["kitHolds"], 1)
        self.assertEqual(r["events"]["kitTopOffHolds"], 2)
        self.assertEqual(r["events"]["smallHealHolds"], 1)
        self.assertEqual(r["events"]["lowStaminaHolds"], 1)
        self.assertNotIn("kitCharges", r["events"])

    def test_open_and_crossing_are_independent_and_the_report_does_not_export_door_ids(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(1, "issue", dict(at=1, kind="door", source="physics", registered=True, guid=1987600123)),
                (2, "unconfirmed", dict(at=2, kind="door")),
                (3, "issue", dict(at=3, kind="door", source="portal")),
                (4, "confirmed", dict(at=4, kind="door")),
                (5, "door-crossed", dict(at=5, confirmed=True)),
                (6, "door-crossed", dict(at=6, confirmed=False, returnPath=True)),
                (6, "shop-reroute", dict(at=6, key="private-label")),
                (7, "issue", dict(at=7, kind="shop", source="other")),
                (8, "door-avoid", dict(at=8)),
                (9, "issue", dict(at=9, kind="door", source="private-label")),
                (10, "decision", dict(at=10, kind="scout", wallsSkipped=5, shortStep=True, diverted="withdrawal")),
                (11, "retreat-xp", dict(at=11)),
                (12, "journey", dict(at=12)),
                (13, "journey-arrival", dict(at=13)),
                (14, "journey-result", dict(at=14, reason="withdrawal", better=True, known=True, near=0)),
                (15, "journey-result", dict(at=15, reason="measured", better=True, near=2, known=5)),
                (15, "field-transit-plan", dict(at=15)),
                (15, "field-transit-result", dict(at=15, reached=True, duration=47500)),
                (15, "field-transit-result", dict(at=15, reached=False, duration=12000)),
                (15, "journey-rest", dict(at=15)),
                (15, "journey-resume", dict(at=15)),
                (16, "rest-probe", dict(at=16, ready=True, elapsedMs=2600))]
        report = review.summarize(prior, rows, 16)
        for metric in ("returnPaths", "shopReroutes", "doorPartMatches", "doorPortal", "doorPhysics", "doorOpens", "doorUnconfirmed",
                       "doorsAvoided", "openCrossings", "wallDecisions", "shortScouts", "avoidedWithdrawal",
                       "retreatReceipts", "journeys", "journeyArrivals", "journeysMeasured", "journeysBetter",
                       "fieldTransfersPlanned", "fieldTransfersReached", "fieldTransfersMissed",
                       "journeyRests", "journeyResumptions", "journeysWithPeers",
                       "restChecks", "clearForRest"):
            self.assertEqual(report["events"][metric], 1, metric)
        self.assertEqual(report["events"]["doorRequests"], 3)
        self.assertEqual(report["events"]["doorCrossings"], 2)
        self.assertEqual(report["events"]["journeyResults"], 2)
        self.assertEqual(report["events"]["journeysWithMultiplePeers"], 1)
        self.assertEqual(report["events"]["journeyPeerAwards"], 2)
        self.assertEqual(report["events"]["journeyKnownAwards"], 5)
        self.assertEqual(report["seconds"]["fieldTransfer"], 59.5)
        self.assertEqual(report["seconds"]["checkingRest"], 2.6)
        self.assertNotIn("1987600123", str(report))
        self.assertNotIn("private", str(report).lower())

    def test_requested_sitting_is_separate_from_observed_sitting(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(30000, "rest-result", dict(at=30000, outcome="success", change=2, elapsedMs=30000,
                                          requested="standing", measured=True, verifiedMs=30000)),
                (60000, "rest-result", dict(at=60000, outcome="success", change=6, elapsedMs=30000,
                                          requested="sitting", measured=True, verifiedMs=28000)),
                (62000, "posture-unavailable", dict(at=62000, reason="unconfirmed")),
                (90000, "rest-result", dict(at=90000, outcome="success", change=3, elapsedMs=30000,
                                          requested="sitting", measured=False, verifiedMs=0))]
        r = review.summarize(prior, rows, 90000)
        self.assertEqual(r["seconds"]["sittingTrial"], 30)
        self.assertEqual(r["events"]["sittingTrials"], 2)
        self.assertEqual(r["events"]["sittingMeasured"], 1)
        self.assertEqual(r["events"]["sittingHp"], 6)
        self.assertEqual(r["events"]["standingHp"], 2)
        self.assertEqual(r["events"]["postureUnavailable"], 1)

    def test_changed_routes_and_recovery_have_independent_receipts(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(0, "comparison-start", dict(at=0, ctx="field/short")),
                (1, "decision", dict(at=1, kind="scout", turned=True, retreat=True)),
                (2, "outcome", dict(at=2, key="scout::a", turned=True, outcome="success")),
                (3, "retreat", dict(at=3, early=True)),
                (4, "sample", dict(at=4, action="Unwedge", hp=13)),
                (6204, "sample", dict(at=6204, hp=9)), (6205, "retreat-stall", dict(at=6205)),
                (6206, "field-lock", dict(at=6206, withdrawing=True, metres=3.5)),
                (6207, "retreat-loot", dict(at=6207, state="APPROACH", hp=9)),
                (6300, "continue-rest", dict(at=6300)),
                (6301, "rest-result", dict(at=6301, outcome="timeout", change=1)),
                (6350, "decision", dict(at=6350, kind="scout", avoidedPath=True, steepSkipped=3)),
                (6351, "decision", dict(at=6351, kind="shop", buyer="title")),
                (6352, "defer-sale", dict(at=6352)),
                (6390, "departure-result", dict(at=6390, outcome="separated", metres=145, priorPathM=31)),
                (6400, "departure-result", dict(at=6400, outcome="timeout", metres=45, priorPathM=22))]
        r = review.summarize(prior, rows, 6400)
        self.assertEqual(r["research"], {"comparison-start": 1, "shortStarts": 1})
        self.assertEqual(r["seconds"]["Unwedge"], 6.2)
        for metric in ("scoutTurns", "retreatTurns", "turnsFinished", "turnsSucceeded", "retreat-stall",
                       "earlyRetreats", "withdrawLocks", "retreat-loot", "continue-rest", "restTimeouts",
                       "avoidedPath", "pathExits", "nearPathExits", "slopeDecisions", "buyerTitle", "defer-sale"):
            self.assertEqual(r["events"][metric], 1)

    def test_report_distinguishes_scans_from_departures_and_proposed_routes_from_walks(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(0, "decision", dict(at=0, kind="scout", diverted="long-hunt")),
                (1, "decision", dict(at=1, kind="hunt", distance=35, diverted="recent-loop")),
                (2, "decision", dict(at=2, kind="hunt", distance=223)),
                (3, "decision", dict(at=3, kind="shop", counter=True, distance=235)),
                (4, "experiment-result", dict(at=4, name="depart", outcome="success", outwardM=46)),
                (5, "experiment-result", dict(at=5, name="depart", outcome="blocked", outwardM=32)),
                (6, "experiment-result", dict(at=6, name="scout", outcome="success", newTiles=3))]
        report = review.summarize(prior, rows, 7)
        for metric in ("longHunts", "avoidedLongHunt", "avoidedLoop", "counters"):
            self.assertEqual(report["events"][metric], 1)
        self.assertEqual(report["research"], {"completed": 3, "departureLegs": 2, "outwardLegs": 1, "newWalks": 1})

    def test_kit_outcomes_and_observed_exhaustion_are_separate(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        def charge(at, **kw):
            return (at, "supply-outcome", dict(at=at, kind="HealthKit", reduced=True, **kw))
        rows = [(0, "sample", dict(at=0, hp=27)), charge(100, restored=20), charge(200, restored=0),
                charge(300, failed=True), charge(400), (500, "kit-exhausted", dict(at=500)),
                (1000, "sample", dict(at=1000, hp=24, stamina=0, maxStamina=50)),
                (1100, "retreat", dict(at=1100, stamina=0, early=True)),
                (4000, "sample", dict(at=4000, hp=18, stamina=7, maxStamina=50)),
                (6000, "sample", dict(at=6000, hp=17, stamina=8, maxStamina=50))]
        r = review.summarize(prior, rows, 6000)
        self.assertEqual(r["events"]["kitCharges"], 4)
        self.assertEqual(r["events"]["reportedHp"], 20)
        for k in ("kitHeals", "zeroHeals", "kitFailures", "kitHolds", "exhaustedRetreats"):
            self.assertEqual(r["events"][k], 1)
        self.assertEqual(r["seconds"]["exhausted"], 3)
        self.assertEqual(r["seconds"]["staminaObserved"], 5)

    def test_supply_search_requires_receipts_not_sightings(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(1, "supply-search", dict(at=1, sawKit=True, duration=500, cancelled=True)),
                (2, "supply-search", dict(at=2, sawKit=True, duration=500, sent=True, kit=True)),
                (3, "supply-search", dict(at=3, sawCoins=True, duration=1500, sent=True, coins=38))]
        r = review.summarize(prior, rows, 4)
        self.assertEqual(r["events"], {"supplySearches": 3, "searchCancelled": 1, "searchSent": 2,
                                       "searchSawKit": 2, "searchSawCoins": 1, "foundKits": 1, "foundCoins": 38})
        self.assertEqual(r["seconds"]["supplySearch"], 2.5)

    def test_stationary_walks_exclude_fights_and_reset_on_real_motion_rewards_and_gaps(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        def sample(t, action="Progression", x=12):
            return (t, "sample", dict(at=t, hp=20, action=action, router={"state": "WALK"},
                                      pose={"objCellId": 0xabc10010, "x": x, "y": 14}))
        rows = [sample(5000*i, "Combat") for i in range(20)]
        rows += [sample(100000+i*5000, "Unwedge") for i in range(14)]
        rows += [sample(200000+i*5000) for i in range(11)]
        rows += [(251000, "xp", dict(at=251000, gain=10))]
        rows += [sample(252000+i*5000) for i in range(9)]
        rows += [sample(315000+i*5000) for i in range(10)]
        r = review.summarize(prior, rows, 360000)
        self.assertEqual(r["events"]["stationaryWalks"], 1)
        self.assertEqual(r["seconds"]["stationaryWalk"], 65)
        self.assertEqual(r["movement"]["longestHoldSec"], 65)

    def test_lock_run_resets_on_earnings_close_contact_and_long_gaps(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        def lock(at, metres=10):
            return (at, "field-lock", dict(at=at, metres=metres, goal="hunt"))
        rows = [lock(5), lock(10), lock(15, 4), lock(20), lock(25), lock(30),
                (31, "repeated-pull", dict(at=31)), (32, "xp", dict(at=32, gain=10)),
                lock(42), lock(49), lock(15000), lock(17000)]
        r = review.summarize(prior, rows, 18000)
        self.assertEqual(r["movement"]["longestLockRun"], 3)
        self.assertEqual(r["events"]["repeatedPulls"], 1)

    def test_transfers_appraisals_and_plans_do_not_count_as_crossings_or_kills(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(0, "vital-query", dict(level=25)), (1, "health-review", dict(level=25, deficit=3, target=128)),
                (2, "dungeon-plan", dict(shortcut=True)), (3, "dungeon-phase", dict(phase="hub", reason="arrival")),
                (4, "door-appraisal", dict(open=True, state=65560)), (5, "door-check", dict(guid=2)),
                (6, "dungeon-result", dict(entered=False, reason="blocked", xp=0)),
                (7, "dungeon-plan", dict(shortcut=False)),
                (8, "dungeon-phase", dict(phase="inside", reason="arrival")),
                (9, "xp", dict(at=9, gain=1000)), (9, "loot-limit", dict(active=True)),
                (9, "dungeon-release", dict(state="RETREAT")), (10, "dungeon-result",
                 dict(entered=True, reason="stamina", indoorXp=1000, indoorKills=1, won=True))]
        r = review.summarize(prior, rows, 11)
        for key in ("vitalQueries", "healthReviews", "belowHealthTarget", "shortcutsChosen", "dungeonEntries",
                    "doorAppraisals", "doorStateDisagreements", "doorChecks", "productiveTrips", "missedEntries",
                    "fasterTrips", "dungeonReleases", "dungeonRetreatStalls", "lootLimits"):
            self.assertEqual(r["events"][key], 1)
        self.assertEqual(r["events"]["xp"], 1000)
        self.assertNotIn("doorCrossings", r["events"])
        self.assertEqual(r["healthReview"]["target"], 128)
        self.assertEqual(len(r["dungeonResults"]), 2)

    def test_crowd_reports_distinguish_nearby_threats_from_rejected_paths(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(1, "dungeon-result", dict(entered=True, reason="crowded", crowd=8)),
                (2, "dungeon-result", dict(entered=True, reason="crowded", crowdSource="route",
                                           maxPresent=0, maxAhead=9, maxPursuit=6)),
                (3, "dungeon-result", dict(entered=True, reason="crowded", crowdSource="present", maxPresent=4)),
                (4, "dungeon-result", dict(entered=True, reason="stamina", maxPresent=2))]
        r = review.summarize(prior, rows, 5)
        for key in ("crowdedNearby", "crowdedRoute", "crowdedUnknown"):
            self.assertEqual(r["events"][key], 1)
        route = r["dungeonResults"][1]
        self.assertEqual([route[k] for k in ("maxPresent", "maxAhead", "maxPursuit")], [0, 9, 6])

    def test_surface_attempts_and_contracts_need_separate_receipts(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(1, "surface-exit", {}), (2, "dungeon-result", dict(entered=True, surfaceExit=1)),
                (3, "surface-exit", {}), (4, "dungeon-result", dict(entered=True, surfaceExit=1, surfaceArrival=True)),
                (5, "contract-wait", {}), (6, "contract-accepted", {}),
                (7, "xp", dict(at=7, gain=156000)), (8, "contract-completed", dict(gain=156000))]
        r = review.summarize(prior, rows, 9)
        self.assertEqual(r["events"]["surfaceAttempts"], 2)
        for key in ("surfaceArrivals", "contractsAccepted", "contractsCompleted", "contractWaits"):
            self.assertEqual(r["events"][key], 1)
        self.assertEqual(r["events"]["xp"], 156000)
        self.assertEqual(r["events"]["contractGain"], 156000)

    def test_personal_broker_counter_and_two_payments_do_not_double_count_xp(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(1, "broker-progress", dict(solves=10)),
                (2, "xp", dict(at=2, gain=18500000)),
                (3, "broker-payout", dict(through=10, awards=[7500000, 11000000], gain=18500000)),
                (4, "sample", dict(at=4, stock=dict(brokerSolves=10, brokerPaidThrough=10)))]
        r = review.summarize(prior, rows, 5)
        self.assertEqual(r["broker"], {"brokerSolves": 10, "brokerPaidThrough": 10})
        self.assertEqual(r["events"]["brokerTiersPaid"], 2)
        self.assertEqual(r["events"]["brokerXp"], 18500000)
        self.assertEqual(r["events"]["xp"], 18500000)

    def test_a_retry_or_an_escape_cannot_add_another_dungeon_entry(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(1, "dungeon-escape", dict(reason="recall-failed", attempts=0)),
                (2, "dungeon-escape", dict(reason="escaped", attempts=1)),
                (3, "dungeon-plan", dict(recommendation={"level": 8})),
                (4, "dungeon-wait", {}), (5, "dungeon-group", dict(blocked=8)),
                (6, "portal-reposition", {}), (7, "issue", dict(kind="shop", viaDoor=14)),
                (8, "shop-approach-ended", {}), (9, "issue", dict(kind="portal", viaDoor=14)),
                (10, "dungeon-no-path", dict(checks=4)), (11, "dungeon-plan", dict(redirects=1, previousBuild={"level": 9})),
                (12, "issue", dict(kind="door", frame=True, through=121))]
        events = review.summarize(prior, rows, 13)["events"]
        self.assertEqual(events["escapeWindows"], 2)
        for key in ("escapes", "escapeAttempts", "questGuidedPlans", "returnWaits", "groupAvoidances",
                    "portalRepositions", "doorApproaches", "unconfirmedApproaches", "portalDoorApproaches",
                    "dungeonReassessments", "dungeonRedirects", "dungeonNoPath", "doorFrameMatches", "doorAdjacentMatches"):
            self.assertEqual(events[key], 1)
        self.assertNotIn("dungeonEntries", events)
        self.assertNotIn("doorCrossings", events)

    def test_report_distinguishes_dungeon_deferrals_and_retreats_from_entry(self):
        prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
        rows = [(1, "dungeon-review", dict(at=1, excluded={"admission": 2}, candidates=0)),
                (2, "door-backout", dict(guid=44)), (3, "door-backout-end", dict(cleared=False)),
                (4, "door-backout", dict(guid=44)), (5, "door-backout-end", dict(cleared=True))]
        r = review.summarize(prior, rows, 6)
        self.assertEqual(r["events"], {"dungeonReviews": 1, "doorBackouts": 2, "framesCleared": 1})
        self.assertEqual(r["dungeonReview"]["excluded"], {"admission": 2})
        self.assertNotIn("guid", json.dumps(r))

    def test_dry_contact_cannot_cross_another_decision_or_portal(self):
        for event in ("decision", "session", "arrival", "death", "disconnect"):
            prior = {key: ("", {}) for key in ("sample", "activity session", "xp", "run", "controller-build")}
            rows = [(1, "outcome", dict(at=100, key="hunt:22:here", outcome="dry")),
                    (2, event, dict(at=110)), (3, "combat-yield", dict(at=600, wcid=22)),
                    (4, "field-lock", dict(at=800, metres=7.45, goal="hunt")),
                    (5, "departure-result", dict(at=800, outcome="separated", metres=147))]
            result = review.summarize(prior, rows, 10)
            self.assertNotIn("dryThenKill", result["events"])
            self.assertEqual(result["movement"]["separated"], 1)
            self.assertEqual(result["movement"]["maxLockM"], 7.45)


class ResearchTest(unittest.TestCase):
    def test_local_reference_keeps_provenance_and_refuses_to_write(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            source = base / "index.db"
            with sqlite3.connect(source) as db:
                for table, fields in [("qa_fts", "question,answer"), ("claims_fts", "id,statement"),
                                      ("chunks_fts", "chunk_id,text")]:
                    db.execute(f"CREATE VIRTUAL TABLE {table} USING fts5({fields})")
                db.execute("INSERT INTO claims_fts VALUES(?,?)", ("appendix-experience-tables-test-19",
                    "Level 20 begins at a cumulative experience total of 1,084,206."))
                db.execute("INSERT INTO qa_fts VALUES(?,?)", ("Where is Lorca?", "Sanamar"))
            db.close()
            path = base / "acc.zip"
            with ZipFile(path, "w") as archive:
                archive.write(source, "release/rag/index/ac_rag.db")
            with research.reference(path) as db:
                self.assertEqual(research.search(db, "Lorca", 1)["qa_fts"][0]["excerpt"], "Sanamar")
                self.assertEqual(research.milestone(db, 19, 1000000)["remaining"], 84206)
                self.assertIsNone(research.milestone(db, 18, 1000000))
                with self.assertRaises(sqlite3.OperationalError):
                    db.execute("DROP TABLE qa_fts")

    def test_kill_rewards_are_grouped_by_activation_and_character_evidence(self):
        with sqlite3.connect(":memory:") as db:
            db.execute("CREATE TABLE entity(wcid,name,level,kind)")
            db.execute("INSERT INTO entity VALUES (7,'Drudge Skulker',8,'creature')")
            db.execute("CREATE TABLE events(seq INTEGER PRIMARY KEY,type TEXT,data TEXT)")
            for kind, data in [("trinket", {"active": False}), ("combat-yield", {"wcid": 7, "gain": 1000}),
                               ("xp", {"gain": 12500}), ("trinket", {"active": True}),
                               ("combat-yield", {"wcid": 7, "gain": 1040}), ("session", {}),
                               ("combat-yield", {"wcid": 7, "gain": 1040})]:
                db.execute("INSERT INTO events(type,data) VALUES(?,?)", (kind, json.dumps(data)))
            groups = research.yields(db, db)
            self.assertEqual([(r["active"], r["samples"], r["median"]) for r in groups],
                             [(False, 1, 1000), (True, 1, 1040), (None, 1, 1040)])


class VisitTest(unittest.TestCase):
    def test_held_out_history_and_nonoverlapping_windows(self):
        home = (0x33D90002, 22, 35, "Progression")
        away = (0x33D90022, 110, 35, "Progression")
        samples = [(50000, *home), (58000, *home), (70000, *away),
                   (130000, *home), (134000, *away), (160000, *home), (165000, *home)]
        kills = [48000, 55000, 150000]
        groups = study.visits(samples, kills, [], start=120000)
        self.assertEqual(groups["twoOrMore"], {"visits": 1, "withKill": 1})
        self.assertEqual(groups["none"], {"visits": 1, "withKill": 1})
        unique = study.visits(samples, kills, [], start=120000, separate=True)
        self.assertEqual(unique["none"]["visits"], 0)
        self.assertEqual(study.visits(samples, kills, [145000], start=120000)["twoOrMore"]["visits"], 0)
        self.assertEqual(study.visits(samples, kills, [], start=120000, end=159999)["twoOrMore"]["visits"], 0)

    def test_resets_and_inventory_activity_cannot_create_extra_kills(self):
        with sqlite3.connect(":memory:") as db:
            db.execute("CREATE TABLE events(seq INTEGER PRIMARY KEY,type TEXT,data TEXT)")
            for at, kind, kills in [(0, "session", 0), (1000, "activity", 2),
                                    (1500, "activity", 2), (2500, "session", 0), (5000, "activity", 1)]:
                db.execute("INSERT INTO events(type,data) VALUES(?,?)", (kind, json.dumps({"at": at, "kills": kills})))
            self.assertEqual(study.observations(db), ([], [1000, 1000, 5000], [0, 2500]))


class CompilerTest(unittest.TestCase):
    def test_join_and_safe_rebuild(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            archive = root / "release.zip"
            ontology = root / "ontology.json"
            world = root / "world.sqlite"
            ontology.write_text(json.dumps({"entries": [
                {"name": "rat", "wcid": 1, "creature_family": "rat"},
                {"name": "Old Name", "wcid": 2, "behavior": "Mixed"},
                {"name": "Lost Necklace", "wcid": 3, "weenieType": 1},
            ]}))

            def build(lb, guide=False):
                with ZipFile(archive, "w") as z:
                    z.writestr("data/bot/entities.json", json.dumps({
                        "1": {"name": "Rat", "kind": "creature", "level": 1},
                        "2": {"name": "Mouse", "kind": "creature"},
                    }))
                    z.writestr("data/bot/placements.jsonl", json.dumps({
                        "wcid": 1, "cell": "860201ad", "landblock": lb,
                        "x": 12, "y": -28, "z": 0, "via": "placed",
                    }))
                    z.writestr("data/bot/dungeons.json", "[]")
                    data = [{"name": "Token", "attributes": {
                        "effect": [{"value": "test", "claim_ids": ["proof"]}],
                    }}]
                    for kind in ("quest", "vendor", "item", "creature", "npc", "skill", "spell", "recipe"):
                        z.writestr(f"data/entities/{kind}.json", json.dumps(data if kind == "item" else []))
                    if guide:
                        for kind, name, prop, value in [
                                ("dungeon", "Redoubt", "level_restriction", "1 to 20"),
                                ("attribute", "Health", "formula", "Endurance / 2"),
                                ("mechanic", "XP", "level_9_cumulative_xp", "59,000"),
                                ("town", "Shoushi", "service", "Contract Broker")]:
                            z.writestr(f"data/entities/{kind}.json", json.dumps([{
                                "name": name, "attributes": {prop: [{"value": value, "claim_ids": [kind]}]}
                            }]))
                        z.writestr("prose_v2/broker.json", json.dumps({"tables": [{"rows": [["30", "32,000,000"]]}]}))
                        z.writestr("data/qa/broker.json", json.dumps({"pairs": [{"claim_ids": ["no-repeat"]}]}))
                return subprocess.run([sys.executable, COMPILER, archive, world, "--ontology", ontology],
                                      capture_output=True, text=True)

            result = build("8602")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout)["conflict"], 1)
            saved = world.read_bytes()
            self.assertNotEqual(build("8000").returncode, 0)
            self.assertEqual(saved, world.read_bytes())
            db = sqlite3.connect(world)
            try:
                self.assertEqual(db.execute("SELECT family FROM entity WHERE wcid=1").fetchone(), ("rat",))
                self.assertEqual(db.execute("SELECT behavior FROM entity WHERE wcid=2").fetchone(), (None,))
                self.assertEqual(db.execute("SELECT * FROM extra").fetchall(), [(3, "Lost Necklace", 1)])
                self.assertEqual(db.execute("SELECT y FROM placement").fetchone(), (-28,))
                self.assertEqual(db.execute("SELECT refs FROM claim").fetchone(), ('["proof"]',))
            finally:
                db.close()

            result = build("8602", guide=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout)["claim"], 5)
            db = research.readonly(world)
            try:
                self.assertEqual(db.execute("SELECT kind,refs FROM claim WHERE kind!='item' ORDER BY kind").fetchall(),
                                 [(k, json.dumps([k])) for k in ("attribute", "dungeon", "mechanic", "town")])
                entries = dict(db.execute("SELECT part,data FROM handbook WHERE slug='broker'"))
                self.assertEqual(json.loads(entries["guide"])["tables"][0]["rows"], [["30", "32,000,000"]])
                self.assertEqual(json.loads(entries["qa"])["pairs"][0]["claim_ids"], ["no-repeat"])
            finally:
                db.close()


if __name__ == "__main__":
    unittest.main()
