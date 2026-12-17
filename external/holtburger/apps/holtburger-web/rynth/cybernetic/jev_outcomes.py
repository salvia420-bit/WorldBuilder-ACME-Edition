"""Score prospective Jev forecasts locally. No journal payloads leave this module."""

import json


HORIZON_MS = 180_000
MAX_GAP_MS = 10_000  # Same observation limit as review.summarize.
LABELS = {"peer": ("success", "miss"), "risk": ("loss", "safe"), "progress": ("gain", "dry")}

# Start at the last sample on the decision side of the boundary. Use a single
# SQLite snapshot, even while a campaign is appending events. Never read run
# settings, disconnect messages or the contents of unrelated events.
_WINDOW = """
    SELECT time, type, CASE WHEN type IN ('sample','combat-yield','dungeon-phase','clock-hold')
        THEN data END
    FROM events
    WHERE seq >= (SELECT seq FROM events WHERE type='sample' AND time<=? ORDER BY seq DESC LIMIT 1)
      AND time BETWEEN ? AND ?
      AND type IN ('sample','combat-yield','dungeon-phase','death','clock-hold',
                   'session','controller-build','run','disconnect','refresh','end','pause')
    ORDER BY time, seq
"""


def _number(value):
    # The journal is emitted by JavaScript. Reject booleans and unsafe numbers.
    return type(value) in (int, float) and -(2**53) < value < 2**53


def _health(state):
    hp, maximum = state.get("hp"), state.get("maxHp")
    if _number(hp) and _number(maximum) and maximum > 0 and 0 <= hp <= maximum:
        return hp / maximum


def _positive_int(value):
    return type(value) is int and 0 < value < 2**53


def _observed(task, witnessed, complete):
    """A witnessed positive settles the label even with incomplete coverage."""
    positive, negative = LABELS[task]
    if witnessed:
        return positive
    return negative if complete else None


def outcome(db, end_ms, *, horizon_ms=HORIZON_MS, levels=None):
    """Measure (end_ms, end_ms + horizon_ms] on a read-only campaign connection.

    Samples must bracket both endpoints, with no restart, long gap or stopped
    clock. Bracketing samples outside the interval contribute no labels. A short
    portal hold can be part of a successful arrival. Allow up to one sample gap
    of lost played time across the entire observation.

    Kills and XP refer only to positive direct combat receipts. Use the player
    level on each receipt and optionally fill absent creature levels from a
    trusted, conflict-free ACC map. None means a censored window or, within an
    observed window, an individual label that the evidence cannot resolve.
    """
    if type(horizon_ms) is not int or horizon_ms <= 0:
        raise ValueError("Expected a positive horizon in milliseconds")
    finish = end_ms + horizon_ms
    first = previous = None
    low = None
    missing_hp = missing_gain = False
    kills = matched = near = xp = entries = deaths = 0
    for wall, kind, raw in db.execute(_WINDOW, (end_ms, end_ms - MAX_GAP_MS, finish + MAX_GAP_MS)):
        if wall > finish and previous and previous[0] >= finish:
            break
        inside = end_ms < wall <= finish
        if kind == "death":
            deaths += int(inside)
            continue
        if kind not in ("sample", "clock-hold", "combat-yield", "dungeon-phase"):
            return None
        if not inside and kind in ("combat-yield", "dungeon-phase"):
            continue
        try:
            event = json.loads(raw)
        except (TypeError, ValueError):
            return None
        if not isinstance(event, dict):
            return None
        if kind == "sample":
            clock = event.get("at")
            if (not _number(clock) or clock < 0 or event.get("held") or event.get("refresh")
                    or event.get("hold") not in (None, "portal") or event.get("active") is False):
                return None
            if previous is None:
                if wall > end_ms:
                    return None
                first = wall, clock
            elif wall - previous[0] > MAX_GAP_MS or not 0 <= clock - previous[1] <= MAX_GAP_MS:
                return None
            previous = wall, clock
            if inside:
                hp = _health(event)
                if hp is None:
                    missing_hp = True
                elif low is None or hp < low:
                    low = hp
        elif kind == "clock-hold":
            if event.get("reason") != "portal":
                return None
        elif kind == "dungeon-phase":
            if event.get("phase") == "inside" and event.get("reason") == "arrival":
                entries += 1
        elif kind == "combat-yield":
            gain = event.get("gain")
            if not _number(gain):
                missing_gain = True
                continue
            if gain <= 0:
                continue
            kills += 1
            xp += gain
            player, creature = event.get("level"), event.get("creatureLevel")
            if creature is None and levels is not None and _positive_int(event.get("wcid")):
                creature = levels.get(event["wcid"])
            if _positive_int(player) and _positive_int(creature):
                matched += 1
                near += int(4 * player <= 5 * creature <= 6 * player)

    if previous is None or previous[0] < finish:
        return None
    elapsed = previous[0] - first[0]
    played = previous[1] - first[1]
    if played <= 0 or abs(elapsed - played) > MAX_GAP_MS:
        return None
    peer = _observed("peer", near, matched == kills and not missing_gain)
    risk = _observed("risk", deaths or (low is not None and low < .35), low is not None and not missing_hp)
    progress = _observed("progress", kills or entries, not missing_gain)
    return {"peer": peer, "risk": risk, "progress": progress,
            "near": near, "matched": matched, "kills": kills, "death": deaths,
            "lowHp": low, "entries": entries, "xp": xp}


