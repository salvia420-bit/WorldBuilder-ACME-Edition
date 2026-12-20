"""Evaluate decision advice for active autonomous pilots on one shared budget.

The terminal owns the key and the finite session. No campaign writes or
gameplay commands. An ordinary run only previews the next eligible decision.
"""
import argparse
import collections
import hashlib
import http.client
import json
import math
import os
import re
import sqlite3
import sys
import time
from contextlib import closing, contextmanager
from decimal import Decimal
from pathlib import Path

import jev_review as jev
import jev_outcomes as scoring
from review import utc


def choice(task, **options):
    return {"type":"choice", "instructions":task, "criteria":options}


# Separate testable forecasts of the unchanged controller from recommendations.
# Replays use the same questions. Never give a replay later outcome statistics.
FORECAST = ("peer","risk","progress")
QUESTIONS = {
    **jev.QUESTIONS,
    "priority": {**jev.QUESTIONS["priority"], "instructions":
                 "Choose the next feasible improvement to sustained near-level wins per minute. "
                 "Address immediate danger first. Check remaining healing charges and the ability to "
                 "reach and afford a supplier before recommending a new hunt. Weak kills on the way "
                 "to a shop do not justify abandoning it. Preserve a productive, safe local group."},
    "test": {**jev.QUESTIONS["test"], "instructions":
             "Which single change would best discriminate between plausible causes of lost time? "
             "Separate repeated approach failures from arriving at a lone sighting with no peer awards. "
             "Compare corroborated placements, healing runway and danger. Collect evidence if uncertain."},
    "peer": choice("Predict the next 180 seconds of observed play with the CURRENT behaviour. "
                   "Start from past180s if present. These are counts of observed results in earlier "
                   "disjoint intervals with similar supplies and HP, across participating characters. "
                   "Adjust for nearby peers, stamina, recent awards and remaining travel. "
                   "latestPlan.metres is the original distance. approach.closedMetres is net progress "
                   "toward the site over observedSec. Arrival alone earns nothing. Larger ages are older. "
                   "fieldExposure measures outdoor sample intervals by starting age. Sustained peerVisibleSec "
                   "is stronger evidence than one glimpse. A sighting never counts as a win.",
                   success="At least one positive direct combat award against a creature at 80–120% of the adventurer's level.",
                   miss="No such award, including an idle interval, recovery, or only weaker kills."),
    "risk": choice("For the next 180 seconds with the current behaviour, predict a drop below 35% HP or death. "
                   "Compare past180s loss frequency with current hazards. Even at high HP, check "
                   "seenWithin48m for stronger creatures or crowds. fieldThreat is the highest level "
                   "above 120% in a diversion or retreat in the last 180s. A past diversion does not "
                   "prove an ongoing chase. Check current attack, route exposure, "
                   "stamina, kit depletion and time to withdraw. Use hpPercentAtUse and actual healing "
                   "receipts. Low HP and depleted stamina can turn a spent charge into little or no healing. "
                   "recentVitals windows overlap and show net changes between samples. In fieldExposure, "
                   "crowded means at least four creatures within 12 metres. Check crowdedUnderAttackSec, "
                   "hpLostInCrowd, health-hold, stamina loss and whether withdrawal gained distance. Older losses "
                   "alone do not count. Estimate whether there is enough HP to survive the next pull or recall.",
                   loss="Death or any HP observation strictly below 35% of maximum.",
                   safe="Survives and all observed HP stays at or above 35% of maximum."),
    "progress": choice("Predict the next 180 seconds with the current behaviour. Weaker kills can give "
                       "progress even when peer wins are unlikely. Check past180s and current motion.",
                       gain="At least one positive direct combat XP award of any level OR a new confirmed dungeon entry.",
                       dry="Neither positive combat XP nor a confirmed dungeon arrival."),
    "bottleneck": choice("Which observed constraint most limits near-level victories per minute right now? "
                         "Look at the newest measurements first. pack.kits counts items and kitUses "
                         "counts remaining charges across them. Check actual kitUses, current shop "
                         "effort and combat pressure. Diagnose distribution from encounters at a reached "
                         "site. A long walk or interrupted resupply can produce a weak average too.",
                         supply="Healing charges, liquid funds, burden or a confirmed merchant problem.",
                         sustain="HP, return damage, stamina, fatigue or crowd size.",
                         access="Admission, repeated routing failures, doors, immobilisation, or no arrival.",
                         distribution="Mainly lower level inhabitants or a weak mix despite reaching the target.",
                         capability="Skill, magic prerequisites, equipment, or missing buffs limit finishing appropriate fights.",
                         none="The peer encounter rate is healthy or evidence is incomplete."),
    "preparation": choice("Which preparation has the strongest evidence of improving the next sustainable hunt? "
                          "Higher spell tiers require proven skill, mana, components, foci and spell knowledge. "
                          "A useful portal must admit the pilot, allow ties and have a proven safe return.",
                          protect="Stabilise health, healing supply, death penalties or the return reserve.",
                          rest="Regain or improve stamina before moving.",
                          buff="Use a known affordable item enchantment with confirmed prerequisites.",
                          train="Build item skill, mana, spell knowledge or missing inputs when affordable.",
                          link="Investigate a repeatable eligible linked return to an observed productive destination.",
                          ready="There is no demonstrated unmet preparation need.")
}

