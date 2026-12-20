> **Current player instructions** are in [Playing in an unfamiliar world](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/PLAYER.md). This archive describes the previous guided controller. For a fresh independent installation follow the [current setup](../../tools/rynth-player/README.md) and leave paid review off.

# Run one campaign and check a change

Use these instructions on the configured Dell laptop. [Overview](README.md) · [Agent brief](agent-brief.md) · [Optional Jev](jev.md)

## 1. Inspect the running campaign

The commands below are read-only. `report` summarizes past runs and `evaluate` checks what the character has learned from gameplay.

~~~bash
wb-bot status
wb-bot report
wb-bot evaluate
~~~

Look for `Local supervisor active`, `running` set to true and an advancing play clock. The supervisor continues `local-learner` across six-hour sessions and checks for a restart every minute. One mounted archive supplies game assets. Leave both mounted for two copies of saves. A low-memory or disk-space check can defer a start. A safety pause calls for investigation.

Use `wb-bot` for starts and stops. The launcher connects to the isolated ACE world on port 19000 via bridge 18080. A direct campaign launch with the stock client could connect to the everyday server on port 9000. Leave that server alone. Keep the launcher, its logs and all character data private.

## 2. Measure before editing

Run in a Bash terminal. Use a common end second for all reports. The first report compares **two adjacent 25-minute windows**. The second gives six non-overlapping windows. Both can show partial coverage on a new campaign. Allow at least 50 minutes of continuous comparable play for a first pair and 150 minutes for a full six.

~~~bash
umask 077
state="$HOME/.local/state/wb-headless"
export DERETH_HOME="$state/atlas" PYTHONDONTWRITEBYTECODE=1
export PATH="$state/node/bin:$PATH"
cd "$HOME/projects/WorldBuilder-ACME-Edition/external/holtburger/apps/holtburger-web" || exit
out=$(mktemp -d "$state/review.XXXXXXXX") || exit
end=$(date +%s)
printf '%s\n' "$end" > "$out/end"
git rev-parse HEAD > "$out/revision"
git status --short > "$out/working-tree"
python3 rynth/cybernetic/review.py local-learner --encounters \
  --minutes 25 --end "$end" --jev-status > "$out/compare.json"
python3 rynth/cybernetic/review.py local-learner --encounters \
  --minutes 25 --windows 6 --end "$end" --jev-status > "$out/trend.json"
node --no-warnings rynth/cybernetic/route_report.mjs local-learner \
  --windows 6 --warmup 12 --end "$end" \
  --html "$out/routes.html" --json "$out/routes.json"
printf 'Private report folder %s\n' "$out"
~~~

Open `routes.html` locally. The 12-hour warmup supplies prior evidence where available and stays outside the six scored windows. Check `routes.local-learner.covered` in each JSON window before trusting its route breakdown. The route comparison runs in shadow mode by default. A route the character skipped has an unknown outcome. Keep the reports outside Git.

To print the counts in the same shell, use this small summary.

~~~bash
python3 - "$out/compare.json" <<'PY'
import json, sys
with open(sys.argv[1]) as source:
    data = json.load(source)
for key in ("baseline", "current"):
    window = data[key]
    row = window["campaigns"]["local-learner"]
    seconds = row["playedSec"]
    rate = round(60 * row["near"] / seconds, 3) if seconds else "n/a"
    print(key, window["end"], "seconds", seconds, "near/min", rate)
    print({k: row[k] for k in ("near", "matched", "unmatched", "unplayedSec",
           "death", "exhaustedSec", "staminaObservedSec", "overCapacitySec",
           "burdenObservedSec", "kitUses", "scoutRepeatM", "journeyRepeatM")})
PY
~~~

- A near-level win needs positive direct combat XP against a matching creature at 80–120% of the character's level. Keep unmatched awards visible. Quest rewards and total kills can tell a different story.
- For several windows use `60 × sum(near) / sum(playedSec)`. Keep travel, shopping, failed approaches and recovery in the time cost. A zero denominator is unavailable. Flag low match coverage or little observed time.
- Compare similar levels, terrain, supplies and goals. Keep tutorial time, outages and deployments separate. Watch deaths, exhaustion, burden above capacity and unavailable healing. Look at the observed seconds for each condition.
- Use a 10–30 minute diagnostic to locate a specific problem. Trace one trip from departure to outcome and record a case where the existing rule worked. If there is no repeated problem, collect more evidence.

## 3. Test one change safely

Before editing gameplay code, finish any manual study and wait for `wb-bot pause` to return successfully. Check the save in `$state/logs/supervisor.log` and the snapshots under `wb-headless/saves/` on both drives. Never copy a live database over a save. Keep the login, campaign journal and private world together. Check hashes before restoring to an empty private instance.

~~~bash
wb-bot pause
wb-bot status
git status --short
wb-memory
free -m
df -h /
cat /sys/fs/cgroup/dev/builds/cgroup.events
~~~

Stay in the web app directory from step 2. Preserve all existing edits, including the first-start `Store.claim` fix. Write a small failing case and a counterexample. Change only the rule that explains the failure. The example below exercises the hunt and campaign tests. Use `tests/rynth_dungeons.test.mjs` for dungeon changes. The [Jev guide](jev.md) has the offline Python tests.

The active campaign holds the heavy slot even in protocol mode. Check `wb-memory` and `free -m` before **each** heavy command. Confirm `heavyBusy` is false, `buildCap` is true and there is no cooldown. Require at least 2,560 MiB available, `populated 0` in the build cgroup and no other heavy job. Keep 15 GiB or more free on the SSD. Wait if any check fails. Run one command at a time through the cap.

~~~bash
free -m
cat /sys/fs/cgroup/dev/builds/cgroup.events
if [ "$(free -m | awk '/^Mem:/{print $7}')" -ge 2560 ] &&
   grep -qx 'populated 0' /sys/fs/cgroup/dev/builds/cgroup.events &&
   [ "$(df -BM / | awk 'END{print $4+0}')" -gt 18432 ]; then
  "$HOME/.local/bin/capped-build" node --test --test-concurrency=1 \
    tests/rynth_autonomy.test.mjs tests/rynth_cybernetic.test.mjs
else
  echo 'Wait for memory, disk space or an idle build group.'
fi
~~~

Review `git diff` and `git diff --check`. Fix failing tests or remove only your experimental edits before restarting. Never reset the working tree, wipe a journal or roll back a character to improve a result.

## 4. Check the outcome

Resume only if you paused a running campaign and the reserve is healthy. Respect manual holds and cooldowns.

~~~bash
wb-bot resume
wb-bot status
~~~

Wait for play to advance. Confirm the expected behavior in the next short diagnostic. Then leave the bot alone for at least two hours and repeat step 2. To compare across a pause, add `--baseline-end` with the saved pre-change Unix second to the two-window command. Keep the new window entirely after the restart. Record the revision and local changes on both sides.

Keep an improvement provisional until several comparable windows agree without worse safety or missing observations. Check another session, ideally overnight. Mark the six-hour restarts. If the character changed level or left the tutorial in the meantime, record that limitation. A different town or seed is a separate experiment.
