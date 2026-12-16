"""Compare outdoor visits using only a campaign's own local observations."""
import argparse
from bisect import bisect_left, bisect_right
from collections import defaultdict
import json
from pathlib import Path
import sqlite3


def observations(db):
    samples = []
    kills = []
    transitions = []
    previous = 0
    # Read once in sequence order. A browser reconnect resets its kill tally.
    for kind, raw in db.execute("""
            SELECT type, data FROM events WHERE type IN
            ('sample','session','activity','arrival','death') ORDER BY seq"""):
        e = json.loads(raw)
        at = e["at"]
        if kind == "activity":
            kills.extend([at] * max(0, e["kills"] - previous))
            previous = e["kills"]
        elif kind == "sample":
            pose = e.get("pose") or {}
            cell = pose.get("objCellId")
            if cell and e.get("xp") is not None:
                x = (cell >> 24) * 192 + pose["x"]
                y = ((cell >> 16) & 255) * 192 + pose["y"]
                samples.append((at, cell, x, y, e.get("action")))
        else:
            transitions.append(at)
            if kind == "session":
                previous = 0
    return samples, kills, transitions


def visits(samples, kills, transitions, *, width=48, start=0, end=None, separate=False):
    """Stratify entries by earlier kills, then check the following 30 seconds.

    Read the full history even for a held-out evaluation period. Neither
    later kills nor the current entry contribute to the earlier count.
    """
    times = [s[0] for s in samples]
    areas = defaultdict(list)
    seen = {}
    groups = [{"visits": 0, "withKill": 0} for _ in range(3)]
    next_allowed = max(start, 40000)
    for i, (at, cell, x, y, action) in enumerate(samples):
        if end is not None and at + 30000 > end:
            break
        if (cell & 65535) >= 256 or at < 40000:
            continue
        key = x // width, y // width
        nearby = areas[key]
        # Only kills since the previous sample can belong to this location.
        previous = times[i - 1] if i else 0
        nearby.extend(kills[bisect_right(kills, previous):bisect_right(kills, at)])
        away = at - seen.get(key, -60000)
        seen[key] = at
        if away < 60000 or at < next_allowed or action in ("Combat", "Loot"):
            continue
        j = bisect_left(times, at + 30000)
        if j == len(times) or times[j] > at + 38000:
            continue
        if bisect_right(transitions, at + 30000) > bisect_left(transitions, at - 5000):
            continue
        prior = bisect_right(nearby, at - 60000) - bisect_right(nearby, at - 3600000)
        group = groups[min(prior, 2)]
        group["visits"] += 1
        if bisect_right(kills, at + 30000) > bisect_right(kills, at):
            group["withKill"] += 1
        if separate:
            next_allowed = at + 30000
    return dict(zip(("none", "one", "twoOrMore"), groups))


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("database", type=Path)
    cli.add_argument("--start", type=int, default=0, help="first entry, in played seconds")
    cli.add_argument("--end", type=int, help="latest outcome, in played seconds")
    cli.add_argument("--separate", action="store_true", help="require disjoint outcome windows")
    args = cli.parse_args()
    with sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True) as conn:
        history = observations(conn)
    print(json.dumps({width: visits(*history, width=width, start=args.start * 1000,
                                    end=None if args.end is None else args.end * 1000,
                                    separate=args.separate) for width in (48, 96, 192)}, indent=2))
