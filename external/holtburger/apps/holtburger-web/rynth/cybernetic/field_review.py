"""Read-only field replay for the Rynth overseer. No controls or model requests."""
import argparse
from collections import Counter, defaultdict
from decimal import Decimal
import hashlib
import heapq
import json
from math import dist, floor, isfinite
import os
from pathlib import Path
import sqlite3
import time

from jev_diagnostics import _select
from jev_field import path_for, pilot_id, readonly, study_rows
from jev_outcomes import MAX_GAP_MS, scorecard
from review import ExecutionReview, boundary, utc, waypoint


WINDOW = 25 * 60_000
BREAKS = {"run", "controller-build", "session", "disconnect", "refresh", "end", "pause", "death", "respawn"}
EVENTS = BREAKS | {"sample", "aura-result", "journey", "journey-result", "journey-arrival", "journey-rest",
                   "journey-resume", "experiment-result", "outcome", "decision", "combat-yield",
                   "route-choice", "retreat", "retreat-end", "detour", "portal-detour",
                   "door-blocked", "fixture-detour", "journey-detour", "arrival", "clock-hold"}
REASONS = {"stalled", "measured", "depleted", "fatigue", "withdrawal", "left", "recovered",
           "upgrade", "reassess", "session", "sampled", "below-level", "interrupted", "death", "no-match"}


def number(x):
    return type(x) in (int, float) and isfinite(x)


def node(sample):
    """Quantize actual outdoor observations, keeping different elevations apart."""
    point = waypoint(sample)
    z = (sample.get("pose") or {}).get("z")
    if point and number(z):
        return floor(point[0]/12), floor(point[1]/12), floor(z/4)


def ready(s):
    pack = s.get("pack") or {}
    return (all(number(s.get(k)) for k in ("hp", "maxHp", "stamina", "maxStamina"))
            and all(number(pack.get(k)) for k in ("kitUses", "burdenPercent"))
            and s["maxHp"] > 0 and s["hp"] >= .75*s["maxHp"]
            and s["maxStamina"] > 0 and s["stamina"] >= .35*s["maxStamina"]
            and pack["kitUses"] >= 3 and 0 < pack["burdenPercent"] <= 100
            and not (s.get("combat") or {}).get("locked") and not s.get("held"))


class Tracks:
    """Only consecutive witnessed walks create arcs. No implicit reverse travel."""
    def __init__(self):
        self.incoming = defaultdict(dict)
        self.positions = {}
        self.last = None

    def observe(self, wall, at, sample):
        key = node(sample)
        old = self.last
        self.last = None
        if key is None or not number(at) or sample.get("held"):
            return None
        xy = waypoint(sample)
        self.positions[key] = xy
        self.last = wall, at, key, xy
        if old is None:
            return None
        stamp, tick, prev, point = old
        length = dist(point, xy)
        if not (0 < wall-stamp <= MAX_GAP_MS and 0 < at-tick <= MAX_GAP_MS
                and length <= min(60, 4 + .012*(at-tick)) and abs(key[2]-prev[2]) <= 3):
            return None
        if prev != key:
            self.incoming[key][prev] = length
        return length

    def remaining(self, center):
        # Reverse Dijkstra seeded only by actual visits inside the 72 m arrival circle.
        costs = {p: 0 for p, xy in self.positions.items() if dist(xy, center) <= 72}
        queue = [(0, p) for p in costs]
        heapq.heapify(queue)
        while queue:
            cost, p = heapq.heappop(queue)
            if cost != costs[p]:
                continue
            for previous, length in self.incoming.get(p, {}).items():
                candidate = cost + length
                if candidate < costs.get(previous, float("inf")):
                    costs[previous] = candidate
                    heapq.heappush(queue, (candidate, previous))
        return costs


