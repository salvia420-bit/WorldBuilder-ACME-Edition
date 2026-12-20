> **Current player instructions** are in [Playing in an unfamiliar world](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/PLAYER.md). This archive describes the previous guided controller. For a fresh independent installation follow the [current setup](../../tools/rynth-player/README.md) and leave paid review off.

# Repeating the Vast Rynth work on the laptop

The historical `local-learner` controller could hunt, trade, recover and learn from earlier outcomes without a model. A developer or coding agent can use those observations to improve the rules between runs. Jev is an optional observer. It has no control over the character.

| If you want to… | Start here |
| --- | --- |
| Inspect the running bot, compare journeys or test a change | [Local runbook](local-run.md) |
| Reproduce the first local navigation stall using read-only counts | [Academy investigation](first-investigation.md) |
| Give a coding agent the same kind of work | [One experiment per pass](agent-brief.md) |
| Understand the $0.20 limit or choose a paid study | [Jev opt-in guide](jev.md) |

## What the history shows

Between 21:35 UTC on December 17 and 12:10 UTC on December 18, 2026, the retrieved history contains **133 commits**. Of those, 131 touched the cybernetic controller directory and 128 touched Rynth tests. These groups overlap. Two touched Jev Python code, covering review timing and temporary provider outages. The repeated pattern is to find a specific failure, improve the evidence or one rule, and add cases for when that rule should and should not apply.

| Example from Git | What to look for in a local run |
| --- | --- |
| `1bfa54ad` and `b8aead55` measured repeated walking and compared street segments | A different destination can still send the character down the same road. Compare distance retraced and encounters earned. |
| `deb1ab03` reconsidered a hunt after a second fruitless pass | Did the pilot confirm the area was empty, or did an interruption prevent observation? |
| `896a8540` identified danger during blocked scouting | Check attacks and lost healing charges before treating an obstruction as a navigation problem. |
| `5b460cff` reconciled indoor XP receipts | Count the same kill once when two counters cover it. |
| `ec33ae11` kept brief shop visits on the outbound hunt clock | Charge the trip for the stop. End an interrupted journey when there is insufficient evidence of a safe return. |

The commit history shows code and tests. It cannot tell us which tests ran on Vast, the exact prompt, who was active at each moment or actual charges. The recovered material did not include a complete private run transcript or the Vast Jev ledger. The earlier [field notes](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/EXPERIMENTS.md#four-stopped-campaigns-17-december-2026) give a separate example of how the team evaluated play.

## Why measure the bot independently

The December 17 notes describe four campaigns, `field-holt`, `clean-adaptive`, `fresh-depth` and `ward-study`. After filtering 3,115 live decisions for usable outcomes and spacing samples at least three minutes apart per character, the review retained 566 intervals. Jev missed 48 of 67 deaths or drops below 35% HP and raised 33 false alarms.

With known encounter outcomes, characters earned a near-level win in 4 of 83 intervals starting without healing charges and 126 of 451 starting with charges. That is a reason to inspect resupply. Level, damage, location and readiness could also explain the difference. A practical next question is whether the character left a reachable vendor without affordable healing supplies, and what happened on its next trip.

Run a **single pilot** here. Reuse the measurement method, keep the observation time honest and change one thing at a time. Four concurrent browsers would exceed the laptop's one-heavy-job rule.

## Check the reconstruction

From the current checkout, these commands only read Git history.

~~~bash
cd "$HOME/projects/WorldBuilder-ACME-Edition/external/holtburger/apps/holtburger-web" || exit
span='b8d9d3d8^..ec33ae11'
git rev-list --count "$span"
git rev-list --count "$span" -- rynth/cybernetic
git rev-list --count "$span" -- 'tests/rynth*.test.mjs' 'tests/test_rynth*.py'
git log --oneline "$span" -- 'rynth/cybernetic/*jev*.py'
git show ec33ae11 -- rynth/cybernetic/prospect.js tests/rynth_autonomy.test.mjs
~~~

Further reading includes the [controller instructions](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/README.md), [route comparison method](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/ROUTE_GRAPH.md#reproduce-the-comparison) and [recorded experiments](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/EXPERIMENTS.md). The local controls and backup layout are in `~/.local/state/wb-headless/README.md`.