# Choose records independently of what happened next. A result or a death can
# be evidence for the *next* decision, never a filter on the predicted horizon.
ANCHORS = ("route-choice","dungeon-plan","journey","field-transit-plan","journey-result","dungeon-result",
           "door-blocked","mode-refused","field-rescue","field-lock","dungeon-phase",
           "encounter-review","dungeon-review","health-review","combat-yield","item-magic")
LABELS = re.compile(r"[a-z][a-z0-9-]{0,38}")
FEATURES = ("reviewVersion","routeReview","level","hp","maxHp","stamina","maxStamina","kitUses","matched","near","below60",
            "above120","xpPerPlayedMinute","death","likelyGapDeaths","dungeonEntries")
GAP = scoring.HORIZON_MS


def pilot_id(name):
    return hashlib.sha256(("pilot/"+name).encode()).hexdigest()


def clock_ms():
    return int(time.time()*1000)


@contextmanager
def readonly(path):
    with closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro",uri=True,timeout=3)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        yield db


def path_for(home,name):
    if not LABELS.fullmatch(name):
        raise jev.ReviewError("Invalid campaign ID")
    path=home/name/"campaign.sqlite"
    if path.is_symlink() or path.parent.is_symlink() or not path.is_file():
        raise jev.ReviewError("Campaign database unavailable")
    return path


def busy(err):
    return (getattr(err,"sqlite_errorcode",0) & 255) in (sqlite3.SQLITE_BUSY,sqlite3.SQLITE_LOCKED)


def route_context(db,now,through=None,*,after=0):
    """Recent actionable uncertainty only. Strip keys, positions and personal state."""
    row=db.execute("""SELECT data,seq FROM events WHERE type='route-choice' AND time BETWEEN ? AND ?
          AND seq>? AND seq<=? ORDER BY seq DESC LIMIT 1""",
                   (now-15000,now,after,through if through is not None else 2**63-1)).fetchone()
    if not row:
        return
    e=json.loads(row[0])
    if e.get("guard") or not e.get("uncertain"):
        return
    options=[r for r in e.get("options",[]) if not r.get("excluded") and r.get("safe") is not False]
    if len(options)<2:
        return
    def evidence(r):
        return {k:jev.number(r.get(k)) for k in ("resolved","pilots","rate","estimatedMs","offers",
                                                "near","matched","sales","sold")
                if jev.number(r.get(k)) is not None}
    selected=next((r for r in options if r.get("key")==e.get("actual") and r.get("via")==e.get("actualVia")),None)
    if selected:
        def option(which):
            return e.get(which),e.get(which+"Via")
        other=[r for r in options if r is not selected]
        other.sort(key=lambda r:(r.get("key"),r.get("via"))!=option("suggested"))
        context={"chosen":evidence(selected),"alternatives":[evidence(r) for r in other[:3]],
                 "disagreement":option("suggested")!=option("baseline"),"loop":bool(e.get("discount"))}
        if e.get("scope") in ("field","dungeon","town","buyer","scout"):
            context["scope"]=e["scope"]
        return row[1],context


