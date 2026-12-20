> **Current player instructions** are in [Playing in an unfamiliar world](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/PLAYER.md). This archive describes the previous guided controller. For a fresh independent installation follow the [current setup](../../tools/rynth-player/README.md) and leave paid review off.

# One experiment per pass

Use this as a standing brief for the next development session. [Local commands](local-run.md) · [Evidence from Git](README.md)

## Brief to give a coding agent

> Improve sustained near-level wins per played minute for the existing `local-learner` campaign. Preserve the character, its history, all existing edits and the ordinary-player rules. The controller must play and learn independently of any model. Leave paid studies off. Use the local laptop and its current checkout. Do not rent compute, start extra pilots, push or schedule changes.
>
> Read the machine rules and [runbook](local-run.md). Record the current commit, local edits and whether the bot was already paused. Review the latest complete, comparable 25-minute windows. Trace one repeated loss of time or safety through the local evidence. Include a similar successful trip. Separate missing evidence from a bad decision. Identify the smallest change that could address the difference.
>
> If the evidence is weak, report what to collect next. Otherwise pause cleanly before editing, verify both saves, reproduce the issue in a deterministic test and add a case that must keep working. Run the targeted test before and after the fix. Check `wb-memory` and `free -m` and use `~/.local/bin/capped-build`. Keep one heavy job at a time. Preserve existing safety checks and any unrelated changes.
>
> Resume a previously running campaign once safe. Use comparable windows and include failed trips. Record numerator, denominator, coverage, safety outcomes, interventions and uncertainty. Distinguish a passing test from an observed improvement. If the observation period is incomplete, leave a specific comparison to make later. Keep raw journals, keys, logs, saves and personal data private.

## Worked example from commit `ec33ae11`

**Question.** When a character stepped into a shop on the way to a hunt, did the controller record a failed approach too soon?

**Change.** [prospect.js](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/prospect.js) keeps an eligible journey active through a brief shop visit close to its observed street position. Time spent shopping still counts. The controller requires continuity and checks for danger and recovery.

**Test.** Search [rynth_autonomy.test.mjs](../../external/holtburger/apps/holtburger-web/tests/rynth_autonomy.test.mjs) for `a short visit across a shop threshold`. The sale case returns to the same journey without a cooldown and accounts for 21,500 ms. The other cases cover a stale observation, different goal, distance, timeout, stall, death, attack, jump and trial. A broad rule that ignored indoor transitions would fail those cases.

**Field check.** Count approaches with a shop crossing, confirmed returns, interrupted trips and eventual wins. Keep the shop time in the denominator. Check that attacks and genuine interruptions still end the approach. The test establishes accounting behavior. The effect on real hunting needs measured play.

## Where to investigate

| Observation | First files under `rynth/cybernetic/` | Check before editing |
| --- | --- | --- |
| Long walks over the same streets | `trail.js`, `prospect.js`, `drive.js` | Separate necessary return trips from repeated outbound scouting. |
| Repeated entrances with no fight | `dungeons.js`, `route_report.mjs` | Confirm arrival, admission, floor and observation coverage. |
| Kits exhausted during travel | `resupply.js`, `drive.js` | Check price, cash, charges, burden, reachability and incoming damage. |
| High XP but few near-level wins | `review.py`, `yields.js` | Reconcile direct awards, creature levels and duplicate counters. |
| A route suggestion disagrees with play | `route_graph.js`, `route_replay.mjs` | Reconstruct information available at the decision. Keep untried outcomes unknown. |

## Short experiment record

Keep a private record alongside the reports. Add only sanitized, reproducible findings to the repository's [experiment log](../../external/holtburger/apps/holtburger-web/rynth/cybernetic/EXPERIMENTS.md) when appropriate.

| Record | Include |
| --- | --- |
| Setup | UTC end seconds, revision and local edits, town, level, equipment and known interruptions |
| Observation | Repeated failure, counterexample, counts, suspected cause and alternative explanation |
| Test | Failing case, protected behavior, changed rule, commands and results |
| Before and after | Near wins / played seconds, wins per minute, matched and unmatched awards, coverage and failed trips |
| Safety | Deaths, exhausted seconds / observed seconds, overload seconds / observed seconds, kit shortages |
| Decision | Keep, revert only this change or collect more evidence, with the reason and next check |
