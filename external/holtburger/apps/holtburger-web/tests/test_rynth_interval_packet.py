"""Offline developer evidence boundary, no model, campaign files or network."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "rynth/cybernetic"))
import interval_packet as report


def totals(**extra):
    base=dict(ms=15000,travel=6000,combat=4000,loot=3000,recovery=2000,
              death=0,resupply=0,xp=0,linked=0,paid=0,deaths=0)
    return {**base, **extra}


class ClosedEvidence(unittest.TestCase):
    def test_reasoning_review_keeps_the_comparison_and_control_offline(self):
        for requirement in ("paid per active hour", "directXp per payment", "rival explanation",
                            "unresolved", "paired control", "No game strategies"):
            self.assertIn(requirement, report.PROMPT)

    def test_clearance_counts_one_walk_and_keeps_details_local(self):
        secret=dict(wcid=78674411,name='PRIVATE',level=77663333,metres=74115999,margin=48)
        w=dict(secret,count=1,recovery=True)
        stop=dict(kind='scout',outcome='unsafe',reason='hazard',warning=w)
        rows=[stop,dict(stop,warning=dict(w,high=True)),dict(stop,warning=dict(w,count=2)),
              dict(stop,warning=dict(w,recent=True),waitedForLevel=True),
              dict(stop,warning=dict(w,costly=True),walkMargin=secret),
              dict(stop,warning=dict(w,avoid=True)),dict(stop,warning=dict(w,depleted=True)),
              dict(stop,reason='group',walkMargin=secret),dict(stop,kind='hunt'),
              dict(kind='scout',outcome='success',waitedForLevel=True,walkMargin=secret),
              dict(kind='scout',outcome='blocked',duration=2000,walkMargin=secret)]
        stats=report.aggregate([('outcome',r) for r in rows],totals())
        self.assertEqual((stats['walkWarnings'],stats['recoveryOnly']),(7,1))
        self.assertEqual((stats['widePasses'],stats['passStops']),(4,1))
        self.assertEqual((stats['waitedForLevel'],stats['waitStops']),(2,1))
        output=json.dumps(report.packet([stats]))
        for field in ('name','wcid','level','metres'):
            self.assertNotIn(str(secret[field]),output)

    def test_lost_markers_and_detours_never_establish_a_binding(self):
        raw=dict(key='PRIVATE',guid=997777770,wcid=997777770,planned=997777770,range=997777770)
        trip=[('decision',dict(raw,kind='attune')),('outcome',dict(raw,kind='attune',outcome='lost',duration=2400))]
        first=report.aggregate(trip*3+[('decision',dict(raw,kind='attune')),('stone-bend',raw),
                                      ('outcome',dict(raw,kind='scout',outcome='lost',duration=4500))],totals())
        second=report.aggregate([('stone-return',raw),('issue',dict(raw,kind='attune'))],totals())
        last=report.aggregate([('confirmed',dict(raw,kind='attune'))],totals())
        self.assertEqual((first['attuneDecisions'],first['attuneLost'],first['attuneLostSec']),(4,3,7))
        self.assertEqual(first['attuneBends'],1)
        self.assertNotIn('attuneReacquired',first)
        self.assertEqual((second['attuneReacquired'],second['attuneIssued']),(1,1))
        self.assertNotIn('attuneConfirmed',second)
        self.assertEqual(last['attuneConfirmed'],1)
        self.assertNotIn('attuneIssued',last)
        data=json.dumps(report.packet([first,second,last]))
        self.assertNotIn('PRIVATE',data)
        self.assertNotIn('997777770',data)
        with self.assertRaises(ValueError):
            report.aggregate([('outcome',dict(kind='attune',outcome='lost',duration=-100))],totals())

    def test_permitted_counts_only(self):
        private=dict(name="PRIVATE",wcid=987654321,cell=987654321,pose=dict(x=987654321),
                     notes="PRIVATE",prompt="PRIVATE",at=987654321)
        events=[("sample",{**private,"fieldContext":{"creatures":3,"peers":1}}),
                ("decision",dict(private,kind="PRIVATE")),
                ("decision",dict(private,kind="talk")),
                ("issue",dict(private,kind="PRIVATE")),("PRIVATE",private)]
        raw=report.packet([report.aggregate(events,totals(**private))])
        body=json.dumps(raw)
        self.assertNotIn("PRIVATE",body)
        self.assertNotIn("987654321",body)
        self.assertEqual(raw["windows"][0]["talkDecisions"],1)
        self.assertTrue(all(type(v) is int for v in raw["windows"][0].values()))
        for field in (dict(name=2),dict(paid="PRIVATE"),dict(allXp=-1),
                      dict(allXp=2**60),dict(paid=True),dict(paid=1.2),dict(paid={"x":1})):
            with self.assertRaises(ValueError):report.packet([dict(field,activeSec=1)])
        for count in (0,4):
            with self.assertRaises(ValueError):report.packet([dict(activeSec=1)]*count)

    def test_two_charges_are_not_two_confirmed_heals(self):
        events=[("issue",dict(kind="heal")),("unconfirmed",dict(kind="heal",chargeSpent=True))]*2
        first=report.aggregate(events+[("issue",dict(kind="heal"))],totals())
        second=report.aggregate([("confirmed",dict(kind="heal",gain=12))],totals())
        a,b=report.packet([first,second])["windows"]
        self.assertEqual((a["healIssued"],a["healSpentUnconfirmed"],a.get("healConfirmed",0)),(3,2,0))
        self.assertEqual((b.get("healIssued",0),b["healConfirmed"]),(0,1))

    def test_inspection_and_respawn_do_not_prove_a_crossing(self):
        steps=[("portal-appraisal",{}),("entrance-search-end",dict(reason="stalled")),
               ("outcome",dict(kind="portal",outcome="unsafe")),
               ("portal-availability",dict(active=False)),
               ("arrival",dict(cell=123)),("arrival",dict(goal="recall:private")),
               ("portal-contact",dict(usable=False))]
        row=report.aggregate(steps,totals())
        self.assertEqual([row[k] for k in ("inspections","stalledNoCheck","portalUnsafe","disabled","contacts")],[1]*5)
        self.assertEqual([row.get(k,0) for k in ("portalSuccess","portalGoalArrivals","indoorStarts")],[0]*3)
        row=report.aggregate([("arrival",dict(goal="portal:PRIVATE")),
                              ("outcome",dict(kind="portal",outcome="success"))],totals())
        self.assertEqual(row["portalGoalArrivals"],1)
        self.assertEqual(row["portalSuccess"],1)
        self.assertNotIn("indoorStarts",row)

    def test_reconcile_different_reward_sources_and_exposure(self):
        e=[("xp",dict(gain=20)),("combat-yield",dict(gain=20)),("xp",dict(gain=7)),
           ("field-lock",dict(estimate=12,player=10)),("field-lock",dict(player=10)),
           ("field-lock",dict(estimate=13,player=10)),("sample",dict(hp=1,maxHp=4)),
           ("death",dict(incoming=[dict(mode="magic",outcome="evade")]))]
        t=totals(deaths=1,paid=1,xp=27,linked=20)
        row=report.aggregate(iter(e),t)
        self.assertEqual((row['directXp'],row['allXp'],row['paid']),(20,27,1))
        self.assertEqual((row['locks'],row['ratedLocks'],row['highLocks'],row['nearLocks']),(3,2,1,1))
        self.assertEqual(row["critical"],1)
        self.assertNotIn("recentMagicAtLoss",row)
        for k in ('paid','deaths','xp','linked','travel','ms'):
            with self.assertRaises(ValueError):report.aggregate(e,{**t,k:t[k]+1})


    def test_consecutive_journal_markers_only(self):
        import sqlite3
        from contextlib import closing
        with closing(sqlite3.connect(':memory:')) as db:
            db.execute('CREATE TABLE events(seq INTEGER PRIMARY KEY, type TEXT, data TEXT)')
            rows = [(10,'economy-review',totals()),
                    (11,'private-note',dict(text='PRIVATE')),
                    (12,'arrival',dict(goal='portal:PRIVATE')),
                    (13,'interior-result',dict(paid=0)),
                    (14,'transfer-learned',dict(options=9,unknown=7)),
                    (15,'economy-review',totals()),
                    (16,'confirmed',dict(kind='attune')),
                    (17,'economy-review',totals())]
            db.executemany('INSERT INTO events VALUES(?,?,?)', ((n,k,json.dumps(d)) for n,k,d in rows))
            db.execute('PRAGMA query_only=ON')
            for a,b in ((10,17),(10,14),(11,15),(15,10),(10,25011),(10,10)):
                with self.assertRaises(ValueError):
                    report.window(db,a,b)
            a,b=report.window(db,10,15),report.window(db,15,17)
            self.assertEqual((a['mostOptions'],a['mostUntried'],a['interchanges']),(9,7,1))
            self.assertEqual(b.get('interchanges',0),0)
            self.assertEqual((b['attuneConfirmed'],a.get('attuneConfirmed',0)),(1,0))
            self.assertNotIn('PRIVATE',json.dumps(report.packet([a,b])))


    def test_blocked_walks_do_not_turn_into_failed_conversations(self):
        events = [
            ("outcome", dict(kind="talk", outcome="blocked", duration=1499)),
            ("outcome", dict(kind="shop", outcome="blocked", duration=1499)),
            ("outcome", dict(kind="scout", outcome="success", duration=9500)),
            ("issue", dict(kind="recall")),
            ("arrival", dict(cell=123)),
            ("confirmed", dict(kind="recall")),
            ("sample", dict(hp=10, maxHp=10)),
            ("sample", dict(hp=10, maxHp=10, fieldContext={"underAttack": True})),
        ]
        result = report.packet([report.aggregate(events, totals())])['windows'][0]
        self.assertEqual(result["blockedSec"], 3)
        self.assertNotIn("talkIssued", result)
        self.assertNotIn("talkUnconfirmed", result)
        self.assertEqual(result["recallConfirmed"], 1)
        self.assertNotIn("portalGoalArrivals", result)
        self.assertEqual([result[k] for k in ("samples", "fieldSamples", "attacked")], [2, 1, 1])

    def test_recovery_is_not_another_loss_or_a_second_clock(self):
        events = [
            ("outcome", dict(kind="scout", outcome="timeout", duration=5200)),
            ("outcome", dict(kind="scout", outcome="blocked", duration=4000)),
            ("outcome", dict(kind="talk", outcome="timeout", duration=3000)),
            ("outcome", dict(kind="PRIVATE", outcome="timeout", duration=2000)),
            ("outcome", dict(kind="portal", outcome="timeout", duration=4000)),
            ("pressure-hop", dict(clear=False, obstacle="grade", note="PRIVATE")),
            ("pressure-hop", dict(clear=True, sent=True)),
            ("pressure-hop", dict(clear=True, sent=False)),
            ("decision", dict(kind="scout", crowdCrossings=0)),
            ("decision", dict(kind="revisit", crowdCrossings=2)),
        ]
        result = report.packet([report.aggregate(events, totals(death=6000, travel=0))])
        self.assertNotIn("PRIVATE", json.dumps(result))
        r = result["windows"][0]
        self.assertEqual((r["activeSec"], r["deathSec"], r["losses"]), (15, 6, 0))
        self.assertEqual((r["scoutTimeout"], r["talkTimeout"], r["scoutBlocked"]), (1, 1, 1))
        self.assertEqual((r["blockedSec"], r["timeoutSec"], r["portalOtherEnd"]), (4, 8, 1))
        self.assertEqual((r["hopChecks"], r["hopGrade"], r["hopSent"]), (3, 1, 1))
        self.assertEqual((r["crowdWalks"], r["projectedPasses"]), (2, 2))
        for bad in (True, -5, "PRIVATE"):
            with self.assertRaises(ValueError):
                report.aggregate([("outcome", dict(kind="scout", outcome="timeout", duration=bad))], totals())
            with self.assertRaises(ValueError):
                report.aggregate([("decision", dict(kind="scout", crowdCrossings=bad))], totals())

    def test_skill_notices_and_refusals_are_subsets_without_identifiers(self):
        notice = dict(kind="study", useDone=True, retained=True, studyNotice=True,
                      mentionsSkill=True, studySkill=987654321, name="PRIVATE")
        events = [("unconfirmed", {**notice, **change}) for change in
                  ({}, {"untrained":987654321}, {"interrupted":True}, {"retained":False},
                   {"studySkill":None, "untrained":987654321}, {"errorCode":7})]
        events.extend([("confirmed", notice), ("unconfirmed", dict(kind="cast", refused=True)),
                       ("unconfirmed", dict(kind="cast")), ("confirmed", dict(kind="cast"))])
        result = report.packet([report.aggregate(events, totals())])
        r = result["windows"][0]
        self.assertEqual((r["studySkillNotice"], r["studyConfirmed"], r["studyUnconfirmed"]), (2, 1, 6))
        self.assertEqual((r["castRefused"], r["castConfirmed"], r["castUnconfirmed"]), (1, 1, 2))
        self.assertNotIn("PRIVATE", json.dumps(result))
        self.assertNotIn("987654321", json.dumps(result))