def active_names(home,names,now):
    """Only consider active autonomous journals. Discovery is explicit."""
    if not names:
        names=sorted(p.name for p in home.iterdir() if LABELS.fullmatch(p.name) and
                     not p.is_symlink() and (p/"campaign.sqlite").is_file())
    result=[]
    for name in dict.fromkeys(names):
        try:
            with readonly(path_for(home,name)) as db:
                owner=db.execute("SELECT owner FROM campaign WHERE paused=0").fetchone()
                if not owner or not owner[0]:
                    continue
                run=db.execute("""SELECT json_extract(data,'$.autonomous') FROM events
                                  WHERE type='run' ORDER BY seq DESC LIMIT 1""").fetchone()
                sample=db.execute("SELECT time FROM events WHERE type='sample' ORDER BY seq DESC LIMIT 1").fetchone()
                if run and run[0]==1 and sample and 0<=now-sample[0]<=20000:
                    result.append(name)
        except (sqlite3.Error,jev.ReviewError,OSError):
            continue
    return result


def init_study(db):
    db.executescript("""
        PRAGMA trusted_schema=OFF;
        CREATE TABLE IF NOT EXISTS study(
          digest TEXT PRIMARY KEY, pilot TEXT NOT NULL, point INTEGER NOT NULL,
          source TEXT NOT NULL, signature TEXT NOT NULL, receipt INTEGER NOT NULL,
          features TEXT NOT NULL, baseline TEXT NOT NULL, safeguards TEXT NOT NULL,
          observed TEXT, UNIQUE(pilot,signature));
        CREATE INDEX IF NOT EXISTS pilot_points ON study(pilot,source,point);
        CREATE INDEX IF NOT EXISTS receipt_date ON study(receipt);
        CREATE INDEX IF NOT EXISTS pending_points ON study(point) WHERE observed IS NULL;
    """)


def as_json(obj):
    return json.dumps(obj,sort_keys=True,separators=(",",":"),allow_nan=False)


def register(db,name,when,source,sig,state,result,digest,stamp):
    if result.get("cached"):
        return
    features={k:jev.number(state.get(k)) for k in FEATURES}
    flags=jev.safeguards(state,result["choices"])
    # The request was evaluated on the final sample at point. A late
    # response cannot qualify for live use. It remains useful for analysis.
    if source=="live" and not 0<=stamp-when<=15000:
        source="delayed"
    db.execute("""INSERT INTO study(digest,pilot,point,source,signature,receipt,features,
               baseline,safeguards) VALUES(?,?,?,?,?,?,?,?,?)""",
               (digest,pilot_id(name),when,source,sig,stamp,as_json(features),
                as_json(scoring.baseline(features)),as_json(flags)))


def settle(db,home,names,levels,now):
    """A completed horizon is the only time we read its outcome."""
    for name in names:
        pending=db.execute("""SELECT digest,point FROM study WHERE pilot=? AND
                 point<=? AND observed IS NULL ORDER BY point LIMIT 100""",
                 (pilot_id(name),now-GAP-12000)).fetchall()
        if not pending:
            continue
        with readonly(path_for(home,name)) as events:
            for digest,at in pending:
                observed=scoring.outcome(events,at,levels=levels)
                db.execute("UPDATE study SET observed=? WHERE digest=? AND observed IS NULL",
                           (as_json(observed),digest))


