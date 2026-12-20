"""Local study and clock tests. No service or credentials needed."""
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"rynth/cybernetic"))
import jev_field as field
import jev_review as jev


def sample(level=20,near=1):
    return dict(level=level,hp=100,maxHp=101,stamina=90,maxStamina=111,near=near,
                matched=8,kitUses=7,playedSec=355,death=0)


def answer():
    return dict(tokens=9000,usd="0.000189",
                choices={name:next(iter(q["criteria"])) for name,q in field.QUESTIONS.items()})


class LiveStudyTest(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home=Path(tmp.name)
        self.db=sqlite3.connect(self.home/"jev-usage.sqlite",isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE spend(digest TEXT PRIMARY KEY,time INTEGER,usd TEXT,result TEXT)")
        field.init_study(self.db)
        self.now=1_700_000_000_000

    def pilot(self,name,*,age=3000,autonomous=True,owner=123,paused=0):
        path=self.home/name
        path.mkdir()
        with closing(sqlite3.connect(path/"campaign.sqlite",isolation_level=None)) as db:
            db.executescript("CREATE TABLE campaign(owner,paused); CREATE TABLE events(seq INTEGER PRIMARY KEY,time,type,data);")
            db.execute("INSERT INTO campaign VALUES(?,?)",(owner,paused))
            db.executemany("INSERT INTO events(time,type,data) VALUES(?,?,?)",[
                (self.now-200000,"run",json.dumps(dict(autonomous=autonomous))),
                (self.now-190000,"journey","{}"),
                (self.now-15000,"decision","{}"),
                (self.now-age,"sample","{}")])

    def test_only_active_autonomous_ownership_and_explicit_subset(self):
        self.pilot("left");self.pilot("right")
        self.pilot("ended",owner=None);self.pilot("idle",age=30000)
        self.pilot("fixed",autonomous=False);self.pilot("paused",paused=1)
        (self.home/"linked").symlink_to(self.home/"left")
        self.assertEqual(field.active_names(self.home,[],self.now),["left","right"])
        self.assertEqual(field.active_names(self.home,["right","right"],self.now),["right"])
        with self.assertRaises(jev.ReviewError):
            field.path_for(self.home,"../left")

    def test_round_robin_no_unchanged_observations_repeated(self):
        names=["left","right"]
        for n in names:
            self.pilot(n)
        stream=field.Stream(self.db,self.home,self.now,{})
        with patch("jev_evidence.build_evidence",return_value=sample()) as events:
            for n in names:
                r=stream.candidate(names,self.now,False)
                self.assertEqual(r[0],n)
                self.assertEqual(r[2],"live")
                self.assertEqual(r[4]["reviewVersion"],5)
                self.assertEqual(events.call_args.kwargs["through_seq"],4)
            self.assertIsNone(stream.candidate(names,self.now+6000,False))
            self.assertEqual(events.call_count,2)
            replay=stream.candidate(names,self.now+6000,True)
            self.assertIsNone(replay) # no complete older horizon
        self.assertIsNone(field.status(self.home,["left"],0,self.now)["pilots"]["left"]["latest"])

    def test_prioritize_uncertain_route_once_without_locations_or_future_information(self):
        names=["left","right"]
        for n in names:
            self.pilot(n)
        route=dict(uncertain=True,actual="PRIVATE",baseline="PRIVATE",suggested="other",
                   options=[dict(key="PRIVATE",resolved=1,rate=.1),dict(key="other",resolved=2,pilots=2),
                            dict(key="rejected",excluded="threat")])
        with closing(sqlite3.connect(self.home/"right"/"campaign.sqlite",isolation_level=None)) as events:
            events.execute("INSERT INTO events(time,type,data) VALUES(?,'route-choice',?)",
                           (self.now-1000,json.dumps(route)))
            self.assertIsNone(field.route_context(events,self.now,4))
            self.assertIsNone(field.route_context(events,self.now+16000))
            self.assertIsNone(field.route_context(events,self.now-1100))
        stream=field.Stream(self.db,self.home,self.now,{})
        with patch("jev_evidence.build_evidence",side_effect=lambda *a,**kw:sample()):
            name,_,_,_,state,_,_=stream.candidate(names,self.now,False)
            self.assertEqual(name,"right")
            self.assertEqual(state["routeReview"],1)
            self.assertEqual(state["reviewVersion"],6)
            self.assertEqual(state["uncertainRoute"]["alternatives"],[dict(resolved=2,pilots=2)])
            self.assertNotIn("PRIVATE",json.dumps(state))
            self.assertEqual(stream.candidate(names,self.now+1000,False)[0],"left")
            self.assertIsNone(stream.candidate(names,self.now+6100,False))
            with closing(sqlite3.connect(self.home/"right"/"campaign.sqlite",isolation_level=None)) as events:
                events.execute("INSERT INTO events(time,type,data) VALUES(?,'decision','{}')",(self.now+6200,))
            # A later event can warrant a new forecast, without buying
            # another priority review for the exact same choice.
            self.assertNotIn("routeReview",stream.candidate(names,self.now+6300,False)[4])

    def test_route_subset_uses_mature_labels_and_shared_spend(self):
        from jev_diagnostics import route_report
        now=self.now
        r=answer()
        for i in range(2):
            at=now+i*3000
            self.db.execute("INSERT INTO spend VALUES(?,?,?,?)",(str(i),at//1000,r["usd"],json.dumps(r)))
            field.register(self.db,"left",at,"live",str(i),dict(sample(),routeReview=1,reviewVersion=4),
                           r,str(i),at+50)
            self.db.execute("UPDATE study SET observed=? WHERE digest=?",
                            (json.dumps({"peer":"success","risk":"safe","progress":"gain"}),str(i)))
        self.db.execute("INSERT INTO spend VALUES('held',?,'0.006',NULL)",(now//1000+1,))
        self.db.execute("INSERT INTO spend VALUES('later',?,'0.006',NULL)",(now//1000+600,))
        summary=lambda end:route_report(self.home,["left","right"],now-1,end)
        early=summary(now+179999)
        self.assertEqual(early["routes"]["pending"],2)
        self.assertEqual(early["live"]["scored"],0)
        late=summary(now+184000)
        self.assertEqual((late["routes"]["scored"],late["routes"]["overlap"]),(1,1))
        self.assertEqual(late["routes"]["peer"]["n"],1)
        self.assertEqual(late["campaigns"]["right"]["peer"]["accuracy"],None)
        self.assertEqual(late["budget"]["confirmedUsd"],"0.000378")
        self.assertEqual(late["budget"]["unresolved"],1)
        self.assertEqual(late["budget"]["reservedUsd"],"0.006")

    def test_retry_only_transient_sqlite_reads(self):
        err=sqlite3.OperationalError()
        for code,retry in ((sqlite3.SQLITE_BUSY,True),(sqlite3.SQLITE_LOCKED,True),
                           (sqlite3.SQLITE_READONLY,False),(sqlite3.SQLITE_CORRUPT,False)):
            err.sqlite_errorcode=code
            self.assertEqual(field.busy(err),retry)

    def test_reference_counts_only_mature_disjoint_live_observations_in_the_selected_band(self):
        def add(name,when,source="live",uses=0,risk="safe",peer="miss"):
            digest=name+str(when)
            features=dict(sample(),kitUses=uses)
            field.register(self.db,name,when,source,digest,features,answer(),digest,when+100)
            outcome=dict(risk=risk,peer=peer,progress="gain")
            self.db.execute("UPDATE study SET observed=? WHERE digest=?",(json.dumps(outcome),digest))
        start=self.now-10*field.GAP
        for name in ("left","right"):
            for i in range(6):
                add(name,start+i*field.GAP,peer=None if i==0 else "success")
                add(name,start+i*field.GAP+500,risk="loss")
        add("left",start+6*field.GAP,uses=1,risk="loss")
        add("right",start+6*field.GAP,source="replay",risk="loss")
        add("other",start,risk="loss")
        add("left",self.now-field.GAP,risk="loss")
        flow=field.Stream(self.db,self.home,self.now,{})
        empty=dict(sample(),kitUses=0)
        row=flow.reference(["left","right"],self.now,empty)
        self.assertEqual(row["risk"],{"loss":0,"known":12})
        self.assertNotIn("peer",row)
        self.assertNotIn("left",json.dumps(row))
        self.assertIsNone(flow.reference(["left","right"],self.now,sample()))
        self.assertIsNone(flow.reference(["left","right"],start,empty))
        self.assertIsNone(flow.reference(["left"],self.now,empty))

    def test_register_keeps_replays_delays_and_live_separate_without_raw_payload(self):
        for i,(source,latency) in enumerate([("live",500),("live",16000),("replay",86400000)]):
            at=self.now+i*60000-latency
            digest=str(i)
            r=answer()
            self.db.execute("INSERT INTO spend VALUES(?,?,?,?)",(digest,self.now//1000,r["usd"],json.dumps(r)))
            field.register(self.db,"left",at,source,"sig"+digest,
                           dict(**sample(),raw="private chat",position="secret"),r,digest,at+latency)
        self.assertEqual(self.db.execute("SELECT count(*) FROM study").fetchone()[0],3)
        raw=str(self.db.execute("SELECT * FROM study").fetchall())
        for s in ("private","secret","left"):
            self.assertNotIn(s,raw)
        data=field.status(self.home,["left"],self.now-1,self.now+200000)
        self.assertEqual((data["live"]["pending"],data["replay"]["pending"],data["delayed"]),(1,1,1))
        self.assertEqual(data["costUsd"],"0.000567")
        self.assertEqual(data["pilots"]["left"]["live"],1)
        self.assertEqual(field.status(self.home,["right"],self.now-1,self.now+200000)["requests"],0)
        self.pilot("left")
        with patch.object(field.scoring,"outcome",return_value=None) as observed:
            field.settle(self.db,self.home,["left"],{},self.now+1000)
            self.assertEqual(observed.call_count,1)
            field.settle(self.db,self.home,["left"],{},self.now+500000)
            self.assertEqual(observed.call_count,3)
        data=field.status(self.home,["left"],self.now-1,self.now+200000)
        self.assertEqual(data["live"]["censored"],1)
        self.assertEqual(data["live"]["scored"],0)
        self.assertEqual(data["live"]["pending"],0)

    def test_replay_cutoff_and_nonoverlap(self):
        self.pilot("left")
        with closing(sqlite3.connect(self.home/"left"/"campaign.sqlite")) as db:
            db.executemany("INSERT INTO events(time,type,data) VALUES(?,'combat-yield','{}')",
                           [(self.now+t,) for t in range(0,800000,30000)])
            cut=self.now+600000
            points=list(field.replay_points(db,cut))
            self.assertTrue(all(t<=cut for t,i in points))
            self.assertGreaterEqual(len(points),4)
            self.assertTrue(all(a-b>=180000 for (a,_),(b,_) in zip(points,points[1:])))
            db.execute("INSERT INTO events(time,type,data) VALUES(?,'dungeon-plan','{}')",(cut+1,))
            self.assertEqual(points,list(field.replay_points(db,cut)))

    def test_unchanged_review_questions_and_cost(self):
        state=sample()
        data,digest=jev.payload(state,field.QUESTIONS)
        q=json.loads(data)["questions"]
        self.assertTrue(all(name in q for name in field.FORECAST))
        self.assertNotEqual(jev.payload(state)[1],digest)
        self.assertAlmostEqual(jev.cadence(10000,4)/4,jev.cadence(10000))
        self.assertLess(jev.TARGET,jev.DAY)
        with self.assertRaises(jev.ReviewError):
            jev.payload({"data":"x"*112000},field.QUESTIONS)

    def test_outage_counts_a_missed_window_without_skipping_a_reserved_charge(self):
        self.pilot("left")
        for state in ("blocked","unresolved","invalid-receipt"):
            clock=[self.now]
            def wait(seconds):
                clock[0]+=round(seconds*1000)
            def results(home,names,end,key):
                ok=end>self.now+1500000
                return dict(expected=1,reviewed=int(ok),onTimeReceipts=int(ok),newConfirmedUsd="0",
                            warnings=[] if ok else ["Service unavailable"],
                            campaigns={"left":{"status":"reviewed" if ok else state}})
            with patch.object(field,"clock_ms",side_effect=lambda:clock[0]), patch.object(field.time,"sleep",wait), \
                 patch.object(field,"active_names",return_value=["left"]),patch.object(field,"emit") as progress, \
                 patch.object(field.Stream,"candidate",return_value=None), \
                 patch.object(jev,"checkpoint",side_effect=results) as review:
                def run():
                    field.watch(self.home,["left"],{},"offline",self.now+3004000,origin=None)
                if state=="blocked":
                    run()
                    self.assertEqual(review.call_args.args[2],self.now+3000000)
                    self.assertEqual(sum(c.kwargs.get("status")=="checkpoint-unavailable"
                                         for c in progress.call_args_list),1)
                else:
                    with self.assertRaises(jev.ReviewError):
                        run()
                    self.assertEqual(review.call_count,1)

    def test_finite_loop_completes_due_checkpoint_and_stops(self):
        self.pilot("left")
        clock=[self.now]
        def wait(seconds):
            clock[0]+=round(seconds*1000)
        with patch.object(field,"clock_ms",side_effect=lambda:clock[0]), patch.object(field.time,"sleep",wait), \
             patch.object(field,"active_names",return_value=["left"]),patch.object(field,"emit"), \
             patch.object(field.Stream,"candidate",return_value=None), \
             patch.object(jev,"checkpoint",return_value=dict(expected=1,reviewed=1,onTimeReceipts=1,
                               newConfirmedUsd="0.000023",campaigns={"left":{"status":"reviewed"}})) as review:
            field.watch(self.home,["left"],{},"offline",self.now+1500000,origin=None)
            self.assertEqual(review.call_count,1)
            self.assertEqual(review.call_args.args[2],self.now+1500000)
            self.assertLessEqual(clock[0],self.now+1500200)


if __name__=="__main__":
    unittest.main()