class Journey:
    def __init__(self, plan, tracks):
        self.key = plan["key"]
        self.center = plan["center"]
        self.start = self.best = plan["metres"]
        self.closest = self.start
        self.changed = plan["at"]
        # Freeze evidence at departure. Later legs cannot certify an earlier detour.
        self.costs = tracks.remaining(self.center)
        self.first_cost = self.best_cost = None
        self.last_goal = self.warning = self.arrival = None
        self.pairs = set()
        self.exits = set()
        self.area = None
        self.failed = set()
        self.counts = Counter()
        self.walked = 0
        self.retreat = self.rest = self.errand = False
        self.recovering = bool(plan.get("recovering"))
        self.obstacles = Counter()

    def interrupt(self, at):
        self.changed = at
        self.last_goal = None
        self.pairs.clear()
        self.counts["recentRepeats"] = 0

    def observe(self, s, length):
        if self.arrival is not None:
            return
        xy, at = waypoint(s), s["at"]
        if self.counts["samples"] and length is not None:
            self.walked += length
        here = square(xy) if xy else None
        if self.area and here and length is not None and self.area != here:
            self.exits.add((self.area, here))
        self.area = here
        if not xy or length is None or not ready(s) or self.rest or self.retreat or self.errand:
            self.interrupt(at)
            if not xy:
                return
        self.counts["samples"] += 1
        remaining = dist(xy, self.center)
        self.closest = min(self.closest, remaining)
        cost = self.costs.get(node(s))
        if cost is not None:
            self.counts["pathSamples"] += 1
            if self.first_cost is None:
                self.first_cost = self.best_cost = cost
            elif cost <= self.best_cost - 12:
                self.best_cost = cost
                self.changed = at
                self.counts["recentRepeats"] = 0
        if remaining <= self.best - 12:
            self.best = remaining
            self.changed = at
            self.counts["recentRepeats"] = 0
        # A warning is an offline hypothesis. Unknown paths never authorize a turn.
        if self.warning or self.recovering or remaining <= 72 or at-self.changed < 30000:
            return
        if self.counts["recentRepeats"] >= 2:
            self.warning = "repeat", at
        elif remaining >= self.closest + 36:
            self.warning = "drift", at

    def event(self, kind, e, levels):
        if kind == "journey-arrival" and e.get("key") == self.key:
            self.arrival = e["at"]
        elif kind == "combat-yield" and e.get("gain", 0) > 0:
            level, creature = e.get("level"), e.get("creatureLevel") if levels == "observed" else levels.get(e.get("wcid"))
            if type(level) is not int or level <= 0 or type(creature) is not int or creature <= 0 or e.get("creatureLevel", creature) != creature:
                self.counts["unmatched"] += 1
            elif 4*level <= 5*creature <= 6*level:
                self.counts["near"] += 1
                if self.arrival is not None:
                    self.counts["afterArrival"] += 1
        elif self.arrival is None:
            if kind in ("journey-rest", "journey-resume"):
                self.rest = kind == "journey-rest"
                self.interrupt(e["at"])
            elif kind in ("retreat", "retreat-end"):
                self.retreat = kind == "retreat"
                self.interrupt(e["at"])
            elif kind == "decision":
                self.errand = e.get("kind") != "scout"
                if self.errand:
                    self.interrupt(e["at"])
            elif kind in ("detour", "portal-detour", "door-blocked", "fixture-detour", "journey-detour"):
                self.obstacles[kind] += 1
            elif kind == "experiment-result" and e.get("name") == "journey" and e.get("outcome") == "success":
                self.counts["steps"] += 1
                self.counts["negative"] += e.get("reward", 0) < 0
            elif kind == "outcome":
                outcome = e.get("outcome")
                if outcome in ("timeout", "blocked", "unreachable"):
                    self.obstacles[outcome] += 1
                    if e.get("key") and not self.errand:
                        self.failed.add(e["key"])
                goal = e.get("key") if outcome == "success" and not self.errand else None
                if goal in self.failed:
                    self.failed.remove(goal)
                    self.obstacles["successfulRetry"] += 1
                if self.last_goal and goal:
                    pair = self.last_goal, goal
                    if pair in self.pairs:
                        self.counts["repeats"] += 1
                        self.counts["recentRepeats"] += 1
                    self.pairs.add(pair)
                self.last_goal = goal

    def finish(self, e):
        arrived = self.arrival is not None
        reason = e.get("reason")
        duration = e["duration"]
        travel = e.get("travelMs", duration if not arrived else None)
        signal, when = self.warning or (None, None)
        until = self.arrival if arrived else e["at"]
        return dict(reason=reason if reason in REASONS else "other", arrived=arrived,
                    playedSec=round(duration/1000, 1),
                    approachSec=round(travel/1000, 1) if number(travel) else None,
                    postArrivalSec=round((duration-travel)/1000, 1) if arrived and number(travel) else None,
                    cooldownSec=e["wait"]/1000 if number(e.get("wait")) else None,
                    startM=round(self.start, 1), closestM=round(self.closest, 1),
                    endM=round(e["remaining"], 1) if number(e.get("remaining")) else None,
                    walkedM=round(self.walked, 1), distinctExits=len(self.exits), obstacles=dict(self.obstacles),
                    pathGainM=round(self.first_cost-self.best_cost, 1) if self.first_cost is not None else None,
                    signal=signal, leadSec=round((until-when)/1000, 1) if when is not None else None,
                    **{k:self.counts[k] for k in ("samples", "pathSamples", "steps", "negative", "repeats",
                                                 "near", "afterArrival", "unmatched")})


