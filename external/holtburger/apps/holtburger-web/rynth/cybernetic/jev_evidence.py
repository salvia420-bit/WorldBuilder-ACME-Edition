"""Bounded, de-identified evidence from a single campaign's event journal.

Only a positive projection crosses the boundary. Object and site keys are
local join keys. All times in the result are relative. A completed journey
or dungeon trial can start before the window. Its XP and kills are context
and are never added to the independent journal counters.
"""
from collections import Counter, defaultdict, deque
import hashlib
import json
from math import hypot, isfinite
from statistics import median


_ACTIONS = "hunt scout revisit retrace shop recover portal leave exchange talk chest give depart journey"
_ORDERS = "raise sell buy equip train study recall portal-recall tie door shop portal travel merge cram"
_OUTCOMES = "success dry timeout superseded blocked missing unavailable unreachable death failure unexpected"
_REASONS = ("measured sampled no-match fatigue interrupted left withdrawal reassess stalled session upgrade "
            "blocked death dry crowded recall-failed transfer-failed supplies stamina reserve gate level-limit "
            "unexpected-landing quest-required arrived arrival selected near-entrance alternate retry home "
            "recovered timeout escaped resupply active lost-implement trophy below-level peer-reserve")
_FAMILIES = ("Blood Drinker", "Defender", "Heart Seeker", "Swift Killer")
_ROLES = "survival equipment resources mobility exploration progression"
_EXCLUSIONS = ("unavailable admission productiveField peak supplies population outgrown belowBand weakReceipts "
               "cooldown entryCrowd risk return reserve score")
_ACTION_STATES = "Combat Loot Supplies Unwedge Idle Progression Advancement Buffing ReadScrolls"
_FACTS = dict(difficulty="Starter Low Medium Hard Elite Legendary", behavior="Melee Caster Mixed")
_PLANS = {"journey": "journey", "dungeon-plan": "dungeon", "field-transit-plan": "field-transit"}
_GATE = ("dungeon-gate", "dungeon-refusal", "dungeon-contact")
_COUNT_ONLY = """
    mode-refused door-blocked door-crossed door-avoid door-check door-reposition door-backout
    door-backout-end shop-approach-ended shop-reroute detour approach-adjust dungeon-no-path
    dungeon-stall dungeon-wait dungeon-rest dungeon-rest-extended portal-detour field-hop
    field-hop-end retreat-stall repeated-pull journey-rest journey-resume journey-defer-shop
    loot-limit load-hold kit-exhausted kit-reserve rest-probe magic-fallback magic-cancel
    approach-step supply-return portal-reposition fixture-detour field-release field-rescue
    field-detour journey-detour field-divert continue-errand journey-contract field-alert
    surface-exit contract-completed contract-accepted contract-wait journey-contact
    interior-contact interior-reserve interior-release field-scan
""".split()
_EVENTS = set(_COUNT_ONLY + """
    session disconnect arrival death respawn sample activity xp combat-yield field-lock habitat
    hunt-result decision outcome experiment-result issue confirmed unconfirmed development
    development-test development-result item-magic skill-trained loadout trinket health-review
    aura-result aura-plan aura-restore magic-link magic-recall portal-yield shop-quote
    supply-outcome supply-search supply-rest health-hold kit-retry retreat retreat-end retreat-extended
    rest-result stamina-rest fatigue fatigue-end
    departure-result encounter-review dungeon-review dungeon-phase dungeon-result dungeon-group
    dungeon-recovery dungeon-escape journey-result journey-arrival field-transit-phase field-transit-result
    trophy-pickup trophy-result
""".split()).union(_PLANS, _GATE)


def _obj(value):
    return value if isinstance(value, dict) else {}


def _list(value):
    return value if isinstance(value, list) else []


def _number(value):
    if type(value) in (int, float) and abs(value) < 10**10 and isfinite(value):
        return round(value, 3)


def _positive(value):
    return value if type(value) is int and 0 < value < 10**10 else None


def _label(value, allowed):
    if isinstance(value, str) and value in allowed.split():
        return value


def _select(e, numbers="", flags="", **labels):
    # Never coerce strings or copy the input's keys, lists or nested objects.
    row = {}
    for key in numbers.split():
        value = _number(e.get(key))
        if value is not None:
            row[key] = value
    for key in flags.split():
        if type(e.get(key)) is bool:
            row[key] = e[key]
    for key, allowed in labels.items():
        value = _label(e.get(key), allowed)
        if value:
            row[key] = value
    return row


def _json(raw):
    try:
        return _obj(json.loads(raw))
    except (TypeError, ValueError, RecursionError):
        return {}


def load_creatures(world_db):
    """Read once per local monitor. Never expose this mapping as evidence.

    ACC entities resolve levels by template. Guide health is a separate
    name-based claim. Reject conflicting levels, variant namesakes at
    different levels, ranges, and non-unanimous health claims.
    """
    claims = defaultdict(lambda: defaultdict(set))
    if world_db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='claim'").fetchone():
        for name, prop, value in world_db.execute("""
            SELECT name,property,value FROM claim
            WHERE kind='creature' AND property IN ('health','level')"""):
            try:
                raw = json.loads(value)
                val = int(raw) if isinstance(raw, str) and raw.isascii() and raw.isdecimal() else raw
            except (TypeError, ValueError, RecursionError):
                val = None
            claims[name][prop].add(_positive(val))

    columns = {row[1] for row in world_db.execute("PRAGMA table_info(entity)")}
    extra = "difficulty,behavior" if {"difficulty", "behavior"} <= columns else "NULL,NULL"
    name_col = "name" if "name" in columns else "NULL"
    entities = world_db.execute(f"""
        SELECT wcid,level,{name_col},{extra} FROM entity
        WHERE kind='creature' AND typeof(level)='integer' AND level>0
        AND NOT EXISTS (SELECT 1 FROM conflict WHERE conflict.wcid=entity.wcid)""").fetchall()
    tiers = defaultdict(set)
    for _, level, name, _, _ in entities:
        tiers[name].add(level)
    result = {}
    for wcid, level, name, difficulty, behavior in entities:
        fact = _select(dict(level=level, difficulty=difficulty, behavior=behavior), "level", **_FACTS)
        guide = claims.get(name)
        if guide and tiers[name] == guide["level"] == {level} and len(guide["health"]) == 1:
            hp = next(iter(guide["health"]))
            if hp:
                fact["accHealth"] = hp
        result[wcid] = fact
    return result


