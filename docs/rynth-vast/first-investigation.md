> **Current player instructions** are in [Playing in an unfamiliar world](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/PLAYER.md). This archive describes the previous guided controller. For a fresh independent installation follow the [current setup](../../tools/rynth-player/README.md) and leave paid review off.

# First investigation on the laptop

[Runbook](local-run.md) · [Brief for a developer](agent-brief.md)

**Can a character keep choosing new destinations while stuck in the same room?** Yes. During the first local Academy run on December 18, 2026, the goals changed while the recorded positions stayed in a small part of one cell. The controller requested a refresh at 1,088.858 played seconds for persistent stagnation.

| Played seconds, start included and end excluded | Position samples | Distinct cells | Detours | Recorded goal outcomes |
| --- | ---: | ---: | ---: | --- |
| 240–360 | 56 | 14 | 0 | 5 successes, 1 timeout |
| 480–1,080 | 187 | 1 | 97 | 33 blocked, 11 superseded, 1 timeout |
| 1,089–1,130 | 19 | 1 | 8 | 2 blocked |

The final interval remained in the same cell after the refresh. The intervals have different lengths. They show movement and a subsequent stall, without establishing why it happened. A blocked goal can generate several detours. Count outcomes separately from attempts.

## Reproduce the observation privately

This reads the first part of the original local journal one record at a time. It prints aggregate counts only. Played time excludes time spent offline. The same seconds on another pilot will describe different activity.

~~~bash
python3 -B - <<'PY'
from collections import Counter
from pathlib import Path
import json

path = Path.home() / ".local/state/wb-headless/atlas/local-learner/events.jsonl"
ranges = [(240, 360), (480, 1080), (1089, 1130)]
counts = {r: Counter() for r in ranges}
cells = {r: set() for r in ranges}
with path.open() as stream:
    for line in stream:
        if not line.endswith("\n"):
            break
        event = json.loads(line)
        kind, data = event["type"], event["data"]
        if kind not in ("sample", "outcome", "detour", "refresh"):
            continue
        at = data.get("at", -1)
        if kind == "sample" and at >= 1130000:
            break
        if kind == "refresh":
            print("refresh at played second", at / 1000)
        for r in ranges:
            if r[0] * 1000 <= at < r[1] * 1000:
                if kind == "sample" and data.get("pose"):
                    cells[r].add(data["pose"]["objCellId"])
                    counts[r]["sample"] += 1
                elif kind == "outcome":
                    counts[r][data["outcome"]] += 1
                elif kind == "detour":
                    counts[r]["detour"] += 1
                    counts[r]["replaced"] += int("replacedStep" in data)
for r in ranges:
    print(r, len(cells[r]), "cells", dict(counts[r]))
print("Same cell across refresh", len(cells[ranges[1]]) == 1 and cells[ranges[1]] == cells[ranges[2]])
PY
~~~

## What to test next

Read the [earlier indoor experiment](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/EXPERIMENTS.md#preserve-the-original-path-during-a-blocked-indoor-step). In the ten-minute stall, only 23 of 97 detours recorded a replacement step. That count alone does not prove a defect. The first attempt for each goal never needs replacement.

1. Group by goal attempt. In [drive.js](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/drive.js), check for a door or passage, a changed route or a move away from the prior position. Each can change the next step.
2. Reproduce a failed three-step sequence with [indoorSidestep](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/planner.js). Check whether small back-and-forth movements caused the controller to retain a failed waypoint. Check whether the character actually reached a different floor or made progress.
3. Use [the stationary indoor retry test](../../external/holtburger/apps/holtburger-web/tests/rynth_cybernetic.test.mjs) as a starting point. Protect genuine movement, new paths, doors and floor changes. Preserve the attempt limit. Avoid hardcoding a room, teleporting, editing saves or forcing the one-way Academy exit.
4. A useful result would show actual travel into new cells and a confirmed objective or XP gain. Fewer detours by themselves could mean the character stopped trying. Compare equal intervals, report interruptions and check deaths.

The Academy is a poor place to estimate long-run field hunting rates. First verify movement and progression. Evaluate near-level wins per minute after the character reaches ordinary play.
