"""One read-only, shareable field report for a UTC interval of local gameplay.

An event belongs to the interval in which its receipt was journaled. Played
time comes from adjacent samples, not the process clock. No login data,
character names, chat, spawn identities or positions are exported.
"""
from argparse import ArgumentParser
from collections import Counter, deque
from contextlib import closing
from datetime import datetime, timezone
import json
from math import dist, isfinite
import os
from pathlib import Path
import re
import sqlite3
from statistics import median
import time


def utc(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec="seconds")


def waypoint(s):
    p = s.get("pose") or {}
    c = p.get("objCellId", 0)
    if not 1 <= (c & 65535) <= 64 or not all(isinstance(p.get(k), (float, int)) and isfinite(p[k]) for k in ("x", "y")):
        return None
    return ((c >> 24) * 192 + p["x"], ((c >> 16) & 255) * 192 + p["y"])


def include(row, fields):
    return {k: row[k] for k in fields.split() if row.get(k) is not None}


def boundary(db, ms):
    row = db.execute("SELECT seq FROM events WHERE time<=? ORDER BY seq DESC LIMIT 1", (ms,)).fetchone()
    return row[0] if row else 0


def journal(db, before, through):
    """Read the opening counters and a fixed prefix, even with a writer."""

    def last(types):
        marks = ",".join(["?"] * len(types))
        entry = db.execute(f"""SELECT type,data,time FROM events
            WHERE seq<=? AND type IN ({marks}) ORDER BY seq DESC LIMIT 1""", (before, *types)).fetchone()
        if entry and entry[0] == "health-review":
            return entry[0], {**json.loads(entry[1]),"wall":entry[2]}
        return (entry[0], json.loads(entry[1])) if entry else ("", {})

    prior = {key: last(key.split()) for key in ("sample", "activity session", "xp", "controller-build",
                                                "run", "health-review death")}
    rows = db.execute("""SELECT time,type,data FROM events WHERE seq>? AND seq<=? AND type IN
        ('controller-build','session','run','disconnect','error','death','respawn','arrival','pause','end','clock-hold',
         'activity','sample','xp','field-lock','hunt-result','outcome','decision','combat-yield',
         'departure','departure-result','detour','issue','confirmed','unconfirmed','development',
         'dungeon-review','dungeon-plan','dungeon-phase','dungeon-gate','dungeon-result','vital-query','health-review',
         'trophy-pickup','trophy-result','field-detour','journey-detour','field-divert','continue-errand','field-alert',
         'interior-contact','interior-reserve','interior-release','journey-contract','field-rescue','field-release',
         'surface-exit','contract-completed','contract-accepted','contract-wait','journey-contact',
         'broker-progress','broker-payout','broker-finished',
         'magic-link','magic-recall','magic-fallback','portal-yield','aura-result','skill-trained','magic-cancel',
         'item-magic','revitalize-result','stamina-demand',
         'door-appraisal','door-check','door-reposition','door-backout','door-backout-end',
         'shop-reroute','shop-approach-ended','dungeon-release','dungeon-rest','dungeon-recovery','loot-limit',
         'dungeon-escape','dungeon-wait','dungeon-group','portal-reposition','dungeon-rest-extended',
         'dungeon-refusal','dungeon-contact','dungeon-no-path','portal-detour','supply-return','encounter-review',
         'field-hop','field-hop-end','field-scan','approach-adjust','door-continue','sea-boundary','fixture-detour',
         'door-avoid','door-crossed','retreat-xp','rest-probe','fatigue','fatigue-end','journey','journey-arrival','journey-result','journey-defer-shop',
         'field-transit-plan','field-transit-result','journey-rest','journey-resume',
         'experiment-result','comparison-start','comparison-result','comparison-censored','supply-outcome','supply-search','kit-exhausted',
         'kit-reserve','stamina-rest','posture-unavailable','door-blocked','diagnostic','load-hold','load-clear','refresh','mode-refused','retreat','retreat-end','shop-quote',
         'rest-result','continue-rest','approach-step','repeated-pull','retreat-stall','retreat-loot','retire-trail','defer-sale')
        ORDER BY seq""", (before, through))
    return prior, ((wall, kind, json.loads(raw)) for wall, kind, raw in rows)


def encounter_quality(pairs, awards):
    """Each pair uses the character level at the time of the XP receipt."""
    ratios = [creature/player for player, creature in pairs]
    near = sum(.8 <= r <= 1.2 for r in ratios)
    return {"matched":len(pairs), "unmatched":awards-len(pairs), "near":near,
            "nearPercent":round(100*near/len(pairs), 1) if pairs else None,
            "below60":sum(r < .6 for r in ratios), "above120":sum(r > 1.2 for r in ratios),
            "medianLevel":median(c for _,c in pairs) if pairs else None,
            "meanRatio":round(sum(ratios)/len(ratios), 3) if pairs else None,
            "levels":dict(sorted(Counter(c for _,c in pairs).items()))}


SCOUT_METRES = tuple(kind + suffix for kind in ("scout", "journey")
                     for suffix in ("M", "RepeatM", "TurnM"))