def option(e, which):
    return e.get(which), e.get(which+"Via")


def square(xy):
    return "field:%d,%d" % (floor(xy[0]/144), floor(xy[1]/144))


class Exploration:
    """Replay one ordinary scout choice on a witnessed return to a familiar area."""
    def __init__(self):
        self.offered = {}
        self.walked = set()
        self.previous = self.sample = None
        self.visit = self.trial_until = 0

    def observe(self, sample, length):
        self.sample = sample
        xy = waypoint(sample)
        here = square(xy) if xy else None
        if length is None:
            self.offered.clear()
        elif self.previous and here and here != self.previous:
            self.walked.add((self.previous, here))
            self.visit += 1
        self.previous = here

    def consider(self, event):
        at = event["at"]
        if event.get("trial") and event.get("applied"):
            self.trial_until = at + WINDOW
        if event.get("scope") != "scout":
            return
        s = self.sample
        here = event.get("here")
        if (event.get("guard") or not s or not ready(s) or not 0 <= at-s["at"] <= MAX_GAP_MS
                or not here or here != self.previous or not event.get("level")
                or event["level"] != s.get("level")):
            return "protected"
        base, via = option(event, "baseline")
        rows = event.get("options", [])
        chosen = next((r for r in rows if (r.get("key"),r.get("via")) == (base,via)), None)
        if not chosen or event.get("mode") != "shadow" or option(event, "actual") != (base,via):
            return "ineligible"
        exits = []
        for r in rows:
            key = r.get("key")
            if (not key or key in (here, base) or r.get("safe") is not True or r.get("excluded")
                    or r.get("attempts") != 0 or r.get("loop") or r.get("eligibleTrial") is False
                    or (here, key) in self.walked or not (0 < (r.get("estimatedMs") or 0) <= 10800)):
                continue
            identity = (here, key, r.get("via"), s["level"])
            first = self.offered.setdefault(identity, self.visit)
            if self.visit >= first + 2:
                exits.append(r)
        if not exits:
            return "noReturnExit"
        # Respect the same poor-route or empty-loop gate as compareRoutes.
        # Never displace an existing recommendation or a proven productive choice.
        loop = chosen.get("loop") or {}
        poor = chosen.get("resolved", 0) >= 2 and chosen.get("productive") == 0
        if (not (poor or loop.get("near") == 0) or option(event, "suggested") != (base,via)
                or event.get("reason") == "trial-cooldown" or at < self.trial_until):
            return "held"
        self.trial_until = at + WINDOW
        # Index within the already screened options. Keep place IDs private.
        return rows.index(min(exits, key=lambda r:r["estimatedMs"]))


def replay(rows, start, levels):
    """Rows include bounded warm-up history. Count results by receipt in (start, end]."""
    tracks, exploration = Tracks(), Exploration()
    execution = ExecutionReview()
    route = Counter()
    trips, probes = [], []
    trip = None
    interrupted = 0
    for seq, wall, kind, e in rows:
        current = wall > start
        execution.add(kind, e, current)
        if kind in BREAKS:
            if trip and current:
                interrupted += 1
            trip = None
            cooldown = exploration.trial_until
            tracks, exploration = Tracks(), Exploration()
            exploration.trial_until = cooldown
            continue
        if kind in ("arrival", "clock-hold"):
            tracks.last = exploration.sample = None
            exploration.offered.clear()
            continue
        if kind == "sample":
            length = tracks.observe(wall, e["at"], e)
            exploration.observe(e, length)
            if trip:
                trip.observe(e, length)
        elif kind == "journey":
            if trip and current:
                interrupted += 1
            trip = Journey(e, tracks)
        elif kind == "journey-result":
            if current:
                if trip and e.get("key") == trip.key:
                    trips.append({"end":utc(wall), **trip.finish(e)})
                else:
                    interrupted += 1
            trip = None
        elif kind == "route-choice":
            suggestion = exploration.consider(e)
            if not current:
                continue
            route["choices"] += 1
            route["disagree"] += option(e, "baseline") != option(e, "suggested")
            route["insufficient"] += e.get("reason") == "insufficient-evidence"
            if e.get("guard"):
                route["guarded"] += 1
            if e.get("scope") == "scout":
                route["scouts"] += 1
                others = [r for r in e.get("options", []) if
                          (r.get("key"), r.get("via")) != option(e, "baseline") and not r.get("excluded")]
                route["withHistory"] += any(r.get("attempts", 0) > 0 for r in others)
                route["supported"] += any(r.get("supported") and r.get("safe") for r in others)
                if type(suggestion) is int:
                    probes.append({"time":utc(wall), "optionIndex":suggestion})
                    route["proposed"] += 1
                else:
                    route[suggestion] += 1
        elif trip:
            trip.event(kind, e, levels)
    return {"trips":trips, "open":int(trip is not None), "incomplete":interrupted,
            "routes":dict(route), "probes":probes, "execution":execution.summary()}