def replay_points(events,latest):
    """A stratified sample of the journal. Keep 3-minute horizons disjoint."""
    marks=events.execute("SELECT time,seq,type FROM events WHERE type IN ("+
                         ",".join("?"*len(ANCHORS))+") AND time<=? ORDER BY seq DESC",
                         (*ANCHORS,latest)).fetchall()
    chosen=[]
    next_at=0
    for when,seq,kind in reversed(marks):
        # Select forward in time, so events after a decision never
        # determine its inclusion. Serve the newest decisions first.
        if when>=next_at:
            chosen.append((when,seq))
            next_at=when+GAP
    yield from reversed(chosen)


def condition(features):
    hp,maximum,uses=(jev.number(features.get(k)) for k in ("hp","maxHp","kitUses"))
    if (hp is not None and maximum is not None and maximum>0 and 0<=hp<=maximum
            and uses is not None and uses>=0):
        return uses==0, hp<.75*maximum


def past_outcomes(db,names,at):
    """Aggregate labels only. Select disjoint intervals before grouping by starting state."""
    groups=collections.defaultdict(collections.Counter)
    for name in set(names):
        earliest=at-86400000
        rows=db.execute("""SELECT point,features,observed FROM study WHERE pilot=? AND source='live'
            AND point BETWEEN ? AND ? AND receipt<=? AND observed IS NOT NULL AND observed!='null'
            ORDER BY point""",(pilot_id(name),earliest,at-GAP-12000,at))
        for point,features,observed in rows:
            if point<earliest:
                continue
            actual=json.loads(observed)
            if not isinstance(actual,dict) or not any(actual.get(k) in v for k,v in scoring.LABELS.items()):
                continue
            earliest=point+GAP
            band=condition(json.loads(features))
            if band is None:
                continue
            for task,labels in scoring.LABELS.items():
                if actual.get(task) in labels:
                    groups[band][actual[task]]+=1
    result={}
    for (empty,hurt),counts in groups.items():
        rates={}
        for task,(yes,no) in scoring.LABELS.items():
            known=counts[yes]+counts[no]
            if known>=12:
                rates[task]={yes:counts[yes],"known":known}
        if rates:
            result[empty,hurt]={"emptyKits":empty,"below75PercentHp":hurt,**rates}
    return result