def _creature(levels, key, recorded=None):
    """A current conflict-filtered lookup takes precedence over stale receipts."""
    if levels is None:
        value = recorded
    else:
        value = levels.get(key)
    fact = _obj(value)
    level = _positive(fact.get("level") if fact else value)
    if level and (recorded is None or _positive(recorded) == level):
        return {"creatureLevel": level, **_select(fact, "accHealth", **_FACTS)}
    return {}


def _journal(db, start, end, through_seq):
    # event_type(type,seq) and the seq primary key are the live indexes.
    # Fix the upper prefix first. An exact decision sequence also excludes
    # any subsequently appended results sharing its millisecond timestamp.
    cap = through_seq if through_seq is not None else 2**63 - 1
    def boundary(at):
        row = db.execute("""SELECT seq FROM events WHERE seq<=? AND time<=?
                            ORDER BY seq DESC LIMIT 1""", (cap, at)).fetchone()
        return row[0] if row else -1

    cap = boundary(end)
    before = boundary(start)

    def prior(types):
        marks = ",".join("?" for _ in types)
        row = db.execute(f"""SELECT time,type,data FROM events WHERE seq<=? AND type IN ({marks})
                             ORDER BY seq DESC LIMIT 1""", (before, *types)).fetchone()
        return (row[0], row[1], _json(row[2])) if row else (0, "", {})

    opening = [prior(types.split()) for types in (
        "sample session disconnect death arrival", "activity session", "health-review death",
        "dungeon-phase dungeon-result session death", "xp")]
    marks = ",".join("?" for _ in _EVENTS)
    # Use a single primary-key range walk. Sorting the type index for
    # dozens of kinds materializes the entire journal interval in a temp DB.
    rows = db.execute(f"""SELECT time,type,data FROM events NOT INDEXED
        WHERE seq>? AND seq<=? AND time>? AND time<=? AND type IN ({marks})
        AND (time>? OR type IN ('session','disconnect','arrival','death','sample','activity','xp',
            'health-review','dungeon-phase','dungeon-result','combat-yield'))
        ORDER BY seq""", (before, cap, start, end, *_EVENTS, (start + end) // 2))
    return opening, ((wall, kind, _json(raw)) for wall, kind, raw in rows)


def _health(e):
    result = _select(e, "level levelXp budget pressure endurance rank targetRank expected target max "
                     "deficit recentDrop defense hp stamina", "restored")
    for key, fields in (("enduranceReview", "expected max rank target deficit fatigue"),
                        ("healing", "skill missing peace combat topOffBelow"),
                        ("load", "percent strength modifier ranksToTravel"),
                        ("vitae", "multiplier health stamina deathLevel nextXp remainingXp")):
        detail = _select(_obj(e.get(key)), fields)
        if detail:
            result[key] = detail
    return result


def _magic(e):
    result = _select(e, "credits training current base ranks tier mana tapers lead iron copper",
                     "caster focus tie recall primaryTie primaryRecall secondaryTie secondaryRecall")
    known = []
    for aura in map(_obj, _list(e.get("auras"))):
        family = aura.get("family")
        if family in _FAMILIES and _positive(aura.get("highest")):
            spell = _select(_obj(aura.get("spell")), "tier mana")
            known.append({"family": family, "knownTier": aura["highest"], **spell})
    if known:
        result["knownAuras"] = known[:len(_FAMILIES)]
    return result


def _gear(e):
    items = list(map(_obj, _list(e.get("items"))))
    masks = [_positive(i.get("mask")) for i in items]
    return {"wearable": len(items), "worn": sum(bool(m) for m in masks),
            "meleeEquipped": 0x100000 in masks, "shieldEquipped": 0x200000 in masks,
            "implementEquipped": 0x1000000 in masks}


def _plan(e, kind, levels):
    objective = {"seekingTrophy": True} if _positive(e.get("trophy")) else {}
    if kind == "field-transit-plan" and isinstance(e.get("supplier"), str) and e["supplier"]:
        objective["seekingSupplier"] = True
    if kind == "dungeon-plan":
        result = _select(e, "level score mean peak alternatePeak n preferred stress visits entries "
                         "reserve staminaPerKill nearShare baseline hurdle hp stamina targetHp kits "
                         "kitUses returnFloor prepMs redirects isolation", "shortcut")
        for key, fields in (("previousBuild", "level hp stamina"), ("firstTier", "level receipts")):
            if detail := _select(_obj(e.get(key)), fields):
                result[key] = detail
        return {**result, **objective}
    result = _select(e, "level target samples score typical rate mean fromLevel losses reserveUses "
                     "metres prepMs transferMs placed personal local refill",
                     "challenge short known recovering viaHub recall corroborated awardNearby recentPeer outlier",
                     source="personal sighting atlas local awards")
    if exposure := _select(_obj(e.get("exposure")), "rolls high peer unknown penalty"):
        result["routeExposure"] = exposure
    if mix := _select(_obj(e.get("mix")), "matches total adjustment"):
        result["mix"] = mix
    if outcomes := _select(_obj(e.get("outcomes")), "peers total adjustment"):
        result["outcomes"] = outcomes
    key = _positive(e.get("creature" if kind == "field-transit-plan" else "wcid"))
    return {**result, **objective, **_creature(levels, key)}


def _dungeon_review(e):
    result = _select(e, "level ceiling candidates baseline hurdle score localPeer localMetres",
                     "viaHub", hold="stamina health burden")
    if excluded := _select(_obj(e.get("excluded")), _EXCLUSIONS):
        result["excluded"] = excluded
    rest = _obj(e.get("afterRest"))
    if change := _select(rest, "candidates reserve score fieldTarget shortfall"):
        result["afterRest"] = {**change, "excluded": _select(_obj(rest.get("excluded")), _EXCLUSIONS)}
    return result


def _dungeon_trip(e):
    result = _select(e, "duration prepMs travelMs xp rate previousRate pathMisses",
                     "entered", reason=_REASONS, refusal=_REASONS)
    if e.get("entered") is True:
        if _positive(e.get("surfaceExit")):
            result["surfaceAttempt"] = True
            result["surfaceArrival"] = e.get("surfaceArrival") is True
        if _positive(e.get("trophy")):
            result["trophyPickedUp"] = e.get("collected")==e.get("trophy")
        result.update(_select(e, "indoorMs indoorXp indoorKills indoorRate comparisonRate crowd "
                             "entryUses remainingUses minHp minStamina staminaPerKill returnMs "
                             "exitHp landingHp returnFloor recallLoss", "controlled closeCall won weak"))
        result.update(_select(_obj(e.get("encounters")), "known near"))
    return result


def _decision(e):
    result = _select(e, "score distance routeMetres doorPenalty crowd avoidLevel steepSkipped "
                     "wallsSkipped waterSkipped yieldBonus", "retreat conserve restock supplier paidRetry turned shortStep",
                     kind=_ACTIONS, source="live memory atlas history geometry trail",
                     diverted="backtrack long-hunt recent-loop withdrawal")
    if result.get("kind") == "hunt" and (prior := _select(_obj(e.get("prior")), "level", **_FACTS)):
        result["prior"] = prior
    return result


def _place(e, inside):
    # A building or a transit portal alone cannot demonstrate an indoor hunt.
    cell = _positive(_obj(e.get("pose")).get("objCellId"))
    if cell and 1 <= cell & 65535 <= 64:
        return "field"
    if cell and cell >> 16 == inside and 256 <= cell & 65535 <= 65533:
        return "dungeon"
    return "unclassified"


def _age(end, wall):
    return round((end - wall) / 1000, 1)


def _remaining(center, sample):
    """Convert the outdoor pose locally using nav_frame.worldXY. Export only metres."""
    pose = _obj(sample.get("pose"))
    cell = _positive(pose.get("objCellId"))
    x, y = _number(pose.get("x")), _number(pose.get("y"))
    if (not cell or cell > 0xffffffff or not 1 <= (cell & 65535) <= 64
            or pose.get("cellResolved") is False or x is None or y is None
            or not (0 <= x < 192 and 0 <= y < 192) or len(_list(center)) != 2
            or not all(_number(v) is not None and 0 <= v < 256*192 for v in center)):
        return
    return round(hypot((cell >> 24)*192 + x - center[0], ((cell >> 16) & 255)*192 + y - center[1]))


def _summary(count):
    played = count["playedMs"]
    result = {key: count[key] for key in ("xp", "kills", "death", "likelyGapDeaths",
              "directAwards", "matched", "near", "below60", "above120", "dungeonEntries")}
    result.update(playedSec=round(played / 1000, 1), unknown=result["directAwards"] - result["matched"])
    if played:
        result["xpPerPlayedMinute"] = round(result["xp"] * 60000 / played)
        result["nearPerPlayedMinute"] = round(result["near"] * 60000 / played, 2)
    if count["matched"]:
        result["nearPercent"] = round(100 * count["near"] / count["matched"], 1)
    if seconds := {k[:-2]: round(v / 1000, 1) for k, v in count.items() if k.endswith("Ms") and k != "playedMs"}:
        result["seconds"] = seconds
    for key in ("field", "dungeon", "unclassified"):
        if count[key]:
            result[key] = {"directAwards": count[key], "near": count[key + "Near"],
                           "matched": count[key + "Matched"], "directXp": count[key + "Xp"]}
    for key in ("minHp", "minStamina", "maxDrop", "startLevel", "endLevel", "startKitUses", "endKitUses",
                "contactXp"):
        if key in count:
            result[key] = count[key]
    return result


def _vitals(count, e, prev, dt):
    if level := _positive(e.get("level")):
        count.setdefault("startLevel", level)
        count["endLevel"] = level
    uses = _number(_obj(e.get("pack")).get("kitUses"))
    if uses is not None:
        count.setdefault("startKitUses", uses)
        count["endKitUses"] = uses
    for field, name in (("hp", "minHp"), ("stamina", "minStamina")):
        value = _number(e.get(field))
        if value is not None and value >= 0:
            count[name] = min(value, count.get(name, value))
    if not dt:
        return
    count["observedMs"] += dt
    if _obj(prev.get("router")).get("state") == "WALK":
        count["walkMs"] += dt
    if action := _label(prev.get("action"), "Combat Loot Supplies Unwedge Buffing"):
        count[action.lower()+"Ms"] += dt
    hp, maximum = _positive(prev.get("hp")), _positive(prev.get("maxHp"))
    if hp and maximum and hp <= .2 * maximum:
        count["criticalMs"] += dt
    if hp and (cur := _number(e.get("hp"))) is not None and cur < hp:
        count["maxDrop"] = max(count["maxDrop"], hp - cur)
    stamina, full = _number(prev.get("stamina")), _positive(prev.get("maxStamina"))
    if hp and full and stamina is not None and 0 <= stamina <= .2 * full:
        count["lowStaminaMs"] += dt
        if stamina == 0:
            count["exhaustedMs"] += dt


def _trend(samples, end_ms, seconds):
    """Only the uninterrupted tail of samples, including both ends of each step."""
    tail = []
    for wall, row in reversed(samples):
        at, hp, maximum = _number(row.get("at")), _number(row.get("hp")), _positive(row.get("maxHp"))
        if end_ms-wall > seconds*1000 or at is None or hp is None or not maximum or not 0 <= hp <= maximum:
            break
        if tail and not (0 < tail[-1][0]-wall <= 10000 and 0 < tail[-1][1]-at <= 10000):
            break
        tail.append((wall, at, row, hp, maximum))
    if len(tail)<2 or end_ms-tail[0][0]>10000:
        return
    tail.reverse()
    result = {"observedSec": _age(tail[-1][0], tail[0][0]), "samples": len(tail),
              "lowestHpPercent": round(min(100*hp/full for _, _, _, hp, full in tail), 1)}
    # Sample deltas are net changes. A heal can mask damage, and a kit
    # decrease can be an inventory change. Do not infer hit or cast counts.
    drops = [a[3]-b[3] for a,b in zip(tail,tail[1:])]
    result.update(hpFallSteps=sum(x>0 for x in drops), hpDown=sum(x for x in drops if x>0),
                  hpUp=-sum(x for x in drops if x<0), largestHpFall=max(0,max(drops)))
    stamina = [_number(row.get("stamina")) for _, _, row, _, _ in tail]
    if all(x is not None and x>=0 for x in stamina):
        result.update(staminaDelta=stamina[-1]-stamina[0], minStamina=min(stamina))
    uses = [_number(_obj(row.get("pack")).get("kitUses")) for _, _, row, _, _ in tail]
    if all(x is not None and x>=0 for x in uses):
        result["kitUsesDown"] = sum(max(0,a-b) for a,b in zip(uses,uses[1:]))
    locks = [_obj(row.get("combat")).get("locked") for _, _, row, _, _ in tail]
    if all(type(x) is int and 0<=x<=0xffffffff for x in locks):
        result.update(lockedNow=bool(locks[-1]), lockedSamples=sum(bool(x) for x in locks))
    return result


def _threat_level(kind, row, levels):
    # A diversion carries a template and a level. A withdrawal reports
    # the pursuer's level directly. Never expose the object or goal.
    if kind == "field-divert":
        level = _positive(row.get("level"))
        if not level or not _creature(levels, _positive(row.get("wcid")), level):
            return
    else:
        level = _positive(row.get("pursuer"))
    if level and level <= 4096:
        return level


def _field_exposure(samples, end):
    """Use only contiguous, measured outdoor intervals. Counts do not establish aggression."""
    groups = defaultdict(Counter)
    later = None
    for wall, sample in reversed(samples):
        at = _number(sample.get("at"))
        if at is None or end-wall>180000:
            break
        if later is None:
            if end-wall>10000:
                break
            later = wall, at, sample
            continue
        elapsed = later[0]-wall
        if not (0<elapsed<=10000 and 0<later[1]-at<=10000):
            break
        scan = _obj(sample.get("fieldContext"))
        fields = ("creatures", "peers", "above120", "within12")
        if (all(type(scan.get(k)) is int and 0<=scan[k]<=4096 for k in fields) and
                scan["peers"]+scan["above120"]<=scan["creatures"] and scan["within12"]<=scan["creatures"] and
                type(scan.get("underAttack")) is bool):
            # Assign a step to the age of its first observation. Never
            # spread a missing scan over a portal or reconnect.
            bucket = next(t for t in (30,90,180) if end-wall<=t*1000)
            row = groups[bucket]
            row["observed"] += elapsed
            row["peakClose"] = max(row["peakClose"],scan["within12"])
            crowd = scan["within12"]>=4
            for label, present in (("peerVisible",scan["peers"]),("overLevel",scan["above120"]),
                                   ("attacked",scan["underAttack"]),("crowded",crowd),
                                   ("crowdedUnderAttack",crowd and scan["underAttack"]),
                                   ("withdrawing",scan.get("withdrawing") is True),
                                   ("supplierWalk",scan.get("supplierWalk") is True)):
                if present:
                    row[label] += elapsed
            before, after = _positive(sample.get("hp")), _number(later[2].get("hp"))
            if crowd and before and after is not None and 0<=after<before:
                row["hpLostInCrowd"] += before-after
        later=wall,at,sample
    windows = []
    for start, stop in ((180, 90), (90, 30), (30, 0)):
        if start not in groups:
            continue
        window = {"fromAgeSec": start, "toAgeSec": stop}
        for key, value in groups[start].items():
            if key in ("peakClose", "hpLostInCrowd"):
                window[key] = value
            else:
                window[key+"Sec"] = round(value/1000, 2)
        windows.append(window)
    return windows


def _encounter(count, context, gain, hero, enemy):
    count["directAwards"] += 1
    count[context] += 1
    count[context+"Xp"] += gain
    if not hero or not enemy:
        return
    count["matched"] += 1
    count[context+"Matched"] += 1
    if 4 * hero <= 5 * enemy <= 6 * hero:
        count["near"] += 1
        count[context+"Near"] += 1
    elif 5 * enemy < 3 * hero:
        count["below60"] += 1
    elif 5 * enemy > 6 * hero:
        count["above120"] += 1


def _populations(groups, hero):
    result = []
    for group in groups.values():
        gains = group.pop("gains")
        if gains:
            group.update(directAwards=len(gains), medianGain=median(gains), directXp=sum(gains))
            if max(gains) != min(gains):
                group.update(minGain=min(gains), maxGain=max(gains))
        if level := group.get("creatureLevel"):
            group["nearCurrentLevel"] = 4 * hero <= 5 * level <= 6 * hero
        result.append(dict(group))
    # Prioritize proved returns and corroborated peer sightings. Keep at
    # least some evidence of proposed groups for which no fight was seen.
    result.sort(key=lambda r: (bool(r.get("directAwards")), r.get("nearCurrentLevel", False),
                               r.get("directAwards", 0), r.get("locks", 0), r.get("newHabitats", 0),
                               -r["ageSec"]), reverse=True)
    proved = [g for g in result if g.get("directAwards")]
    sightings = [g for g in result if not g.get("directAwards")]
    return proved[:24] + sightings[:12]


def _detail(kind, e):
    """Project rare decisions, costs and setbacks, including failed attempts."""
    if kind in _GATE:
        result = _select(e, "level min max", reason=_REASONS, outcome=_OUTCOMES)
        if kind == "dungeon-gate" and (mask := _positive(e.get("mask"))):
            # Same portal properties as recall_magic.js. Lack of a restriction
            # cannot prove that a gate can be entered or successfully linked.
            result["noRecallOrTie"] = bool(mask & 0x20)
            result["vitaeRestricted"] = bool(mask & 0x100)
        return result
    if kind in ("dungeon-phase", "field-transit-phase"):
        return _select(e, "elapsedMs", phase="prepare approach transit hub inside return home linked",
                       reason=_REASONS)
    if kind == "dungeon-group":
        return _select(e, "maximum limit present uses", "combat")
    if kind in ("dungeon-recovery", "dungeon-escape"):
        return _select(e, "elapsedMs hp endHp adjustedRate attempts duration", reason=_REASONS)
    if kind in ("dungeon-rest", "dungeon-rest-extended"):
        return _select(e, "stamina target minimum max budget measured score hurdle")
    if kind == "field-transit-result":
        return _select(e, "target duration", "reached", reason=_REASONS)
    if kind == "trophy-pickup":
        return _select(e, "listedXp")
    if kind == "trophy-result":
        return _select(e, "listedXp xp elapsed", "confirmed submitted consumed")
    if kind == "field-rescue":
        return _select(e, "stalledMs damage hp stamina lost kitUses", "blocked kitless interior", reason=_REASONS+" health")
    if kind in ("interior-contact", "interior-reserve"):
        return _select(e, "residents level hp stamina kitUses elapsedMs", "combat", reason=_REASONS+" health")
    if kind in ("field-detour", "journey-detour", "field-alert"):
        return _select(e, "seen before after remaining added elapsedMs")
    if kind == "journey-contract":
        return _select(e, "target remaining quota")
    if kind == "journey-contact":
        return _select(e, "level target elapsedMs remaining")
    if kind == "surface-exit":
        return _select(e, "metres", reason=_REASONS)
    if kind == "field-scan":
        return _select(e, "metres stamina", "recovery")
    if kind == "contract-completed":
        return _select(e, "gain")
    if kind == "field-release":
        return _select(e, "elapsedMs damage hp stamina level hits", "kitless early crowd exhausted peer",
                       state="OPEN RETREAT APPROACH Combat") or None
    if kind in ("journey-arrival", "journey-rest", "journey-resume"):
        return _select(e, "duration remaining restMs")
    if kind == "departure-result":
        return _select(e, "metres elapsedMs", outcome="separated timeout interrupted")
    if kind == "portal-yield":
        return _select(e, "near known rate baseline level", "keep")
    if kind in ("retreat", "retreat-end", "retreat-stall", "repeated-pull", "fatigue", "fatigue-end"):
        return _select(e, "hp max stamina fraction elapsedMs target change lost metres",
                       "early repeated rapid stressed crowd depleted enRoute pair afterFatigue", reason=_REASONS)
    if kind == "health-hold":
        return _select(e, "hp max kitUses elapsedMs", "parked")
    if kind == "kit-retry":
        return _select(e, "hp stamina")
    if kind == "supply-rest":
        return _select(e, "hp target rate duration", "continuing")
    if kind in ("rest-result", "stamina-rest"):
        return _select(e, "elapsedMs change verifiedMs", "inputMeasured measured",
                       requested="sitting lying standing", outcome=_OUTCOMES)
    if kind == "supply-outcome":
        return _select(e, "hpPercentAtUse restored delta beforeUses remaining staminaBefore staminaAfter duration",
                       "reduced failed", kind="HealthKit StaminaFood ManaPotion StaminaPotion HealthPotion")
    if kind == "supply-search":
        return _select(e, "duration coins", "sent kit topUp sawKit sawCoins cancelled")
    if kind == "shop-quote":
        return _select(e, "spares accepted kitCost")
    if kind == "skill-trained":
        return _select(e, "spent credits current")
    if kind in ("development-test", "development-result"):
        result = _select(e, "healthDeficit staminaDeficit duration xp deaths relief reward upgrades raises spent",
                         "priority", role=_ROLES)
        if costs := _select(_obj(e.get("costs")), _ROLES):
            result["costs"] = costs
        return result
    if kind in ("aura-plan", "aura-result"):
        result = _select(e, "tier skill mana duration remaining", reason=_REASONS)
        if e.get("family") in _FAMILIES:
            result["family"] = e["family"]
        return result
    if kind in ("magic-link", "magic-recall", "aura-restore"):
        return _select(e, "duration", "ok fallback", slot="primary secondary")
    if kind in ("door-blocked", "door-crossed", "door-avoid", "door-backout-end", "field-hop-end"):
        return _select(e, "duration", "locked confirmed returnPath cleared", source="portal physics building segment")
    if kind == "issue" and e.get("kind") == "door":
        return _select(e, "range", "sent frame registered usable locked", kind="door",
                       source="portal physics building segment")
    if kind in ("confirmed", "unconfirmed") and (order := _label(e.get("kind"), _ORDERS)):
        result = _select(e, "duration", kind=_ORDERS)
        if order == "equip" and _number(e.get("value")) is not None:
            result.update(_select(e, "before value"))
            result["upgrade"] = ("weapon" if e.get("mask") == 0x100000 else
                                 "shield" if e.get("mask") == 0x200000 else "armor")
        if order == "buy":
            result.update(_select(e, "spent quoted amount"))
            result["magicSupplies"] = bool(e.get("magic"))
        if order not in ("raise", "merge", "cram") or kind == "unconfirmed":
            return result
    if kind in ("death", "respawn", "mode-refused", "dungeon-no-path", "dungeon-stall", "kit-exhausted"):
        return _select(e, "elapsedMs checks")
    return None


def _trial(e):
    name = e.get("name")
    # Some trial names append a template number. Only the approved verb survives.
    action = _label(name.partition("/")[0], _ACTIONS) if isinstance(name, str) else None
    if action:
        return {"kind": action, **_select(e, "elapsedMs travelMs recoveryMs xp kills consumed spent "
            "recoveredHp recoveredStamina upgrades stalledMs reward opportunityXp", "death failure",
            outcome=_OUTCOMES)}


def _size(state):
    # Default separators are conservative for the compact wire encoder.
    return len(json.dumps(state, allow_nan=False).encode("ascii"))


def _bounded(state, maximum):
    if _size(state) <= maximum:
        return state
    state["truncated"] = True
    for key in ("recentTrials", "recentActions", "recentEncounters", "recentEvents", "periods",
                "populations", "dungeonTrips", "fieldTrips", "previous", "outcomes", "actions",
                "development", "gear", "trinket", "itemMagic", "encounterReview", "dungeonReview",
                "events", "pack", "field", "dungeon", "unclassified", "seconds", "latestRescue",
                "latestPortalYield", "health", "latestLock", "latestGate", "approach", "fieldExposure",
                "fieldThreat", "seenWithin48m",
                "latestEncounter", "latestDecision", "latestPlan", "lastDungeon", "support", "recentVitals",
                "startLevel", "endLevel", "startKitUses", "endKitUses", "maxDrop", "unspent", "action",
                "nearPerPlayedMinute", "nearPercent", "lastXpAgeSec", "minHp", "minStamina"):
        if key not in state:
            continue
        records = state[key]
        if isinstance(records, list):
            while len(records) > 1:
                n = len(records) // 2
                records = records[:n] if key == "populations" else records[-n:]
                state[key] = records
                if _size(state) <= maximum:
                    return state
        del state[key]
        if _size(state) <= maximum:
            return state
    raise ValueError("Evidence byte cap cannot hold a character summary")


def build_evidence(db, end_ms, *, minutes=25, max_bytes=96000, levels=None, through_seq=None):
    """Project receipts in (end - minutes, end] and its preceding equal interval.

    Use through_seq for an inclusive historical decision cut. levels can be
    load_creatures(world_db), a conflict-filtered {template: level} map, or
    None to count only explicit creatureLevel values on combat receipts.
    The caller owns both SQLite connections and any read transaction.
    """
    if (type(end_ms) is not int or not 0 <= end_ms < 2**63 or type(minutes) is not int
            or not 1 <= minutes <= 120 or type(max_bytes) is not int or max_bytes <= 0
            or through_seq is not None and (type(through_seq) is not int or not 0 <= through_seq < 2**63)):
        raise ValueError("Invalid evidence interval, sequence or byte cap")
    start = end_ms - minutes * 60000
    opening, rows = _journal(db, start - minutes * 60000, end_ms, through_seq)
    (_, _, sample), (_, _, activity), (last_wall, _, health), (_, _, phase), (_, _, xp) = opening
    previous, current, events = Counter(), Counter(), Counter()
    periods, groups = defaultdict(Counter), {}
    actions, outcomes = defaultdict(Counter), defaultdict(Counter)
    history = {key: deque(maxlen=n) for key, n in (
        ("fieldTrips", 10), ("dungeonTrips", 10), ("recentActions", 24),
        ("recentEncounters", 24), ("recentTrials", 12))}
    incidents = defaultdict(lambda: deque(maxlen=5))
    state = {"minutes": minutes, "nearBandPercent": [80, 120]}
    inside = (_positive(phase.get("lb")) if phase.get("phase") == "inside"
              and phase.get("reason") == "arrival" else None)
    resumed = False
    last_xp = _number(xp.get("at"))
    sample_wall = pending = latest_sample = plan = None
    center = None
    approach = deque(maxlen=128)
    recent = deque(maxlen=240)
    threat = None
    last_clock = _number(sample.get("at"))

    for order, (wall, kind, e) in enumerate(rows):
        now = wall > start
        counters = (current, periods[(end_ms - wall) // 180000]) if now else (previous,)
        age = _age(end_ms, wall)
        at = _number(e.get("at"))
        if kind in ("session", "disconnect", "arrival", "death"):
            recent.clear()
            threat = None
            approach.clear()
            sample, sample_wall, pending = {}, None, None
            inside = None
            if plan and (kind != "arrival" or plan["event"] == "journey"):
                plan["status"] = "interrupted"
                plan = None
            if kind == "session":
                activity = {}
                resumed = True
                latest_sample = None
            elif kind == "death":
                for c in counters:
                    c["death"] += 1
                resumed, health = False, {}
        elif kind == "dungeon-phase":
            entered = e.get("phase") == "inside" and e.get("reason") == "arrival"
            inside = _positive(e.get("lb")) if entered else None
            if entered:
                for c in counters:
                    c["dungeonEntries"] += 1
        elif kind == "dungeon-result":
            inside = None
        elif kind == "sample":
            before = _number(sample.get("at"))
            dt = at - before if at is not None and before is not None else 0
            if sample_wall is not None and not (0 < dt <= 10000 and 0 < wall - sample_wall <= 10000):
                threat = None
            for c in counters:
                if at is not None and last_clock is not None and at >= last_clock:
                    c["playedMs"] += at - last_clock
                _vitals(c, e, sample, dt if 0 < dt <= 10000 else 0)
            sample, sample_wall = e, wall
            last_clock = at
            if now:
                latest_sample = (wall, e)
                if end_ms-wall<=180000:
                    recent.append((wall,e))
                    if end_ms-wall<=60000 and plan and plan["event"] == "journey" and plan["status"] == "planned":
                        remaining = _remaining(center, e)
                        if remaining is None or not 0 < dt <= 10000 or (approach and
                                not 0 < wall - approach[-1][0] <= 10000):
                            approach.clear()
                        if remaining is not None:
                            approach.append((wall, remaining))
            continue
        elif kind == "activity":
            for metric in ("kills", "loot"):
                value = _number(e.get(metric))
                if value is not None:
                    for c in counters:
                        c[metric] += max(0, value - (_number(activity.get(metric)) or 0))
            activity = e
            continue
        elif kind == "xp":
            if gain := _positive(e.get("gain")):
                for c in counters:
                    c["xp"] += gain
                    if e.get("contact") is True:
                        c["contactXp"] += gain
                last_xp = at
            continue
        elif kind == "health-review":
            # As in review.py, only infer a death across a short restart from
            # a fresh full vitae penalty. Never count it as a witnessed death.
            prior_at = _number(health.get("at"))
            earlier = _number(_obj(health.get("vitae")).get("multiplier", 1))
            later = _number(_obj(e.get("vitae")).get("multiplier", 1))
            if (resumed and 0 <= wall - last_wall < 300000 and prior_at is not None and at is not None
                    and 0 <= at - prior_at <= 150000 and earlier and later and earlier - later >= .039):
                for c in counters:
                    c["likelyGapDeaths"] += 1
            resumed, last_wall, health = False, wall, e
        elif kind in ("combat-yield", "habitat", "field-lock"):
            key = _positive(e.get("wcid"))
            # A lock's level describes the target. On a combat receipt,
            # level belongs to the adventurer and creatureLevel to the target.
            fact = _creature(levels, key, e.get("level" if kind == "field-lock" else "creatureLevel"))
            if now and kind == "field-lock":
                state["latestLock"] = {"ageSec": age, **fact, **_select(e, "metres stamina journey playerLevel",
                    "departing attacking selected withdrawing", goal=_ACTIONS)}
                if scout := _select(_obj(e.get("scout")), "nearby peers atStart firstMetres noticeMs"):
                    state["latestLock"]["scout"] = scout
            if kind == "combat-yield":
                hero, gain = _positive(e.get("level")), _positive(e.get("gain"))
                if not gain:
                    continue
                context = _place(e, inside)
                for c in counters:
                    _encounter(c, context, gain, hero, fact.get("creatureLevel"))
                if now:
                    receipt = {"ageSec": age, "context": context, "gain": gain, **fact}
                    if hero:
                        receipt["level"] = hero
                    if sample_wall is not None and 0 <= wall - sample_wall <= 10000:
                        receipt["before"] = _select(sample, "hp maxHp stamina maxStamina")
                    history["recentEncounters"].append(receipt)
                    state["latestEncounter"] = receipt
            if now and key:
                # Unknown or contradictory awards cannot join a known tier,
                # even when the same template was sighted in this window.
                group = groups.setdefault((key, fact.get("creatureLevel")), defaultdict(int, gains=[]))
                group.update(fact)
                group["ageSec"] = age
                if kind == "combat-yield":
                    group["gains"].append(gain)
                    group[context] += 1
                elif kind == "habitat":
                    group["newHabitats"] += 1
                else:
                    group["locks"] += 1
                    if e.get("attacking") is True:
                        group["attacking"] += 1
            continue

        if not now:
            continue
        # Retain the highest report (latest on ties), even if the
        # incident list rolls over. This does not trigger a new review.
        if end_ms - wall <= 180000 and kind in ("field-divert", "retreat", "retreat-extended"):
            tier = _threat_level(kind, e, levels)
            if tier and (threat is None or tier >= threat["creatureLevel"]):
                threat = {"event":kind, "creatureLevel":tier, "ageSec":age}
        if kind in _COUNT_ONLY or kind in ("retreat", "fatigue", "supply-search", "respawn",
                "dungeon-refusal", "dungeon-contact", "dungeon-gate", "dungeon-group", "dungeon-escape",
                "journey", "journey-arrival", "dungeon-plan", "field-transit-plan", "disconnect",
                "trophy-pickup", "trophy-result", "supply-rest", "health-hold", "kit-retry"):
            events[kind] += 1

        if kind == "health-review":
            state["health"] = {"ageSec": age, **_health(e)}
        elif kind == "development":
            state["development"] = {"ageSec": age, **_select(e, "health stamina endurance quickness "
                                     "defense heavy shield dirty enduranceRanks quicknessRanks dirtyRanks")}
        elif kind == "item-magic":
            state["itemMagic"] = {"ageSec": age, **_magic(e)}
        elif kind == "trinket":
            state["trinket"] = {"ageSec": age, **_select(e, "difficulty lore mana", "active xpSpell equipped")}
        elif kind == "loadout":
            state["gear"] = {"ageSec": age, **_gear(e)}
        elif kind == "encounter-review":
            state["encounterReview"] = {"ageSec": age, **_select(e, "level mean samples near typical "
                                         "target metres poorAwards", "low")}
        elif kind == "dungeon-review":
            state["dungeonReview"] = {"ageSec": age, **_dungeon_review(e)}
        elif kind in _PLANS:
            plan = {"ageSec": age, "event": kind, "status": "planned", **_plan(e, kind, levels)}
            center = e.get("center") if kind == "journey" else None
            approach.clear()
            state["latestPlan"] = plan
        elif kind == "dungeon-result":
            trip = {"ageSec": age, **_dungeon_trip(e)}
            history["dungeonTrips"].append(trip)
            if e.get("entered") is True:
                state["lastDungeon"] = trip
                events["enteredResults"] += 1
                if trip.get("surfaceArrival"):
                    events["surfaceArrivals"] += 1
            elif e.get("entered") is False:
                events["missedEntries"] += 1
        elif kind == "journey-result":
            trip = {"ageSec": age, **_select(e, "target near matched duration travelMs transferMs restMs "
                    "combatMs prepMs remaining xp fieldXp rate previousRate comparisonRate contactXp fromLevel awayMs", "better "
                    "challenge retry viaHub", reason=_REASONS)}
            history["fieldTrips"].append(trip)
            if "fieldXp" in trip:
                events["journeysAtSite"] += 1
            elif trip.get("travelMs") is not None and trip.get("travelMs") == trip.get("duration"):
                events["journeysWithoutArrival"] += 1
            if e.get("reason") == "measured":
                events["journeysMeasured"] += 1
            if trip.get("near", 0) > 0:
                events["journeysWithPeers"] += 1
        elif kind == "decision":
            decision = _decision(e)
            pending = None
            if action := decision.get("kind"):
                decision["ageSec"] = age
                if sample_wall is not None and 0 <= wall - sample_wall <= 10000:
                    decision["before"] = _select(sample, "hp stamina")
                state["latestDecision"] = decision
                history["recentActions"].append(decision)
                pending = (e.get("key"), decision)
                actions[action]["decisions"] += 1
                if source := decision.get("source"):
                    actions[action][source] += 1
        elif kind == "outcome":
            key = e.get("key")
            outcome = _label(e.get("outcome"), _OUTCOMES)
            if isinstance(key, str) and outcome:
                if pending and key == pending[0]:
                    action = pending[1]["kind"]
                    pending[1].update(_select(e, "duration", outcome=_OUTCOMES))
                    pending = None
                else:
                    action = _label(key.partition(":")[0], _ACTIONS)
                if action:
                    outcomes[action][outcome] += 1
                    outcomes[action]["durationMs"] += _number(e.get("duration")) or 0
        elif kind == "experiment-result":
            if trial := _trial(e):
                a = actions[trial["kind"]]
                a["trials"] += 1
                for key in ("xp", "kills", "elapsedMs", "travelMs", "recoveryMs", "stalledMs", "consumed"):
                    if trial.get(key):
                        a[key] += trial[key]
                if trial.get("failure") or trial.get("xp") or trial.get("death") or trial.get("consumed"):
                    history["recentTrials"].append({"ageSec": age, **trial})
        elif kind == "hunt-result" and type(e.get("matched")) is bool:
            events["huntMatched" if e["matched"] else "huntMissed"] += 1
        elif kind in ("confirmed", "unconfirmed", "issue"):
            if name := _label(e.get("kind"), _ORDERS):
                events[kind + "/" + name] += 1
                if name == "equip" and kind == "confirmed" and _number(e.get("value")) is not None:
                    events["upgrades"] += 1
        elif kind == "field-transit-result" and type(e.get("reached")) is bool:
            events["transferReached" if e["reached"] else "transferMissed"] += 1
        elif kind == "aura-result":
            events["aurasActive" if e.get("reason") == "active" else "auraUnconfirmed"] += 1
        elif kind in ("magic-link", "magic-recall") and e.get("ok") is True:
            if kind == "magic-link":
                events["portalTies" if e.get("slot") else "lifestoneTies"] += 1
            else:
                events["portalRecalls" if e.get("slot") else "lifestoneRecalls"] += 1
        elif kind == "supply-outcome" and e.get("kind") == "HealthKit" and e.get("reduced") is True:
            events["kitCharges"] += 1
            if e.get("failed") is True:
                events["kitFailures"] += 1
            elif (restored := _number(e.get("restored"))) is not None:
                events["reportedHp"] += restored
                events["kitHeals" if restored > 0 else "zeroHeals"] += 1
        elif kind in ("rest-result", "stamina-rest"):
            events[kind] += 1
            events[kind + "Change"] += _number(e.get("change")) or 0
            current["restHpMs" if kind == "rest-result" else "restStaminaMs"] += _number(e.get("elapsedMs")) or 0

        if plan:
            expected = _PLANS[plan["event"]]
            if kind == expected + "-phase":
                if phase := _label(e.get("phase"), "prepare approach transit hub inside surface return home linked"):
                    plan["status"] = phase
                    if phase == "inside" and e.get("reason") == "arrival":
                        plan["entered"] = True
            elif kind == "journey-arrival" and expected == "journey":
                plan["status"] = "arrived"
            elif kind == expected + "-result":
                plan.update(status="completed", **_select(e, flags="entered reached", reason=_REASONS))
                plan = None
        if (detail := _detail(kind, e)) is not None:
            item = {"ageSec": age, "event": kind, **detail}
            if kind in _GATE:
                state["latestGate"] = item
            elif kind == "field-rescue":
                state["latestRescue"] = item
            elif kind == "portal-yield":
                state["latestPortalYield"] = item
            incidents[(kind, detail.get("kind"))].append((order, item))

    if not latest_sample:
        raise ValueError("No current character sample")
    wall, latest = latest_sample
    if not _positive(latest.get("level")) or not _positive(latest.get("maxHp")):
        raise ValueError("No valid character level or maximum health")
    state.update(_summary(current))
    state.update(_select(latest, "level hp maxHp stamina maxStamina unspent", action=_ACTION_STATES))
    state["sampleAgeSec"] = _age(end_ms, wall)
    if sample_wall is None:
        state["awaitingSample"] = True
    seen = _select(_obj(latest.get("fieldContext")), "creatures peers above120 unknown within12",
                   "underAttack withdrawing resting supplierWalk")
    if seen and sample_wall is not None:
        state["seenWithin48m"] = seen
    if exposure := _field_exposure(recent,end_ms):
        state["fieldExposure"] = exposure
    if (threat and threat["creatureLevel"] > 1.2 * state["level"] and sample_wall is not None
            and end_ms - sample_wall <= 10000 and inside is None):
        state["fieldThreat"] = threat
    if (approach and plan and plan["status"] == "planned" and approach[-1][0] == wall
            and end_ms-wall <= 10000):
        state["approach"] = {"remainingMetres": approach[-1][1]}
        if len(approach) >= 2:
            state["approach"].update(observedSec=_age(wall, approach[0][0]),
                                     closedMetres=approach[0][1] - approach[-1][1])
    trends = {f"last{sec}Sec": row for sec in (20,60) if (row := _trend(recent,end_ms,sec))}
    if trends:
        state["recentVitals"] = trends
    if last_xp is not None and (t := _number(latest.get("at"))) is not None:
        state["lastXpAgeSec"] = max(0, _age(t, last_xp))
    pack = _obj(latest.get("pack"))
    state.update(_select(pack, "kitUses"))
    state["pack"] = _select(pack, "free mainFree kits burdenPercent pyreals spares")
    if previous:
        state["previous"] = _summary(previous)
    if len(periods) > 1:
        state["periods"] = [
            {"startAgeSec": min(minutes * 60, 180 * (i + 1)), "endAgeSec": 180 * i,
             **_summary(periods[i])} for i in sorted(periods, reverse=True) if periods[i]]
    state["populations"] = _populations(groups, state["level"])
    state["events"] = dict(events)
    state["actions"] = {k: dict(v) for k, v in actions.items()}
    state["outcomes"] = {k: dict(v) for k, v in outcomes.items()}
    state["recentEvents"] = [item for _, item in sorted(r for rows in incidents.values() for r in rows)[-64:]]
    state.update({k: list(rows) for k, rows in history.items() if rows})
    state["support"] = {
        "activeDungeonEntry": inside is not None,
        "completedEntry": "lastDungeon" in state,
        "landingObserved": bool(_positive(state.get("lastDungeon", {}).get("landingHp"))),
        "measuredFieldTrip": bool(events["journeysMeasured"]),
        "unreachedFieldTrip": bool(events["journeysWithoutArrival"]),
        "directPeerWin": bool(current["near"]),
        "confirmedUpgrade": bool(events["upgrades"]),
        "observedAura": bool(events["aurasActive"]),
    }
    return _bounded(state, max_bytes)


def decision_view(state):
    """Keep the current decision and counts. Trim repeated history only on the wire."""
    view = {k: v for k, v in state.items() if k not in ("previous", "recentTrials", "actions")}
    for key, limit in (("periods", 2), ("recentEvents", 12), ("recentActions", 4),
                       ("recentEncounters", 6), ("fieldTrips", 4), ("dungeonTrips", 3)):
        if key in view:
            view[key] = view[key][-limit:]
    if rows := view.get("populations"):
        view["populations"] = ([r for r in rows if r.get("directAwards")][:4] +
                               [r for r in rows if not r.get("directAwards")][:2])
    return _bounded(view, 20000)


def change_signature(state):
    """Local change detector. Ignore window age, sterile movement and small vital fluctuations."""
    material = {key: state.get(key) for key in (
        "level", "maxHp", "maxStamina", "death", "likelyGapDeaths", "near", "matched",
        "above120", "directAwards", "dungeonEntries")}
    for vital, maximum in (("hp", "maxHp"), ("stamina", "maxStamina")):
        if state.get(maximum) and state.get(vital) is not None:
            ratio = state[vital] / state[maximum]
            material[vital] = sum(ratio >= bound for bound in (.01, .2, .35, .55, .75, .9))
    if state.get("kitUses") is not None:
        material["kitUses"] = min(state["kitUses"], 6)
        if state["kitUses"] > 0 and state.get("maxHp") and state.get("hp") is not None:
            hp = state["hp"] / state["maxHp"]
            material["healAt"] = 50 if hp <= .50 else 75 if hp <= .75 else None
    short = state.get("recentVitals", {}).get("last20Sec", {})
    if short and state.get("maxHp"):
        if short["hpDown"] >= .2*state["maxHp"]:
            material["rapidLoss"] = True
        if short.get("kitUsesDown",0) >= 2:
            material["rapidKitUse"] = True
    for key in ("latestPlan", "latestGate", "latestEncounter", "latestPortalYield",
                "lastDungeon", "gear", "itemMagic"):
        material[key] = {k: v for k, v in state.get(key, {}).items() if k not in ("ageSec", "before", "mana")}
    lock = state.get("latestLock", {})
    material["lock"] = _select(lock, "creatureLevel journey", "attacking selected withdrawing")
    if seen := state.get("seenWithin48m"):
        material["contact"] = _select(seen, flags="underAttack withdrawing supplierWalk")
        material["contact"]["above120"] = bool(seen.get("above120"))
        material["contact"]["peers"] = bool(seen.get("peers"))
        material["contact"]["crowd"] = seen.get("within12",0)>=4
    health = state.get("health", {})
    material["vitae"] = _obj(health.get("vitae")).get("multiplier")
    material["pressure"] = health.get("pressure", 0) >= .75
    material["dungeonHold"] = state.get("dungeonReview", {}).get("hold")
    if trips := state.get("fieldTrips"):
        material["fieldTrip"] = {k: v for k, v in trips[-1].items() if k != "ageSec"}
    material["events"] = {k: v for k, v in state.get("events", {}).items() if k in (
        "door-blocked", "door-crossed", "mode-refused", "transferMissed", "dungeon-no-path",
        "missedEntries", "retreat", "kitFailures", "upgrades", "aurasActive", "confirmed/train",
        "field-rescue", "field-release", "interior-contact", "interior-reserve", "journey-contract",
        "surface-exit", "surfaceArrivals", "contract-wait", "contract-completed", "contract-accepted",
        "supply-rest", "health-hold", "kit-retry")}
    return hashlib.sha256(json.dumps(material, sort_keys=True, allow_nan=False).encode()).hexdigest()[:24]
