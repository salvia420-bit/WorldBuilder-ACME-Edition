"""Offline tests. No credentials or network are needed."""
import json
from decimal import Decimal
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "rynth/cybernetic"))
import jev_review as j


def catalogue():
    return {"id": j.MODEL, "endpoints": [{"provider_name": "TypeSafe", "tag": "typesafe/zdr",
            "status": 0, "pricing": {"discount": .5, "prompt": str(j.RATE), "completion": "0"}}]}


def receipt():
    return {"model": j.CANONICAL, "id": "gen-dec-00000", "provider": "TypeSafe",
            "usage": {"input_tokens": 1037, "cost": "0.000021777"},
            "answers": {name: {"type": "choice", "choice": next(iter(q["criteria"]))}
                        for name, q in j.QUESTIONS.items()}}


class JevReviewTest(unittest.TestCase):
    def test_offline_price_checked_before_any_temporary_pause(self):
        info=catalogue()
        info["endpoints"][0]["status"]=-5
        with self.assertRaises(j.ServiceUnavailable):
            j.check_discount(info)
        info["endpoints"][0]["pricing"]["discount"]=0
        with self.assertRaises(j.ReviewError) as blocked:
            j.check_discount(info)
        self.assertNotIsInstance(blocked.exception,j.ServiceUnavailable)

    def test_discount_provider_and_ancillary_fees(self):
        j.check_discount(catalogue())
        for changes in ({"discount": .49}, {"completion": "0.001"}, {"request": "0.01"},
                        {"prompt": "0.000000042"}):
            info = catalogue()
            info["endpoints"][0]["pricing"].update(changes)
            with self.assertRaises(j.ReviewError):
                j.check_discount(info)
        for changes in ({"provider_name": "other"}, {"tag": "typesafe"}, {"status": 1}):
            info = catalogue()
            info["endpoints"][0].update(changes)
            with self.assertRaises(j.ReviewError):
                j.check_discount(info)

    def test_caps_include_concurrent_reservations(self):
        now = 200000
        account = {"usage": "0", "limit_remaining": 10}
        j.check_budget([{"time": now-86401, "usd": "3.50"}], now, account)
        for rows in ([{"time": now-86400, "usd": "3.495"}],
                     [{"time": now-86401, "usd": "11.295"}],
                     [{"time": now-3600, "usd": ".0055"}] * 28):
            with self.assertRaises(j.ReviewError):
                j.check_budget(rows, now, account)
        # Small reviews are paced by dollars. Pilot count cannot multiply the cap.
        j.check_budget([{"time": now-100,"usd":".0001"}]*90,now,account)
        for bad in ({}, {"usage": "11.30"}, {"usage": 0, "limit_remaining": ".005"},
                    {"usage":4,"usage_daily":"3.495"}):
            with self.assertRaises(j.ReviewError):
                j.check_budget([], now, bad)
        self.assertGreater(j.RESERVE, j.RATE*262144)

    def test_pace_is_shared_across_private_sessions_and_survives_a_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            home=Path(tmp)
            def network(path, key=None, body=None):
                if path.startswith("models/"):
                    return {"data":catalogue()}
                if path=="key":
                    return {"data":{"usage":0,"usage_daily":0}}
                if json.loads(body)["state"]["level"]==21:
                    raise TimeoutError()
                return receipt()
            def paid(level,started=None):
                return j.decide(home,{"level":level},"key",paced=True,review_start=started)
            with patch.object(j,"request",network),patch.object(j.time,"time",return_value=210000) as clock:
                paid(12,clock.return_value-10)
                self.assertTrue(paid(12)["cached"])
                with self.assertRaises(j.PacingDelay) as fail:
                    paid(20)
                self.assertAlmostEqual(fail.exception.seconds,j.cadence(1037),places=4)
                self.assertAlmostEqual(j.cadence(10000,4),20.855,places=2)
                clock.return_value+=1
                paid(20,clock.return_value-.2)
                with self.assertRaises(j.PacingDelay) as fail:
                    paid(22)
                self.assertAlmostEqual(fail.exception.seconds,j.cadence(1037)-.2,places=4)
                clock.return_value+=5
                with self.assertRaises(TimeoutError):
                    paid(21)
                clock.return_value+=60
                with self.assertRaises(j.PacingDelay):
                    paid(22)
                with self.assertRaisesRegex(j.ReviewError,"unresolved"):
                    paid(21)
                with sqlite3.connect(home/"jev-usage.sqlite") as db:
                    self.assertEqual(j.spending_windows(db,210066)[0],2*Decimal("0.000021777")+j.RESERVE)

    def test_billing_and_fixed_labels(self):
        self.assertEqual(j.parse_answer(receipt())["tokens"], 1037)
        for field, wrong in (("model", "typesafe/jev-1.15"), ("provider", "other"), ("truncated", True),
                             ("id", "unknown"), ("usage", {"input_tokens": 1037, "cost": ".000076"})):
            with self.assertRaises(j.ReviewError):
                j.parse_answer({**receipt(), field: wrong})
        data = receipt()
        data["answers"]["test"]["choice"] = "arbitrary"
        with self.assertRaises(j.ReviewError):
            j.parse_answer(data)

    def test_no_replay_after_failure_and_no_key_in_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            calls = []
            def network(path, key=None, body=None):
                if path.startswith("models/"):
                    return {"data": catalogue()}
                if path == "key":
                    return {"data": {"usage": 0}}
                self.assertEqual(path, "decisions")
                req = json.loads(body)
                self.assertEqual(req["model"], j.MODEL)
                self.assertEqual(req["provider"], {"zdr": True, "allow_fallbacks": False})
                self.assertNotIn(key.encode(), body)
                calls.append(path)
                if len(calls) == 2:
                    raise TimeoutError()
                return receipt()
            with patch.object(j, "request", network):
                def send(n):
                    return j.decide(home, {"level": n}, "fixture-credential")
                send(12)
                self.assertTrue(send(12)["cached"])
                with self.assertRaises(TimeoutError):
                    send(13)
                with self.assertRaises(j.ReviewError):
                    send(13)
            self.assertEqual(len(calls), 2)
            ledger = home/"jev-usage.sqlite"
            self.assertNotIn(b"fixture-credential", ledger.read_bytes())
            db = sqlite3.connect(ledger)
            self.assertEqual(Decimal(db.execute("select usd from spend where result is null").fetchone()[0]), j.RESERVE)
            db.close()

    def test_numeric_projection_excludes_chat_and_identifiers(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            case = home/"private"
            case.mkdir()
            db = sqlite3.connect(home/"world.sqlite")
            db.executescript("CREATE TABLE entity(wcid,kind,level); CREATE TABLE conflict(wcid);")
            db.close()
            db = sqlite3.connect(case/"campaign.sqlite")
            db.execute("CREATE TABLE events(seq,time,type,data)")
            for i, (kind, e) in enumerate([
                ("sample", {"maxHp": 80, "hp": 73, "pose": {"x": 191}, "pack": {"kitUses": 5}}),
                ("journey-result", {"near": 2, "target": "private", "wcid": 12345}),
                ("dungeon-result", {"entered": True, "name": "private", "encounters": {"near": 2}}),
                ("chat", {"text": "private"})]):
                db.execute("INSERT INTO events VALUES(?,?,?,?)", (i, 9000, kind, json.dumps(e)))
            db.commit()
            db.close()
            sample = {"level": 15, "playedSec": 3, "events": {"xp": 30}, "encounters": {"near": 2}}
            with patch.object(j, "review", return_value=sample):
                state = j.snapshot(home, "private", 10000, 25)
            self.assertEqual(state["lastDungeon"]["near"], 2)
            self.assertEqual(state["kitUses"], 5)
            for excluded in ("private", "pose", "191", "12345", "chat"):
                self.assertNotIn(excluded, json.dumps(state))

    def test_checkpoint_distinguishes_missing_paid_cached_and_late_reviews(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            def state(root, name, end, minutes):
                self.assertEqual(minutes, 25)
                return {"level": 20 if name == "main" else 12, "near": 0,
                        "matched": 6, "kitUses": 0, "hp": end//100000}
            calls = []
            def network(path, key=None, body=None):
                if path.startswith("models/"):
                    return {"data": catalogue()}
                if path=="key":
                    return {"data": {"usage": 0}}
                calls.append(path)
                return receipt()
            names=["main","pilot","main"]
            with patch.object(j,"snapshot",state), patch.object(j,"request",network), patch.object(j.time,"time",return_value=100000):
                absent=j.checkpoint(home,names,99980000)
                self.assertFalse(absent["complete"])
                self.assertEqual(absent["reviewed"],0)
                self.assertFalse((home/"jev-usage.sqlite").exists())
                paid=j.checkpoint(home,names,99980000,key="test")
                self.assertEqual(paid["newRequests"],2)
                self.assertEqual(paid["expected"],2)
                self.assertEqual(paid["reviewed"],2)
                self.assertEqual(paid["spending"]["rollingDayLimit"],"3.50")
                self.assertEqual(paid["spending"]["totalLimit"],"11.30")
                self.assertIn("weak-encounter-mix",paid["campaigns"]["main"]["safeguards"])
                self.assertIn("no-healing-charges",paid["campaigns"]["pilot"]["safeguards"])
                repeat=j.checkpoint(home,names,99980000,key="test")
                self.assertTrue(repeat["complete"])
                self.assertEqual(repeat["newRequests"],0)
                self.assertEqual(repeat["onTimeReceipts"],2)
                self.assertEqual(repeat["onTimeUsd"],paid["newConfirmedUsd"])
                self.assertEqual(len(calls),2)
                self.assertEqual(j.checkpoint(home,names,98480000)["reviewed"],0)
                backfill=j.checkpoint(home,names,98480000,key="test")
                self.assertEqual(backfill["campaigns"]["main"]["timing"],"backfill")
                self.assertTrue(backfill["warnings"])
                with self.assertRaises(j.ReviewError):
                    j.checkpoint(home,names,100001000,key="test")
                self.assertEqual(len(calls),4)

    def test_checkpoint_stops_before_any_charge_if_discount_is_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            info=catalogue()
            del info["endpoints"][0]["pricing"]["discount"]
            with patch.object(j,"snapshot",return_value={"level":12}), patch.object(j,"request",return_value={"data":info}) as mock:
                result=j.checkpoint(Path(tmp),["one","two"],10000,key="test")
                self.assertEqual(mock.call_count,1)
                self.assertFalse(result["complete"])
                self.assertEqual(result["spending"]["reservedUsd"],"0")
                self.assertEqual(result["campaigns"]["two"]["status"],"blocked")
                self.assertIn("Discounted Jev rate not verified",result["warnings"])


if __name__ == "__main__":
    unittest.main()