class Stream:
    """Round-robin on fresh information. Older decisions can fill idle slots."""
    def __init__(self,db,home,start,creatures):
        self.db,self.home,self.start,self.creatures=db,home,start,creatures
        self.queues={}
        self.last={}
        self.checked={}
        self.routes={}
        self.replayed={}
        self.reference_at=None
        self.reference_names=None

    def reference(self,names,at,state):
        roster=frozenset(names)
        if (roster!=self.reference_names or self.reference_at is None or
                not 0<=at-self.reference_at<GAP):
            self.references=past_outcomes(self.db,roster,at)
            self.reference_names,self.reference_at=roster,at
        return self.references.get(condition(state))

    def point(self,name,events,source,now):
        if source=="live":
            # Re-evaluate at a new decision or combat observation. A clock
            # tick, a goal heartbeat, or an unchanged sample is insufficient.
            mark=events.execute("""SELECT seq FROM events WHERE type IN
                ('route-choice','combat-yield','death','item-magic','confirmed','decision','arrival','journey','journey-result',
                 'field-transit-plan','field-transit-result','encounter-review','dungeon-plan','dungeon-phase',
                 'dungeon-review','dungeon-result','door-blocked','door-crossed','field-rescue','health-review',
                 'stamina-rest','mode-refused','field-lock','field-release','aura-result',
                 'supply-outcome','kit-exhausted','retreat','journey-arrival','supply-rest','health-hold','kit-retry')
                 ORDER BY seq DESC LIMIT 1""").fetchone()
            if not mark or self.checked.get(name)==mark[0]:
                return
            self.checked[name]=mark[0]
            return now,events.execute("SELECT max(seq) FROM events").fetchone()[0]
        if name not in self.queues:
            # Never replay a live decision. Only look at earlier play.
            first=self.db.execute("SELECT min(point) FROM study WHERE pilot=? AND source!='replay'",
                                  (pilot_id(name),)).fetchone()[0] or self.start
            done={row[0] for row in self.db.execute("SELECT point FROM study WHERE pilot=?",
                                                   (pilot_id(name),))}
            self.queues[name]=collections.deque(p for p in replay_points(events,first-GAP-12000)
                                                 if p[0] not in done)
        if self.queues[name]:
            return self.queues[name].popleft()

    def candidate(self,names,now,replay):
        import jev_evidence as evidence
        uncertain=set()
        for name in names:
            with readonly(path_for(self.home,name)) as events:
                if route_context(events,now,after=self.routes.get(name,0)):
                    uncertain.add(name)
        for source in (("live","replay") if replay else ("live",)):
            order=self.last if source=="live" else self.replayed
            for name in sorted(names,key=lambda n:(source=="live" and n not in uncertain,order.get(n,0))):
                if source=="live" and now-self.last.get(name,0)<5000:
                    continue
                with readonly(path_for(self.home,name)) as events:
                    decision=self.point(name,events,source,now)
                    if not decision:
                        continue
                    at,seq=decision
                    try:
                        state=evidence.build_evidence(events,at,minutes=25,max_bytes=96000,
                                                      through_seq=seq,levels=self.creatures)
                    except ValueError:
                        continue
                    if (state.get("awaitingSample") or not state.get("level") or not state.get("maxHp")
                            or state.get("sampleAgeSec",0)>10
                            or state.get("playedSec",0)<60):
                        continue
                    sig=evidence.change_signature(state)
                    route=route_context(events,at,seq,after=self.routes.get(name,0)) if source=="live" else None
                    if route:
                        number,context=route
                        state["uncertainRoute"]=context
                        state["routeReview"]=1
                        # One forecast per question even if another observation
                        # arrives during its 15-second priority interval.
                        sig=hashlib.sha256(f"route/{number}".encode()).hexdigest()[:24]
                    if self.db.execute("SELECT 1 FROM study WHERE pilot=? AND signature=?",
                                       (pilot_id(name),sig)).fetchone():
                        if route:
                            self.routes[name]=number
                        continue
                    state=evidence.decision_view(state)
                    state["reviewVersion"]=6 if route else 5
                    if source=="live" and (prior:=self.reference(names,at,state)):
                        state["past180s"]=prior
                    body,digest=jev.payload(state,QUESTIONS)
                    if self.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='spend'").fetchone():
                        if self.db.execute("SELECT 1 FROM spend WHERE digest=?",(digest,)).fetchone():
                            continue
                    if route:
                        self.routes[name]=number
                    order[name]=now
                    return name,at,source,sig,state,digest,len(body)


def study_rows(db,names,start,end):
    labels={pilot_id(n):n for n in names}
    sql="""SELECT s.pilot,s.point,s.receipt,s.source,s.features,s.baseline,s.safeguards,
                s.observed,p.usd,p.result FROM study s JOIN spend p ON p.digest=s.digest
                WHERE s.receipt>? AND s.receipt<=? AND p.result IS NOT NULL ORDER BY s.receipt"""
    for pilot,at,stamp,source,features,baseline,flags,observed,cost,raw in db.execute(sql,(start,end)):
        if pilot not in labels:
            continue
        answer=json.loads(raw)
        # Running an earlier report after the study settled must not
        # reveal any of the outcome horizon that followed the cutoff.
        if at+scoring.HORIZON_MS>end:
            observed=None
        yield {"pilot":labels[pilot],"at":at,"stamp":stamp,"mode":source,
               "features":json.loads(features),"answers":answer["choices"],
               "baseline":json.loads(baseline),"safeguards":json.loads(flags),
               "observed":json.loads(observed) if observed else None,"pending":observed is None,
               "tokens":answer["tokens"],"usd":cost,"probabilities":answer.get("probabilities",{})}