def route_link(events, at, signature):
    # jev_field.Stream signs the campaign sequence, not a timestamp or a destination.
    for seq, data in events.execute("""SELECT seq,data FROM events WHERE type='route-choice'
            AND time BETWEEN ? AND ? ORDER BY seq DESC""", (at-15000, at)):
        if hashlib.sha256(f"route/{seq}".encode()).hexdigest()[:24] != signature:
            continue
        e = json.loads(data)
        scope = e.get("scope")
        return dict(scope=scope if scope in {"field","town","buyer","dungeon","scout"} else "other",
                    continuation=e.get("continuation") if type(e.get("continuation")) is bool else None,
                    guarded=bool(e.get("guard")),
                    suggestedChange=option(e,"suggested") != option(e,"baseline"),
                    actualChange=option(e,"actual") != option(e,"baseline"))


def observer(home, name, events, start, end):
    path = home/"jev-usage.sqlite"
    if not path.is_file() or path.is_symlink():
        return {"status":"absent"}
    with readonly(path) as ledger:
        ledger.execute("BEGIN")
        if ledger.execute("""SELECT count(*) FROM sqlite_master WHERE type='table'
                          AND name IN ('study','spend')""").fetchone()[0] != 2:
            return {"status":"absent"}
        rows = [r for r in study_rows(ledger, [name], start, end) if r["mode"] == "live"]
        selected, counts = _select(rows)
        scored = {id(r) for r in selected}
        links = []
        missing = 0
        for r in rows:
            if r["features"].get("routeReview") != 1:
                continue
            signatures = ledger.execute("""SELECT signature FROM study WHERE pilot=? AND source='live'
                        AND point=? AND receipt=?""", (pilot_id(name),r["at"],r["stamp"])).fetchall()
            link = route_link(events, r["at"], signatures[0][0]) if len(signatures) == 1 else None
            if link is None:
                missing += 1
                continue
            priority = r["answers"].get("priority")
            peer = (r["observed"] or {}).get("peer")
            risk = (r["observed"] or {}).get("risk")
            links.append(dict(**link, time=utc(r["at"]), safeguard=bool(r["safeguards"]),
                              priority=priority if priority in {"stay","relocate","resupply","withdraw","repair"} else None,
                              paired=id(r) in scored and peer in ("success","miss"),
                              loss=risk=="loss" if id(r) in scored and risk in ("loss","safe") else None,
                              forecastWin=r["answers"].get("peer") == "success",
                              localWin=r["baseline"].get("peer") == "success",
                              observedWin=peer == "success" if peer in ("success","miss") else None,
                              usd=str(Decimal(r["usd"]))))
    # Select disjoint outcomes before considering any recommendation or subgroup.
    scores = scorecard(selected)
    def paired(task):
        metric = scores[task]
        result = {"n":metric["n"], "jevCorrect":sum(metric["correct"].values()),
                  "localCorrect":sum(metric["baselineCorrect"].values())}
        if task == "risk":
            # All-safe predictions can look accurate while missing every loss.
            result["losses"] = metric["classes"]["loss"]
            for name, key in (("jev", "correct"), ("local", "baselineCorrect")):
                result[name+"Missed"] = result["losses"] - metric[key]["loss"]
                result[name+"FalseAlarms"] = metric["classes"]["safe"] - metric[key]["safe"]
        return result
    return {"status":"reviewed" if rows else "idle", "receipts":len(rows),
            "liveUsd":str(sum((Decimal(r["usd"]) for r in rows), Decimal(0))),
            "pending":counts["pending"], "censored":counts["censored"], "overlap":counts["overlap"],
            "peer":paired("peer"), "risk":paired("risk"), "progress":paired("progress"),
            "links":links, "unlinked":missing}


