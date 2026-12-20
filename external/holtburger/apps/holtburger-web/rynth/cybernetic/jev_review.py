"""Opt-in, anonymised Jev reviews of measured campaign outcomes.

The decision model cannot issue gameplay orders. The on-disk ledger
contains only a digest, numeric usage and a fixed set of answer labels.
No saved credentials, free-form prompts or alternate providers.
"""
import argparse
import getpass
import stat
import warnings
import hashlib
import http.client
import json
import math
import os
import re
import socket
import sqlite3
import sys
import time
from contextlib import closing, contextmanager
from contextvars import ContextVar
from decimal import Decimal
from pathlib import Path

from review import review, utc

MODEL = "typesafe/jev-1.16"
CANONICAL = "typesafe/jev-1.16-20261216"
RATE = Decimal("0.000000021")
LIMIT = Decimal("11.30")
DAY = Decimal("0.20")
# One budget across every pilot and process using this study directory.
# Leave room for the short 25-minute checks and final in-flight request.
TARGET = Decimal("0.18")
HOURLY = DAY/24
# Larger than the complete 262,144-token input at the checked rate.
# An uncertain network result keeps this amount reserved.
RESERVE = Decimal("0.006")
QUESTIONS = {
    "priority": {
        "type": "choice",
        "instructions": "Which single practice change will most improve sustained level-appropriate encounters for this adventurer? Judge this game data only. Prefer survival, then successful near-level fights per minute. A large XP award from an overlevel attacker is not repeatable evidence.",
        "criteria": {
            "stay": "Keep hunting a safe, productive group of peers.",
            "relocate": "Seek a peer-rich area because too many targets are weak or no longer present.",
            "resupply": "Secure healing resources and recover before another serious hunt.",
            "withdraw": "Avoid pulls into crowds and shorten dangerous returns.",
            "repair": "Fix repeated navigation, combat or travel failures before further exploration.",
        },
    },
    "revisit": {"type": "choice", "instructions": "How should the most recent dungeon be treated?",
        "criteria": {"repeat": "Productive peer wins with a safe return, a candidate for a permitted portal tie.",
                     "defer": "Risk, a weak sample, or costs make a repeat questionable.",
                     "unseen": "No observed dungeon entry in this sample."}},
    "test": {"type": "choice", "instructions": "Which single controlled change is most informative to test next?",
        "criteria": {"peer_cluster": "Seek corroborated groups instead of individual sightings.",
                     "persist": "Retain or return to a proven group before accepting weaker alternatives.",
                     "escape": "Raise the exit reserve and avoid bringing another group into range.",
                     "kit": "Restock before the last healing charge is used.",
                     "path": "Avoid repeated failed approaches and improve tracking of arrivals.",
                     "collect": "Collect a larger sample first."}},
}


class ReviewError(Exception):
    pass


class ServiceUnavailable(ReviewError):
    """Temporary transport error. Never retry a submitted request."""


class PacingDelay(ReviewError):
    def __init__(self, seconds):
        self.seconds=max(0.1,float(seconds))
        super().__init__("Shared Jev spending pace reached")


def cadence(tokens, pilots=1):
    """Expected interval in seconds per active pilot at the current shared target."""
    if tokens<=0 or pilots<1:
        raise ValueError("Positive token count and active pilots required")
    return float(Decimal(str(tokens))*RATE*86400*pilots/TARGET)


def number(value):
    if type(value) in (int, float) and math.isfinite(value) and abs(value) < 10**10:
        return round(value, 3)