def forecast_summary(rows):
    # Report the decision models independently of any game behaviour.
    # A successful forecast does not prove its action would have worked.
    report=scoring.scorecard(rows)
    report["pending"]=sum(r["pending"] for r in rows)
    report["censored"]=sum(not r["pending"] and r["observed"] is None for r in rows)
    for target in ("priority","bottleneck","test","preparation"):
        report[target]=dict(collections.Counter(r["answers"][target] for r in rows))
    return report


def status(home,names,start,end):
    """Offline. Count charges by receipt time, never by the replayed date."""
    path=home/"jev-usage.sqlite"
    if not path.is_file():
        return {"status":"absent"}
    with readonly(path) as db:
        if db.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('study','spend')").fetchone()[0]!=2:
            return {"status":"absent"}
        rows=list(study_rows(db,names,start,end))
    costs=sum((Decimal(r["usd"]) for r in rows),Decimal(0))
    live=[r for r in rows if r["mode"]=="live"]
    history=[r for r in rows if r["mode"]=="replay"]
    per={}
    for n in names:
        samples=[r for r in live if r["pilot"]==n]
        last=samples[-1] if samples else None
        per[n]={"live":len(samples),"replay":sum(r["pilot"]==n for r in history),
                "latest":utc(last["stamp"]) if last else None,
                "latestLagSec":round((end-last["stamp"])/1000,1) if last else None,
                "choices":last["answers"] if last else None,
                "safeguards":last["safeguards"] if last else None}
    return {"status":"reviewed" if rows else "idle","requests":len(rows),
            "inputTokens":sum(r["tokens"] for r in rows),"costUsd":str(costs),
            "extrapolatedDailyUsd":str(round(costs*86400000/max(1,end-start),6)),
            "pilots":per,"live":forecast_summary(live),"replay":forecast_summary(history),
            "delayed":len(rows)-len(live)-len(history)}

def emit(**record):
    print(as_json(record),flush=True)


def preview(home,names,creatures,now):
    with closing(sqlite3.connect(":memory:",isolation_level=None)) as db:
        init_study(db)
        flow=Stream(db,home,now,creatures)
        for name in names:
            point=flow.candidate([name],clock_ms(),False)
            if not point:
                emit(pilot=name,status="no-sample")
                continue
            _,_,_,_,state,_,size=point
            emit(pilot=name,status="preview",bytes=size,
                 features={k:state.get(k) for k in FEATURES},baseline=scoring.baseline(state))


