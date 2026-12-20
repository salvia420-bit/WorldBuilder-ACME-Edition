"""Offline comparison of Jev forecasts and recurring suggestions for field trials."""

import argparse
from collections import defaultdict
import json
import os
from pathlib import Path
import time

from jev_outcomes import HORIZON_MS, LABELS, scorecard


def _comparable(row, task):
    return all(row[key].get(task) in LABELS[task] for key in ("observed", "answers", "baseline"))


def _select(rows):
    """Mirror scorecard eligibility before slicing by context or recommendation.

    Filtering by advice first could let one future win support several trials.
    """
    candidates = []
    pending = censored = overlap = 0
    for row in rows:
        if row.get("pending") is True:
            pending += 1
        elif row.get("observed") is None:
            censored += 1
        elif (type(row.get("at")) is int and row["at"] >= 0
              and isinstance(row.get("pilot"), str) and row["pilot"]
              and all(isinstance(row.get(k), dict) for k in ("observed", "answers", "baseline"))
              and any(_comparable(row, task) for task in LABELS)):
            candidates.append(row)

    selected, next_at = [], {}
    for row in sorted(candidates, key=lambda r: r["at"]):
        if row["at"] < next_at.get(row["pilot"], 0):
            overlap += 1
            continue
        selected.append(row)
        next_at[row["pilot"]] = row["at"] + HORIZON_MS
    counts = {"rows": len(rows), "scored": len(selected), "overlap": overlap,
              "pending": pending, "censored": censored,
              "invalid": len(rows) - pending - censored - len(candidates),
              "pilots": len({r["pilot"] for r in selected})}
    return selected, counts


def _context(row, task):
    """Fixed, mutually exclusive groups based only on earlier measurements."""
    features = row.get("features")
    if not isinstance(features, dict):
        return "unknown"

    def count(key):
        value = features.get(key)
        if type(value) in (int, float) and 0 <= value < 2**53:
            return value

    if task == "peer":
        near, matched = count("near"), count("matched")
        if near is None or matched is None or near > matched:
            return "unknown"
        if matched < 4:
            return "sparse"
        if not near:
            return "noRecentPeer"
        return "minorityPeers" if 2 * near < matched else "halfOrMorePeers"
    if task == "risk":
        hp, full = count("hp"), count("maxHp")
        if hp is not None and full and hp < .35 * full:
            return "criticalHp"
        if count("death"):
            return "recentDeath"
        if count("likelyGapDeaths"):
            return "possibleGapDeath"
        if count("kitUses") == 0:
            return "emptyKit"
        stamina, maximum = count("stamina"), count("maxStamina")
        if (stamina is None or not maximum or count("kitUses") is None or hp is None or not full
                or count("death") is None or count("likelyGapDeaths") is None):
            return "unknown"
        return "lowStamina" if stamina <= .2 * maximum else "other"
    if count("dungeonEntries") is None:
        return "unknown"
    return "recentEntry" if count("dungeonEntries") else "noRecentEntry"


def _paired(rows, task):
    """Separate correct disagreements from misses shared by both forecasts."""
    positive = LABELS[task][0]
    positives = jev_only = baseline_only = missed = reference_missed = shared = 0
    for row in rows:
        actual = row["observed"][task]
        jev = row["answers"][task] == actual
        local = row["baseline"][task] == actual
        jev_only += int(jev and not local)
        baseline_only += int(local and not jev)
        if actual == positive:
            positives += 1
            missed += int(not jev)
            reference_missed += int(not local)
            shared += int(not jev and not local)
    return {"n": len(rows), "pilots": len({r["pilot"] for r in rows}), "positives": positives,
            "jevOnly": jev_only, "baselineOnly": baseline_only,
            "falseNegatives": missed, "baselineFalseNegatives": reference_missed,
            "bothMissedPositives": shared}


def _task(rows, task, score):
    paired = [row for row in rows if _comparable(row, task)]
    groups = defaultdict(list)
    for row in paired:
        groups[_context(row, task)].append(row)
    positive, negative = LABELS[task]
    return {"positive": positive, **_paired(paired, task),
            "falsePositives": score["classes"][negative] - score["correct"][negative],
            "baselineFalsePositives": score["classes"][negative] - score["baselineCorrect"][negative],
            **{k: score[k] for k in ("accuracy", "baselineAccuracy", "balancedAccuracy",
                                     "baselineBalancedAccuracy", "probabilityN", "brier", "baselineBrier")},
            "contexts": {k: _paired(groups[k], task) for k in sorted(groups)}}


def _later(rows):
    """Only known outcomes contribute to each denominator."""
    result = {"n": len(rows), "pilots": len({r["pilot"] for r in rows})}
    for task, label, key in (("peer", "success", "successes"), ("risk", "loss", "losses"),
                             ("progress", "dry", "dry")):
        values = [r["observed"].get(task) for r in rows]
        result[task + "N"] = sum(v in LABELS[task] for v in values)
        result[key] = values.count(label)
    return result


def _weak_mix(rows):
    # Use the same fixed choice vocabulary as the ledger's receipt validator.
    from jev_field import QUESTIONS

    weak = [r for r in rows if _context(r, "peer") in ("noRecentPeer", "minorityPeers")]
    groups = defaultdict(list)
    for row in weak:
        priority, test = (row["answers"].get(key) for key in ("priority", "test"))
        if (isinstance(priority, str) and priority in QUESTIONS["priority"]["criteria"]
                and isinstance(test, str) and test in QUESTIONS["test"]["criteria"]):
            groups[priority, test].append(row)
    # Rank by support alone. A rare outcome must never determine which
    # recommendation gets shown to the experimenter.
    repeated = [{"priority": priority, "test": test, **_later(group)}
                for (priority, test), group in groups.items() if len(group) >= 2]
    repeated.sort(key=lambda r: (-r["n"], -r["pilots"], r["priority"], r["test"]))
    return {**_later(weak), "repeatedGroups": len(repeated), "repeated": repeated[:6]}


