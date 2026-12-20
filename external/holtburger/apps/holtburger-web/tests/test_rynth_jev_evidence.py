"""Local campaign fixtures for the Jev evidence projection. No network or live data."""
import json
from pathlib import Path
import sqlite3
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "rynth/cybernetic"))
from jev_evidence import build_evidence, change_signature, decision_view, load_creatures


class EvidenceTest(unittest.TestCase):
    END = 1_800_000_000_000

    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE events(seq INTEGER PRIMARY KEY,time INTEGER,type TEXT,data TEXT);
            CREATE INDEX event_type ON events(type,seq);
        """)

    def add(self, age, event, **row):
        return self.db.execute("INSERT INTO events(time,type,data) VALUES(?,?,?)",
            (self.END - age, event, json.dumps(row))).lastrowid

    def sample(self, age=0, **changes):
        data = {"at": 6_000_000 - age, "level": 20, "maxHp": 100, "hp": 80,
                "stamina": 70, "maxStamina": 110, "pack": {"kitUses": 5}}
        return self.add(age, "sample", **{**data, **changes})

    def state(self, **kwargs):
        return build_evidence(self.db, self.END, **kwargs)

    def test_only_receipts_count_and_use_level_at_contact(self):
        self.sample(5000)
        self.add(4800, "habitat", wcid=1)
        self.add(4750, "field-lock", wcid=1, attacking=True)
        self.add(4700, "hunt-result", matched=True)
        self.add(4500, "encounter-review", samples=50, near=49)
        self.add(4300, "journey-result", near=10, matched=9, xp=10000)
        self.add(4200, "xp", gain=90)
        for i, (level, enemy) in enumerate([(20, 16), (20, 24), (21, 12), (21, 26)]):
            self.add(4000 - i, "combat-yield", wcid=i+1, level=level, gain=20,
                     creatureLevel=enemy, pose={"objCellId": 64})
        self.add(3500, "combat-yield", wcid=5, level=21, gain=5, creatureLevel=21)
        self.add(3300, "combat-yield", wcid=1, level=21, gain=5, creatureLevel=100)
        self.add(3200, "combat-yield", wcid=1, level=21, gain=0, creatureLevel=16)
        self.sample(1000, level=21)
        state = self.state(levels={1: 16, 2: 24, 3: 12, 4: 26})
        self.assertEqual([state[k] for k in ("directAwards", "matched", "near", "unknown",
                                              "below60", "above120", "xp")], [6, 4, 2, 2, 1, 1, 90])
        self.assertEqual(state["field"]["directXp"], 80)
        self.assertEqual(state["field"]["near"], 2)
        self.assertNotIn("creatureLevel", state["latestEncounter"])
        tier = next(row for row in state["populations"] if row.get("creatureLevel") == 16)
        self.assertFalse(tier["nearCurrentLevel"])
        self.assertEqual((tier["directAwards"], tier["newHabitats"], tier["locks"]), (1, 1, 1))
        self.assertEqual(self.state()["matched"], 6)

    def test_guide_consensus_and_conflicts(self):
        self.db.executescript("""
            CREATE TABLE entity(wcid,name,kind,level,difficulty,behavior);
            CREATE TABLE conflict(wcid);
            CREATE TABLE claim(kind,name,property,value);
            INSERT INTO entity VALUES
                (1,'a','creature',20,'Low','Melee'),(2,'b','creature',20,'Low','Melee'),
                (3,'c','creature',20,'Low','Melee'),(4,'d','creature',20,'secret','secret'),
                (5,'e','vendor',20,'Low','Melee'),(6,'a','creature',20,'Low','Melee'),
                (7,'f','creature',20,'Low','Melee'),(8,'f','creature',15,'Low','Melee');
            INSERT INTO conflict VALUES (3);
            INSERT INTO claim VALUES
                ('creature','a','level','"20"'),('creature','a','health','"55"'),
                ('creature','b','level','"20"'),('creature','b','health','"50"'),
                ('creature','b','health','"51"'),('creature','d','health','"55"'),
                ('creature','d','level','"21"'),('creature','f','level','"20"'),
                ('creature','f','health','"55"');
        """)
        facts = load_creatures(self.db)
        self.assertEqual(facts[1], {"level": 20, "difficulty": "Low", "behavior": "Melee", "accHealth": 55})
        self.assertEqual(set(facts), {1, 2, 4, 6, 7, 8})
        self.assertEqual(facts[4], {"level": 20})
        for k in (2, 7, 8):
            self.assertNotIn("accHealth", facts[k])
        self.sample(100)
        self.add(90, "combat-yield", wcid=1, gain=30, level=20)
        self.assertEqual(self.state(levels=facts)["latestEncounter"]["accHealth"], 55)

    def test_gate_contact_is_not_an_entry_and_replay_stops_at_decision(self):
        self.sample(5000)
        plan = self.add(0, "dungeon-plan", level=20, hp=55, peak=22, entries=4)
        self.add(0, "dungeon-gate", level=20, min=10, max=25)
        contact = self.add(0, "dungeon-contact", outcome="success", reason="quest-required")
        refusal = self.add(0, "dungeon-result", entered=False, reason="gate", indoorXp=1000, indoorKills=4)
        self.add(0, "dungeon-plan", level=20, hp=85)
        self.add(0, "dungeon-phase", lb=127, phase="inside", reason="arrival")
        self.add(0, "combat-yield", wcid=1, level=20, creatureLevel=20, gain=10,
                 pose={"objCellId": (127 << 16) | 256})
        self.add(0, "combat-yield", wcid=1, level=20, creatureLevel=20, gain=10,
                 pose={"objCellId": (126 << 16) | 256})
        self.add(0, "dungeon-phase", lb=127, phase="return", reason="withdrawal")
        self.add(0, "combat-yield", wcid=1, level=20, creatureLevel=20, gain=10,
                 pose={"objCellId": (127 << 16) | 256})
        self.add(0, "dungeon-result", entered=True, reason="withdrawal", xp=1100, indoorXp=1000,
                 indoorKills=4, exitHp=60, landingHp=55, minHp=21, recallLoss=11,
                 closeCall=True, encounters={"near": 1, "known": 3})
        self.add(0, "dungeon-result", entered=False, reason="blocked")
        early = self.state(through_seq=plan)
        self.assertEqual(early["latestPlan"]["hp"], 55)
        self.assertEqual(early["sampleAgeSec"], 5)
        self.assertNotIn("latestGate", early)
        self.assertNotIn("dungeonTrips", early)
        self.assertNotIn("lastDungeon", early)
        pending = self.state(through_seq=contact)
        self.assertEqual(pending["latestGate"]["outcome"], "success")
        self.assertEqual(pending["dungeonEntries"], 0)
        self.assertNotIn("lastDungeon", pending)
        blocked = self.state(through_seq=refusal)
        self.assertFalse(blocked["latestPlan"]["entered"])
        self.assertNotIn("indoorXp", blocked["dungeonTrips"][0])
        state = self.state()
        self.assertEqual(state["dungeonEntries"], 1)
        self.assertEqual(state["dungeon"]["near"], 1)
        self.assertEqual(state["unclassified"]["near"], 2)
        self.assertEqual(state["events"]["missedEntries"], 2)
        self.assertEqual(state["lastDungeon"]["recallLoss"], 11)
        self.assertTrue(state["lastDungeon"]["closeCall"])
        self.assertEqual(state["xp"], 0)
        self.assertTrue(state["support"]["landingObserved"])

    def test_surface_returns_and_contract_results_do_not_leak_targets_or_inflate_yields(self):
        self.sample(5000)
        self.add(4200, "surface-exit", wcid=10850, metres=14, reason="dry")
        self.add(4100, "dungeon-result", entered=True, surfaceExit=10850, surfaceArrival=False)
        self.add(4000, "surface-exit", wcid=10850, metres=7, reason="trophy")
        self.add(3500, "dungeon-result", entered=True, surfaceExit=10850, surfaceArrival=True)
        self.add(3000, "contract-accepted", subject="secretName", target="privateTarget")
        self.add(2000, "contract-completed", subject="secretName", gain=156000)
        self.add(1000, "contract-wait", subject="secretName")
        state = self.state()
        self.assertEqual(state["events"]["surface-exit"], 2)
        for key in ("surfaceArrivals", "contract-accepted", "contract-completed", "contract-wait"):
            self.assertEqual(state["events"][key], 1)
        self.assertTrue(state["lastDungeon"]["surfaceArrival"])
        self.assertEqual(state["xp"], 0)
        for value in ("secretName", "privateTarget", "10850"):
            self.assertNotIn(value, json.dumps(state))

    def test_during_contact_and_recovery_evidence_keeps_the_peer_count_independent(self):
        self.sample(5000)
        self.add(4100, "health-review", vitae=dict(multiplier=.95, deathLevel=14, nextXp=434, remainingXp=6975))
        self.add(4000, "xp", gain=156000, contact=True)
        self.add(3000, "field-scan", recovery=True, wcid=19257, metres=9, stamina=105)
        self.add(2500, "field-release", state="Combat", hits=5, level=8, damage=74, stamina=31)
        self.add(1700, "field-alert", seen=1, remaining=30, before=23, after=2, elapsedMs=3000)
        self.add(1400, "journey-contact", level=20, target=20, remaining=86, elapsedMs=90000)
        state = self.state()
        self.assertEqual(state["contactXp"], 156000)
        self.assertEqual(state["xp"], 156000)
        self.assertEqual(state["near"], 0)
        self.assertEqual(state["health"]["vitae"]["nextXp"], 434)
        details = {e["event"]: e for e in state["recentEvents"]}
        self.assertTrue(details["field-scan"]["recovery"])
        self.assertNotIn("wcid", details["field-scan"])
        self.assertEqual(details["field-release"]["state"], "Combat")
        self.assertEqual(details["field-alert"]["seen"], 1)
        self.assertEqual(details["journey-contact"]["elapsedMs"], 90000)

    def test_windows_are_disjoint_and_cumulative_counters_reset_on_session(self):
        self.sample(310000)
        self.add(305000, "activity", kills=40)
        self.add(300000, "xp", gain=40)
        self.add(300000, "activity", kills=45)
        self.sample(240000)
        self.add(239000, "xp", gain=75)
        self.add(239000, "activity", kills=47)
        self.sample(185000, hp=15, stamina=0, action="Combat")
        self.sample(180000, hp=12, stamina=0, action="Combat")
        self.add(180000, "xp", gain=25)
        self.add(179000, "session")
        self.add(177000, "activity", kills=3)
        self.add(170000, "xp", gain=200)
        self.sample(1000, hp=45)
        self.add(-1, "death")
        self.add(-1, "xp", gain=500)
        state = self.state(minutes=5)
        self.assertEqual((state["kills"], state["xp"], state["death"]), (5, 300, 0))
        self.assertEqual((state["previous"]["kills"], state["previous"]["xp"]), (45, 40))
        self.assertEqual([(p["xp"], p["kills"]) for p in state["periods"]], [(100, 2), (200, 3)])
        self.assertEqual(state["seconds"]["critical"], 5)
        self.assertEqual(state["seconds"]["exhausted"], 5)
        self.assertEqual(state["seconds"]["combat"], 5)

    def test_inferred_gap_penalty_stays_distinct_from_witnessed_death(self):
        self.sample(20000)
        self.add(19000, "health-review", at=1000, hp=60)
        self.add(18000, "session")
        self.add(17000, "health-review", at=1800, hp=60, vitae={"multiplier": .95})
        self.add(16000, "death")
        self.add(15000, "respawn")
        self.add(14000, "session")
        self.add(13000, "health-review", at=3500, hp=60, target=120, vitae={"multiplier": .90})
        self.sample(1000)
        state = self.state()
        self.assertEqual(state["health"]["vitae"]["multiplier"], .9)
        self.assertEqual((state["death"], state["likelyGapDeaths"]), (1, 1))

    def test_distance_stays_local_to_one_live_approach_and_ignores_future_frames(self):
        cell = 0x15140001
        self.add(14000, "journey", center=[21*192+120, 20*192+10], metres=120, target=18,
                 placed=3, corroborated=True, exposure={"high": 1.2, "secret": 77})
        def frame(age, x):
            return self.sample(age, pose={"objCellId": cell, "x": x, "y": 10},
                               fieldContext={"above120": 1, "underAttack": True, "secret": "private"})
        first = frame(9000, 10)
        last = frame(1000, 50)
        self.add(1000, "journey-arrival")
        state = self.state(through_seq=last)
        self.assertEqual(state["approach"], {"remainingMetres": 70, "closedMetres": 40, "observedSec": 8})
        self.assertEqual(state["latestPlan"]["routeExposure"], {"high": 1.2})
        self.assertEqual(state["seenWithin48m"], {"above120": 1, "underAttack": True})
        self.assertEqual(change_signature(state), change_signature(self.state(through_seq=first)))
        for private in (str(cell), "secret", "center", "private"):
            self.assertNotIn(private, json.dumps(state))
        self.assertNotIn("approach", self.state())
        self.add(500, "death")
        self.assertTrue(self.state()["awaitingSample"])
        self.assertNotIn("seenWithin48m", self.state())

    def test_decision_view_preserves_current_measurements_without_repeating_full_history(self):
        state = {"hp": 80, "kitUses": 0, "previous": {"near": 8},
                 "recentEvents": [{"ageSec": i} for i in range(63, -1, -1)],
                 "recentActions": [{"ageSec": i} for i in range(23, -1, -1)]}
        view = decision_view(state)
        self.assertEqual(len(state["recentEvents"]), 64)
        self.assertEqual(view["recentEvents"], state["recentEvents"][-12:])
        self.assertEqual(view["recentActions"], state["recentActions"][-4:])
        self.assertNotIn("previous", view)
        self.assertEqual(view["kitUses"], 0)

    def test_avoided_creatures_survive_history_trimming_without_triggering_a_review(self):
        self.sample(60000)
        self.add(55000, "field-divert", wcid=7, level=100, key="private")
        for age in range(50000, 0, -5000):
            self.sample(age)
        self.add(4600, "field-divert", wcid=8, level=115, name="private", pose={"x":99})
        self.add(4200, "retreat", pursuer=60, target=2, threat="private", hp=60)
        for age in range(3000, 2975, -1):
            self.add(age, ("journey-arrival", "field-release", "health-hold")[age%3], hp=80)
        cut = self.sample()
        self.add(0, "retreat-extended", pursuer=150, trailing=True, source="private")
        self.add(-1, "retreat-extended", pursuer=250)
        levels = {7:100, 8:{"level":115}}
        state = self.state(levels=levels, through_seq=cut)
        view = decision_view(state)
        self.assertEqual(view["fieldThreat"], {"event":"field-divert", "creatureLevel":115, "ageSec":4.6})
        self.assertEqual((state["matched"], state["directAwards"], state["near"]), (0, 0, 0))
        self.assertEqual(state["events"]["field-divert"], 2)
        self.assertNotIn("private", json.dumps(view))
        later = self.state(levels=levels)
        self.assertEqual(later["fieldThreat"], {"event":"retreat-extended", "creatureLevel":150, "ageSec":0})
        self.assertEqual(change_signature(state), change_signature(later))
        self.assertEqual(change_signature(state), change_signature({**state,"fieldThreat":None}))

    def test_field_threat_respects_level_consensus_and_real_time_cutoffs(self):
        self.sample(185000)
        self.add(180001, "field-divert", wcid=9, level=300)
        self.add(180000, "field-divert", wcid=8, level=115)
        for age in range(180000, 0, -5000):
            self.sample(age)
        self.add(4600, "field-divert", wcid=7, level=130)
        self.add(4100, "retreat", pursuer=75)
        self.add(3400, "retreat-extended", pursuer=True)
        self.add(2500, "retreat-extended", pursuer="500")
        self.add(1800, "retreat", pursuer=4294967295)
        self.add(1200, "field-divert", wcid=7, level=0)
        self.sample()
        self.assertEqual(self.state(levels={7:100,8:115,9:300})["fieldThreat"],
                         {"event":"field-divert", "creatureLevel":115, "ageSec":180})
        self.assertEqual(self.state(levels={})["fieldThreat"],
                         {"event":"retreat", "creatureLevel":75, "ageSec":4.1})
        self.assertEqual(self.state()["fieldThreat"]["creatureLevel"], 130)

    def test_field_threat_ends_at_a_transition_or_sample_gap(self):
        for boundary in ("arrival", "session", "disconnect", "death", "gap", "clock"):
            self.db.execute("DELETE FROM events")
            self.sample(16000)
            self.add(14000, "retreat", pursuer=90)
            if boundary not in ("gap", "clock"):
                self.add(9000, boundary)
            if boundary != "gap":
                self.sample(8000, **({"at":1} if boundary=="clock" else {}))
            self.add(1200, "field-divert", level=24)
            self.sample()
            self.assertNotIn("fieldThreat", self.state(), boundary)

    def test_crowd_contact_is_measured_independently_of_peer_wins(self):
        scan = dict(creatures=6, peers=2, above120=0, within12=5, underAttack=True, raw="private")
        self.sample(71000, fieldContext=scan)
        self.sample(61000, fieldContext=scan)
        self.sample(15000, fieldContext=scan)
        self.add(14000, "supply-rest", supplier="private", target=81, hp=65, duration=210000)
        self.add(13000, "health-hold", hp=30, parked=True, key="private")
        self.sample(10000, hp=55, fieldContext=scan)
        cut = self.sample(5000, hp=45, fieldContext={**scan,"within12":3})
        self.add(3000, "health-hold", hp=45, parked=False, elapsedMs=10000)
        self.sample(1000, hp=48, fieldContext={**scan,"peers":0,"within12":1})
        state = self.state(through_seq=cut)
        self.assertEqual(state["near"], 0)
        self.assertEqual(state["events"]["health-hold"], 1)
        self.assertNotIn("private",json.dumps(state))
        row, = state["fieldExposure"]
        self.assertEqual(row["crowdedUnderAttackSec"],10)
        self.assertEqual(row["peerVisibleSec"],10)
        self.assertEqual(row["hpLostInCrowd"],35)
        later = self.state()
        self.assertEqual(later["fieldExposure"][0]["observedSec"],14)
        self.assertNotEqual(change_signature(state),change_signature(later))
        self.assertEqual(later["events"]["health-hold"],2)
        self.add(500,"arrival")
        self.sample(0,fieldContext=scan)
        self.assertNotIn("fieldExposure",self.state())

    def test_new_peer_or_close_group_is_a_distinct_review_but_extra_weak_sightings_are_not(self):
        scan = dict(creatures=6, peers=0, above120=0, within12=2, underAttack=False)
        def signature(**fields):
            return change_signature({"seenWithin48m":{**scan,**fields}})
        self.assertNotEqual(signature(), signature(peers=1))
        self.assertNotEqual(signature(), signature(within12=4))
        self.assertEqual(signature(), signature(creatures=7,within12=3))
        self.assertEqual(signature(peers=1), signature(peers=2))

    def test_completed_field_on_site_measurements_are_not_approach_xp(self):
        self.sample(20000)
        self.add(10000, "journey", source="personal", target=18, level=20, samples=4, challenge=True)
        self.add(9000, "journey-result", reason="fatigue", target=18, duration=50000,
                 travelMs=50000, xp=3000)
        self.add(8000, "journey", target=18, level=20, samples=4, challenge=True)
        self.add(7000, "journey-arrival", duration=20000)
        self.add(6000, "journey-result", reason="measured", near=3, matched=2, target=18,
                 duration=180000, travelMs=20000, fieldXp=5000, xp=6500)
        self.add(5000, "field-transit-result", reason="blocked", reached=False)
        state = self.state()
        self.assertEqual((state["near"], state["xp"]), (0, 0))
        self.assertEqual(state["events"]["journeysWithoutArrival"], 1)
        self.assertEqual(state["events"]["journeysAtSite"], 1)
        self.assertEqual(state["events"]["transferMissed"], 1)
        self.assertNotIn("fieldXp", state["fieldTrips"][0])
        self.assertEqual(state["fieldTrips"][1]["fieldXp"], 5000)
        self.assertEqual(state["latestPlan"]["status"], "completed")

    def test_only_selected_typed_fields_and_enums_leave_the_journal(self):
        secret, actor = "secret-address-and-chat-text", 3_942_871_522
        self.sample(5000, pose={"objCellId": actor, "x": actor}, action=secret, unspent=secret,
                    pack={"kitUses": 0, "name": secret, "items": [actor]}, mana=float("inf"))
        self.add(4900, "chat", text=secret)
        self.add(4800, "decision", kind="hunt", key=secret, source=secret, prior={"family": secret,
                 "difficulty": secret, "level": 15}, score=float("nan"), alternatives=[[secret, actor]])
        self.add(4700, "outcome", outcome="blocked", key=secret, pose={"objCellId": actor})
        self.add(4600, "combat-yield", level=20, creatureLevel=19, gain=50, wcid=actor, name=secret)
        self.add(4500, "dungeon-review", hold=secret, best=secret, excluded={secret: actor, "peak": 3},
                 afterRest={"reserve": 85, "best": secret, "excluded": {secret: actor}})
        self.add(4400, "dungeon-plan", lb=actor, gate={"name": secret}, alternatives=[[secret, 123]])
        self.add(4300, "health-review", refs=[secret], vitae={"multiplier": secret},
                 load={"percent": 154, "name": secret}, target=secret)
        self.add(4200, "item-magic", caster=True, focus=False, credits=7, auras=[
            {"family": "Swift Killer", "highest": 1, "book": [actor], "spell": {"id": actor, "mana": 10}},
            {"family": secret, "highest": 2}])
        self.add(4100, "aura-result", spell=actor, observed=actor, family=secret, reason="active")
        self.add(4000, "skill-trained", id=actor, spent=8)
        self.add(3900, "confirmed", kind="equip", key=secret, mask=0x200000, before=20, value=24,
                 wcid=actor, guid=actor)
        self.add(3800, "loadout", items=[{"guid": actor, "name": secret, "mask": 0x200000}])
        self.add(3700, "door-blocked", edge=secret, guid=actor, locked=True)
        self.add(3600, "issue", kind="door", range=3.4, source=secret, pose={"y": actor})
        self.add(3500, "experiment-result", name="hunt/"+str(actor), xp=100, lostCoins=actor)
        self.add(3400, "development-result", role=secret, costs={secret: actor, "survival": 30})
        self.add(3300, "supply-outcome", kind="HealthKit", remaining=0, restored=0, reduced=True)
        self.add(3200, "stamina-rest", outcome="success", elapsedMs=16000, change=12)
        self.add(3100, "confirmed", kind="buy", magic=secret, wcid=actor, spent=30)
        self.db.execute("PRAGMA query_only=ON")
        state = self.state()
        raw = json.dumps(state, allow_nan=False)
        for needle in (secret, str(actor), str(self.END), "guid", "wcid", "objCellId", "pose", "spell", "refs"):
            self.assertNotIn(needle, raw)
        self.assertEqual(state["events"]["upgrades"], 1)
        self.assertEqual(state["events"]["aurasActive"], 1)
        self.assertEqual(state["events"]["zeroHeals"], 1)
        self.assertEqual(state["gear"]["shieldEquipped"], True)
        self.assertEqual(state["itemMagic"]["knownAuras"][0]["family"], "Swift Killer")
        self.assertEqual(state["latestDecision"]["outcome"], "blocked")
        self.assertEqual(state["events"]["door-blocked"], 1)
        self.assertEqual(state["seconds"]["restStamina"], 16)

    def test_signature_ignores_aging_and_idle_noise_but_tracks_new_risk(self):
        self.sample(5000)
        initial = self.state()
        key = change_signature(initial)
        self.assertEqual(key, change_signature(build_evidence(self.db, self.END + 10000)))
        self.sample(4000, hp=82, action="Progression")
        self.add(3900, "decision", kind="scout", score=4.6, source="geometry")
        self.assertEqual(key, change_signature(self.state()))
        self.add(3800, "journey", target=18, samples=3)
        changed = change_signature(self.state())
        self.assertNotEqual(key, changed)
        self.sample(3000, hp=11)
        self.assertNotEqual(changed, change_signature(self.state()))

    def test_lock_and_field_rescue_show_exposure_without_proving_a_kill_or_recall(self):
        self.sample(7000)
        self.add(6000, "field-lock", wcid=2, level=24, attacking=True, selected=False,
                 metres=7.4, goal="hunt", journey=22, stamina=6)
        self.add(5000, "field-release", state="OPEN", damage=18, hp=39, elapsedMs=6000)
        self.add(4000, "field-release", state="RETREAT", damage=9, hp=30, elapsedMs=14000)
        self.add(3500, "field-release", state="APPROACH", damage=40, hp=106, elapsedMs=26000,
                 kitless=True, goal="private", x=161.31)
        self.add(3000, "field-rescue", stalledMs=17500, damage=16, hp=22, stamina=0)
        self.add(2000, "dungeon-gate", level=20, min=10, max=26, mask=0x120)
        self.add(1000, "portal-yield", keep=False, near=1, known=5)
        state = self.state()
        self.assertEqual(state["latestLock"]["creatureLevel"], 24)
        self.assertEqual(state["latestRescue"]["hp"], 22)
        self.assertEqual(state["events"]["field-release"], 3)
        releases = [r for r in state["recentEvents"] if r["event"] == "field-release"]
        self.assertEqual([r["state"] for r in releases], ["OPEN", "RETREAT", "APPROACH"])
        self.assertTrue(releases[-1]["kitless"])
        self.assertFalse({"goal", "x"}.intersection(releases[-1]))
        self.assertTrue(state["latestGate"]["noRecallOrTie"])
        self.assertTrue(state["latestGate"]["vitaeRestricted"])
        self.assertFalse(state["latestPortalYield"]["keep"])
        self.assertEqual((state["directAwards"], state["dungeonEntries"]), (0, 0))
        self.assertNotIn("confirmed/recall", state["events"])

    def test_walk_in_exposure_omits_locations_and_does_not_count_a_portal_or_return(self):
        self.sample(7000)
        self.add(6000, "journey-contract", quota=15, target=30, remaining=35, contact="PRIVATE")
        self.add(5000, "interior-contact", lb=123456, wcid=987654, residents=25, hp=120, kitUses=12)
        self.add(4000, "interior-reserve", reason="withdrawal", combat=True, hp=85, stamina=108)
        self.add(1000, "field-rescue", interior=123456, reason="withdrawal", hp=125, stamina=77)
        state = self.state()
        recent = {r["event"]: r for r in state["recentEvents"]}
        self.assertEqual(recent["journey-contract"]["quota"], 15)
        self.assertEqual(recent["interior-contact"]["residents"], 25)
        self.assertEqual(recent["interior-reserve"]["stamina"], 108)
        self.assertEqual(state["latestRescue"]["reason"], "withdrawal")
        self.assertEqual(state["dungeonEntries"], 0)
        self.assertNotIn("confirmed/recall", state["events"])
        for private in ["123456", "987654", "PRIVATE"]:
            self.assertNotIn(private, json.dumps(state))

    def test_recent_vitals_report_net_steps_with_inclusive_cut_and_no_identifiers(self):
        for i, hp in enumerate((80, 85, 90, 65, 95, 75)):
            seq = self.sample((5-i)*7000, hp=hp, stamina=90-8*i,
                              pack={"kitUses": 8 if i<4 else 6},
                              combat={"locked": 0 if i<3 else 2147484123, "name":"private"})
        self.add(0, "death")
        self.sample(0, hp=0)
        state = self.state(through_seq=seq)
        short = state["recentVitals"]["last20Sec"]
        self.assertEqual(short, {"observedSec":14, "samples":3, "lowestHpPercent":65,
                         "hpFallSteps":1, "hpDown":20, "hpUp":30, "largestHpFall":20,
                         "staminaDelta":-16, "minStamina":50, "kitUsesDown":2,
                         "lockedNow":True, "lockedSamples":3})
        full = state["recentVitals"]["last60Sec"]
        self.assertEqual((full["observedSec"],full["hpDown"],full["hpUp"]),(35,45,40))
        self.assertNotIn("2147484123",json.dumps(state))
        self.assertNotIn("private",json.dumps(state))
        self.assertNotEqual(change_signature(state), change_signature({**state,"recentVitals":{}}))
        self.assertNotIn("recentVitals",self.state())
        self.assertLessEqual(len(json.dumps(self.state(through_seq=seq,max_bytes=512)).encode()),512)

    def test_recent_vitals_cannot_bridge_missing_samples_transfers_or_clock_resets(self):
        self.sample(55000)
        self.sample(48000)
        self.add(47000,"arrival")
        self.sample(41000)
        self.assertNotIn("recentVitals",self.state())
        self.sample(22000)
        self.sample(19000)
        self.assertNotIn("recentVitals",self.state())
        self.sample(14000,hp=50)
        self.sample(9000,hp=40,stamina=None,pack={},combat={"locked":"secret"})
        full = self.state()["recentVitals"]["last60Sec"]
        self.assertEqual(full["observedSec"],13)
        for key in ("lockedNow","staminaDelta","kitUsesDown"):
            self.assertNotIn(key,full)
        self.sample(5000,at=1)
        self.assertNotIn("recentVitals",self.state())
        self.sample(3000,at=2001)
        self.add(1000,"disconnect")
        self.assertNotIn("recentVitals",self.state())

    def test_bounded_history_recent_first_and_canonical_sizes(self):
        self.sample(5000)
        for i in range(250):
            self.add(4000-i, "decision", kind="hunt", score=i, source="live")
            self.add(4000-i, "combat-yield", wcid=i+1, gain=i+1, level=20, creatureLevel=18)
            self.add(4000-i, "door-blocked", locked=True)
            self.add(4000-i, "journey-result", reason="stalled", duration=1000+i)
        state = self.state()
        self.assertEqual(len(state["recentActions"]), 24)
        self.assertEqual(len(state["recentEncounters"]), 24)
        self.assertEqual(len(state["fieldTrips"]), 10)
        self.assertEqual(state["events"]["door-blocked"], 250)
        self.assertEqual(len(state["recentEvents"]), 5)
        for cap in (512, 1024, 2048, 4096, 8192):
            short = self.state(max_bytes=cap)
            self.assertLessEqual(len(json.dumps(short, allow_nan=False).encode()), cap)
            self.assertTrue(short["truncated"])
            self.assertEqual(short["near"], 250)
            if "fieldTrips" in short:
                self.assertEqual(short["fieldTrips"][-1]["duration"], 1249)
        with self.assertRaises(ValueError):
            self.state(max_bytes=16)

    def test_invalid_input_and_no_sample_fail_closed(self):
        with self.assertRaises(ValueError):
            self.state()
        self.sample(60000)
        with self.assertRaises(ValueError):
            self.state(minutes=1)
        self.sample(2000, level=True)
        with self.assertRaises(ValueError):
            self.state()
        self.sample(1000)
        for bad in ({"through_seq": -5}, {"minutes": 0}, {"minutes": 121}, {"max_bytes": True}):
            with self.assertRaises(ValueError):
                self.state(**bad)
        self.add(0, "session")
        with self.assertRaises(ValueError):
            self.state()


if __name__ == "__main__":
    unittest.main()