def watch(home,names,creatures,key,deadline,*,origin,allow_replay=True):
    """Foreground study. No process, scheduler or saved key survives exit."""
    import fcntl
    lockpath=home/"jev-monitor.lock"
    with lockpath.open("a") as lock, closing(sqlite3.connect(
            home/"jev-usage.sqlite",timeout=10,isolation_level=None)) as db:
        try:
            fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise jev.ReviewError("A foreground study is already active") from None
        init_study(db)
        start=clock_ms()
        flow=Stream(db,home,start,creatures)
        levels=None if creatures is None else {wcid:fact["level"] for wcid,fact in creatures.items() if "level" in fact}
        last_active=start
        n=0
        cost=Decimal(0)
        ever=set()
        window=set()
        failures=0
        period=1500000
        due=start+period if origin is None else origin+((start-origin)//period+1)*period
        if origin is None and 0<due-deadline<1000:
            due=deadline
        next_status=start
        next_lookup=start
        next_settle=start
        checkpoint_backoff=0
        ready=0
        active=[]
        emit(status="started",end=utc(deadline),checkpoint=utc(due),target=str(jev.TARGET))
        while (now:=clock_ms())<deadline:
            if now>=next_lookup:
                active=active_names(home,names,now)
                next_lookup=now+4000
            if active:
                last_active=now
                ever.update(active)
                window.update(active)
            # A local server restart can span multiple 60s handshake
            # attempts. Keep the foreground window open without sending
            # requests until there are fresh pilot samples again.
            elif now-last_active>=300000:
                emit(status="pilots-ended")
                break
            if now>=next_settle:
                try:
                    settle(db,home,ever,levels,now)
                except sqlite3.OperationalError as err:
                    if not busy(err):
                        raise
                    emit(status="journal-busy")
                next_settle=now+10000
            if active and now>=due+3000 and now>=checkpoint_backoff:
                reviews=jev.checkpoint(home,sorted(window),due,key=key)
                emit(status="checkpoint",end=utc(due),pilots=reviews["expected"],
                     verified=reviews["reviewed"],onTime=reviews["onTimeReceipts"],
                     usd=reviews["newConfirmedUsd"])
                incomplete="Service unavailable" in reviews.get("warnings",[]) and all(
                    row["status"] in ("blocked","missing","reviewed") for row in reviews["campaigns"].values())
                if incomplete and now-due<240000:
                    checkpoint_backoff=clock_ms()+30000
                    ready=max(ready,checkpoint_backoff)
                    continue
                if incomplete:
                    # Preserve the missing coverage and resume at the
                    # next window. Never spend an accumulated allowance.
                    emit(status="checkpoint-unavailable",end=utc(due))
                elif any(row["status"] in ("unresolved","blocked","invalid-receipt")
                       for row in reviews["campaigns"].values()):
                    raise jev.ReviewError("Checkpoint blocked. Inspect the ledger before continuing")
                due+=period
                window=set(active)
                continue
            if now>=next_status and active:
                elapsed=(now-start)/1000
                emit(status="studying",active=len(active),reviews=n,usd=str(cost),
                     projectedDailyUsd=str(round(cost*86400/Decimal(str(elapsed)),4)) if elapsed>=60 else None)
                next_status=now+60000
            if active and now>=ready and deadline-now>=5000:
                review_start=clock_ms()
                try:
                    point=flow.candidate(active,review_start,allow_replay)
                except sqlite3.OperationalError as err:
                    if not busy(err):
                        raise
                    # No request has been sent. Retry local observation
                    # after a writer finishes its checkpoint.
                    emit(status="journal-busy")
                    ready=clock_ms()+3000
                    continue
                if point:
                    name,at,source,sig,state,digest,size=point
                    try:
                        result=jev.decide(home,state,key,questions=QUESTIONS,paced=True,
                                          review_start=review_start/1000)
                    except jev.PacingDelay as delay:
                        ready=clock_ms()+math.ceil(delay.seconds*1000)
                        if source=="live":
                            flow.checked.pop(name,None)
                            flow.last.pop(name,None)
                            if state.get("routeReview"):
                                flow.routes.pop(name,None)
                        continue
                    except (jev.ServiceUnavailable,TimeoutError,ConnectionError,http.client.HTTPException) as problem:
                        # No automatic POST replay. The ledger blocks the
                        # digest, and a reserved request keeps its full wait.
                        failures+=1
                        pending=db.execute("SELECT count(*) FROM spend WHERE result IS NULL AND time>=?",
                                           (start//1000,)).fetchone()[0]
                        if pending>=2:
                            raise jev.ReviewError("Repeated provider interruptions. Inspect reservations.") from None
                        ready=clock_ms()+min(180000,15000*2**min(4,failures-1))
                        emit(status="provider-interrupted",problem=type(problem).__name__,reserved=pending)
                        continue
                    failures=0
                    stamp=clock_ms()
                    register(db,name,at,source,sig,state,result,digest,stamp)
                    if not result.get("cached"):
                        n+=1
                        cost+=Decimal(result["usd"])
                        if n<=len(active) or n%25==0:
                            emit(status="receipt",review=n,pilot=name,source=source,
                                 tokens=result["tokens"],usd=result["usd"],
                                 choices=result["choices"],lagMs=stamp-now)
                    ready=math.ceil(1000*db.execute("SELECT ready FROM pace WHERE id=1").fetchone()[0])
                    continue
            # No accrued credit at idle. Re-check ownership and the deadline
            # while waiting, including when another reviewer spent the slot.
            remaining=min(deadline,next_lookup,next_status if active else deadline,
                          next_settle,ready if ready>now else now+1800,
                          due+3000 if active and due+3000>now else deadline)-clock_ms()
            time.sleep(max(.08,min(2,remaining/1000)))
        settle(db,home,ever,levels,clock_ms())
        if active and due<=deadline and due<=clock_ms()<due+300000:
            reviews=jev.checkpoint(home,sorted(window),due,key=key)
            emit(status="checkpoint",end=utc(due),pilots=reviews["expected"],verified=reviews["reviewed"],
                 onTime=reviews["onTimeReceipts"],usd=reviews["newConfirmedUsd"])
        emit(status="done",reviews=n,usd=str(cost))


def main():
    parser=argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
    parser.add_argument("ids",nargs="*")
    parser.add_argument("--active",action="store_true",help="Include all active autonomous campaigns under --home")
    parser.add_argument("--live",action="store_true",help="Private paid terminal session, otherwise one offline preview")
    parser.add_argument("--private-key-file",action="store_true",help="With --live only, read the owner's private ~/.openrouter_api_key")
    parser.add_argument("--home",type=Path,default=os.getenv("DERETH_HOME") or Path.home()/".local/share/dereth")
    duration=parser.add_mutually_exclusive_group()
    duration.add_argument("--minutes",type=float,default=25,help="Paid session duration, 1–1440 (default 25)")
    duration.add_argument("--until",type=int,metavar="SEC",help="Stop at a Unix second within the next 24 hours")
    parser.add_argument("--origin",type=int,metavar="SEC",help="Align the 25-minute checkpoints to this Unix second")
    parser.add_argument("--no-replay",action="store_true",help="Study fresh decisions only")
    args=parser.parse_args()
    if args.private_key_file and not args.live:
        parser.error("--private-key-file requires explicit --live")
    if bool(args.ids)==args.active:
        parser.error("Select campaign IDs or --active")
    if args.origin is not None and not 0<=args.origin<=time.time():
        parser.error("Use a past origin")
    if not 1<=args.minutes<=1440 or (args.until is not None and not 0<args.until-time.time()<=86400):
        parser.error("Use a finite study of up to 24 hours")
    os.umask(0o077)
    now=clock_ms()
    for name in args.ids:
        path_for(args.home,name)
    active=active_names(args.home,args.ids,now)
    if not active:
        raise jev.ReviewError("No active autonomous pilots")
    creatures=None
    if not args.live:
        return preview(args.home,active,creatures,now)
    key=jev.private_file_key() if args.private_key_file else jev.private_key()
    deadline=args.until*1000 if args.until else clock_ms()+int(args.minutes*60000)
    watch(args.home,args.ids,creatures,key,deadline,origin=args.origin*1000 if args.origin is not None else None,
          allow_replay=not args.no_replay)


if __name__=="__main__":
    try:
        main()
    except (KeyboardInterrupt,EOFError):
        sys.exit("Stopped")
    except jev.ReviewError as err:
        sys.exit(str(err))
    except sqlite3.OperationalError as err:
        sys.exit("Study stopped. Check reservations before resuming. "+getattr(err,"sqlite_errorname","SQLite"))
    except (OSError,sqlite3.Error,TypeError,ValueError,ArithmeticError,KeyError,http.client.HTTPException) as err:
        sys.exit("Study stopped. Check reservations before resuming. "+type(err).__name__)