def snapshot(home, name, end, minutes):
    """Positive allow-list. Never pass through names, notes, IDs, poses, messages or item data."""
    levels = "observed"
    start = end - minutes*60000
    data = review(home, name, start, end, levels=levels)
    events, fights = data["events"], data["encounters"]
    state = {"minutes":minutes, "level":number(data["level"]), "band":"80 to 120 percent of character level",
             "xpPerPlayedMinute":round(events.get("xp",0)*60 / max(1, data["playedSec"])),
             **{k:number(fights.get(k)) for k in ("near","matched","below60","above120","medianLevel")},
             **{k:number(events.get(k,0)) for k in ("kills","death","likelyGapDeaths","dungeonEntries",
                "doorCrossings","journeysMeasured","journeysWithPeers","aurasActive","portalRecalls")}}
    path = home / name / "campaign.sqlite"
    with closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro", uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        rows = db.execute("""SELECT type,data FROM events WHERE time>? AND time<=? AND type IN
            ('sample','dungeon-result','journey-result','field-transit-result','mode-refused','door-blocked',
             'health-review','item-magic','field-lock','dungeon-plan','dungeon-phase','rest-result') ORDER BY seq""",
                          (start,end))
        failures = returns = 0
        trips = []
        for kind, raw in rows:
            e=json.loads(raw)
            if kind=="sample":
                state.update({k:number(e.get(k)) for k in ("hp","maxHp","stamina","maxStamina")})
                state["kitUses"] = number((e.get("pack") or {}).get("kitUses"))
            elif kind=="item-magic":
                state["itemSkill"]=number(e.get("current"))
                state["hasFocus"]=e.get("focus") is True
            elif kind=="health-review":
                state["vitaeMultiplier"]=number((e.get("vitae") or {}).get("multiplier",1))
                state["hpTarget"]=number(e.get("target"))
            elif kind=="dungeon-result" and e.get("entered") is True:
                state["lastDungeon"]={k:number(e.get(k)) for k in ("indoorKills","indoorXp","minHp","landingHp",
                    "exitHp","recallLoss","crowd","comparisonRate","previousRate","returnMs")}
                state["lastDungeon"].update({k:number((e.get("encounters") or {}).get(k)) for k in ("near","known")})
                state["lastDungeon"]["closeCall"]=e.get("closeCall") is True
            elif kind=="journey-result":
                trips.append({k:number(e.get(k,0)) for k in ("target","near","matched","duration","rate","previousRate")})
                failures+=int(e.get("reason") in ("no-match","stalled","reassess"))
            elif kind=="field-transit-result":
                failures+=int(e.get("reached") is False)
            elif kind in ("mode-refused","door-blocked"):
                failures+=1
            elif kind=="rest-result":
                returns+=1
        state.update(failedApproachesOrModes=failures,healthBreaks=returns,fieldTrips=trips[-3:])
    if not state.get("level") or not state.get("maxHp"):
        raise ReviewError("No measured character sample in this interval")
    return state


_connection = ContextVar("jev_connection",default=None)


@contextmanager
def exchange():
    """Reuse one TLS connection for the two preflight reads and one POST."""
    with closing(http.client.HTTPSConnection("openrouter.ai",timeout=18)) as link:
        token=_connection.set(link)
        try:
            yield
        finally:
            _connection.reset(token)


def request(path, key=None, body=None):
    # Never follow a redirect, inherit an endpoint, send an external
    # referer or include response text in an error.
    link=_connection.get()
    conn=link or http.client.HTTPSConnection("openrouter.ai", timeout=18)
    headers={"Accept":"application/json","Cache-Control":"no-cache"}
    if key:
        headers["Authorization"]="Bearer "+key
    if body:
        headers["Content-Type"]="application/json"
    try:
        conn.request("POST" if body else "GET", "/api/v1/"+path, body, headers)
        response=conn.getresponse()
        if response.status in (408,425,429,500,502,503,504,520,522,524):
            raise ServiceUnavailable("Jev service temporarily unavailable")
        if response.status!=200:
            raise ReviewError(f"OpenRouter {path} HTTP {response.status}")
        return json.loads(response.read(200000),parse_float=Decimal)
    except (socket.gaierror,ConnectionError,TimeoutError,http.client.HTTPException) as err:
        raise ServiceUnavailable("Jev transport unavailable") from err
    finally:
        if link is None:
            conn.close()


def check_discount(info):
    endpoints=info.get("endpoints",[])
    if info.get("id")!=MODEL or not endpoints:
        raise ReviewError("No matching Jev 1.16 endpoints")
    for row in endpoints:
        p=row.get("pricing",{})
        if (row.get("provider_name")!="TypeSafe" or Decimal(str(p.get("discount",0)))<Decimal("0.5")
                or Decimal(p["prompt"])!=RATE or Decimal(p["completion"])!=0
                or any(Decimal(str(v))!=0 for k,v in p.items() if k not in ("discount","prompt","completion"))):
            raise ReviewError("Discounted Jev rate not verified")
    if not any(p.get("tag")=="typesafe/zdr" and p.get("status")==0 for p in endpoints):
        # The discounted endpoint can be listed but temporarily offline.
        # No paid request has been reserved or sent at this point.
        if any(p.get("tag")=="typesafe/zdr" and type(p.get("status")) is int and
               p["status"]<0 for p in endpoints):
            raise ServiceUnavailable("Discounted Jev endpoint unavailable")
        raise ReviewError("No active zero-retention endpoint")


def check_budget(rows,now,account,*,paced=False):
    # SQL callers pass the same aggregates without loading historical receipts
    # for every request. Both resolved and uncertain charges count.
    def spent(since):
        if isinstance(rows,dict):
            return rows[since]
        return sum((Decimal(str(r["usd"])) for r in rows if r["time"]>=since),Decimal(0))
    use=account.get("usage")
    remaining=account.get("limit_remaining")
    # The account-wide usage_daily includes other applications sharing this
    # key. Enforce Jev's rolling daily cap from the private ledger below,
    # while still checking the key's reported lifetime usage and credit.
    if use is None or not 0<=Decimal(str(use))<=LIMIT-RESERVE or (
            remaining is not None and Decimal(str(remaining))<RESERVE):
        raise ReviewError("Key usage or remaining allowance prevents a paid call")
    if spent(0)+RESERVE>LIMIT or spent(now-86400)+RESERVE>DAY:
        raise ReviewError("Shared study budget exhausted")
    # A small checkpoint can still run when the research stream is at
    # its pace. Both paths obey the exact daily and lifetime ceilings.
    if spent(now-3600)>=HOURLY+(0 if paced else RESERVE):
        raise PacingDelay(30)


def parse_answer(answer, questions=QUESTIONS):
    # TypeSafe returns the dated slug for this model.
    if answer.get("model") not in (MODEL,CANONICAL):
        raise ReviewError("Unexpected model")
    if answer.get("provider")!="TypeSafe" or not re.fullmatch(
            r"gen-dec-[a-zA-Z0-9-]{5,90}",answer.get("id","")):
        raise ReviewError("Unexpected decision provider or receipt")
    if answer.get("truncated") or "error" in answer:
        raise ReviewError("Incomplete decision")
    usage=answer["usage"]
    tokens=usage.get("input_tokens")
    cost=Decimal(str(usage.get("cost")))
    if type(tokens)!=int or not 0<tokens<=262144 or not 0<cost<=RESERVE or abs(tokens*RATE-cost)>Decimal("0.000000001"):
        raise ReviewError("Billed rate could not be reconciled")
    choices={}
    probabilities={}
    for name,q in questions.items():
        item=answer["answers"][name]
        if item.get("type")!="choice" or item.get("choice") not in q["criteria"]:
            raise ReviewError("Unrecognized answer")
        choices[name]=item["choice"]
        dist=item.get("probabilities")
        if isinstance(dist,dict) and set(dist)==set(q["criteria"]) and all(
                type(p) in (int,float,Decimal) and 0<=p<=1 for p in dist.values()):
            values={label:round(float(p),6) for label,p in dist.items()}
            if abs(sum(values.values())-1)<=.02:
                probabilities[name]=values
    return {"tokens":tokens,"usd":str(cost),"choices":choices,
            **({"probabilities":probabilities} if probabilities else {})}


def payload(state, questions=QUESTIONS):
    body=json.dumps({"model":MODEL,"provider":{"zdr":True,"allow_fallbacks":False},
                     "state":state,"questions":questions},sort_keys=True,separators=(",",":"),allow_nan=False).encode()
    if len(body)>(8192 if questions is QUESTIONS else 112000):
        raise ReviewError("Oversized review")
    return body,hashlib.sha256(body).hexdigest()


def spending_windows(db,now):
    # The verified tariff is an integer number of nanodollars per token.
    # Sum integers, never binary floating point currency.
    amounts=db.execute("""SELECT coalesce(sum(n),0),
          coalesce(sum(CASE WHEN time>=? THEN n END),0),
          coalesce(sum(CASE WHEN time>=? THEN n END),0)
        FROM (SELECT time,cast(round(cast(usd AS REAL)*1000000000) AS INTEGER) n FROM spend)""",
                       (now-86400,now-3600)).fetchone()
    return {start:Decimal(n)/1000000000 for start,n in zip((0,now-86400,now-3600),amounts)}


def decide(home,state,key,*,questions=QUESTIONS,paced=False,review_start=None):
    body,digest=payload(state,questions)
    with exchange(),closing(sqlite3.connect(home/"jev-usage.sqlite",isolation_level=None,timeout=12)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("CREATE TABLE IF NOT EXISTS spend(digest TEXT PRIMARY KEY, time INTEGER, usd TEXT, result TEXT)")
        db.execute("CREATE TABLE IF NOT EXISTS pace(id INTEGER PRIMARY KEY, ready REAL, pending TEXT)")
        db.execute("INSERT OR IGNORE INTO pace VALUES(1,0,NULL)")
        db.execute("BEGIN IMMEDIATE")
        hit=db.execute("SELECT result FROM spend WHERE digest=?",(digest,)).fetchone()
        if hit:
            if hit[0] is None:
                raise ReviewError("Prior request unresolved, no replay")
            return {**json.loads(hit[0]),"cached":True}
        ready=db.execute("SELECT ready FROM pace WHERE id=1").fetchone()[0]
        start=time.time()
        if paced and start<ready:
            raise PacingDelay(ready-start)
        db.execute("COMMIT")
        # Avoid holding a write lock during network I/O. A competing
        # monitor may have reserved this digest or used our slot meanwhile.
        check_discount(request("models/"+MODEL+"/endpoints")["data"])
        account=request("key",key)["data"]
        db.execute("BEGIN IMMEDIATE")
        hit=db.execute("SELECT result FROM spend WHERE digest=?",(digest,)).fetchone()
        if hit:
            if hit[0] is None:
                raise ReviewError("Prior request unresolved, no replay")
            return {**json.loads(hit[0]),"cached":True}
        ready=db.execute("SELECT ready FROM pace WHERE id=1").fetchone()[0]
        stamp=time.time()
        if paced and stamp<ready:
            raise PacingDelay(ready-stamp)
        now=int(stamp)
        check_budget(spending_windows(db,now),now,account,paced=paced)
        db.execute("INSERT INTO spend VALUES(?,?,?,NULL)",(digest,now,str(RESERVE)))
        if paced:
            # A crash keeps both the worst-case charge and the wait.
            db.execute("UPDATE pace SET ready=?,pending=? WHERE id=1",
                       (stamp+float(RESERVE*86400/TARGET),digest))
        db.execute("COMMIT")
        result=parse_answer(request("decisions",key,body),questions)
        db.execute("BEGIN IMMEDIATE")
        db.execute("UPDATE spend SET usd=?,result=? WHERE digest=?",(result["usd"],json.dumps(result),digest))
        if paced:
            # Charge from the start of this review, including local
            # evidence gathering. Never bank idle time or count work
            # before another pilot's slot ended.
            interval=float(Decimal(result["usd"])*86400/TARGET)
            if review_start is not None and ready<=review_start<=start and start-review_start<interval:
                start=review_start
            db.execute("UPDATE pace SET ready=?,pending=NULL WHERE id=1 AND pending=?",
                       (start+interval,digest))
        db.execute("COMMIT")
        return result


def read_ledger(home):
    path=home/"jev-usage.sqlite"
    if not path.is_file():
        return {}
    with closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro",uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        return {digest:(stamp,Decimal(usd),result) for digest,stamp,usd,result
                in db.execute("SELECT digest,time,usd,result FROM spend")}


def totals(rows,now):
    data=list(rows.values())
    def money(since,confirmed):
        return sum((usd for at,usd,result in data if at>=since and bool(result)==confirmed),Decimal(0))
    day=money(now-86400,True)
    held_day=money(now-86400,False)
    billed=money(0,True)
    held=money(0,False)
    count=sum(at>=now-3600 for at,_,_ in data)
    hour=money(now-3600,True)
    return {"rollingDayLimit":str(DAY),"totalLimit":str(LIMIT),"pacedDailyTargetUsd":str(TARGET),
            "hourlyTargetUsd":str(TARGET/24),"confirmedLastHourUsd":str(hour),
            "lastHourExtrapolatedDailyUsd":str(24*hour),
            "requestsLastHour":count,"confirmedUsd":str(billed),"reservedUsd":str(held),
            "confirmedLast24hUsd":str(day),"reservedLast24hUsd":str(held_day),
            "remaining24hUsd":str(max(Decimal(0),DAY-day-held_day)),
            "remainingTotalUsd":str(max(Decimal(0),LIMIT-billed-held)),
            "unresolved":sum(result is None for _,_,result in data)}


def safeguards(state,choices):
    # Local evidence has priority over the advisory classification.
    flags=[]
    if state.get("kitUses")==0:
        flags.append("no-healing-charges")
    if state.get("death") or state.get("likelyGapDeaths"):
        flags.append("check-recovery")
    if state.get("lastDungeon",{}).get("closeCall"):
        flags.append("unsafe-return")
    if (choices["priority"]=="stay" and state.get("matched",0)>=4 and
            2*state["near"]<state["matched"]):
        flags.append("weak-encounter-mix")
    return flags


def checkpoint(home,names,end,minutes=25,key=None):
    """One closed window. Read-only by default. Never infer use from an unrelated bill."""
    if not 1<=minutes<=120 or end>int(time.time()*1000):
        raise ReviewError("Use a completed 1 to 120 minute window")
    ids=list(dict.fromkeys(names))
    if not ids or any(not re.fullmatch("[a-z][a-z0-9-]{0,38}",name) for name in ids):
        raise ReviewError("Invalid campaign IDs")
    report={}
    rows=read_ledger(home)
    attempted=set()
    timely=set()
    stop=None
    for name in ids:
        try:
            state=snapshot(home,name,end,minutes)
        except (ReviewError,sqlite3.Error):
            report[name]={"status":"no-sample"}
            continue
        _,digest=payload(state)
        if key and digest not in rows and not stop:
            try:
                ans=decide(home,state,key)
                if not ans.get("cached"):
                    attempted.add(digest)
            except ServiceUnavailable:
                stop="Service unavailable"
            except ReviewError as err:
                stop=str(err)
            except (ArithmeticError,KeyError,TypeError,ValueError,OSError,http.client.HTTPException,sqlite3.Error):
                stop="Provider or receipt unavailable. Check reservations before continuing."
            rows=read_ledger(home)
        if digest not in rows:
            report[name]={"status":"blocked" if stop else "missing"}
            continue
        stamp,cost,raw=rows[digest]
        if not raw:
            report[name]={"status":"unresolved","reservedUsd":str(cost)}
            continue
        result=json.loads(raw)
        choices=result["choices"]
        if (set(choices)!=set(QUESTIONS) or any(value not in QUESTIONS[q]["criteria"] for q,value in choices.items())
                or Decimal(result["usd"])!=cost):
            report[name]={"status":"invalid-receipt"}
            continue
        lag=stamp-end//1000
        if 0<=lag<=300:
            timely.add(digest)
        report[name]={"status":"reviewed","source":"new" if digest in attempted else "cache",
                      "receiptAt":utc(stamp*1000),"timing":"earlier-match" if lag<0 else
                      "on-time" if lag<=300 else "backfill","inputTokens":result["tokens"],
                      "receiptUsd":str(cost),"choices":choices,"safeguards":safeguards(state,choices)}
    now=int(time.time())
    budget=totals(rows,now)
    reviewed=sum(r["status"]=="reviewed" for r in report.values())
    warnings=[]
    if stop:
        warnings.append(stop)
    if reviewed<len(ids):
        warnings.append("Review coverage incomplete")
    if any(r.get("timing")=="backfill" for r in report.values()):
        warnings.append("Review completed over five minutes late")
    if budget["unresolved"]:
        warnings.append("Unverified requests remain reserved")
    if (min(Decimal(budget[k]) for k in ("remainingTotalUsd","remaining24hUsd"))<RESERVE or
            Decimal(budget["confirmedLastHourUsd"])>=HOURLY):
        warnings.append("Local spend ceiling or hourly pace reached")
    return {"model":MODEL,"inputUsdPerMillion":str(RATE*1000000),"discountRequired":.5,
            "end":utc(end),"minutes":minutes,"nextDue":utc(end+minutes*60000),
            "checkedAt":utc(now*1000),"reviewed":reviewed,"expected":len(ids),
            "complete":reviewed==len(ids),"newRequests":len(attempted),
            "onTimeReceipts":len(timely),
            "onTimeUsd":str(sum((rows[d][1] for d in timely),Decimal(0))),
            "newConfirmedUsd":str(sum((rows[d][1] for d in attempted),Decimal(0))),
            "warnings":warnings,"spending":budget,"campaigns":report}


def checked_key(key):
    if not re.fullmatch(r"sk-or-v1-[0-9a-f]{64}",key):
        raise ReviewError("Invalid credential format")
    return key


def private_bytes(path,limit):
    """Read a small owner-only, single-link regular file without following a symlink."""
    os.umask(0o077)
    try:
        fd=os.open(path, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
        try:
            info=os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid()
                    or stat.S_IMODE(info.st_mode) not in (0o400,0o600)
                    or info.st_nlink!=1 or info.st_size>limit):
                raise ReviewError("Use a private, owner-only credential file (mode 0600)")
            data=os.read(fd,limit+1)
            if len(data)!=info.st_size:
                raise ReviewError("Credential file changed during read")
        finally:
            os.close(fd)
        return data
    except OSError:
        raise ReviewError("Private credential file unavailable or invalid") from None


def private_file_key():
    """The optional local launcher passes a flag, never the credential."""
    try:
        data=private_bytes(Path.home()/".openrouter_api_key",256)
        return checked_key(data.decode("ascii").removesuffix("\n"))
    except UnicodeError:
        raise ReviewError("Private credential file unavailable or invalid") from None


def private_key():
    if not sys.stdin.isatty():
        raise ReviewError("A private terminal is required")
    os.umask(0o077)
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            return checked_key(getpass.getpass("OpenRouter key (hidden) "))
        except (getpass.GetPassWarning,OSError,EOFError):
            raise ReviewError("A private terminal with hidden input is required") from None


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home",type=Path,default=os.getenv("DERETH_HOME") or Path.home()/".local/share/dereth")
    parser.add_argument("--live",action="store_true",help="Prompt on a local terminal for an OpenRouter key")
    args=parser.parse_args()
    os.umask(0o077)
    key=private_key() if args.live else None
    print("Enter campaign ID, UTC end second and minutes (default 25). Enter quit to exit.")
    while True:
        try:
            line=input("review> ").split()
            if line==["quit"]: return
            if len(line)>=3 and line[0]=="window":
                print(json.dumps(checkpoint(args.home,line[2:],int(line[1])*1000,key=key),sort_keys=True))
                continue
            if line==["usage"] and key:
                account=request("key",key)["data"]
                used=Decimal(str(account["usage"]))
                print("Key usage (USD)",str(used) if 0<=used<=LIMIT else "above display range")
                continue
            if not (1<=len(line)<=3 and re.fullmatch("[a-z][a-z0-9-]{0,38}",line[0])):
                print("Invalid input")
                continue
            minutes=int(line[2]) if len(line)>2 else 25
            if not 1<=minutes<=120:
                raise ReviewError("Review from 1 to 120 minutes")
            end=int(line[1]) if len(line)>1 else int(time.time())
            state=snapshot(args.home,line[0],end*1000,minutes)
            print(json.dumps(decide(args.home,state,key) if key else state,sort_keys=True))
        except (KeyboardInterrupt,EOFError):
            return
        except ReviewError as err:
            print(str(err))
        except Exception as err:
            print("Review unavailable",type(err).__name__)
            if args.live: return


if __name__=="__main__":
    try:
        main()
    except ReviewError as err:
        sys.exit(str(err))
