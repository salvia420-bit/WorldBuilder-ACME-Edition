# Holtburger route learning

**Design proposal for autonomous pilots**

The goal is to finish more level-appropriate fights per hour while staying alive and supplied. Use a weighted, directed graph to learn which trips achieve that goal. Share the results across pilots and check each character's readiness before departure.

## What the graph should explain

Two consecutive 25-minute reports from 17 December 2026 show why both encounter quality and time matter. The figures combine Field, Clean, Fresh and Ward. An active minute is one minute played by one pilot, including travel, shopping and recovery.

| UTC interval | Near-level / matched fights | Near-level share | Near-level fights per active minute | XP per active minute | Deaths |
|---|---:|---:|---:|---:|---:|
| 17:36–18:01 | 35 / 70 | 50.0% | 0.368 | 2,274 | 1 |
| 18:01–18:26 | 31 / 116 | 26.7% | 0.341 | 3,436 | 0 |

The second interval earned more XP while finishing fewer near-level fights. The share fell sharply because the pilots also fought many more creatures outside the band. These windows describe the change. They cannot identify its cause.

Use **near-level fights per active minute** as the primary measure. Keep the share, XP, deaths and time spent exhausted alongside it. Show each pilot separately before pooling the totals.

## Model a trip

Each node describes a place and the readiness that changes what a pilot can do there. Each directed edge represents one attempted action. A trip connects those actions from departure through combat, recovery and return.

```mermaid
flowchart LR
    H["Holtburg • loaded"] -->|Sell accepted items| B["First buyer"]
    B -->|Sell remaining gear| P["Second buyer"]
    P -->|Buy supplies| R["Ready to travel"]
    R -->|Learn and cast| A["Weapon buffs active"]
    A -->|Enter| N["Town Network"]
    N -->|Exit| T["Redspire"]
    T -->|Reach entrance| D["Tumerok Cavern"]
    D -->|Confirmed combat XP| K["Near-level fights"]
    K -->|Loot and return| H
    H -->|Hunt nearby| L["Outgrown field"]
    L -->|Low return| H
    D -->|Unsafe group| E["Withdraw and recover"]
    E -->|Reassess| R
```

The arrows illustrate choices. Eligibility, observed prices, accessible entrances and the live threat scan determine which choices exist on a given visit.

| Store | Example | Why it matters |
|---|---|---|
| Place | Town, vendor placement, door and approach side, portal landing, dungeon floor | Two vendors of the same type can have different entrances. A return walk can fail even if the outward walk succeeded. |
| Readiness | Level band, HP and stamina reserve, burden, kit charges, elixirs, usable weapon spells, active buffs, quest stage | A pilot with a focus and no usable spell still needs a scroll. |
| Attempt | Pilot, session, event sequence, trip ID, action, origin, destination, elapsed time, outcome | Retries consume time. A disconnect leaves an unresolved outcome. |
| Evidence | Source, timestamp, character level, build, sample count and last successful crossing | ACC and world data suggest candidates. Confirmed visits establish results for this build. |

Keep continuous values in the attempt record. Use a few readiness bands for comparisons so a one-point stamina change does not create a new location history.

### Weight an edge

Track the median duration, the fraction of resolved attempts that succeeded and the typical change in supplies. Keep the underlying counts. For example, if a pilot crosses a doorway twice in eight attempts, label the edge `2/8 crossed`. If the two successful visits took 20 seconds each and the six failures took 40 seconds each, the route consumed 280 seconds for two crossings. A planner that budgets 20 seconds per crossing will repeatedly choose the wrong entrance.

Use these weights to estimate the cost of reaching a hunt. When the complete trip already has measured results, its elapsed time includes those costs.

## Learn from outcomes

1. **Check feasibility.** Apply existing health, stamina, burden, portal access, retreat and combat rules first. Check the actual inventory, available mana and known spells. A promising route cannot override a failed check.
2. **Compare complete trips.** For similar levels and readiness, divide the sum of near-level combat receipts by the sum of active trip minutes. Include failed approaches, zero-kill withdrawals and restocking time. Count each minute once. Keep partial trips visible until resolved.
3. **Prefer supported routes.** Show the number of attempts and distinct pilots behind each estimate. Give a safe, untested route a bounded trial when established alternatives perform poorly. A single successful trip is weak evidence.
4. **Recheck at each decision.** Replan when a door fails, a purchase changes burden, a spell becomes usable or a new threat appears. Verify the landing before using a portal connection again.

Keep the stages of each action distinct.