def report(home, name, start, end):
    if not 0 < end-start <= 6*WINDOW:
        raise ValueError("Use a positive interval of at most 150 minutes")
    levels = "observed"
    with readonly(path_for(home,name)) as db:
        db.execute("BEGIN")
        before, through = boundary(db, start-2*WINDOW), boundary(db, end)
        marks = ",".join("?" for kind in EVENTS)
        rows = db.execute(f"""SELECT seq,time,type,data FROM events
                          WHERE seq>? AND seq<=? AND time<=? AND type IN ({marks})
                          ORDER BY seq""", (before, through, end, *EVENTS))
        result = replay(((i,w,k,{} if k in BREAKS else json.loads(d)) for i,w,k,d in rows), start, levels)
        try:
            result["observer"] = observer(home, name, db, start, end)
        except (sqlite3.Error, ValueError, KeyError, TypeError, OSError, ArithmeticError):
            # A missing or unreadable ledger cannot establish zero spend.
            result["observer"] = {"status":"unavailable"}
    return dict(start=utc(start), end=utc(end), **result)


def compact(result):
    trips = result["trips"]
    observer_data = result["observer"]
    summary = {k:v for k,v in observer_data.items() if k not in ("links","progress")}
    if "links" in observer_data:
        summary["linkedRoutes"] = len(observer_data["links"])
        candidates = [r for r in observer_data["links"] if r.get("continuation") is True]
        summary["continuations"] = {"reviewed":len(candidates),
                                    "guarded":sum(r["guarded"] for r in candidates),
                                    "safeguards":sum(r["safeguard"] for r in candidates),
                                    "riskObserved":sum(r.get("loss") is not None for r in candidates),
                                    "losses":sum(r.get("loss") is True for r in candidates),
                                    "paired":sum(r["paired"] for r in candidates)}
    evidence = result.get("execution", {})
    timing = evidence.get("latencyUpperMs", {})
    return {"completed":len(trips), "open":result["open"], "incomplete":result["incomplete"],
            "arrived":sum(t["arrived"] for t in trips),
            "stalled":sum(t["reason"] == "stalled" for t in trips),
            "signals":dict(Counter(t["signal"] for t in trips if t["signal"])),
            "warnedArrivals":sum(t["arrived"] and bool(t["signal"]) for t in trips),
            "noKnownPath":sum(t["pathSamples"] == 0 for t in trips),
            "routes":result["routes"], "observer":summary,
            "execution":{**{k:evidence[k] for k in ("observedMs","readyMsPerMinute","auras","scoutDecisionMs")
                            if k in evidence}, "handoff":timing.get("handoff"), "scoutGap":timing.get("scoutGap"),
                         "counts":{k:n for k,n in evidence.get("counts",{}).items()
                                   if k in ("handoffs","guarded","starvations","cycles","earlyReceipts",
                                            "blockedWalks","interruptions","walkStillMs","gapMs","movingReplans")},
                         "waitMs":{k:n for k,n in evidence.get("phaseMs",{}).items()
                                   if k in ("ready","unknown","receipt","settling","noRoute","cooldown","error",
                                            "trade","equipment","travel","submission","confirmation","registry")}}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pilot")
    parser.add_argument("--home", type=Path, default=os.getenv("DERETH_HOME") or Path.home()/".local/share/dereth")
    parser.add_argument("--minutes", type=int, default=25)
    parser.add_argument("--end", type=int, default=int(time.time()), help="UTC Unix end second")
    args = parser.parse_args()
    if not 1 <= args.minutes <= 150 or not 0 < args.end <= time.time():
        parser.error("Choose a completed interval of 1 to 150 minutes")
    try:
        data = report(args.home, args.pilot, args.end*1000-args.minutes*60000, args.end*1000)
        print(json.dumps(data, allow_nan=False, indent=2))
    except Exception as exc:
        parser.exit(1, "Field review unavailable (" + type(exc).__name__ + ").\n")
