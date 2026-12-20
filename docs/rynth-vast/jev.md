> **Current player instructions** are in [Playing in an unfamiliar world](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/PLAYER.md). This archive describes the previous guided controller. For a fresh independent installation follow the [current setup](../../tools/rynth-player/README.md) and leave paid review off.

# Jev is opt-in

[Overview](README.md) · [Local runbook](local-run.md)

**Normal play costs $0 in Jev calls.** Starting or resuming `wb-bot` does not start a monitor. The historical commands here use a foreground terminal and hidden prompt. The [current optional launchers](../../tools/rynth-player/REVIEWERS.md) require explicit opt-in. The bot keeps its own policy, memory and actions with or without a study.

## How the smaller budget works

| Limit in [jev_review.py](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/jev_review.py) | Meaning |
| --- | --- |
| $0.20 | Maximum for a rolling 24 hours. Checkpoints, field reviews and replays share it. |
| $0.18/day | Field pacing target across all pilots. This averages $0.0075/hour and leaves room for short checkpoints. |
| $11.30 | Existing total ceiling across the study. It stays in force across restarts. |
| $0.006 | Reserved before a request. A verified response replaces it with the actual cost. An uncertain request still counts. |

The shared spacing in seconds is `verified cost × 86,400 / 0.18`. At the rate required by the code, 10,000 input tokens with free output cost $0.00021. That works out to **100.8 seconds** between field decisions, or about 403 seconds per pilot with four equally active pilots. Preparation and network time count toward the wait. Quieter periods accumulate no credit. The monitor also checks the previous hour's charges and reservations. A checkpoint can still fit when ordinary field reviews are waiting.

This spreads reviews through an **active study**. A 25-minute study stops after that interval. There is no automatic daily run or minimum spend. The monitor gives uncertain route choices early attention, then looks for new decisions among waiting pilots. The clock alone cannot create a fresh decision. Spare capacity can review historical decisions with later outcomes hidden unless you use `--no-replay`.

One private `$DERETH_HOME/jev-usage.sqlite` covers the processes using that home. Use the same home every time. Keep earlier charges and unresolved reservations intact. Other applications, other homes and any remote copy have independent ledgers. The code checks reported key usage, available allowance and the required discounted TypeSafe endpoint before submitting a decision. These controls do not change an account-wide provider setting.

## Preview locally for free

In Bash, while the pilot is active, run the following to see the projected features, budget and existing results. These commands need no key.

~~~bash
umask 077
export DERETH_HOME="$HOME/.local/state/wb-headless/atlas" PYTHONDONTWRITEBYTECODE=1
cd "$HOME/projects/WorldBuilder-ACME-Edition/external/holtburger/apps/holtburger-web" || exit
python3 rynth/cybernetic/jev_field.py local-learner
python3 rynth/cybernetic/review.py local-learner --encounters --minutes 25 --jev-status |
  python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin)["jev"]["spending"], indent=2))'
python3 rynth/cybernetic/jev_diagnostics.py local-learner --minutes 1440
~~~

Check `rollingDayLimit`, `confirmedLast24hUsd`, `reservedLast24hUsd`, `remaining24hUsd` and `unresolved`. An absent study is normal before first use. For exact checkpoint coverage use `--end` with the original Unix end second on the review command and inspect the full JSON. `--jev-status` never requests missing coverage.

## Paid study only when explicitly chosen

The next command can **spend money and send data externally**. Use it separately in the same private terminal only after deciding to opt in. It sends selected numeric features and categories to the required zero-retention endpoint. Login information, names, chat, raw IDs and coordinates stay local. Enter the key only at the hidden prompt. Never put it in a command, script, log or chat.

~~~bash
python3 rynth/cybernetic/jev_field.py local-learner --live --minutes 25 --no-replay
~~~

This limits field sampling to fresh decisions. Omit `--no-replay` to include the historical comparisons used in field research. A single foreground session may run for 1–1,440 minutes. The same rolling cap applies throughout. The manual alternatives `review.py --encounters --jev` and `jev_review.py --live` can also spend money.

Press **Ctrl+C in the study terminal** to end it early. The monitor also exits after five minutes without an active pilot. `wb-bot pause` is a separate control. Recheck local status after stopping. If a request has an unresolved charge, keep the ledger and check the provider receipt before considering further study. Never retry an uncertain request or bypass a pricing or budget refusal.

## Evaluate what Jev added

The monitor asks for fixed recommendations and three forecasts about the next 180 seconds under the existing controller. Check for a near-level win, death or HP below 35%, and progress through direct combat XP or a confirmed dungeon arrival. Use the free diagnostics above to compare live forecasts with the local baseline. Keep replays and late responses separate. Report counts, missed losses and false alarms on complete, non-overlapping examples. Avoid acting on a recommendation without supporting gameplay evidence.

To test the spending rules offline, follow the [pause and resource checks](local-run.md#3-test-one-change-safely) first. From the web app directory run the mock tests in isolation.

~~~bash
"$HOME/.local/bin/capped-build" python3 -B -m unittest discover -s tests -p 'test_rynth_jev*.py'
~~~