| Action | Evidence of success | Failure worth learning from |
|---|---|---|
| Open and cross a door | Physics update followed by a measured crossing | An appraisal says open while the client still sees a solid door. Record a delivery problem separately from a locked door. |
| Sell and resupply | Items leave inventory and payment matches. Purchases appear with the expected cost. | A jeweller declines armor. Preserve the armor for another buyer and remember the refused category at this counter. |
| Prepare Item Magic | The pilot learns a castable spell, equips the correct item and confirms the active aura. | A focus, scarabs and tapers are present, but the only learned tier exceeds current skill. |
| Hunt or withdraw | Match combat XP to the creature and pilot level at the time of the award. Record a safe exit separately. | A promising entrance repeatedly produces no fights because every reachable path crosses a dangerous group. |
| Complete a trophy trip | Track pickup, delivery and confirmed reward separately. | A Gardener Pincer in the pack still needs a turn-in. Credit the reward once and keep it out of combat XP. |

### Two decisions to test

**Fresh needs its first weapon spell.** Compare the next long hunt with a short rest followed by a trip to a verified apprentice. Forecast only the stamina gained from measured recovery. Recheck the live seller, route, price, components, Mana Conversion and usable spell tier after the break. Measure time to the first confirmed aura and subsequent combat results.

**Field needs a second buyer.** After selling part of the load, recompute the remaining offers. Preserve the option to buy +65 stamina elixirs when the first healer only sold +25 potions. Allow a convenient town visit to fill healing kits to 12. In the field, use the existing supply before making a dedicated kit trip. Check projected burden and leave room for casting supplies.

## Detect unproductive loops

Find **strongly connected components** in the recently observed graph. Within each component, every node can reach every other node. This identifies possible cycles. The chronological trip history shows whether a pilot actually repeated one.

For an initial replay test, flag a route after three returns to the same area and similar readiness within 25 active minutes. Require poor near-level yield relative to a safe alternative and no meaningful progress in supplies, spell access, recovery or quest stage. Treat these thresholds as adjustable.

- Discount the specific repeated transition for one review window. Keep emergency exits and essential recovery available.
- Reconsider it sooner when a new observation changes the situation, such as a confirmed crossing, a new buff or a level gain.
- Preserve productive circuits. A successful dungeon run that ends back in town is useful even if it forms a cycle.
- If no safer alternative has evidence, record the missing information and test one reachable approach within the normal retreat limits.

## Share evidence and review every 25 minutes

Pool verified crossings, vendor receipts and trip outcomes by location, direction and comparable readiness. Deduplicate by pilot, session and event sequence. Keep personal quest credit, portal ties, inventory and cooldowns local. Reduce the influence of old failures after a relevant server or routing change.

| View | What to plot | Question it answers |
|---|---|---|
| Geographic heatmap | Near-level fights per active minute by area and floor, with visits, deaths and failed entrances | Where can this level range fight productively? |
| Sankey diagram | Pilot-minutes flowing from departure area through activity to outcome, with a single outcome per time segment | Where did the available time go? |
| Time series | Consecutive 25-minute windows by pilot, with deployment markers and observation coverage | Did a change improve encounter quality without increasing deaths or exhaustion? |

For Jev review, prioritize uncertain routes where another observation could change the decision. Compare forecasts with later outcomes and a baseline using only local evidence. Track confirmed spend, unresolved reservations and useful reviews across all pilots under the shared budget. Keep live movement and purchases under the existing controller.

### Reproduce the comparison

The table combines the four distinct campaigns in the saved reports for windows 11 and 12. The first had 5,710.8 active seconds and 216,451 XP. The second had 5,455.1 active seconds and 312,392 XP. Pool counts and seconds before dividing. Use an unavailable value when a denominator is zero.

With the original journals and world data, run this read-only comparison from
`external/holtburger/apps/holtburger-web/rynth/cybernetic`.

```sh
python3 -B review.py field-holt clean-adaptive fresh-depth ward-study \
  --encounters --minutes 25 --end 1797531960
```

[review.py](review.py) counts a matched fight as near-level when the creature's level is between 80% and 120% of the pilot's level, inclusive. Report unmatched awards separately. Use `60 × near / playedSec` for the rate. Show time over 100% burden and time at zero stamina alongside their observed seconds.

### Rollout

Start by reconstructing trips from existing journals. Compare the graph's suggestions with actual choices in chronological order, using only evidence available at each decision. Record disagreements and why each route passed or failed. Unchosen routes have unknown outcomes.

Then trial one decision change at a time on comparable pilots. Review several complete windows, including the cost of preparation and return. Expand only when the near-level rate improves without a material increase in deaths, exhaustion or overload.

Relevant code includes [shared observations](knowledge.mjs), [field selection](prospect.js), [dungeon and town travel](dungeons.js), [supply decisions](resupply.js) and [Jev evaluation](jev_field.py).