class ExecutionReview:
    """Difference per-login counters. Historical decision times are on a
    coarser played clock and are never folded into command latency."""
    phases = ("moving ready recovery receipt trade equipment travel casting equip restore configuration submission "
              "registry confirmation Combat Loot Supplies Vitals Unwedge Advancement portal "
              "door settling cooldown noRoute error unknown").split()
    keys = ("commands stillMs walkStillMs gapMs starvations cycles prepared discarded matched earlyReceipts movingReplans "
            "handoffs guarded interruptions repeatedOrders rejected blockedWalks").split()
    bounds = (50, 100, 200, 300, 500, 750, 1000, 2000, 5000, 10000, ">10000")

    def __init__(self, prior=None):
        self.prev = prior
        self.times, self.counts, self.aura = Counter(), Counter(), Counter()
        self.hist = {k:Counter() for k in ("dispatch", "command", "handoff", "scoutGap")}
        self.scout = self.finished = None
        self.gaps = []

    @staticmethod
    def delta(old, new):
        return new-old if type(old) is int and type(new) is int and 0 <= old <= new else 0

    def add(self, kind, e, current=True):
        if kind in ("session", "disconnect", "controller-build", "run", "pause", "end",
                    "refresh", "arrival", "clock-hold", "respawn", "death"):
            self.prev = self.scout = self.finished = None
        elif kind == "sample":
            prev, self.prev = self.prev, e
            if e.get("held") or e.get("hold"):
                self.prev = self.scout = self.finished = None
                return
            if not current or not prev or prev.get("held") or prev.get("hold"):
                return
            if not 0 < self.delta(prev.get("at"), e.get("at")) <= 10000:
                return
            a, b = prev.get("execution"), e.get("execution")
            if not all(isinstance(s, dict) and s.get("v") == 1 and all(isinstance(s.get(k), dict)
                       for k in ("time", "counts", "hist")) for s in (a,b)):
                return
            for key, fields, counter in (("time", self.phases, self.times), ("counts", self.keys, self.counts)):
                for k in fields:
                    n = self.delta(a[key].get(k,0), b[key].get(k,0))
                    if n:
                        counter[k] += n
            for key, counter in self.hist.items():
                before = a["hist"].get(key, [0]*len(self.bounds))
                after = b["hist"].get(key)
                if all(isinstance(h,list) and len(h)==len(self.bounds) for h in (before,after)):
                    for i, (x,y) in enumerate(zip(before,after)):
                        counter[i] += self.delta(x,y)
        elif kind == "decision":
            self.scout = e.get("key") if e.get("kind")=="scout" else None
            if current and self.scout and self.finished is not None and type(e.get("at")) is int:
                dt = e["at"]-self.finished
                if dt >= 0:
                    self.gaps.append(dt)
            self.finished = None
        elif kind == "outcome":
            self.finished = e.get("at") if (self.scout and self.scout==e.get("key") and
                            e.get("outcome")=="success" and type(e.get("at")) is int) else None
            self.scout = None
        elif kind == "aura-result" and current:
            duration = self.delta(0, e.get("duration"))
            reason = e.get("reason")
            self.aura["attempts"] += 1
            if duration >= 35000:
                self.aura["long"] += 1
                self.aura["longMs"] += duration
            if reason in ("spell-park","family-park","mode-park","timeout","active","retained","interrupted"):
                self.aura[reason] += 1

    def summary(self):
        def percentile(hist, pct):
            total = sum(hist.values())
            seen = 0
            for i, bound in enumerate(self.bounds):
                seen += hist[i]
                if seen*100 >= total*pct:
                    return bound
        total = sum(self.times.values())
        out = {"observedMs":total, "auras":dict(self.aura)}
        if total:
            out.update(phaseMs=dict(self.times), counts=dict(self.counts),
                       readyMsPerMinute=round(60000*self.times["ready"]/total,1),
                       latencyUpperMs={k:{"n":sum(h.values()),"p50":percentile(h,50),
                                          "p95":percentile(h,95)} for k,h in self.hist.items() if sum(h.values())})
        if self.gaps:
            short = [g for g in self.gaps if 400<=g<=700]
            out["scoutDecisionMs"] = {"n":len(self.gaps),"median":median(self.gaps),
                                      "in400to700":len(short),"sum400to700":sum(short)}
        return out