def _versions(selected):
    """Split after deduplication so changing the review cannot count a horizon twice."""
    versions = defaultdict(list)
    for row in selected:
        features = row.get("features")
        if isinstance(features, dict):
            version = features.get("reviewVersion")
            versions[f"v{version}" if type(version) is int and version in (2, 3, 4, 5, 6) else "original"].append(row)
    result = {}
    for name, group in versions.items():
        scores = scorecard(group)
        empty = [r for r in group if type(r["features"].get("kitUses")) in (int, float)
                 and r["features"]["kitUses"] == 0]
        result[name] = {
            "scored": len(group),
            "emptyKits": {**_later(empty),
                          "relocate": sum(r["answers"].get("priority") == "relocate" for r in empty),
                          "resupply": sum(r["answers"].get("priority") == "resupply" for r in empty)},
        }
        for task, (positive, negative) in LABELS.items():
            score = scores[task]
            result[name][task] = {
                **{key: score[key] for key in ("n", "brier", "probabilityN", "balancedAccuracy")},
                "missed": score["classes"][positive] - score["correct"][positive],
                "positives": score["classes"][positive],
                "falseAlarms": score["classes"][negative] - score["correct"][negative],
            }
    return result


def _source(rows):
    selected, counts = _select(rows)
    score = scorecard(selected)
    return {**counts, **{task: _task(selected, task, score[task]) for task in LABELS},
            "weakMix": _weak_mix(selected), "byReview": _versions(selected)}


def diagnostics(rows):
    """Accept jev_field.study_rows. Return aggregate counts and fixed labels only.

    Registration has already split delayed responses out of live forecasts.
    jevOnly and baselineOnly count correct calls on disagreements. The first
    matching safety signal defines each risk group, checking critical HP,
    witnessed death, possible death during a gap, empty kits and low stamina
    in that order. Brier scores use the scorecard's paired probability subset.
    """
    sources = {"live": [], "replay": []}
    delayed = ignored = 0
    for row in rows:
        mode = row.get("mode") if isinstance(row, dict) else None
        if mode == "delayed":
            delayed += 1
        elif mode in ("live", "replay"):
            sources[mode].append(row)
        else:
            ignored += 1
    return {**{mode: _source(group) for mode, group in sources.items()},
            "delayed": delayed, "ignored": ignored, "horizonMs": HORIZON_MS,
            "weakMixRule": "At least four prior matched awards and fewer than half near level. "
                           "Up to six priority and test pairs seen in at least two windows.",
            "caveat": "Outcomes describe the controller as played. Advice was observational. "
                      "Only a controlled trial can test its effect. Windows are disjoint within "
                      "each pilot and source but can still be correlated."}


def route_report(home, names, start, end):
    """Compact read-only comparison. The route subset has its own disjoint selection."""
    from jev_field import readonly, study_rows
    from jev_review import totals, read_ledger
    from decimal import Decimal

    ledger = {key: row for key, row in read_ledger(home).items() if row[0] * 1000 <= end}
    rows = []
    if ledger:
        with readonly(Path(home) / "jev-usage.sqlite") as db:
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='study'").fetchone():
                rows = list(study_rows(db, names, start, end))

    def summarize(group):
        selected, counts = _select(group)
        scores = scorecard(selected)
        return {**counts, "usd": str(sum((Decimal(r["usd"]) for r in group), Decimal(0))),
                **{task: _task(selected, task, scores[task]) for task in LABELS}}

    live = [r for r in rows if r["mode"] == "live"]
    routes = [r for r in live if r["features"].get("routeReview") == 1]
    return {"budget": totals(ledger, end // 1000), "horizonMs": HORIZON_MS,
            "live": summarize(live), "routes": summarize(routes),
            "replay": sum(r["mode"] == "replay" for r in rows),
            "delayed": sum(r["mode"] == "delayed" for r in rows),
            "campaigns": {name: summarize([r for r in live if r["pilot"] == name]) for name in names}}


def report(home, names, start, end):
    """Read the existing study for receipts in (start, end], in UTC milliseconds."""
    from jev_field import readonly, study_rows

    path = Path(home) / "jev-usage.sqlite"
    if path.is_file() and not path.is_symlink():
        with readonly(path) as db:
            tables = db.execute("SELECT count(*) FROM sqlite_master WHERE type='table' "
                                "AND name IN ('study','spend')").fetchone()[0]
            if tables == 2:
                return diagnostics(study_rows(db, names, start, end))
    return {"status": "absent", **diagnostics(())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ids", nargs="+")
    parser.add_argument("--home", type=Path, default=os.getenv("DERETH_HOME") or Path.home()/".local/share/dereth")
    parser.add_argument("--minutes", type=int, default=1440)
    parser.add_argument("--end", type=int, help="Receipt cutoff in UTC Unix seconds")
    args = parser.parse_args()
    if args.minutes < 1:
        parser.error("Use a positive number of minutes")
    end = args.end * 1000 if args.end is not None else int(time.time() * 1000)
    print(json.dumps(report(args.home, args.ids, end - args.minutes * 60000, end),
                     separators=(",", ":"), allow_nan=False))


if __name__ == "__main__":
    main()