def baseline(state):
    """Unfitted persistence forecast using only the pre-decision summary.

    Repeat recent peer wins and progress. Current critical HP or evidence of
    a recent death predicts loss. XP rate is a proxy when direct counts are
    absent. No pilot identity, later events, or learned thresholds are used.
    """
    def positive(key):
        return _number(state.get(key)) and state[key] > 0

    hp = _health(state)
    peer = positive("near")
    risk = positive("death") or positive("likelyGapDeaths") or (hp is not None and hp < .35)
    progress = peer or positive("matched") or positive("dungeonEntries") or positive("xpPerPlayedMinute")
    return {"peer": "success" if peer else "miss", "risk": "loss" if risk else "safe",
            "progress": "gain" if progress else "dry"}


def _probability(row, task):
    """Match the receipt parser's rounding tolerance and restore unit mass."""
    probabilities = row.get("probabilities")
    if not isinstance(probabilities, dict):
        return None
    dist = probabilities.get(task)
    labels = LABELS[task]
    if not isinstance(dist, dict) or set(dist) != set(labels):
        return None
    if not all(_number(value) and 0 <= value <= 1 for value in dist.values()):
        return None
    total = sum(dist.values())
    if abs(total - 1) <= .02:
        return dist[labels[0]] / total


def _metrics(labels, forecasts):
    """Accuracy and mean class recall on exactly the same paired examples."""
    classes = dict.fromkeys(labels, 0)
    model = classes.copy()
    local = classes.copy()
    buckets = {}
    probability_n = brier = baseline_brier = 0
    for actual, answer, reference, probability in forecasts:
        classes[actual] += 1
        model[actual] += int(answer == actual)
        local[actual] += int(reference == actual)
        if probability is not None:
            target = int(actual == labels[0])
            probability_n += 1
            brier += (probability - target) ** 2
            baseline_brier += int(reference != actual)  # Hard 0/1 forecast, same subset.
            index = min(4, int(probability * 5))
            count, total, positives = buckets.get(index, (0, 0, 0))
            buckets[index] = count + 1, total + probability, positives + target

    def balanced(hits):
        if all(classes.values()):
            return sum(hits[k] / classes[k] for k in labels) / len(labels)

    n = len(forecasts)
    calibration = [{"lower": i / 5, "upper": (i + 1) / 5, "n": count,
                    "meanForecast": total / count, "observedRate": positives / count}
                   for i, (count, total, positives) in sorted(buckets.items())]
    return {"n": n, "classes": classes, "correct": model, "baselineCorrect": local,
            "accuracy": sum(model.values()) / n if n else None,
            "baselineAccuracy": sum(local.values()) / n if n else None,
            "balancedAccuracy": balanced(model), "baselineBalancedAccuracy": balanced(local),
            "probabilityOf": labels[0], "probabilityN": probability_n,
            "brier": brier / probability_n if probability_n else None,
            "baselineBrier": baseline_brier / probability_n if probability_n else None,
            "calibration": calibration}


def scorecard(rows, *, horizon_ms=HORIZON_MS):
    """Compare timely forecasts, earliest non-overlapping window per pilot first.

    The caller supplies actual decision times (at, UTC ms), excluding backfills.
    Count a task only when the observation and both forecasts have valid labels.
    Non-overlap prevents counting the same future twice. Adjacent windows can
    still be correlated. A single observed class cannot give balanced accuracy.

    Binary Brier scores use the stated probability of success, loss or gain.
    Lower is better. Compare to the hard-label baseline only on the same rows.
    Calibration reports occupied fifths, lower bound inclusive, 1 in the last.
    """
    if type(horizon_ms) is not int or horizon_ms <= 0:
        raise ValueError("Expected a positive horizon in milliseconds")
    pairs = {name: [] for name in LABELS}
    next_at = {}
    scored = overlap = 0
    candidates = [row for row in rows if isinstance(row, dict) and type(row.get("at")) is int
                  and row["at"] >= 0 and isinstance(row.get("pilot"), str) and row["pilot"]
                  and all(isinstance(row.get(k), dict) for k in ("observed", "answers", "baseline"))]
    for row in sorted(candidates, key=lambda r: r["at"]):
        pilot, at = row["pilot"], row["at"]
        valid = {}
        for task, labels in LABELS.items():
            triple = tuple(row[key].get(task) for key in ("observed", "answers", "baseline"))
            if all(value in labels for value in triple):
                valid[task] = triple
        if not valid:
            continue
        if at < next_at.get(pilot, 0):
            overlap += 1
            continue
        next_at[pilot] = at + horizon_ms
        scored += 1
        for task, triple in valid.items():
            pairs[task].append((*triple, _probability(row, task)))
    return {"rows": len(rows), "scored": scored, "overlap": overlap,
            "unavailable": len(rows) - scored - overlap,
            **{task: _metrics(labels, pairs[task]) for task, labels in LABELS.items()}}