def summarize(prior, rows, end, levels=None):
    pairs = []
    magic = {}
    buyers = set()
    prev = prior["sample"][1]
    execution = ExecutionReview(prev)
    first = prev.get("at")
    last_xp = prior["xp"][1].get("at", 0)
    activity = prior["activity session"][1]
    run = prior["run"][1]
    build = prior["controller-build"][1]
    current = {}
    session_changed = False
    zones, builds, modes = set(), [], []
    track = deque()
    anchor = None
    trying = longest_hold = 0
    last_wall = pending = near_walk = remembered = None
    clocks, counts, outcomes = Counter(), Counter(), Counter()
    motion = farthest = 0
    scout = None
    scouting = Counter()
    max_gap = 0
    locks, exits = [], []
    burst = longest_burst = 0
    last_lock = None
    matched = Counter()
    sheet = {}
    assessments = {}
    site_review = {}
    trips = []
    stamp_type, previous_health = prior.get("health-review death", ("", {}))
    if stamp_type != "health-review":
        previous_health = {}
    resumed = False
    for wall, kind, e in rows:
        execution.add(kind, e)
        at = e.get("at")
        if kind in ("session", "arrival", "death", "disconnect", "decision", "outcome", "xp", "activity"):
            last_lock = None
        if kind in ("session", "arrival", "death", "disconnect", "xp", "activity"):
            anchor = None
        if kind == "run":
            run = e
        elif kind == "controller-build":
            build = e
        elif kind in ("session", "arrival", "death", "disconnect"):
            counts[kind] += 1
            session_changed = True
            scout = None
            pending = near_walk = remembered = None
            track.clear()
            if kind == "session":
                activity = {}
                resumed = True
            elif kind == "death":
                previous_health = {}
                resumed = False
        elif kind == "sample":
            if first is None:
                first = at
            dt = max(0, at - prev.get("at", at))
            stamp = (build.get("policy") or "")[:12]
            if re.fullmatch("[a-f0-9]{12}", stamp) and stamp not in builds:
                builds.append(stamp)
            mode = include(run, "learning outfit protocol autonomous townTasks watch")
            if mode and mode not in modes:
                modes.append(mode)
            if prev and not session_changed and dt <= 10000:
                clocks["observed"] += dt
                burden = (prev.get("pack") or {}).get("burdenPercent")
                if type(burden) in (int, float) and isfinite(burden) and burden > 0 and (prev.get("hp") or 0) > 0:
                    clocks["burdenObserved"] += dt
                    if burden > 100:
                        clocks["overCapacity"] += dt
                uses = (prev.get("pack") or {}).get("kitUses")
                if (prev.get("hp") or 0) > 0 and type(uses) in (int, float) and uses >= 0:
                    clocks["kitsObserved"] += dt
                    if uses == 0:
                        clocks["kitless"] += dt
                if (prev.get("router") or {}).get("state") == "WALK":
                    clocks["walk"] += dt
                if prev.get("action") in ("Combat", "Loot", "Supplies", "Unwedge"):
                    clocks[prev["action"]] += dt
                if (prev.get("combat") or {}).get("incapable") == "combat mode will not establish":
                    clocks["modeBlocked"] += dt
                if prev.get("maxHp") and 0 < (prev.get("hp") or 0) <= prev["maxHp"] * .2:
                    clocks["critical"] += dt
                if (prev.get("maxStamina") or 0) > 0 and (prev.get("hp") or 0) > 0:
                    clocks["staminaObserved"] += dt
                    if prev.get("stamina") == 0:
                        clocks["exhausted"] += dt
                a, b = waypoint(prev), waypoint(e)
                if a and b and 0 < dt and dist(a, b) <= 20 * dt / 1000 + 5:
                    motion += dist(a, b)
                    # Pool metres, not ticks. Include short loops long before
                    # the five-minute area check. A return to a store, a
                    # retreat or a teleport isn't speculative exploration.
                    if (scout and prev.get("goal")==scout[0] and prev.get("action")=="Progression"
                            and prev.get("hp",0)>0 and e.get("hp",0)>0 and 1<=dist(a,b)<=96):
                        past=[p for t,p in track if 30000<=at-t<=600000]
                        if past:
                            # A quick return must actually leave the area.
                            # A slow walk or pause doesn't count. Attribute
                            # each metre to the longer history first.
                            recent=[(at-t,p) for t,p in track if 0<=at-t<30000]
                            length=dist(a,b)
                            steps=1+int(length//10)
                            for i in range(steps):
                                f=(i+.5)/steps
                                xy=(a[0]+f*(b[0]-a[0]),a[1]+f*(b[1]-a[1]))
                                scouting[scout[1]+"M"]+=length/steps
                                if any(dist(xy,p)<=18 for p in past):
                                    scouting[scout[1]+"RepeatM"]+=length/steps
                                elif any(age>=12000 and dist(xy,p)<=18 and
                                         any(dt<age and dist(xy,q)>=24 for dt,q in recent)
                                         for age,p in recent):
                                    scouting[scout[1]+"TurnM"]+=length/steps
            point = waypoint(e)
            if point and (e.get("hp") or 0) > 0:
                # Separate a collision or stale view from a return trip.
                # Require at least a minute in one metre AND half a minute
                # of attempted motion. Exclude loading gaps and earnings.
                if e.get("action") not in ("Progression", "Unwedge", "Idle", "Advancement"):
                    anchor = None
                elif not anchor or dt > 10000 or dist(point, anchor[0]) > 1:
                    anchor = point, at
                    trying = 0
                else:
                    elapsed = at - anchor[1]
                    counted = elapsed - dt >= 60000 and trying >= 30000
                    if prev.get("action") == "Unwedge" or (prev.get("action") == "Progression"
                            and (prev.get("router") or {}).get("state") == "WALK"):
                        trying += dt
                    if elapsed >= 60000 and trying >= 30000:
                        if not counted:
                            counts["stationaryWalks"] += 1
                        clocks["stationaryWalk"] += dt if counted else elapsed
                        longest_hold = max(longest_hold, elapsed)
                zones.add(tuple(int(v // 48) for v in point))
                # Five-second samples keep repeated turns from getting extra
                # weight at higher frame rates. Never match across a loading
                # screen, recovery, restart or the start of this interval.
                if not track or at - track[-1][0] >= 5000:
                    while track and at - track[0][0] > 600000:
                        track.popleft()
                    if track and at - track[0][0] >= 300000:
                        counts["pathChecks"] += 1
                        if any(at - t >= 300000 and dist(point, p) <= 48 for t, p in track):
                            counts["pathReturns"] += 1
                    track.append((at, point))
            else:
                track.clear()
                anchor = None
            session_changed = False
            gap = max(0, at - last_xp)
            max_gap = max(max_gap, gap)
            clocks["quiet"] += min(dt, max(0, gap - 120000))
            last_wall, current, prev = wall, e, e
        elif kind == "activity":
            for metric in ("kills", "loot"):
                counts[metric] += max(0, e.get(metric, 0) - activity.get(metric, 0))
            activity = e
        elif kind == "xp":
            counts["xp"] += e.get("gain", 0)
            if e.get("contact") is True:
                counts["contactXp"] += e.get("gain", 0)
            max_gap = max(max_gap, at - last_xp)
            last_xp = at
        elif kind == "field-lock" and isinstance(e.get("metres"), (int, float)) and isfinite(e["metres"]):
            locks.append(e["metres"])
            player, target = e.get("playerLevel"), e.get("level")
            if all(type(x) in (int, float) and isfinite(x) and x > 0 for x in (player, target)):
                counts["ratedLocks"] += 1
                if target < .6 * player:
                    counts["weakLocks"] += 1
                    if e.get("attacking"):
                        counts["weakLocksUnderAttack"] += 1
                    if e.get("selected"):
                        counts["weakLocksSelected"] += 1
                elif .8 * player <= target <= 1.2 * player:
                    counts["peerLocks"] += 1
            if e.get("withdrawing"):
                counts["withdrawLocks"] += 1
            if e.get("goal") == "hunt" and e["metres"] > 5:
                burst = burst + 1 if last_lock is not None and at - last_lock <= 12000 else 1
                longest_burst = max(longest_burst, burst)
                last_lock = at
            else:
                last_lock = None
        elif kind == "repeated-pull":
            counts["repeatedPulls"] += 1
        elif kind == "retire-trail":
            counts["unsafeTrails" if e.get("reason") == "withdrawal" else "emptyTrails"] += 1
        elif kind == "retreat-xp":
            counts["retreatReceipts"] += 1
        elif kind == "rest-probe":
            counts["restChecks"] += 1
            if e.get("ready"):
                counts["clearForRest"] += 1
            clocks["checkingRest"] += e.get("elapsedMs", 0)
        elif kind == "fatigue":
            counts["fatigue"] += 1
            if e.get("stressed"):
                counts["combatFatigue"] += 1
        elif kind == "dungeon-rest":
            counts["dungeonRests"] += 1
        elif kind == "dungeon-rest-extended":
            counts["dungeonRestExtensions"] += 1
        elif kind == "fatigue-end":
            clocks["fatigue"] += e.get("elapsedMs", 0)
            if e.get("reason") == "recovered":
                counts["dungeonReserveReached" if e.get("dungeon") else "fatigueRecovered"] += 1
        elif kind == "journey":
            counts["journeys"] += 1
        elif kind == "field-transit-plan":
            counts["fieldTransfersPlanned"] += 1
            if e.get("trophy"):
                counts["trophyTransfers"] += 1
        elif kind == "field-transit-result":
            counts["fieldTransfersReached" if e.get("reached") else "fieldTransfersMissed"] += 1
            clocks["fieldTransfer"] += e.get("duration", 0)
        elif kind == "journey-rest":
            counts["journeyRests"] += 1
        elif kind == "journey-resume":
            counts["journeyResumptions"] += 1
        elif kind == "journey-arrival":
            counts["journeyArrivals"] += 1
        elif kind == "journey-defer-shop":
            counts["journeyDeferredShops"] += 1
        elif kind == "journey-result":
            counts["journeyResults"] += 1
            if e.get("near"):
                counts["journeysWithPeers"] += 1
                if e["near"] >= 2:
                    counts["journeysWithMultiplePeers"] += 1
            # Compare only paired samples from completed field visits.
            # Older journals omitted the denominator. A plan may have a
            # boolean 'known' flag before reaching its destination.
            known, near = e.get("known"), e.get("near")
            if type(known) is int and type(near) is int and 0 <= near <= known:
                counts["journeyKnownAwards"] += known
                counts["journeyPeerAwards"] += near
            if e.get("reason") == "measured":
                counts["journeysMeasured"] += 1
                if e.get("better"):
                    counts["journeysBetter"] += 1
        elif kind == "vital-query":
            counts["vitalQueries"] += 1
        elif kind == "health-review":
            # A character can die after logout begins and before a
            # client sees the event. Attribute a new full penalty only
            # to a short gap. Keep it distinct from a witnessed death.
            if resumed and previous_health and 0 <= wall - previous_health.get("wall",wall) < 300000:
                before = (previous_health.get("vitae") or {}).get("multiplier",1)
                after = (e.get("vitae") or {}).get("multiplier",1)
                if e.get("at") is not None and previous_health.get("at") is not None and (
                        0 <= e["at"]-previous_health["at"] <= 150000 and before-after >= .039):
                    counts["likelyGapDeaths"] += 1
            previous_health = {**e, "wall":wall}
            resumed = False
            counts["healthReviews"] += 1
            assessments = include(e, "at level budget levelXp hp max expected target rank targetRank deficit "
                                     "endurance pressure defense recentDrop stamina enduranceReview healing load vitae serverDeaths restored refs")
            if e.get("vitae"):
                counts["vitaeReviews"] += 1
            if e.get("deficit", 0) > 0:
                counts["belowHealthTarget"] += 1
        elif kind == "item-magic":
            magic = include(e, "tier training current focus lead tapers")
            if e.get("conversion"):
                magic["conversion"] = include(e["conversion"], "training current ranks")
        elif kind == "stamina-demand":
            counts["staminaIncidents"] += 1
        elif kind == "revitalize-result" and e.get("sent") and e.get("ok") and (e.get("gain") or 0)>0:
            counts["revitalized"] += 1
            counts["reportedStamina"] += e["gain"]
        elif kind in ("magic-link","magic-recall","magic-fallback","portal-yield","aura-result","skill-trained","magic-cancel"):
            counts[kind] += 1
            if kind == "magic-link" and e.get("ok"):
                counts["portalTies" if e.get("slot") else "lifestoneTies"] += 1
            if kind == "magic-recall" and e.get("ok"):
                counts["portalRecalls" if e.get("slot") else "lifestoneSpellRecalls"] += 1
            if kind == "aura-result" and e.get("reason")=="active":
                counts["aurasActive"] += 1
            if kind == "skill-trained" and e.get("id")==16 and e.get("spent")==6:
                counts["conversionLearned"] += 1
        elif kind == "trophy-pickup":
            counts["trophyPickups"] += 1
        elif kind == "trophy-result":
            # The live XP stream already includes any award. This is a
            # breakdown only, never an additional XP or combat receipt.
            if e.get("confirmed") and e.get("submitted") and e.get("consumed") and e.get("xp",0)>0:
                counts["trophyTurnIns"] += 1
                counts["trophyXp"] += e["xp"]
            else:
                counts["trophyUnconfirmed"] += 1
        elif kind == "dungeon-review":
            counts["dungeonReviews"] += 1
            site_review = include(e, "at level ceiling viaHub candidates best score baseline hurdle hold excluded afterRest")
        elif kind == "dungeon-plan":
            counts["dungeonPlans"] += 1
            if e.get("trophy"):
                counts["trophyPlans"] += 1
            if e.get("redirects"):
                counts["dungeonRedirects"] += 1
            if e.get("previousBuild"):
                counts["dungeonReassessments"] += 1
            if e.get("recommendation"):
                counts["questGuidedPlans"] += 1
            if e.get("shortcut"):
                counts["shortcutsChosen"] += 1
        elif kind == "dungeon-phase" and e.get("phase") == "inside" and e.get("reason") == "arrival":
            counts["dungeonEntries"] += 1
        elif kind == "dungeon-gate":
            counts["gateChecks"] += 1
        elif kind == "dungeon-no-path":
            counts["dungeonNoPath"] += 1
        elif kind == "dungeon-refusal":
            counts["gateRefusals"] += 1
        elif kind == "dungeon-contact":
            counts["gateInquiries"] += 1
            if e.get("outcome") == "success":
                counts["gateReplies"] += 1
        elif kind == "dungeon-recovery":
            counts["dungeonRecoveries"] += 1
            clocks["dungeonRecovery"] += e.get("elapsedMs", 0)
        elif kind == "dungeon-escape":
            counts["escapeWindows"] += 1
            counts["escapeAttempts"] += e.get("attempts", 0)
            if e.get("reason") == "escaped":
                counts["escapes"] += 1
        elif kind == "dungeon-wait":
            counts["returnWaits"] += 1
        elif kind == "dungeon-group":
            counts["groupAvoidances"] += 1
        elif kind == "portal-reposition":
            counts["portalRepositions"] += 1
        elif kind == "issue" and e.get("kind") == "shop" and e.get("viaDoor"):
            counts["doorApproaches"] += 1
        elif kind == "issue" and e.get("kind") == "portal" and e.get("viaDoor"):
            counts["portalDoorApproaches"] += 1
        elif kind == "shop-approach-ended":
            counts["unconfirmedApproaches"] += 1
        elif kind == "dungeon-release":
            counts["dungeonReleases"] += 1
            if e.get("state") == "RETREAT":
                counts["dungeonRetreatStalls"] += 1
        elif kind == "field-alert":
            counts["fieldAlerts"] += 1
        elif kind == "field-detour":
            counts["fieldDetours"] += 1
        elif kind == "journey-detour":
            counts["journeyDetours"] += 1
        elif kind == "field-divert":
            counts["fieldDiversions"] += 1
        elif kind == "continue-errand":
            counts["continuedErrands"] += 1
        elif kind == "journey-contract":
            counts["journeyContracts"] += 1
        elif kind == "journey-contact":
            counts["journeyContacts"] += 1
        elif kind == "contract-wait":
            counts["contractWaits"] += 1
        elif kind == "contract-accepted":
            counts["contractsAccepted"] += 1
        elif kind == "contract-completed":
            counts["contractsCompleted"] += 1
            # The observed gain is already part of the character's XP.
            counts["contractGain"] += max(0, e.get("gain") or 0)
        elif kind == "broker-progress":
            counts["brokerUpdates"] += 1
        elif kind == "broker-payout":
            counts["brokerTiersPaid"] += len(e["awards"])
            counts["brokerXp"] += e["gain"]
        elif kind == "broker-finished":
            counts["brokerFinished"] += 1
        elif kind == "surface-exit":
            counts["surfaceAttempts"] += 1
        elif kind == "interior-contact":
            counts["interiorContacts"] += 1
        elif kind == "interior-reserve":
            counts["interiorReserves"] += 1
        elif kind == "interior-release":
            counts["interiorReleases"] += 1
        elif kind == "field-release":
            counts["fieldReleases"] += 1
            if e.get("kitless"):
                counts["kitlessReleases"] += 1
            if e.get("state") == "Combat":
                counts["chasesReleased"] += 1
        elif kind == "field-rescue":
            counts["interiorAttempts" if e.get("interior") else "fieldRescues"] += 1
            if e.get("blocked"):
                counts["blockedScoutRecalls"] += 1
        elif kind == "loot-limit" and e.get("active"):
            counts["lootLimits"] += 1
        elif kind == "shop-reroute":
            counts["shopReroutes"] += 1
        elif kind == "approach-adjust":
            counts["approachAdjustments"] += 1
        elif kind == "fixture-detour":
            counts["fixtureDetours"] += 1
        elif kind == "sea-boundary":
            counts["seaBoundaries"] += 1
        elif kind == "door-continue":
            counts["doorContinuations"] += 1
        elif kind == "field-hop":
            counts["fieldHops" if e.get("sent") else "fieldHopRefusals"] += 1
        elif kind == "field-scan":
            counts["fieldScans"] += 1
            if e.get("recovery"):
                counts["recoveryScans"] += 1
        elif kind == "field-hop-end":
            counts["fieldHopClears" if e.get("cleared") else "fieldHopStalls"] += 1
        elif kind == "dungeon-result":
            # Attribute a whole trial to its end. It can start before
            # this interval. Never add its receipts to the window XP.
            trips.append(include(e, "at name lb reason entered prepMs travelMs duration indoorMs cells indoorXp "
                                    "indoorKills xp rate indoorRate comparisonRate previousRate entryUses remainingUses minHp minStamina "
                                    "staminaPerKill returnMs exitHp landingHp recallLoss returnFloor closeCall controlled crowd won weak reward "
                                    "maxPresent maxAhead maxPursuit crowdSource "
                                    "contact refusal gateAfter hubAfter pathMisses until trophy collected encounters "
                                    "surfaceExit surfaceArrival"))
            counts["dungeonResults"] += 1
            if e.get("reason") == "crowded":
                source = e.get("crowdSource")
                counts[{"present": "crowdedNearby", "route": "crowdedRoute"}.get(source, "crowdedUnknown")] += 1
            if e.get("surfaceArrival") is True:
                counts["surfaceArrivals"] += 1
            if e.get("reason") == "reserve":
                counts["earlierReturns"] += 1
            if e.get("closeCall"):
                counts["closeCalls"] += 1
            if e.get("controlled"):
                counts["controlledReturns"] += 1
            if not e.get("entered"):
                counts["missedEntries"] += 1
            elif e.get("indoorKills", 0) and e.get("indoorXp", 0) > 0:
                counts["productiveTrips"] += 1
                if e.get("won"):
                    counts["fasterTrips"] += 1
        elif kind == "issue" and e.get("kind") == "door":
            counts["doorRequests"] += 1
            if e.get("range", 999) < 1:
                counts["doorWithinMetre"] += 1
            if e.get("registered"):
                counts["doorPartMatches"] += 1
            if e.get("frame"):
                counts["doorFrameMatches"] += 1
            if e.get("through"):
                counts["doorAdjacentMatches"] += 1
            source = e.get("source")
            if source in ("physics", "portal", "building", "segment"):
                counts["door" + source.capitalize()] += 1
        elif kind == "door-avoid":
            counts["doorsAvoided"] += 1
        elif kind == "door-appraisal":
            counts["doorAppraisals"] += 1
            if e.get("open") and not (e.get("state", 0) & 4):
                counts["doorStateDisagreements"] += 1
        elif kind == "door-check":
            counts["doorChecks"] += 1
        elif kind == "door-reposition":
            counts["doorRepositions"] += 1
        elif kind == "door-backout":
            counts["doorBackouts"] += 1
        elif kind == "door-backout-end" and e.get("cleared"):
            counts["framesCleared"] += 1
        elif kind == "door-crossed":
            counts["doorCrossings"] += 1
            if e.get("confirmed"):
                counts["openCrossings"] += 1
            if e.get("returnPath"):
                counts["returnPaths"] += 1
        elif kind == "hunt-result":
            counts["matched" if e.get("matched") else "unmatched"] += 1
        elif kind == "decision":
            scout = None
            if e.get("kind")=="scout" and e.get("key") and not any(e.get(k) for k in
                ("retreat","conserve","stallApproach","dungeon","trophy","leadsTo","supplier","errand")):
                scout = (e["key"],"journey" if e.get("journey") else "scout")
            pending = near_walk = remembered = None
            if e.get("restock"):
                counts["restocksChosen"] += 1
            if e.get("kind") == "hunt" and e.get("source") == "memory":
                counts["memoryHunts"] += 1
                remembered = e
            if e.get("steepSkipped"):
                counts["slopeDecisions"] += 1
            if e.get("wallsSkipped"):
                counts["wallDecisions"] += 1
            if e.get("waterSkipped"):
                counts["waterDecisions"] += 1
            if e.get("shortStep"):
                counts["shortScouts"] += 1
            if e.get("diverted") == "withdrawal":
                counts["avoidedWithdrawal"] += 1
            if e.get("diverted") in ("long-hunt", "recent-loop"):
                counts["avoidedLongHunt" if e["diverted"] == "long-hunt" else "avoidedLoop"] += 1
            if e.get("kind") == "hunt" and (e.get("distance") or 0) > 192:
                counts["longHunts"] += 1
            if e.get("turned"):
                counts["scoutTurns"] += 1
                if e.get("retreat"):
                    counts["retreatTurns"] += 1
            if e.get("avoidedPath"):
                counts["avoidedPath"] += 1
            if e.get("kind") in ("hunt", "shop", "revisit", "scout", "retrace"):
                counts[e["kind"]] += 1
            if e.get("kind") == "shop" and e.get("buyer") in ("title", "quote"):
                counts["buyerTitle" if e["buyer"] == "title" else "buyerQuote"] += 1
            if e.get("kind") == "shop" and e.get("counter"):
                counts["counters"] += 1
            if e.get("retreat"):
                counts["retreatDecisions"] += 1
                if e.get("kind") == "hunt":
                    counts["retreatHunts"] += 1
            if e.get("clearance"):
                counts["clearerEndpoints"] += 1
            if (e.get("kind") == "hunt" and e.get("source") == "memory"
                    and isinstance(e.get("distance"), (float, int)) and 28 <= e["distance"] < 54
                    and 1 <= ((e.get("objCellId") or 0) & 65535) <= 64):
                counts["shortMemoryWalks"] += 1
                near_walk = e
        elif kind == "outcome":
            if remembered and remembered.get("key") == e.get("key"):
                counts["memoryFinished"] += 1
                clocks["memoryHunts"] += max(0, at - remembered["at"])
                if e.get("outcome") == "dry":
                    counts["memoryDry"] += 1
                if e.get("outcome") == "success":
                    counts["memoryMatched"] += 1
                remembered = None
            if e.get("turned"):
                counts["turnsFinished"] += 1
                if e.get("outcome") == "success":
                    counts["turnsSucceeded"] += 1
            if near_walk and near_walk.get("key") == e.get("key"):
                clocks["shortMemory"] += max(0, at - near_walk["at"])
                near_walk = None
            parts = e.get("key", "").split(":")
            if parts[0] in ("hunt", "shop", "scout", "revisit", "retrace"):
                status = e.get("outcome")
                if status in ("dry", "success", "timeout", "blocked", "unavailable", "superseded", "failure"):
                    outcomes[parts[0] + "/" + status] += 1
                if parts[0] == "hunt" and status == "dry" and len(parts) > 1 and parts[1].isdigit():
                    pending = (at, int(parts[1]))
        elif kind == "encounter-review":
            counts["encounterReviews"] += 1
            if e.get("low"):
                counts["lowEncounterReviews"] += 1
        elif kind == "supply-return":
            counts["supplyReturns"] += 1
        elif kind == "portal-detour":
            counts["portalDetours" if e.get("legs") else "portalAvoided"] += 1
        elif kind == "combat-yield":
            if levels is not None:
                counts["directAwards"] += 1
                level, creature = e.get("level"), e.get("creatureLevel") if levels == "observed" else levels.get(e.get("wcid"))
                if type(level) is int and level > 0 and type(creature) is int and creature > 0 and e.get("creatureLevel",creature) == creature:
                    pairs.append((level,creature))
            if pending and 0 <= at - pending[0] <= 1200:
                counts["dryThenKill"] += 1
                if e.get("wcid") == pending[1]:
                    counts["dryThenSameType"] += 1
            pending = None
        elif kind == "departure-result":
            exits.append(include(e, "outcome metres elapsedMs"))
            if e.get("outcome") == "separated" and e.get("priorPathM") is not None:
                counts["pathExits"] += 1
                if e["priorPathM"] < 48:
                    counts["nearPathExits"] += 1
            farthest = max(farthest, e.get("metres", 0))
        elif kind == "approach-step" and e.get("kind") in ("shop", "revisit"):
            counts[e["kind"] + "Steps"] += 1
        elif kind == "posture-unavailable":
            counts["postureUnavailable"] += 1
        elif kind == "rest-result":
            counts["rests"] += 1
            counts["restHpChange"] += e.get("change", 0)
            clocks["rest"] += e.get("elapsedMs", 0)
            if e.get("requested") in ("sitting", "standing"):
                posture = e["requested"]
                counts[posture + "Trials"] += 1
                if e.get("measured") and (e.get("verifiedMs") or 0) >= 25000:
                    counts[posture + "Measured"] += 1
                    counts[posture + "Hp"] += e.get("change", 0)
                    clocks[posture + "Trial"] += e.get("elapsedMs", 0)
            if e.get("outcome") == "success":
                counts["restsImproved"] += 1
            if e.get("outcome") == "timeout":
                counts["restTimeouts"] += 1
        elif kind == "shop-quote":
            counts["quotes"] += 1
            if e.get("spares") and e.get("accepted") == 0:
                counts["noBuyer"] += 1
            if (e.get("kitCost") or 0) > 0:
                counts["kitOffers"] += 1
        elif kind == "confirmed":
            if e.get("kind") == "sell" and (e.get("received") or 0)>0:
                counts["saleProceeds"] += e["received"]
                if str(e.get("key")).startswith("shop:"):
                    buyers.add(e["key"])
                    counts["distinctBuyers"] = len(buyers)
            if e.get("kind") == "buy" and (e.get("spent") or 0)>0:
                field = {628:"handyKitsBought",2470:"elixirsBought",15269:"fociBought",
                         691:"leadBought",20631:"tapersBought"}.get(e.get("wcid"))
                if field:
                    counts[field] += e.get("amount") or 1
            if e.get("kind")=="study" and e.get("wcid") in (1588,1880,1885,1895):
                counts["tierOneAurasLearned"] += 1
            if e.get("kind") == "buy" and e.get("stamina") and e.get("wcid") in (378,2470):
                counts["bottlesBought"] += e.get("amount",1)
            if e.get("kind") == "cook" and e.get("wcid")==23329:
                counts["rationsMade"] += e.get("amount",0)
            if e.get("kind") == "recall" and e.get("rescue") and e.get("interior"):
                counts["interiorReturns"] += 1
            if e.get("kind") == "door":
                counts["doorOpens"] += 1
            if e.get("kind") in ("raise", "sell", "buy", "equip", "recall", "cram", "merge"):
                counts[e["kind"]] += len(e.get("sold") or [1]) if e["kind"] == "sell" else 1
        elif kind == "unconfirmed":
            if e.get("kind") == "door":
                counts["doorUnconfirmed"] += 1
            counts["unconfirmed"] += 1
        elif kind == "supply-outcome" and e.get("reduced"):
            counts["consumed"] += 1
            if e.get("kind") in ("StaminaPotion", "StaminaFood"):
                counts["bottlesUsed" if e["kind"]=="StaminaPotion" else "staminaFoodUsed"] += 1
                if (e.get("restored") or 0) > 0:
                    counts["reportedStamina"] += e["restored"]
            if e.get("kind") == "HealthKit":
                counts["kitCharges"] += 1
                if e.get("failed"):
                    counts["kitFailures"] += 1
                elif e.get("restored") == 0:
                    counts["zeroHeals"] += 1
                elif (e.get("restored") or 0) > 0:
                    counts["kitHeals"] += 1
                    counts["reportedHp"] += e["restored"]
        elif kind == "kit-exhausted":
            counts["kitHolds"] += 1
        elif kind == "kit-reserve":
            counts["kitTopOffHolds"] += 1
            if e.get("reason") == "small-heal":
                counts["smallHealHolds"] += 1
            elif e.get("reason") == "stamina":
                counts["lowStaminaHolds"] += 1
        elif kind == "stamina-rest":
            counts["staminaRests"] += 1
            clocks["staminaRest"] += e.get("elapsedMs", 0)
            if e.get("inputMeasured") and e.get("requested") in ("lying", "standing"):
                name = e["requested"]
                counts[name + "Trials"] += 1
                counts[name + "Stamina"] += e.get("change", 0)
                clocks[name + "Verified"] += e.get("verifiedMs", 0)
            if e.get("outcome") == "success" and (e.get("change") or 0) > 0:
                counts["staminaRestsImproved"] += 1
                counts["restStaminaChange"] += e["change"]
        elif kind == "supply-search":
            counts["supplySearches"] += 1
            clocks["supplySearch"] += e.get("duration", 0)
            for key in ("sawKit", "sawCoins", "cancelled", "sent"):
                if e.get(key):
                    counts["search" + key[0].upper() + key[1:]] += 1
            if e.get("kit"):
                counts["foundKits"] += 1
            if e.get("coins"):
                counts["foundCoins"] += e["coins"]
        elif kind == "development":
            sheet = include(e, "health stamina endurance quickness defense heavy shield")
        elif kind == "experiment-result":
            matched["completed"] += 1
            if e.get("name") == "depart":
                matched["departureLegs"] += 1
                if e.get("outcome") == "success" and (e.get("outwardM") or 0) >= 12:
                    matched["outwardLegs"] += 1
            if e.get("name") == "scout" and e.get("outcome") == "success" and (e.get("newTiles") or 0) > 0:
                matched["newWalks"] += 1
            if e.get("until", 0) > at:
                matched["deferred"] += 1
            if e.get("drift"):
                matched["shifts"] += 1
        elif kind in ("comparison-start", "comparison-result", "comparison-censored"):
            matched[kind] += 1
            if kind == "comparison-start" and e.get("ctx") == "field/short":
                matched["shortStarts"] += 1
        elif kind in ("error", "door-blocked", "detour", "respawn", "departure", "diagnostic", "load-hold", "load-clear",
                      "refresh", "mode-refused", "retreat", "retreat-end", "retreat-stall", "retreat-loot", "continue-rest", "defer-sale"):
            counts[kind] += 1
            if kind == "retreat" and e.get("early"):
                counts["earlyRetreats"] += 1
                if e.get("pursuer"):
                    counts["pursuitRetreats"] += 1
                if e.get("stamina") == 0:
                    counts["exhaustedRetreats"] += 1
    played = current["at"] - first if current else 0
    return {
        "policy": builds,
        "execution": execution.summary(),
        "modes": modes,
        "lastRun": include(run, "learning outfit protocol autonomous townTasks watch"),
        "lastSampleAgeSec": round((end - last_wall) / 1000, 1) if last_wall is not None else None,
        "playedSec": round(played / 1000, 1),
        "level": current.get("level"),
        "totalXp": current.get("xp"),
        "xpPerPlayedHour": round(counts["xp"] * 3600000 / played) if played > 0 else None,
        "lastXpAgeSec": round((current["at"] - last_xp) / 1000, 1) if current else None,
        "maxXpAgeSec": round(max_gap / 1000, 1),
        "seconds": {k: round(v / 1000, 1) for k, v in clocks.items()},
        "pack": include(current.get("pack") or {}, "free mainFree kits kitUses burdenPercent pyreals spares"),
        "broker": include(current.get("stock") or {}, "brokerSolves brokerPaidThrough brokerDone"),
        "magic": magic,
        **({"encounters":encounter_quality(pairs, counts["directAwards"])} if levels is not None else {}),
        "sheet": sheet,
        "healthReview": assessments,
        "dungeonReview": site_review,
        "dungeonResults": trips,
        "events": dict(counts),
        "outcomes": dict(outcomes),
        "movement": {"walkedM": round(motion), "zones48m": len(zones),
                     **{k:round(scouting[k],1) for k in SCOUT_METRES},
                     "longestHoldSec": round(longest_hold / 1000, 1),
                     "returnPercent": (round(100 * counts["pathReturns"] / counts["pathChecks"], 1)
                                       if counts["pathChecks"] else None),
                     "locks": len(locks), "maxLockM": round(max(locks), 2) if locks else None,
                     "longestLockRun": longest_burst,
                     "separated": sum(row.get("outcome") == "separated" for row in exits),
                     "departuresFinished": len(exits), "maxSeparationM": round(farthest, 1)},
        "research": dict(matched),
    }


def launches(db, before, through, end):
    """Include launches in the interval only, cutting at exact receipt boundaries."""
    markers = db.execute("""SELECT seq,time,type FROM events
        WHERE seq>? AND seq<=? AND type IN ('run','end') ORDER BY seq""", (before, through)).fetchall()
    result = []
    for i, (seq, wall, kind) in enumerate(markers):
        if kind != "run":
            continue
        limit, until, terminal = markers[i + 1] if i + 1 < len(markers) else (through + 1, end, None)
        prior, rows = journal(db, seq - 1, limit - 1)
        result.append({"start": utc(wall), "end": utc(until), "finished": terminal == "end",
                       **summarize(prior, rows, until)})
    return result


def review(home, name, start, end, by_run=False, levels=None):
    if not re.fullmatch("[a-z][a-z0-9-]{0,38}", name):
        raise ValueError("Invalid campaign ID")
    path = home / name / "campaign.sqlite"
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        through = boundary(db, end)
        before = min(through, boundary(db, start))
        if by_run:
            return launches(db, before, through, end)
        prior, rows = journal(db, before, through)
        return summarize(prior, rows, end, levels)


def encounter_rates(row):
    """Pool receipts and active seconds before calculating any rate."""
    seconds = row["playedSec"]
    return {"nearPerMinute":round(60*row["near"]/seconds,3) if seconds else None,
            "xpPerMinute":round(60*row["xp"]/seconds) if seconds else None}


def encounter_windows(home, names, stops, minutes=25):
    """Use the same clock and recorded levels for charts and checkpoint comparisons."""
    interval = minutes * 60000
    if interval <= 0 or any(a > b - interval for a, b in zip(stops, stops[1:])):
        raise ValueError("Encounter windows must be positive and disjoint")
    levels = "observed"

    def window(stop):
        metrics=("kills","death","likelyGapDeaths","xp","directAwards","dungeonEntries",
                 "dungeonPlans","disconnect","doorRequests","doorOpens","doorCrossings",
                 "aurasActive","conversionLearned","portalTies","portalRecalls","lifestoneSpellRecalls",
                 "bottlesBought","bottlesUsed","staminaFoodUsed","reportedStamina","rationsMade",
                 "staminaIncidents","revitalized","zeroHeals","sell",
                 "pursuitRetreats","crowdedNearby","crowdedRoute","crowdedUnknown","avoidedPath",
                 "doorStateDisagreements","saleProceeds","distinctBuyers",
                 "brokerUpdates","brokerTiersPaid","brokerXp","brokerFinished",
                 "handyKitsBought","elixirsBought","tapersBought","leadBought","fociBought","tierOneAurasLearned",
                 "trophyPlans","trophyPickups","trophyTransfers","trophyTurnIns","trophyUnconfirmed","trophyXp")
        runs = {}
        for name in dict.fromkeys(names):
            report = review(home, name, stop-interval, stop, levels=levels)
            counts = report["events"]
            seconds = report["playedSec"]
            runs[name] = {**report["encounters"], "level":report["level"], "playedSec":seconds,
                          "unplayedSec":round(max(0,interval/1000-seconds),1),
                          **{k:report["pack"].get(k) for k in ("burdenPercent","kits","kitUses","pyreals","free")},
                          **{k:report["movement"][k] for k in SCOUT_METRES},
                          "magic":report["magic"], "execution":report["execution"],
                          "broker":report["broker"],
                          **{k+"Sec":report["seconds"].get(k,0) for k in
                             ("burdenObserved","overCapacity","staminaObserved","exhausted")},
                          **{k:counts.get(k,0) for k in metrics}}
            runs[name].update(encounter_rates(runs[name]))
        total = {k:sum(r[k] for r in runs.values()) for k in
                 ("matched","unmatched","near","below60","above120",*metrics)}
        total["nearPercent"] = round(100*total["near"]/total["matched"],1) if total["matched"] else None
        for key in ("playedSec","unplayedSec","burdenObservedSec","overCapacitySec","staminaObservedSec","exhaustedSec",
                    *SCOUT_METRES):
            total[key] = round(sum(r[key] for r in runs.values()),1)
        for r in [*runs.values(),total]:
            for kind in ("scout","journey"):
                r[kind+"RepeatPercent"] = round(100*r[kind+"RepeatM"]/r[kind+"M"],1) if r[kind+"M"] else None
        total.update(encounter_rates(total))
        return {"start":utc(stop-interval),"end":utc(stop),"campaigns":runs,"total":total}

    return [window(stop) for stop in stops]


def encounter_monitor(home, names, end, minutes=25, baseline_end=None):
    """Read two completed windows. No changes to a running campaign."""
    previous = end - minutes*60000 if baseline_end is None else baseline_end
    before, after = encounter_windows(home, names, [previous, end], minutes)
    return {"minutes":minutes, "band":[.8,1.2], "baseline":before, "current":after}


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("ids", nargs="+")
    parser.add_argument("--home", type=Path, default=os.getenv("DERETH_HOME") or Path.home() / ".local/share/dereth")
    parser.add_argument("--minutes", type=int, help="default 30, or 25 with --encounters")
    parser.add_argument("--end", type=int, help="end of interval in Unix seconds (default now)")
    parser.add_argument("--by-run", action="store_true", help="separate launches begun in this interval")
    parser.add_argument("--encounters", action="store_true", help="compare two windows of level-matched XP receipts")
    parser.add_argument("--windows", type=int, help="read a sequence of disjoint encounter windows without requests")
    parser.add_argument("--baseline-end", type=int, help="Unix end second for the reference window")
    advisor=parser.add_mutually_exclusive_group()
    advisor.add_argument("--jev", action="store_true", help="Request missing Jev reviews for one completed window using a private terminal")
    advisor.add_argument("--jev-status", action="store_true", help="Include exact-window Jev coverage and spend from the local ledger only")
    parser.add_argument("--jev-also", action="append", default=[], metavar="ID",
                        help="Review an additional pilot separately from the encounter totals")
    args = parser.parse_args()
    if (args.jev or args.jev_status or args.jev_also) and not args.encounters:
        parser.error("Jev reviews need --encounters")
    if args.minutes is None:
        args.minutes = 25 if args.encounters else 30
    if not 1 <= args.minutes <= 1440:
        parser.error("Specify 1 to 1440 minutes")
    end = args.end * 1000 if args.end is not None else int(time.time() * 1000)
    start = end - args.minutes * 60000
    if args.windows is not None:
        if (not args.encounters or args.jev or args.jev_also or args.by_run or args.baseline_end is not None or
                args.windows < 1):
            parser.error("Use a positive --windows count with --encounters and optional --jev-status")
        stops = [end - n * args.minutes * 60000 for n in reversed(range(args.windows))]
        result = {"minutes": args.minutes, "band": [.8, 1.2],
                  "windows": encounter_windows(args.home, args.ids, stops, args.minutes)}
        if args.jev_status:
            from jev_diagnostics import route_report
            result["jev"] = route_report(args.home, args.ids, stops[0] - args.minutes*60000, end)
        print(json.dumps(result,allow_nan=False))
        return
    if args.encounters:
        baseline = args.baseline_end * 1000 if args.baseline_end is not None else start
        if args.by_run or baseline > start:
            parser.error("Use two non-overlapping encounter windows without --by-run")
        result=encounter_monitor(args.home,args.ids,end,args.minutes,baseline)
        if args.jev or args.jev_status or args.jev_also:
            from jev_review import checkpoint, private_key, ReviewError
            from jev_field import status as study_status
            try:
                result["jev"]=checkpoint(args.home,args.ids+args.jev_also,end,args.minutes,
                                         private_key() if args.jev else None)
                result["jev"]["study"]=study_status(args.home,args.ids+args.jev_also,start,end)
            except ReviewError as err:
                parser.error(str(err))
        print(json.dumps(result,allow_nan=False))
        return
    if args.baseline_end is not None:
        parser.error("--baseline-end needs --encounters")
    print(json.dumps({"start": utc(start), "end": utc(end), "campaigns":
                      {name: review(args.home, name, start, end, args.by_run) for name in args.ids}}, allow_nan=False))


if __name__ == "__main__":
    main()
