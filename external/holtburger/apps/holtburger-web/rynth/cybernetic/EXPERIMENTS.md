# Field journal, 15–16 December 2026

These were experiments in a local ACE world. Each character used the normal
Aluvian Soldier starter, seed 1, Rynth and VTank in headless Chromium. The
character had player access. No model or privileged movement was used.
[Run instructions and measurement definitions](README.md) cover replication.
The [trial summaries](trials.json) include hashes, counters and timestamped
milestones. Times ending in `Ms` and event times (`at`) are milliseconds of
played time. Login, portal loading and pauses are excluded. Each ten-minute
window uses increases in the cumulative XP record, so a partial login snapshot
in `adaptive-b` cannot count a second time.

## What changed after each trial

| Trial | Observed result | Follow-up |
| --- | --- | --- |
| E0, control-a | 340 played seconds at the entrance, 0 XP, no kills. | Give the kernel a goal even when it sees no nearby fight. |
| Startup and door probes | Checking health before the first web host snapshot produced false disconnects. The initial ACE process also crashed in multithreaded landblock processing. | Wait for an in-world pose and the first snapshot. Run subsequent trials with single-threaded landblock processing in a temporary local server configuration. |
| E3, adaptive-b, Holtburg | 637 seconds across manual pauses and policy changes. First XP at 83.7 seconds. Finished level 2 with 1,196 total XP, 25 combat confirmations, eight loot pickups, 19 verified raises and one turn-in. | The first golems kept respawning before the character could return. Restrict indoor acquisition, allow looting after a kill, and give the return trip priority when the item arrives. |
| Same character, Foreman branch | Confirmed the 1,000 XP Training Master reward, portal, NPC reply and Carpenter Wasp Wing acquisition. Death at 369.9 seconds, respawn at 375.2. The wing handoff did not complete. | Keep quest items and history across death, separate current location from completed quests, and cap attempts at a shared obstacle. |
| E3, adaptive-d, fresh Holtburg | Token collected at 49.6 seconds. The 1,000 XP handoff finished at 55.2, total 1,024 XP. Portal contact occurred between samples. The bot inferred the wrong location and tried to shop. | Consume the explicit teleport-arrival event. Defer shopping during training. |
| E3, adaptive-e and adaptive-f | Shoushi opened the first two doors, failed on the third, excluded the edge and changed routes. 0 XP in 100 seconds. Yaraq earned 160 XP in 115 seconds, with seven kills but no token pickup during observation. | Move closer on the second door attempt. Compare another route out of training. |
| E3, exit-a, Sanamar | Jonathan offered the token at 9.3 seconds. The character gave it back, received items and arrived outside by 16.8. After 243 seconds it had reached level 5, earned 14,209 XP including 11,000 for the exit, killed four creatures and made two pickups. | Separate exit XP from later earnings. Restrict vendor selection after an attempt to buy kits at a scrivener. Use collision previews for wider outdoor detours. |
| E3, exit-b, Holtburg | Arrival confirmed at 11.4 seconds. XP followed at 12.6. At 41.4 the atlas selected The Chicken about 117 metres away. The client subsequently saw it and a regular Chicken nearby. The character died at 223.4, respawned at 228.7, earned XP again at 253.4, and reached level 6 by 336 seconds. | Wait for late rewards. Attribute a hunt to the defeated GUID or a nearby same-WCID target. Check outdoor frontier arrival horizontally and verify vital ranks against the host's XP table. |

The first trial predates the stable server configuration. The table is a
development log. Changes to policy, world state, elapsed time and starting town
prevent a causal ranking of E0–E3. Older hunt completions could coincide with
an incidental nearby kill. Earlier counters also included a transient XP
snapshot on relog and credited spending to the strategic clock. Use the
high-water total and the timestamped XP and inventory events for comparisons.
The reporting code reconstructs a delayed exit reward for the first two exit
journals.

## Sustained play in Holtburg

The `exit-b` diagnostic ran for 602 played seconds in one session. It ended
at level 6 with 24,676 XP, including 13,676 earned after the exit. The bot
recorded 20 kills, 22 pickups, 50 confirmed raises and 32 discovered tiles.
It earned XP 30 seconds after dying. The longest gap in strategic progress
was 96.2 seconds, below the two-minute stall threshold. The planner picked
two atlas hunts, ten live hunts, 31 hunts from memory and five scouting trips.
This run shows that returning to productive play after death is possible.
It does not isolate the effect of any single feature.

## Matched starts in Sanamar

Each arm had a fresh character, seed 1, explicit Academy exit and a budget of
60 played seconds. The last sample can exceed the budget by a few seconds.
All four `pilot-*` arms earned zero XP on a shared server. The three active
policies repeatedly failed at the same door. In a separate diagnostic
server copy the door broadcast still targeted the disconnected baseline
character. This made the comparison unreliable.

For `clean-*` the original ACE executable was restarted before each trial,
clearing in-memory landblocks. The world database was retained. Each arm
used the same policy digest within the series. All three active controllers
passed the door. This result motivated a default wait for landblock unload
and a single-arm mode for externally managed resets.

| Trial | Played seconds | Exit reward | Other XP | Kills | Pickups |
| --- | ---: | ---: | ---: | ---: | ---: |
| clean-baseline | 61 | 0 | 0 | 0 | 0 |
| clean-explore | 61 | 11,000 | 1,679 | 2 | 2 |
| clean-atlas | 62 | 0 | 12 | 0 | 0 |
| clean-adaptive | 61 | 11,000 | 1,608 | 2 | 0 |

In `clean-atlas` the controller tried to return Jonathan's token on the tick
that it appeared. The transfer remained unconfirmed for 20 seconds. The
character then resumed training. The subsequent policy waits 1.5 seconds
after receiving the token and allows one retry per goal if the original
item is still present and no reward or arrival was seen. The cause of the
missed handoff is uncertain. These short trials do not rank the policies.
For `clean-adaptive` the matched observation ends at the **first stop**,
61,237 ms. The following merchant trials resumed that same character.

## Long experiment and camera rehearsal

`field-holt` used the revised Jonathan timing. The character obtained the
token at 8.3 seconds, attempted the handoff at 10.0, arrived at 17.2 and
received 11,000 XP at 18.0. The first launch ran for 5,966 played seconds,
including an automatic reconnect. It reached level 12 with 181,448 XP
including 170,448 beyond the exit reward, 186 kills, 96 pickups, 207 raises
and six deaths. All six deaths were followed by a confirmed respawn and
further XP. Death-to-earning times ranged from 28 to 95 seconds. The longest
strategic gap was 374.9 seconds. The controller spent 775.1 seconds (13.0%)
beyond the two-minute threshold.

Three problems influenced the next iteration.

* Combat and looting excluded the progression slot for over six minutes.
  The character held 33,344 unspent XP immediately before its first death.
  One tick at a time can now go to advancement while preserving the lock.
* Between played minutes 60 and 70, samples attributed 558 seconds to
  Loot with zero pickups. Another dry spell triggered relocation after five
  minutes. The controller now pauses fresh searches after 45 seconds of
  unproductive loot activity while allowing a pickup to finish.
* A kill granted XP 1.1 seconds after the third death while the character
  was still dead. The first gain after the respawn came 39.5 seconds after
  death. The report now requires an intervening respawn for this measure.

The initial launch did not meet the two-hour uninterrupted target. The
web server stopped briefly and was restarted. At about 98 minutes the
WebSocket bridge stopped and required an external restart. The player
supervisor detected the stale connection, logged in again and saw another
2,000 XP. I paused the campaign for the rendered follow-up. The recovery
demonstrates reconnect behavior once the service is restored.

There was a short overlap near minute 96. I resumed the earlier `exit-a`
character in Sanamar to test the camera. Its first stop was 243 seconds
and its second 376 seconds, at level 6 with 19,423 XP, nine kills and
12 pickups. The characters were in different towns sharing an ACE process
and compute resources. This rehearsal was separate from the matched starts.
The first view was dark. After warm-up the local viewer received 17–29
distinct frames per second. I pinned the client sky to daylight and used
the GTX 1080 for WebGL and CPU encoding for the next session. Output at
30 fps can repeat frames when the game runs slower.

## Shop access and recovery in Sanamar

The unrendered Sanamar character and the rendered field character shared
one local world and the same host during these trials. The first attempt
at a fresh account triggered the server's first-administrator rule after a
restart. The runner detected elevated flags before installing the bot.
I removed the accidental grant from that one new account and excluded it
from play. I used the existing player account for `clean-adaptive` instead.
Later probes ran on one CPU core to limit contention with video encoding.
The candidate browser modules were served only to that test client.

* In Holtburg the outdoor planner ignored Hudriffa about 36 metres away
  inside a building and had tried Wantorth 515 metres away. Using the real
  EnvCell data, an outdoor approach to Hudriffa can pass through a 2.5 m
  opening. A different shop's shortest raw route used a 1.5 m window.
  The search now considers nearby indoor vendors and filters the exits
  before the graph search.
* In Sanamar the first three sidesteps returned to the same corner near
  (183, 90) in landblock `32d9`. The client sometimes reported a clear
  segment across an obstacle. A bounded search for multiple turns, using
  collision previews and the observed stall, reached the healer. Actual
  use requests at both doors yielded no observed opening. The planner
  now gives each failed shop its own cooldown.
* The first approach to Tod Burgni stopped beside an opening 1.83 m tall,
  starting 1.14 m above the floor. Checking the sill revealed a floor-level
  entrance two rooms away. The shopkeeper also stood directly behind an
  open counter. At 1,866.7 played seconds a normal use from the pavement
  opened the shop. The bot checked 59 stock rows, found no healing kits
  and bought nothing. A counter is only a destination on the street.
* The bot earned no XP from 728.1 through 1,982.7 seconds. It tried new
  goals after two minutes, changed areas after five and refreshed its
  browser session after fifteen. Its first further gain was 808 XP after
  a 1,254.7-second gap, still on the earlier policy. The refresh alone
  did not resolve the stall.
* This motivated retracing the observed walk to the last outdoor XP gain.
  I replayed the stored samples up to the two diagnostic events, with the
  nearest previous checkpoint, recorded local observations and atlas.
  The new planner chose to retrace 12 legs (231 m) at the five-minute
  mark and 24 legs (348 m) at fifteen minutes. The replay establishes
  the decision only. Sparse samples can miss a bend around a wall.
* The next launch started at 2,106 played seconds with 28,681 XP. It
  recovered from a browser disconnect and reached 3,188 seconds with
  58,347 XP, level 8, 30 additional kills and 69 additional pickups.
  After its two deaths it earned XP again in 31.9 and 15.2 seconds.
  The total recorded stall time stayed at 1,298.5 seconds, so the new
  retracing behavior never triggered in this live interval. I paused this
  planned 45-minute run after about 20 minutes of wall time as combined
  memory use approached the host limit.
* The resumed character earned 3,238 XP in 289 more played seconds. It
  reached level 9 before a memory guard paused the second browser. The
  follow-ups used shorter launches with the same guard. At 3,621 seconds
  the character had 34 free slots and 174% burden. Empty slots had proved
  a poor estimate of capacity for movement.

## Payment and inventory

At 9,420.7 played seconds in `field-holt`, the shop opened and the bot
requested a sale. It still had 31 pyreals and the item after the server
acknowledgement. The pack had zero free slots. In this ACE build,
`Player_Commerce.HandleActionSellItem` checks `ItemsToReceive` for room
for the coin stacks before removing sold merchandise. A positive payout
needs at least one slot. The next policy reserves two during looting,
can merge compatible stacks and checks both sides of a merge. A later
sighting within reach can clear a failed travel cooldown. It cannot clear
a rejected transaction. Tests cover these changes. No sale was inferred
from the acknowledgement.

In Sanamar I raised the priority of merchants when a character at 150%
burden or higher has eligible duplicates. At 3,671.3 seconds the planner
selected Blacksmith Karlus Loc from the atlas and the walk failed. It
then reached the pavement at Tod Burgni's counter. This browser process
ended unexpectedly at 3,787.5 seconds, with no clean stop record. The
subsequent login acquired the shopkeeper at 2.61 m, opened the shop and
sold one looted duplicate pair of Chainmail Gauntlets (WCID 55). At
3,791.6 seconds the item was gone and the balance had risen from 1,290
to 8,300 pyreals. The first subsequent samples showed 32 slots free and
burden declining from 177% to 174%. Further pickups raised it to 183%.
I added a pause on new corpse searches at 175%, released below 160%.

## Reading supplies

The first food probe produced no assessments. A second probe checked the
actual rows. Chicken (262) and Rabbit Carcass (5633) were cooking ingredients
and Mana Potion (379) was miscellaneous. All three had the Food description
flag. An appraisal of each returned Stamina +10, Stamina +1 and Mana +25,
respectively. Peppermint Stick (13222) and Brown Beans (7825) lacked that
flag. None was a verified source of health. I changed the controller to
use the observed vital and magnitude, then let the VTank supplies loop
decide when to use an item. A decrease in inventory, change in the vital
and a matching restoration message are three separate observations.

## A stale position after death

The rendered character walked into the Drudge Hideout while scouting.
At 14,703.8 played seconds it died. At 14,706.0 the client received an
arrival in `a9b4` but its pose stayed in `019e`. Health returned at the
old position. The existing respawn counter advanced. The rendered scene
remained in the dungeon. At both the two-minute replan and five-minute
relocation, all 20 objects in the diagnostic snapshot were in `a9b4`.
This was a mismatch between two available observations. A healthy
connection, movement and positive HP together could not establish a
successful return.

I compared the 26 distinct sampled arrivals available at this point,
counting repeated events for a cell at the same played time once. In
25 cases the client's next pose in the destination block or an immediate
neighbor came within 1.210 seconds. I replayed the 18 returns after death
through the revised controller, feeding the recorded poses, times and HP.
For 17 it made no request. For the mismatch it requested one clean login
at the first recorded sample beyond the eight-second limit, 9.803 seconds
after arrival. The timer uses played time, excluding portal presentation.
This replays the detection decision. The original live session retained
its fifteen-minute timer.

I closed the stuck game browser manually at 23:34:23 UTC, leaving the
supervisor, server and encoder running. The supervisor logged the same
character back into the lifestone area at 23:35:02, about 39 seconds later.
The fresh session loaded the revised controller at 15,381.8 played seconds.
It confirmed two inventory merges and resumed earning XP at 23:36:55.
The 790-second interval from death to renewed earnings includes manual
intervention. It cannot count as an autonomous recovery.

I reproduced the same mismatch in a native Holtburger test by letting
movement restore prediction of the dungeon position between `PlayerTeleport`
and the destination `UpdatePosition`. The pending arrival now resets a
body that resumed prediction. A stale packet cannot consume that arrival
and a later ordinary echo leaves prediction alone. The test failed on the
old code and passed with all 1,213 world tests after the change. The live
incident had no packet trace to establish this particular ordering. The
rendered session continued using its original WebAssembly build.

A second failing test gave the predicting body a self update with a
null cell, followed by the real destination at the same teleport sequence.
The null update had consumed the pending arrival. A null cell now leaves
the arrival pending. Both regressions passed with all 1,214 world tests.
The second release WebAssembly module has SHA-256
`f7c5250f6a69498b43b95e0f6b908285c4a7d52b5a4ad53e13a7e74b6d93b6f6`.
The generated JS bindings matched the installed set. The experiment runner
can now serve an alternate module to a single browser with `--wasm` and
records its digest with the controller installation.

## Returning to productive areas

I compared outdoor observations through 15,600 played seconds in Holtburg
and 4,203 in Sanamar. Each visit started with the first sample in a 48 m
square, including a return after at least a minute away. I skipped combat
and looting at entry, the stale dungeon interval, sessions, deaths or
teleports within five seconds before or 30 seconds after entry, and visits
without a sample 30–38 seconds later. A kill was assigned to the location
of the first sample after it. Outcomes count visits followed by at least
one kill within 30 seconds, anywhere.

| Prior kills in that square 1–60 minutes earlier | Holtburg, rendered | Sanamar |
| --- | ---: | ---: |
| None | 156 / 263 | 10 / 42 |
| One | 16 / 21 | 3 / 5 |
| Two or more | 30 / 37 | 6 / 9 |

Time windows can overlap. Travel direction, nearby spawns, equipment and
level were uncontrolled. I also tried 96 m and 192 m squares. They gave
smaller differences in the rendered run. These data suggested a candidate
action to test. Deliberately going back could still waste time or lead to
a blocked route.

Discarding overlapping 30-second windows in order of entry still gave
20 / 24 for two or more earlier kills and 62 / 105 with none in Holtburg.
This removes double counting of outcomes but cannot control for location.
The following commands reproduce the comparison from the private journals.
Add `--separate` to discard overlapping windows.

```bash
python3 rynth/cybernetic/visits.py "$DERETH_HOME/field-holt/campaign.sqlite" --start 5966 --end 15600
python3 rynth/cybernetic/visits.py "$DERETH_HOME/clean-adaptive/campaign.sqlite" --end 4203
```

## Live return trips in Sanamar

I built the Rust fix for WebAssembly in a separate target directory and
served the result to the second browser only. The JavaScript bindings
and TypeScript definitions matched the original files byte for byte.
The new binary's SHA-256 was
`7fe39df24d635f426d1deb1abf25960c0719e6ab8bceef76fb2e9456d817e0cf`.
The first test of that build started at 4,203.2 played seconds, using the
original character and its journal. Replaying the preceding hour found
19 outdoor areas with kills, including 13 with two or more.

* The character was inside a shop with one usable exit. Three door uses
  before login had produced acknowledgements without an observed opening.
  After another failed walk the planner spent two minutes waiting for the
  exit cooldown. The fourth use opened the door at 4,354.8 seconds. No
  special movement was used.
* At 4,356.5 seconds the character chose an 84 m trip to an area where it
  had made earlier kills. It closed about 52 m in 13 seconds. The five-minute
  relocation timer canceled that trip and retraced a path to the same area,
  first walking about 20 m back toward the shop. The character earned
  828 XP at 4,393.8 seconds. I count this as a timeout on the first trip.
  The next version allows a return to continue through that timer if it
  has closed at least 12 m, has at most 48 m remaining and began less than
  a minute ago. The usual two-minute goal timeout still applies.
* The 95 m trip at 4,526.7 seconds ended with a nearby kill and 800 XP
  after 44.002 seconds. This satisfies the controller's trip condition.
  The earlier 30-second comparison starts on entry to a square, whereas
  trip duration includes the approach.
* Tod Burgni displayed 59, 60 and 59 stock rows on three visits without
  a kit. The next policy remembers this result for buying trips.
* At another exit the position crossed between the indoor and outdoor
  cells 57 times in 66 samples over 107.5 seconds. Of 32 combat samples
  there, 29 had the same target and three had no target. None earned XP.
  This motivated giving the crossing priority over new target acquisition
  for up to eight seconds. The door retry and recall changes also came
  after this trial.

I resumed the same character at 4,735.7 seconds with the revised policy.
It was still inside that doorway when the client loaded. The first exit
decision at 4,743.1 seconds succeeded 1.8 seconds later. The next samples
stayed outdoors, then a 25 m revisit at 4,756.8 seconds earned 800 XP
after about 30 seconds. The restart could have changed the availability
of targets. This was a live demonstration of escape on the revised policy,
with a new session as a possible confounder.

At 5,593 seconds the character reached level 10, with 90,502 XP and 90
kills. This interval added 15,271 XP, 17 kills and four deaths. Across
the first six deliberate returns, three produced both a nearby kill and XP,
two arrived empty, and one timed out. With the rebuilt client, all four
landings after death agreed with the lifestone position. The next XP gains
were 26.933, 15.317, 47.282 and 92.571 played seconds after death. The
last interval crossed a manual pause. These landings do not establish
whether movement resumed before any particular destination packet.

## A controlled recall and observed consumption

I resumed the earlier camera character, `exit-a`, in a separate unrendered
browser. At 416.631 seconds I requested a single standard lifestone recall
via the controller's transaction path. This is marked `operator-probe` in
the results. The arrival event came at 431.631 seconds and the matching
outdoor position at 432.205 seconds. The character moved from landblock
`33db` to `33d9`. The probe verifies the request and its confirmation.
The rule that selects recall after repeated exit failures has a simulated
test. It did not autonomously trigger in this experiment.

The same session recorded seven healing-kit uses with matching receipts
and charge counts. For example, at 378.783 seconds WCID 628 went from 17
to 16 charges and the player gained the reported 13 HP. WCID 629 went
from 25 to 24 charges at 560.731 seconds with 14 HP restored. At the
700-second stop the character had reached level 7 with 26,870 XP, 16 kills,
30 pickups and 78 verified increases, without a death.

The rendered character used a stamina potion at 17,089.521 seconds.
The count decreased, the message reported 25 points and the net change
was 23. At 18,014.858 seconds a health potion disappeared, the receipt
said 10 and health rose by 10. In Sanamar, at 4,852.697 seconds a rabbit
carcass was consumed with a one-point stamina receipt and a net change
of minus one. Chicken disappeared at 4,875.852 seconds with a net gain
of 13 and no matching receipt. The measurements support keeping these
columns separate.

## Town walls and interrupted walks

At 5,078 seconds in `clean-adaptive` the healer was 119 metres away.
The local sphere sweep returned an empty list of intermediate waypoints.
The walk from approximately (218, 159), relative to block `32d9`, stopped
near (183, 90). The three local detours did not find the gate. I compared
the stopped pose with the town geometry in the client DATs. Two walls meet
there. They have openings near (252, 84) and (180, 60), one outside the
destination block. A replay with a four-metre grid found both openings.
Once the character was wedged in the corner the grid found no path.

I repeated the search in a fresh browser using the normal resource
loader. From the original start it took 3.85 seconds to fetch and plan
through both gates. The route uses building triangles cut at one metre,
so a roof over an opening does not obstruct a gate. It also ranks separate
door polygons when both open onto the same cell. The healer's west
threshold accounted for five earlier failures within two metres. This
replay established a candidate route, with actual passage still to test.

The first continuation reached 5,910 seconds with 96,556 XP, 96 kills and
eight deaths. At 5,692.380 seconds the burden fell to 158% and the controller
resumed new loot searches. The first return in this interval ran into a
wall, and an incidental kill on the next trip was too far from the goal
to count as a success. No healer trip was selected. Two further deaths
revealed that a pending attempt to open a distant corpse could survive
teleportation. In one case it held Loot for about 19 seconds while the
character moved 54 metres away from the lifestone. The camera character
also remained in the approach state for 20 seconds and moved 104 metres
after the controlled recall. The next version releases those two states
at arrival. It preserves pending pickups and defers new targets during a
recall. I also measured 135 metres from the lifestone to the healer. This
was outside the 120-metre search. The revised policy considers an indoor
shop up to 180 metres away when the character has run out of healing kits
and can pay.

## From a death to a purchase in Sanamar

The first login of the next run timed out waiting for readiness. The
supervisor retried. I increased the initial player-snapshot timeout from
15 to 30 seconds and poll every 250 ms. During the run the ninth death
at 5,993.119 seconds interrupted a corpse approach. The arrival at
5,994.818 also produced `loot-walk-ended`. The position agreed with the
destination. At 6,001.2 the bot chose Blacksmith Karlus Loc, 161 m away.
The first collision preview produced no intermediate steps. On resuming
the trip after combat and again after looting, the route used the placed
buildings. The latter calculation returned nine intermediate points.

Four samples trace the actual crossing in metres relative to `32d9`.

| Played seconds | East | North |
| ---: | ---: | ---: |
| 6,061.8 | 249.7 | 90.1 |
| 6,067.3 | 243.2 | 76.2 |
| 6,079.8 | 190.6 | 62.6 |
| 6,086.8 | 165.2 | 56.3 |

The bot opened the blacksmith's shop and sold spare Leather Pauldrons
(WCID 25648) at 6,097.88. The balance went from 89 to 2,705 pyreals.
It had 22 free slots across the packs, only one in the main pack. A kit
purchase also needed room for change. I paused at 6,129.3 to add a
VTank pack move and let the controller wait for the next trade before
starting a walk. The building planner now waits up to ten seconds on a
cold load. The earlier six-second limit had expired during the first trip.

After the restart the bot moved WCID 31785 to a side pack, approached
Healer Deme du Laur through the north doorway and used the live vendor
at 6,162.98. It bought a Handy Healing Kit at 6,169.23, moved WCID 3830
at 6,172.04 and bought a second kit at 6,173.43. In order, the kit count
was 0, 1, 2 and the balance was 2,705, 2,691, 2,677. The ACC claims for
WCID 628 give a value of 10 and 20 uses. The actual price was 14 each.
The bot used the live stock and price for the purchase.

Five attempts to leave by the west door failed between 6,175 and 6,295.
I paused at 6,300.85 to retain the last outdoor pose and try different
door polygons even if they share a destination cell. After the restart
the north door blocked the first attempt. The next attempt used the west
door at 6,363.03 and got outside at 6,366.33. The restart could itself
have changed door behavior. The first return to hunting grounds ran into
the shop wall. The next crossed the gates and earned XP at 6,422.09.
The next policy also searches the building map on return trips starting
near a recently observed vendor.

| Played seconds | Observed kit charges | Net health change | Credited restoration |
| ---: | ---: | ---: | ---: |
| 6,534.98 | 20 → 19 | +6 | 6 |
| 6,554.35 | 19 → 18 | +12 | 12 |
| 6,573.75 | 18 → 16 | +25 | Unresolved |

The first two changes each matched a message and one charge spent. The
last sample covered two charges. I added a regression test that withholds
credit in this case even when the last remaining count matches the message.

At 6,840.36 the two-minute replan interrupted a 38-second approach to
the blacksmith after the bot had covered 89 of 99 metres. A return to
the field then earned XP at 6,866.99. The bot finished this segment at
6,960 seconds with 109,268 XP, 110 kills, nine deaths, two sales and two
purchases. A replay of that close approach now keeps the shop goal
without resetting the clock. A distant goal, older trip or five-minute
relocation still cancels it. The replay does not establish that a sale
would have been preferable to returning to the field.

## The rebuilt client and the second town gate

At 6,960.05 the Sanamar browser reported the second WebAssembly digest
above. The process exited without a clean stop at 7,008.61. The cause
was not recorded. I resumed from that checkpoint with the same module.
The client first waited ten seconds for the town map, then fell back to
a straight preview. It got stuck around (177, 143). Three short detours
failed. The subsequent trip at 7,071.9 used the loaded buildings to reach
the gate by (176, 60) and then (252, 88). An incidental kill paid 800 XP
at 7,120.9, too far from the return goal for a confirmed visit. The bot
went back to the blacksmith and sold a spare Smock for 35 pyreals.

I replayed the stalled positions with the recorded building cuts for
the four-block district and varied the time at which they became available.
The revised controller found the two gates both on immediate load and
after the preview had already sent the character into the wall. When the
meshes never arrived, only local detours were available. This is a route
test. It cannot establish that ACE would accept every leg.

Three more verified heals reported 21, 25 and 23 health. The middle
sample had zero net gain. At 7,816.80 the character died in `33da`. At
7,818.99 the reported destination was `33d90008`, also the first sampled
pose 0.53 seconds later. At 7,822.27 it had 40 HP. It earned 800 XP at
7,834.10 and reached level 11. There was no login between death and XP.
This tests a real landing with the rebuilt client. The incident in the
Hideout involved a much longer teleport.

## Choosing where to spend the next minute

I read four projects and tested their ideas against the existing journals.
The in-browser implementation uses small JavaScript arrays and the existing
SQLite checkpoint. The projects below were references. No third-party
runtime or learning service was added.

* [Homeostatic Agents, option-duration trials](https://github.com/AdarshArunEire/homeostatic-agents/blob/ca78cd5ae0624ccc195bff9499e267460fb69687/RESULTS.md)
  tested holding travel choices across an area without a sensory signal.
  Longer commitments helped only up to a point. I used the local time
  since XP to bring forward a return and required actual motion to
  keep it across a replan. Immediate health needs take priority.
* [RillML's online scoring](https://github.com/hello-yunshu/rill-ml/blob/63e81ad3c7c2223398ab93ffef33b6a5679c566f/src/bandit/linucb.rs)
  and [drift detector](https://github.com/hello-yunshu/rill-ml/blob/63e81ad3c7c2223398ab93ffef33b6a5679c566f/src/drift/page_hinkley.rs)
  informed the regularized fit and per-source monitoring. The detector
  watches for persistent overprediction, then discounts old evidence.
* [TrashPanda's contextual policy](https://github.com/mjkoo/trashpanda/blob/66f92a5ce7e296300bb76eea2785d7a575df8027/src/policies/linucb.rs)
  fits one regression per arm. I treated the source of a destination as
  the arm and bounded the adjustment to existing eligible goals.
* [Rurel's Q update](https://github.com/milanboers/rurel/blob/3509c6a83f8f4e26e73cf6db539449a0220bccf2/src/strategy/learn/q.rs)
  motivated the tabular comparison. Each selected trip is terminal for
  this comparison. The update uses a learning rate of 0.15, initial
  estimate 0.5 and zero future discount. This does not test multi-step
  Q-learning over a full quest.

In an exploratory check of the rendered run, 201 of 214 approaches to
visible creatures from at least 24 m ended as `dry` yet earned XP before
the next decision. The label means the target was unconfirmed. Counting
it as missing all XP would suppress productive trips. I therefore scored
the more restrictive outcome of an XP increase strictly after selecting
a field trip and within 30 seconds while that goal was still open.

| Journal cutoff in played seconds | Hits / scored | Running mean | Per source | One-step Q | Contextual |
| --- | ---: | ---: | ---: | ---: | ---: |
| Holtburg 15,600 | 277 / 863 | .2196 | .2003 | .1825 | .1688 |
| Holtburg 20,700 | 399 / 1,292 | .2147 | .1997 | .1757 | .1648 |
| Sanamar 6,960 | 58 / 208 | .2064 | .2002 | .2072 | .1993 |

The entries are cumulative Brier scores, lower being better. Each estimate
precedes its own label. The second Holtburg row includes the first. The
advantage in Sanamar was small. This comparison evaluates logged choices.
It cannot recover the consequences of unchosen alternatives.

```bash
npm run --silent campaign -- evaluate field-holt --through 20700
npm run --silent campaign -- evaluate clean-adaptive --through 6960
```

Before the switchback, ten completed merchant approaches over 300 m
across the two characters had ended without a sale or purchase. One
285 m trip succeeded. The active treatment limits speculative shopping
to 300 m. It also uses bounded contextual scores and the earlier field
return described in the [run instructions](README.md). The comparator
logs predictions but leaves choices alone. I chose three-minute blocks
in shadow, active, active, shadow order before starting the test. Compare
XP per played minute and seconds beyond a minute without XP in whole
pairs. Keep the terminal incomplete pair separate. Each treatment inherits
the character and the world from the previous block. This trial measures
the combined change and cannot isolate the effect of any single component.

## Evidence and unresolved questions

* The tested [ACC release](https://accwiki.pages.dev/downloads/data) yielded
  12,319 entities, 123,008 placements, 1,103 dungeons and 26,072 structured
  claims. Of 7,633 matching WCIDs in WorldBuilder enrichment, 7,113 also
  matched by case-folded name. The other 520 were isolated. A second build
  produced a byte-identical SQLite file. The exit hint came from the
  Academy Exit Token claim `expansion-throne-of-destiny-20261103f-80`. The
  handoff requires a live Jonathan and an observed token.
* The local ACE server acknowledged unsuccessful approaches. Separate
  diagnostic logging in a temporary server copy also showed a door state
  broadcast with no recipients. Repeatedly toggling the door or relogging
  did not reliably restore passage. The controller uses the observed physics
  bit and temporarily excludes the route edge. A sole unavailable exit can
  still block training. The log did not establish why recipients were missing.
* The complete Academy sequence, reliable routing around other towns and
  overnight autonomy require further trials. Sanamar demonstrated sale,
  restocking and consumption on a single character across policy changes.
  The manual pauses prevent treating this as one autonomous supply cycle.
* For the next comparison keep town, explicit Academy mode and played time
  fixed. Run a series across multiple seeds with the same code and data.
  Examine the slowest goal failures, XP after recovery and time without
  progress before changing policy. Keep negative results. Save a new prefix
  for the retest.

## Self-directed field tests, 16 December

The [filtered journals](autonomy-trials.json) preserve the data hashes,
installed controller digests, counters, decisions and unresolved trials.
Each fresh run used the local player account and creation wizard defaults.
The runner received an ID, a wall-time limit, the matching WASM override,
`--autonomous` and `--protocol`. No destination, route, quest selection,
loadout or runtime language model was supplied. The characters could use the
existing ACC and WorldBuilder release and verified observations from older
characters. These trials test transfer, not a cold start without prior knowledge.

| ID | Played seconds | Level | XP | Kills | Pickups | Confirmed raises | Upgrades | Deaths |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| study-control | 174 | 1 | 0 | 0 | 0 | 0 | 0 | 0 |
| inquiry-one | 423 | 7 | 31,487 | 9 | 19 | 42 | 3 | 0 |
| inquiry-two | 643 | 8 | 41,567 | 21 | 34 | 68 | 3 | 1 |

The adaptive control includes failed browser starts while bringing up the
low-memory client. In the one playable session, six uses of the first door
failed to produce the open state. It was paused. Shared world state and
different builds, durations and opportunities prevent a causal comparison.
The first self-directed run was paused around seven played minutes. The
second used its eleven-minute wall budget. Neither needed a player to steer.

* Both chose the early exit over the training handoff. The first earned
  11,000 XP by 12.0 seconds, then 12,500 during the Pathwarden exchange
  and chest sequence. It improved Arcane Lore and activated the trinket.
  Its first investment window overlapped the delayed reward. The next build
  grouped consecutive prerequisites into one trial when observed inventory
  shortened the plan. It censored investment windows that overlapped a mission.
  The second character's two plans measured 11,000 and 12,500 XP. The two
  runs earned another 7,987 and 18,067 XP respectively beyond those amounts.
* The first character observed two dry attempts at the same hunting strategy.
  It deferred it and tried again with improved ability. A 206 armor level cap
  replaced a 20 cap after removal. Direct equip over an occupied shoe slot
  failed. Exact-coverage apparel now uses the same remove, verify, replace
  and restore procedure. A test exercises failed replacement and rollback.
  The second character successfully changed its cap. It did not repeat the
  same footwear opportunity.
* The second character settled 35 of 36 trials with 230.14 seconds of
  observed travel and seven confirmed supply reductions. One unfinished
  trial accounts for 1,664 XP outside the settled total. Two paired tests
  completed and two were censored. Both completed pairs earned zero XP on
  both sides. Their cost differences cannot establish a productive winner.
  The contextual forecast's Brier score was 0.221 over 33 decisions versus
  0.219 for the constant predictor, where lower is better. We retained the
  earlier controllers and kept the new experimental policy opt-in.
* At 407.1 seconds the second character died after two incidental kills.
  It respawned after 5.2 seconds and earned XP again 34.4 seconds after
  death. Its purse fell from 10,000 to 5,000. The trial recorded this loss
  but still returned positive utility. Future trials also charge a bounded
  penalty for net coins lost on death after subtracting any purchase costs.
* The same shop approach ended at an unconfirmed door after 28.4 and
  27.5 seconds. Three earlier or current characters independently recorded
  that obstruction. Future optional trips use a discount per vendor and
  placement with counterevidence from actual shop openings. This change was
  checked with journal extraction and tests. It postdates the fresh runs.
* The release and journal join yielded seven grounded kill contracts. The
  short runs exercised dialogue, exchange, unlock, retrieval and leveling.
  Generic trophy and quota completion have fixture coverage. They still
  need an eligible live encounter and a verified handoff before counting
  as field successes.

### Combat range and repeated returns

An earlier thirty-minute sample included 38 unmatched kills among 54
hunt-result records at Holtburg and 21 among 41 at Sanamar. The records
cover kills during planned walks, a subset of combat. The previous
24-metre outdoor perimeter could divert a walk to unrelated targets. An
old hunt could then resume. XP from incidental kills reset the ordinary
stagnation timer even while the character returned to the same small area.

We reduced outdoor acquisition during travel, ended ordinary walks on a
different kill, dropped nearby missing spawn estimates and added a path
history independent of XP. Both ongoing campaigns resumed in sequence on
build `79edbae5` with their existing active learning, outfit and local task
settings. Their creation policies predate self-directed mode. These are
checks of the shared movement code. The stream kept one view while the
other reconnected. ACE relocated the Sanamar character on login. Holtburg
needed one retry before entering the world.

Sanamar detected three returns over 155.7 seconds, superseded an old return
walk and chose two scouting legs. It crossed 144.1 metres from the center
in 17.1 seconds and then confirmed a successful hunt. This movement happened
after the login relocation. It was measured from the subsequently sampled
path. Neither the server relocation nor a teleport counted as scouting.

Holtburg detected nine returns after 152.4 seconds. Three scouting legs
took it 145.6 metres from its prior center in 20.4 seconds. In the
[first 180 played seconds on each reloaded client](autonomy-movement.json),
the largest sampled new lock distances were 12.0 m for Holtburg and
11.3 m for Sanamar. They earned 11,440 and 2,496 XP, respectively, with
no deaths or controller errors in those windows. These short observations
establish that both can break a loop while gaining XP. They cannot tell
us how often the same areas will attract either character over a full day.

## Half-hour monitoring from 03:22 UTC on 16 December

The two continuing characters kept their inventories and histories. The
first hour included the end of the broadcast and a switch to the local
protocol client. The following launches reversed the controller assignments
and used the same local server. Each row below comes from a complete
launch in `review.py --by-run`. XP/h uses played time. The last column
counts successful separations of at least 144 m over completed attempts.

| Start UTC | Build | Character | Controller | Played s | XP gained | XP/h | Deaths | Separated |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 04:23 | 70d77273 | Holtburg | Autonomous | 3,497.8 | 217,835 | 224,201 | 1 | 13/13 |
| 04:25 | 70d77273 | Sanamar | Adaptive | 3,379.7 | 106,561 | 113,508 | 1 | 5/8 |
| 05:22 | eb990672 | Holtburg | Adaptive | 3,539.7 | 190,612 | 193,860 | 1 | 8/9 |
| 05:22 | eb990672 | Sanamar | Autonomous | 3,540.3 | 122,035 | 124,093 | 0 | 4/4 |
| 06:22 | 757e503e | Holtburg | Autonomous | 3,540.2 | 204,489 | 207,944 | 0 | 9/10 |
| 06:22 | 757e503e | Sanamar | Adaptive | 3,538.9 | 97,030 | 98,706 | 1 | 3/6 |
| 07:22 | 63a9e32b | Holtburg | Adaptive | 3,539.0 | 214,339 | 218,035 | 1 | 12/13 |
| 07:22 | 63a9e32b | Sanamar | Autonomous | 3,539.2 | 103,911 | 105,697 | 1 | 7/10 |
| 08:22 | 7baabea6 | Holtburg | Autonomous | 3,486.3 | 163,166 | 168,488 | 1 | 9/9 |
| 08:22 | 7baabea6 | Sanamar | Adaptive | 3,499.6 | 133,075 | 136,894 | 0 | 2/2 |
| 09:22 | 7baabea6 | Holtburg | Adaptive | 3,543.9 | 253,898 | 257,919 | 1 | 13/13 |
| 09:22 | 7baabea6 | Sanamar | Autonomous | 3,472.5 | 122,897 | 127,410 | 1 | 1/1 |

Builds, levels, starting health and surroundings differed between launches.
These observations do not isolate a controller effect. Several individual
failures could be reproduced across both clients.

* Holtburg registered 40 locks without a productive break during a single
  hunt. After the range change, Sanamar triggered it on the eleventh
  sampled lock. The last three met the same-target conditions within
  5.7 seconds and 0.58 m displacement. The next lock was at 3.3 m
  after 1.2 seconds. The bot earned 1,040 XP after 3.5 seconds.
* In one Sanamar half hour, all 11 immediate scouting retries in similar
  directions failed. They took 156 seconds. Directions were estimated
  from 24 m destination tiles. In the 06:22 build Sanamar finished seven
  of nine redirected scouting walks successfully. Terrain differed.
* During Sanamar's first autonomous hour, four XP replans interrupted
  rests that had gained health. Each caused a two-minute retry delay.
  In the next hour both characters together continued three rests across
  XP replans. No rest timed out. An active threat still interrupts rest.
* The first 336 Holtburg trials yielded no matched comparisons because
  scarce kit supplies or pack space kept the character out of the steady
  context. With the low-risk local comparison rule, Holtburg later
  completed ten pairs with unchanged context. Two others expired.

Two empty slots still left Holtburg with zero main slots and Sanamar with
one. Both players had many jewelry duplicates and had recently been quoted
terms excluding that category. On the 07:22 launch each player verified
one pack move without changing the total number of free slots. At 08:26
Sanamar opened a healer's shop and confirmed its first kit purchase in
more than five hours. Specialist buyer attempts still stalled at entrances.

Deaths in the table count direct receipts. At 08:22 Sanamar returned
approximately 330 m away with 78 HP and 1,330 coins. Its last sample before
logout had 10 HP and 2,660 coins. This looks like an additional death in
the gap. At the next handoff both clients left between encounters and
returned with their previous balances and no such displacement.

In Sanamar, blocked and timed-out scout, hunt and revisit walks fell from
38 of 231 in the 07:22 run to 10 of 236 in the 08:22 run. The planner
filtered steep options on four decisions. It also traversed different
terrain. In Holtburg, failures rose from 5 of 367 to 19 of 268. The
character cleared the loop radius nine times but spent 40.9% of eligible
samples within 48 m of a position from five to ten minutes earlier.
An escape by itself says little about a subsequent return.

The completed Holtburg walks reviewed at 08:53 included 19 hunt targets
over 220 m away. Fourteen walks ended blocked, thirteen within roughly
one second of the 30 s leg timeout. None ended in a successful hunt,
although five earned incidental XP. An earlier departure could leave
every scout direction on cooldown for the experiment planner. In a
230-minute sample of Holtburg play, 29 of 52 successful steps away from
a loop counted as empty searches. Sixteen of those deferred scouting.
The next tests track the route across a cleared loop as well as the
destination, and separate deliberate movement from unsuccessful searches.

On build `7baabea6`, the autonomous controller earned less XP per played
hour on each character than the adaptive control. On Holtburg it chose
19 hunts beyond 192 m against one in adaptive mode. On Sanamar it chose
83 hunts from local memory, with 54 empty arrivals and five matches.
Adaptive Sanamar chose 12, with eight empty arrivals and no matches.
The characters and surroundings changed during the crossover. Late in
the autonomous run the Sanamar character entered a portal while
scouting. It explored several indoor cells and emerged in the Holtburg
area. Character labels throughout this report follow the starting town.

In six hours reviewed around 09:53, 301 remembered walks began within
four minutes of a successful hunt for that creature type on that tile.
Only seven matched the original type again. Fresh sightings were possible
and many walks earned incidental XP. The next comparison requires a
newer sighting during that interval after an empty or successful hunt.

### Two kinds of movement stall

At the 10:52 check Holtburg had gained 86,936 XP and its half-hour
return rate was 19.1%. Twelve decisions diverted a path across an earlier
loop. Five redirected scouts failed to free it from a fixed point. At
logout it had gone 613 played seconds without XP. On reconnect at 10:54
it acquired a creature 1.64 m away, earned 1,093 XP and moved 205 m from
the stall. It spent no mana on recall. This suggests a fresh view can
help. It does not establish what caused the blockage. In the next
completed interval Holtburg gained 123,018 XP including that recovery.

The Sanamar character walked into another portal and reached a dungeon
floor below the visible return portal. Two small adjacent cells across
the corridor registered 34 successful scout visits between them without
a sample ever entering either. On the 71-cell graph, the lower floor
had no walkable path to the upper portal. The controller now checks
actual cell entry. After verifying the reachable area was exhausted it
requested ordinary Lifestone Recall. Both the arrival event and an
outdoor pose in Sanamar confirmed the move after about 16 played seconds.
This use spent mana. The two clients experienced different interruptions
in this period and the journal splits their launch receipts.

### Getting inside range and getting away

In the two hours ending at 12:22, seventeen first attempts at shop doors
produced no confirmed opening. Six other doors opened during scouting.
After shortening the final approach Holtburg opened a healer's door on
the first attempt at 0.88 m. It had one coin. The offered kit cost 186.
Sanamar initially stopped 2.744 m from a jeweler. A subsequent approach
reached 2.665 m. Three trades were confirmed from that position, taking
the balance from 1,619 to 2,794. The 2.7 m limit was unchanged.

Just before 13:00 Holtburg spent 238 seconds within a metre of a single
location, including 116 seconds trying to backtrack. It tried ten blocked
or timed-out routes before moving again. It earned 4,464 XP over the next
minute without a refresh. The report separates this pattern from repeated
combat locks and from returning to a previous path. A stationary walk
requires at least a minute within a metre outdoors and thirty seconds of
actual walking or recovery commands. Combat, new earnings, inventory
activity, a long sample gap or a loading transition break the track.

At 13:07 Sanamar began withdrawing at 24 of 120 HP. A corpse approach was
already active. Suspending new searches left that approach in control,
including after the movement recovery reflex stopped. It overlapped about
24 seconds of the withdrawal. Sanamar died and returned with 1,397 coins.
A similar overlap occurred in one earlier Holtburg death. Neither case
establishes that an earlier withdrawal would have prevented the death.

The next build releases an approach, open retry or unsent pickup during
withdrawal. A pending transfer keeps its confirmation step. This also
applies to an experiment with the two reserved inventory slots. After a
kill the controller may inspect one permitted corpse already within reach
for a missing kit or coins that fit an existing stack. It must leave
room for payment in the main pack. Empty results increase the wait between
checks from 45 to 90 and then 135 seconds. A pickup needs confirmation
and a matching inventory change to count. Sanamar's kit on rejoining
at 13:10 was already in inventory before this change.

The first two reserve checks on Holtburg took 1.602 and 3.302 seconds.
The second yielded a kit. Main space stayed at one slot while total
free space went from two to one. Two confirmed uses reduced its charges
from 20 to 18. The use receipts reported 65 and 15 HP restored. The
observed health changes were +65 and +14. This is evidence of a working
pickup and use, with too few trials to estimate the impact on deaths.

### Recovery cost and stamina

After the 13:52 UTC Sanamar restart, the first eight verified charges
initiated with one or two stamina produced four positive receipts
totalling 25 health, two zero heals and two failed skill checks.
The combined net health change was −1. Incoming damage can overlap the
receipt. There was no charge initiated at an observed zero. Sanamar
withdrew at 38 of 123 HP and zero stamina. Several attempted detours
failed to move it off the same spot and it died 27.1 played seconds
after withdrawal began. This is one encounter. It does not establish
that a different healing policy would have prevented the death.

Shortly before 14:06 Holtburg left a corpse approach at 41 of 137 HP.
The sampled position moved up to 269 m from the first sample after the
release. The minimum recorded health was 11. Fourteen health breaks
took 410.3 seconds and measured a combined increase of 34 HP. The bot
resumed ordinary travel at 48 HP, then earned XP 10.8 seconds later.
The escape and recovery took 484.4 played seconds in total.

Over 580 played minutes sampled around 14:11 UTC, 103 complete
Sanamar health breaks of at least 29 seconds took 3,116 seconds and
restored a net 241 HP. They used the previous peace-mode policy.
No posture telemetry was recorded then. The next autonomous experiment
compares verified local standing and sitting intervals on the same
character. It separately measures shorter stamina breaks, optional
top-offs withheld at low stamina, kit charges consumed and health gained.

### Finding better returns further away

Holtburg earned 1,040 XP on 83 of 87 recently attributed kills.
Earlier outdoor rewards reached 3,640 and 5,200 XP. The local planner
discarded distant contacts before the character could investigate them.
The new trial uses the character's own earnings to estimate the value
of visiting an area. It only approaches a specific creature on live
evidence. A completed scouting leg does not establish profitability.

On December 16 at 14:45 UTC, Sanamar chose a site 1,350 m away. Several
successful 48 m legs went back and forth on a slope. A minute without
closing 12 m stopped the attempt. It took 139.4 seconds and earned
1,664 XP, or 716 per minute compared with 3,320 before departure. The
next policy discounts endpoints close to the last ten leg origins. It
also permits a short detour to a better live encounter ahead.

Holtburg chose a site 902 m away. It closed to 70 m in 139.4 seconds,
earning 3,199 XP on the way. Its three new transit locks were all
within 2 m. At the site it earned another 17,606 XP in 123.5 seconds,
including a 3,640 XP receipt. Stamina reached zero. Falling health
stopped the trial. The total rate to that point was 4,748 XP per minute
compared with 5,018 in the previous twelve minutes. The character died
about nine seconds after the trial ended and lost 19 coins. The site
was deferred. This rate excludes the subsequent death and recovery.

The existing quiet-endpoint rule had no chance to run while surrounded.
Replaying the observed vitals alone with the added fatigue condition
detects the drop at 138 HP and 21 stamina, 34.6 seconds before death.
The same replay signals 42.2 and 51.0 seconds before two recent Sanamar
deaths. Only the next field trials can test whether moving clear at
that point improves survival and XP per played minute.

On December 16, the next Sanamar trial covered 486 m in 141 seconds
and earned 1,664 XP on the way. It earned 30,640 more over the next
291 seconds. The previous policy classified the trial as a departure
nine seconds short of the comparison. Keep that historical result.
New trials retain a five-minute comparison after at least four minutes
on site and stop attributing site earnings when the character leaves.

The next Holtburg trial covered 1,949 m in 310 seconds. The 4,128 XP
in transit and 33,443 at the site yielded 4,155 XP per minute until
withdrawal, compared with 3,687 before departure. The character had
already exhausted its stamina, so subsequent recovery time makes that
rate optimistic. The initial four-second pause in acquisition had
expired during the walk to safety. The next policy renews the pause
only during an observed recovery walk that continues making progress.

### Door passages and street routing

A twelve-hour sample per character ending near 15:17 UTC on December
16 included 216 door requests. The client received 212 use-done events
on those requests but only 11 confirmations of the ethereal physics
state. The next trial measures opening and physical passage separately.
The opening bit can arrive before a crossing and can clear on its own.

The Sanamar healer has two entrances to one outdoor cell and a high
sill between them. Its entire building shell is a single GfxObj.
A local replay with real DAT portal geometry and simulated door states
selected the west entrance on the observed approach. A west cooldown
redirected the route north. With the west door open, the controller
walked toward it without issuing another use. The same replay preserves
the neighbouring walls. A live crossing still needs field evidence.

The Sanamar client resumed at 15:18 UTC with 1,953,947 XP. Its first
street route used nine intermediate points to exit a recurring doorway
loop. The following hunt registered a lock within 2 m and the character
reached 1,955,153 XP. Route completion alone does not establish a
successful door interaction.

## Unassigned dungeon trials on 16 December

The observation window began at 15:56:30 UTC. Two established soldiers
resumed with autonomous planning. A new soldier joined at 16:24 UTC
and went through the Academy. None of the three was given an expedition,
route or quest list. Each controller kept its own campaign journal.
The ACC index and observations of portal level limits were shared.
All results below come from the local ACE world. During this window
the controller changed several times, so the counts describe actual
play across builds and are unsuitable for a fixed-policy comparison.

The first three hours ended at 18:56:30 UTC. Use `review.py` with a
180-minute interval ending at Unix second 1797447390. The XP column
counts all XP receipts. Indoor XP counts only the part of each completed
trial between verified entry and the decision to leave. Total deaths
include outdoor play.

| Campaign | Played min | Level at end | XP | Kills | Deaths | Plans | Entries | Indoor XP | Vital lookups |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Holtburg camera | 172.6 | 28 | 632,399 | 431 | 1 | 12 | 6 | 109,133 | 70 |
| Sanamar | 177.0 | 24 | 595,909 | 425 | 2 | 8 | 5 | 57,810 | 82 |
| Fresh Holtburg start | 148.5 | 15 | 400,514 | 354 | 2 | 2 | 2 | 23,198 | 86 |

The six sites were Holtburg Redoubt, Drudge Hideout, Holtburg Dungeon,
Abandoned Tumerok Site, Tusker Burrow and Tusker Lodge. A plan can
terminate at a portal or be in progress across an interval boundary.
All 13 entered visits earned indoor XP. Several were dangerous. In the
Burrow the first camera run reached the lifestone at 2 HP. The fresh
character died inside the Redoubt and survived the Hideout return at
15 HP. A Sanamar revisit to the Lodge with only two charges left ended
in death. The controller now samples through landing, budgets for
recall, checks actual kit uses and looks for groups above ramps.

At 18:35:36 UTC the camera character selected the Lodge again with
20 charges. It entered at 18:36:37, recorded 12 kills in 27 cells,
and returned at 18:39:54. Its minimum HP was 101 of 143. The 43,940
indoor XP earned 10,894 XP per played minute over the full trip,
compared with 4,522 outside. The old reward was −1 because a burst
warning triggered withdrawal. The revised rule caps credit for an
observed healthy return with reserves and retains conservative
requirements on the next visit. Historical results remain unchanged.

### Physical doors and a separate transfer problem

Across these three hours there were 89 door requests, 34 ethereal
confirmations and 25 recorded crossings. An appraised-open door can
still be solid on the client. A crossing can also go unrecorded after
a fast turn. The prior twelve-hour observations above involved a
different mix of doors, so an aggregate success ratio alone cannot
establish the effect of the new policy.

The ACC `alternate_access` entries for Folthid Cellar agree on the
Folthid Estate portal in the 10+ section. The camera character selected
it at 18:48:25, then stopped twice in Hub cell `8A0201C4`. Both samples
showed a closed door at (60, −64.75) while the next waypoint already
pointed toward (64.1, −60). A replay of the paired faces of that cell
matched both samples to the same leaf. At 18:56:34 Sanamar matched that
leaf with the new frame check and received the open state. The character
went on to open the next door at 18:56:48. At the Estate portal, the
server reported a minimum of 10. Two uses returned without a matching
destination, and the character recalled at 18:58 UTC. No cellar entry
was credited. This motivated checking typed portal refusal messages
and keeping portal failures separate from blocked corridors.

### Comparing returns after travel and preparation

In the fourth hour, ending at 19:56:30 UTC, the three characters earned
515,367 XP, made 395 kills and received 102 vital lookups with no deaths.
They requested 30 door uses, received 17 open confirmations and verified
11 crossings. The four actual entries earned 43,096 indoor XP.

| Character | Dungeon | Kills | Indoor XP | XP/min including travel | Prior field XP/min | HP on leaving → landing |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Fresh start | Holtburg Redoubt | 15 | 15,758 | 1,676 | 2,973 | 87 → 88 |
| Camera | Drudge Hideout | 10 | 13,587 | 3,775 | 2,391 | 143 → 137 |
| Fresh start | Drudge Hideout | 11 | 12,711 | 3,606 | 1,919 | 87 → 57 |
| Fresh start | Drudge Hideout | 1 | 1,040 | 229 | 3,732 | 85 → 38 |

The starter's last visit took 70 seconds of preparation and 160 seconds
of travel for 24 seconds inside. Two trips to the same place gave very
different results. A safe landing also proved expensive in HP. This led
to remembering the observed cost of recall separately from the minimum
HP of the hunt.

Sanamar made seven new plans with no entry. At 19:45:52 and 19:46:13
the Folthid Estate and Banderling Conquest gates returned code `0x474`.
Both of the matching Wardens were within talk range but across a room
boundary. The controller finished each attempt as missing before
issuing any conversation. The next build requires arrival in the
contact's actual room. Evidence of a shared quest requirement can
prompt a conversation, while each character tests its own access.

At 19:54:11 the starter received the open state on a Holtburg shop
door. Three detours still stalled at (139.36, 12.62) in cell
`A9B40143`. The remaining route ran across a one-metre-high counter
through a 1.8 m opening. The vendor's room has a separate window
onto the street in a 0.6 m deep cell. Replaying the DAT geometry now
produces a street stop at (139.40, 20.37), within normal use range.

### Ten hours ending 17 December 2026 at 01:56:30 UTC

Three pilots earned 4,739,642 XP in 3,202 kills with 28 recorded deaths.
They made 924 vital queries, 55 dungeon plans, 31 confirmed entries and
79 door crossings. Their indoor visits yielded 372,383 XP in 136 kills.
Only 161 of 2,950 matched direct awards (5.46%) came from creatures at
80–120% of the character's level at the time. The median was level 8.
Admission and traversal improved while encounter quality remained low.

The 25-minute baseline ending at 20:10:54 UTC on 16 December had zero
near-level awards in 194 matches. In the window ending at 02:25:54 UTC
on 17 December, the ratio reached 18/53. The next four windows returned
4/84, 4/98, 5/78 and 6/60. Different builds and levels were active across
these windows. They measure the observed field mix, with no controlled
estimate of the effect of any one change.

A fourth, separately tracked pilot started with Item Enchantment and
the starter casting supplies. Blood Drinker I and Swift Killer I both
produced active enchantments. The three existing characters spent eight
skill credits each to train. A shop offered the missing focus for 25,000
pyreals. Training alone did not make those characters ready to cast.

### Dark Lair and return risk

At 03:56:43 UTC on 17 December, a level-30 pilot entered the Dark Lair.
Eight kills yielded 65,626 indoor XP, including three near-level awards.
At 04:00:21 the next approach showed two foes. By 04:00:37 there were
five nearby, and the pilot began withdrawing with 123 HP. The sheet
showed 58 HP around the time the recall was sent. The pilot died before
landing. A tired approach now checks for live reinforcements through
open same-floor passages before committing to the nearer group.

ACE's Gardener Pincer turn-in uses a Refuse emote followed by TakeItems
and an XP grant. A refusal alone cannot settle this exchange. Guide,
pickup and transaction tests exercise the chain including missing
receipts. This trip earned no trophy XP.

The window ending at 04:05:54 included a local server outage. All four
25-minute Jev reviews had timely receipts. The first 28 completed
non-overlapping live forecasts caught only one of four near-level wins.
Their 82.1% overall peer accuracy mainly reflected successful predictions
of weak encounters. The local rule had 62.5% balanced accuracy against
58.3% for Jev. Retain outcome checks and human review.

### Walk-in interiors and restocking, 17 December 04:30:54 UTC

The next 25 minutes yielded 7 near-level awards among 70 matched
encounters, with 81 kills, one observed death, 185,851 total XP and one
dungeon entry across the original three pilots. The separate magic
pilot is excluded from these counts. This window includes several
controller versions. It establishes the problems below and does not
estimate the effect of the new policy.

* The Yaraq trial led to a server-confirmed kill task and seven personal
  counts. The level-27 pilot followed the level-30 quarry into a building
  on foot. The atlas lists 25 indoor placements in that block. On the
  recorded sheet a reserve alarm first fires at 85/143 HP, then a heal
  masks the loss. Combat first released at 125 HP and 77/206 stamina.
  The replay can request a return then. The original pilot died at
  04:17. No return from this test has been demonstrated in play.
* The atlas has 146 groups of at least four level-10 or higher creatures
  in 91 blocks without a named dungeon. A map hint raises the supply
  requirement. Only a matching live contact arms the indoor reserve.
* An earlier Sanamar walk timed out 27.754 seconds into a 400 m errand,
  having closed over 160 m. A confirmed 17-pyreal kit purchase at that
  outdoor stall now permits one delayed retry. A second failure or
  conflicting stock cancels it. Record time with zero healing charges
  separately from time with no inventory reading.
* The two apprentice scriveners share a title. The local sale lists
  separate the tier-I and tier-II scrolls. At the Holtburg building
  the next apparent street entrance after two failed doors was three
  metres over the pavement. A near approach now checks the height of
  the outdoor landing. Tests cover the alternate floor and missing
  terrain. An open appraisal still cannot prove passage.

Jev completed four timely checkpoints and 156 detailed studies, with
2,820,345 input tokens billed at $0.059227245 for the detailed work.
All pilots share the same spending ledger. Evaluations on past evidence
are kept separate from forward forecasts.

### The journey and the encounter, 17 December 05:20:54 UTC

The next two 25-minute windows produced 7/84 and 3/61 matched combat
awards in the 80–120% band, with one death and zero deaths. The second
window included 266,264 XP, of which 156,000 arrived within a second
of talking to the Royal Guard. The old client did not confirm the
interaction and later mistook a cooldown for an offer. Keep this XP
in the sheet total only. The new check uses the payment reply, the
award message and the change on the sheet.

* In 44 completed trips to candidates in the band, 3/17 single sightings
  and 8/27 repeated sightings yielded a peer at the destination. This
  comparison is observational. A bounded preference now uses direct
  combat receipts from separate cells and journals, counting each local
  type once per cell and journal. Avoid sending a character over 600 m
  to a lone sighting when the surrounding receipts contradict it.
* At 05:16 the collector offered a task for the same level-30 quarry
  as the active field test. The pilot kept its clock and reached the
  test radius at 05:18. The personal counter advanced to eight and
  then nine. Skip voluntary low-level pulls in outgrown terrain for
  that exact match. Retain defensive actions and unknown creatures.
* A traveller lost 41 HP standing in the same place for 170 seconds
  with alternate scout goals. A stalled escape now considers those
  failed walks and damage together. The field reserve also watches
  rapid stamina loss while health is low.
* A replay on the Dark Lair cell graph found a clear 9.5 m surface
  exit near the entrance and a 33 m walk from one pincer source. It
  rejected the floor of the earlier fatal recall. These replays
  supplied matching portal observations. Live use remains unverified.

All four Jev checkpoints were on time in both windows. The 154 detailed
reviews in the second cost $0.058968357. The pilot builds differed as
changes were introduced and the last window predates the guard fix.

### Mixed populations and the observation boundary, 17 December

* At 05:21:02 the level-21 pilot died in Tusker Burrow after two
  level-15 receipts, with seven creatures in contact at the start of
  recall. The higher wiki level of 20 is relevant to risk. Both
  world variants are level 15 and account for all 42 placements.
  Keep such populations out of ordinary leveling choices. Check
  the existing trophy and recovery exceptions separately.
* The fourth pilot's 05:25:54 warning arrived with 43 stamina. Its
  low-level melee lock continued to 05:26:07 with three stamina left.
  The replay tests a release with multiple observed hits, sustained
  stamina loss and another threat in range. Live release is unverified.
* At 05:42:52 a level-21 pilot had a confirmed lock on its level-20
  quarry at 2.74 m but no active hunt goal. The experiment closed as
  empty. Ten seconds later the character earned 3,640 XP and at
  05:43:43 earned another 3,640. Apply the 35-second observation
  extension to an eligible close combat lock as well as an intentional
  hunt. The recorded trip stays empty. Both receipts already count
  in the interval's combat distribution.
* The 04:56:30–05:56:30 UTC cohort earned 23/180 matched awards in
  band, with 191 kills, 636,435 XP (including the guard payment),
  two dungeon entries, six door crossings and one death. At level 27,
  even a level-20 kill is below 80%. The pilot had four kit uses, one
  main slot and two side slots, with no recognized surplus.
* At 05:56:38 the level-27 pilot merged its coins, rested for departure
  and independently recalled to a recently used supplier. The server
  confirmed landing at 05:57:02. Ten sales, a 17-pyreal kit at 05:58:31
  and four Prismatic Tapers at 05:58:33 left 3,718 pyreals, ten slots
  (eight main), and 24 kit uses. A separate change now gives affordable
  urgent refills priority over sales. This confirms access and capacity.
  The next test is whether the new reserves translate into peer fights.
* The fourth pilot's 05:59:09 withdrawal ended the journey, clearing
  the original lock history before movement could take over. The
  05:58:56–05:59:09 replay loses 49 HP across four hits and drops from
  71 to 44 stamina. Retain evidence while the journey owns movement.
  Require control to return before releasing a lock. The replay includes
  a peer, a crowd and one heal. Its success cannot establish survival.
* At 06:03:11 a merchant approach stopped after 97.8 s and 346 m of
  progress. A second fight at the same spot consumed the previous
  retry window. Allow one late recalculation for a supplier when the
  remaining time pays for the walk and six seconds at the counter.
  Separately test a nearby town gate after two distinct missed indoor
  sellers, including a healer. Keep transfers separate from kit purchases.
* 05:45:54–06:10:54 UTC yielded 17/104 in band, 112 kills, 291,598
  XP, no cohort deaths and no dungeon entries. The next interval
  immediately tested the limits. At 06:11:40 a kitless pilot died with
  60 stamina. At 06:12:12 a second pilot died after a peer hunt.
  It had started a withdrawal but healed 77 HP and began looting
  inside the same group. The two replays test different responses,
  releasing a losing lock on health alone and retaining the initial
  escape walk across a rapid heal.
* The fourth pilot reached Sanamar at 06:12:09 and bought kits at
  06:13:53 and 06:13:55. A cohort pilot reached the same landing at
  06:22:24. It bought a kit, sold a spare cup, acquired a second Pack,
  bought Lead Scarabs and Prismatic Tapers and bought another kit by
  06:24:04. It had 40 charges and 27 free slots.
* The 06:15:53 failed scrivener approach ended on the street at 52 m.
  A DAT replay found the proposed entrance at 56 m. The lower room
  0x32D90119 has two static stair pieces with five treads apiece. The
  normal EnvCell reads contain a vertical opening but omit those treads
  from the floor mesh. A headless map replay found two staircases in
  this district. The outward and return paths through the lower door
  use identical alignment points in opposite order. The server still
  controls the walk, door, vendor interaction and book change.
* 06:10:54–06:35:54 UTC on December 17. The original three pilots had
  12 near-level receipts among 83 known levels (14.5%), four per pilot.
  There were 86 kills, two deaths, 229,737 XP, two entries and no
  trophies. All four Jev checks arrived on time. The shared ledger
  charged $0.059071383 for 158 reviews, with one earlier $0.006 hold.
* After five searches for level 20 creatures near Sanamar, a level 28
  pilot considered Tusker Cavern at 06:27:55. Four stamina rests gained
  12 each. The whole preparation gained 61 of 94 needed in 109 seconds.
  No posture request was recorded. Keep the last impediment to starting
  a trial separate from evidence about the input itself. The next review
  found a viable route to Yaraq. By 06:33:49 the pilot earned 16,280
  field XP, including 15,600 directly linked to three matching kills.
  It withdrew at 13/15 on a kill task.
  Without a rest during the assignment, stamina fell to 4/209 and the
  task was deferred at 06:36:51.
* The new forecast uses personal 30-second health and 20-second stamina
  measurements only for a break toward a demonstrated higher tier.
  A replay with 132/144 HP can justify the break. The live review must
  still see 137 HP and the full reserve to depart. An intermediate hunt
  may yield once a real peer group passes the preparation checks.
  A recent, unfinished quota can now use a quiet stamina stop. Its
  server count, deadline and reward requirements remain unchanged.
* The level 31 pilot chose The Dark Lair at 06:34:41 despite a previous
  death. The trophy selector had permanently excluded this character.
  The new visit yielded three indoor kills, none in band, and 23,400 XP
  in 24 cells. The pilot withdrew at 101/154 HP with four nearby threats
  and returned in 21 seconds at 128 HP after using one charge. Its
  lowest stamina was 169/221. No pincer or hand-in was observed.
* For a single prior death, preserve the site's score and exclusion
  tests. The most recent entered visit must now show a productive,
  well supplied return with health and stamina in reserve. A replay
  of the 06:37:17 result with the current build permits one objective
  on an independently eligible peer visit, with a 108 HP return floor
  and a verified surface exit in the guide. The previous death alone,
  a second death, a spent attempt or a missing landing fails the test.
* A level 22 pilot spent 87 seconds trying to clear the field before
  dying at 06:39:33 with zero stamina. ACC movement-run-jump-20261103h-7
  and combat-basics-20261103h-10 describe the run and power penalties.
  After 15 seconds of searching, a depleted traveller may stand outside
  the measured awareness of at most three weak creatures. The clearance
  is over 28 m, at least twice the template radius and at least 16 m
  beyond it. This requires exact identities, health and kit reserves,
  the usual five quiet seconds, and no new or closing contact. A posture
  input still requires the full clearance.
* The level 28 pilot gained 114 stamina during the next Tusker Cavern
  preparation. Its 20-second lying requests gained 36 each, compared
  with 12 standing. The Hub transfer succeeded. Six creatures crowded
  the landing at 06:44:02 and the pilot chose to return at 139/145 HP.
  Combat kept the lock for about 20 seconds. Repeated healing left no
  second interval of 1.5 seconds to verify stillness. Nine charges were
  consumed and the pilot died at 06:44:56 without issuing the recall.
  It restocked 40 uses at 06:48:51 and 06:48:55.
* The return controller now asks the combat owner to release a live
  melee lock during a confirmed crowd withdrawal. It observes movement
  concurrently with healing and still requires both checks before the
  order. A gap over one second, a new cell, over 30 cm of movement or a
  reconnect invalidates the observation. Tests cover interrupted stops,
  item and combat ownership, and protecting a nearly finished kill.
* A separate pilot survived the same entrance with 12 HP after meeting
  12 creatures in its first 15 seconds. That single report was below the
  former two-pilot threshold. Record the peak count while counting one
  vote per pilot. A near-fatal group of eight or more now suffices for
  an unproven entrance at this tier or a step up. A smaller crowd still
  needs independent corroboration.
* Hour 15 ended at 06:56:30 UTC with 26 of 202 known encounters in
  band, 213 kills, five deaths, 551,392 XP, 95 vital queries, three
  dungeon entries and 11 confirmed door crossings on the original three
  pilots. In the shared study at 06:57:50, Jev had 19 true positives and
  17 false positives for 35 peer successes in 191 non-overlapping
  180-second windows. Balanced accuracy was 71.7% versus 55.2% for the
  local comparator. Risk prediction detected one of 15 critical
  outcomes. Keep forecasts advisory and continue using live safeguards.
* The level 31 pilot withdrew at 06:11:26 and died at 06:12:12. The
  original target was 267 m from a patch selected at 06:44:17. That
  patch was only 10 m from the death. The next hunt there yielded a
  level 50 kill and no peers before a second fatal withdrawal. Match
  an arrived hunt to an outdoor death within 60 seconds and 360 m.
  Protect the loss site through the original two-hour wait, even across
  a reconnect. Leave other deaths and arrival failures unchanged.
* During that second retreat the pilot dropped from 143 to 56 HP, then
  rose to 94 with the same target locked. A different pilot exhausted
  its stamina while healing inside a crowd at 06:55. Test one release
  of a verified melee lock with three distinct nearby threats and
  sustained damage. The owner can still decline a nearly finished kill.
  Preserve a short movement opportunity after release.

### Who actually starts the fight, 17 December

* The 06:35:54–07:00:54 cohort had 7/56 in band, 58 kills, four
  deaths, one dungeon entry and 159,210 XP. A separate review of all
  four pilots over the four hours ending around 07:04 found 26 locks
  on lower creatures beyond 2.5 m while the planner had a hunt at or
  above 80% of character level and no recent attack was reported.
  These are possible missed opportunities. The journal alone cannot
  show whether both candidates were still in range at acquisition.
* At 06:58:25 the level 31 pilot selected a level 30 Tumerok Warrior
  at 13.58 m. The first lock was level 15 at 10.83 m. The kill ended
  the planned hunt at 06:58:32. A second level 15 pulled the pilot
  into combat before the warrior finally came into contact.
  Test an exact live preference at 11.8 m against a weaker neighbour
  at 10.8 m. Use the combat frame, preserve all ordinary exclusions,
  and abstain on pressure, contact, a crowd, uncertain identity or
  insufficient reserves. No preference overrides a lock or explicit
  monster rule. Check both the local scan and the netBrain rules.
* The level 28 pilot in the Sanamar area had zero in-band results
  among 379 recent personal creature and area combinations within
  90–2,400 m. Of 356 shared sightings, 354 were below the band.
  The pilot rested, recalled at 07:12:15 and reached Shoushi at
  07:14:04 for a pair of level 30 Small Fledgling Mukkirs. At 07:14:16
  it took a detour towards the Royal Guard for the same quarry. The
  failed 52-second attempt consumed most of the journey stall timer.
* The guard was 155.54 m away across two block boundaries. The
  four-metre street grid failed, and the motion preview retried the
  same corner three times. On a replay with 4,190 DAT segments and
  a flat 20 m floor, the finer grid found a 169.90 m route. A second
  replay from the corrected position (144.48, 186.94) inside the
  grid margin used a 139.70 m route. Both avoid every wall segment.
  Test a sealed opening and a barrier across the first step as well.
  These are geometry checks. A live conversation still needs a reply.
* At 07:09:29 the fourth pilot released a retreat lock, then ordered a
  recall at 07:09:44 with 44 HP and no kit. It returned at 07:09:59
  and later had 39 charges. This is one observed recovery. The next
  journey yielded four matched encounters at level 15 before fatigue.
* A level 31 pilot turned around level 8 groups at least six times
  during the minute before its 07:20:09 stall. The level 28 pilot
  made six turns for level 15 groups in the last minute of a second
  trip ending at 07:23:45. Both had abundant stamina and charges.
  During a healthy journey to peers, give each member of an isolated
  group of three or four known weaker creatures its ACE sight range
  plus six metres, with an 18 m minimum. Check the same clearance at
  selection and in motion. Test the wider clearance with an unknown
  neighbour, a swarm, recent aggression or reduced reserves. This
  leaves every higher-level threat's clearance unchanged.
* The ACC Facility Hub guide lists a 750,000 XP Gardener Pincer
  turn-in. ACE emote 47104 also gives one trade note (2626) after the
  XP. A confirmed hand-in to Behdo Yii can now fund Foci of Artifice
  if that exact new, single note is still present. Require a live
  quote of at most 25,000 pyreals, a matching vendor profile paying
  face value, a free container slot and room for both stacks of
  25,000 plus one spare. Issue the sale at most once. Reject an
  existing or merged note and wait for the entire payment before
  buying the focus, including after interruption between stacks.
  These are transaction tests. No live pincer award has been observed.
* On 2026-12-17 a kitless level 22 pilot had 1,673 pyreals after
  withdrawing at 07:29 UTC. Ordinary loot raised its burden from
  136% to 170%, closing a supply route at 150%. It subsequently died
  at 07:40:56. Keep the usual 135% loot limit when a kitless pilot
  has the funds for a kit. Below 60% HP protect the two main slots
  needed for the purchase and change. Preserve the quick search for
  supplies at two remaining slots, own-corpse recovery and in-flight
  transfers. Recheck sales, charges and burden on the next visit.
* At 07:42:53 a level 31 pilot left a field site after 90 seconds
  without an award. The last distance to the site centre was 14.7 m.
  It had selected a Sand Golem at 07:42:13 and immediately turned
  away from a mixed group. At an arrived peer site, before choosing
  a scout heading, check for another live, eligible match of that
  species with full route clearance and at most one lower-level
  neighbour within 26 m. Preserve the original group margins during
  the walk. The alternative in the regression test is synthetic.
  Count actual selections with the decision field `alternatePeer`.
* The same level 22 pilot recovered its health after death, but the
  5% vitae penalty left it at 161% burden and the local merchant's
  door still blocked passage. After three minutes without XP,
  a healthy, rested pilot below 165% can consider a supply trip to an
  outdoor stall where it recently both sold loot and paid for a kit.
  Require evidence of an inaccessible supplier, weak encounters, the
  same affordable quote and a clear approach. At 07:52:32 UTC this
  pilot selected Sanamar on its own, arrived via the Town Network at
  07:53:23, walked 400 m and paid 17 pyreals for 20 charges at
  07:54:43. A second purchase brought it to 40 charges. Its HP
  remained at 119. No hunting limit changed.
* At 07:53:07 the Town Network arrival event preceded a blocked
  approach outcome in the very same tick. The next observation
  confirmed the expected hall. Of 12 blocked portal walks over the
  prior eight hours, six had a recorded arrival phase within four
  seconds. Allow up to three seconds after the teleport signal for
  the live pose to settle before resuming the approach. The signal
  alone never proves a successful trip.
* For eight hours ending near 07:57 UTC, 9 of 22 peer trips based
  on multiple atlas records yielded an in-band award after arrival.
  Only 4 of 29 trips based on a single reported sighting did. These
  trips include failed approaches and are observational. When the
  local lead is a single distant outlier with no corroborating local
  returns, compare a town's placed peers. Require at least two
  placements, a better score and a shorter walk even after charging
  the transfer another 120 m. Retain existing hazard, level, travel
  and reserve checks. Log the displaced lead in `replacedSighting`.
* A Sanamar street route ended as blocked at 08:00:07 even though the
  traveller was walking toward the Town Network gate. A flat-height
  replay against 2,278 recorded wall segments reproduced the 388 m
  route to a gate about 70 m away. On the recorded poses and waypoints,
  the remaining path decreased to 106 m, last improving four seconds
  before the timeout. Count progress along this same gate approach
  only if the avatar moves and the best remaining length decreases
  by at least five metres. Preserve that minimum across replans and
  the six-minute absolute limit. This replay measures progress only.
* At 08:09 a single earlier kill of WCID 233 and three reports formed
  a four-sample lead. The surrounding field had three matching votes
  among 85 sightings and weighted observations, and zero among 77
  capped award votes. A second visit ended without a matching kill.
  Track the personal and recent local counts separately. If both
  neighbourhood measures are poor, compare a placed pair at the same
  tier or higher, allowing up to 600 m of extra travel within 1,200 m
  total. Preserve nearby leads, repeated personal awards, fresh local
  sightings and peer receipts. Keep the ordinary fallback if there is
  no stronger, reachable alternative. Test the eventual field awards
  separately from the transit decision.
* At 08:12 the level 22 pilot carried 160% of capacity and dropped
  from 120 HP and 25 stamina to 94 and 16 in nine seconds. At the
  withdrawal it had 38 HP and zero stamina. It reached 11 HP before
  recovering, using 19 charges across the incident. Local ACE
  `Healer.GetHealAmount` caps healing at about five HP per stamina
  point before ratings. At or above 150% load, try a 15-second
  withdrawal on a burst of at least 18% of maximum HP with 12% or
  less stamina left. Preserve current locks and resume normal checks
  if the burden lifts or stamina recovers. The replay starts 36 s
  earlier. Check survival and charge use on subsequent encounters.
* ACC `attributes-vitals-20261103h-58` supports comparing resting
  postures. Allow the stamina study beyond 48 m only with five
  seconds of continuous observations of up to three identified weak
  bystanders beyond twice their awareness radius. Require a healthy,
  supplied traveller on an ordinary fatigue break. Keep the nearer
  emergency stop standing only. Record the count as `distant` on
  the stamina rest and interrupt on lost clearance.
* At 08:19 a healthy level 31 traveller made six consecutive detours
  around level 50 threats. At 375 m from the intended hunt, it locked
  a level 30 Shadow near a Crimsonback, Shadow Child and Jibrit Zefir,
  fell from 154 to 61 HP and died 20 seconds later. During the approach,
  screen three peers or two peers with at least two escorts on the same
  slope. Apply the existing burst withdrawal on the approach only with
  a fresh scan of the locked peer, another peer and a third contact.
  Preserve the independent combat release and clearance checks.
* The Abandoned Tumerok Site was entered at 08:22 while recovering
  from a death. The first five receipts were WCID 11480, even though
  the similarly named pincer source is WCID 11727. On ordinary dungeon
  visits, remember the exact observed kill for up to 15 seconds in
  the same room. Require a reachable personal corpse, no conflicting
  victim and a positive identity on the recovered item. This cannot
  add a walk, change the room ranking or extend the dungeon visit.
  Log incidental pickups separately from deliberately planned hunts.
* At 08:28 the level 28 pilot forecast a level 30 transfer through
  Redspire. A 1,449 ms rest lost clearance after the 51st second of
  preparation. Its 120 s cooldown outlasted the entire trial. Allow
  one new stop under the same clock after an interruption shorter
  than five seconds during the first minute. Require no lost health
  or stamina, no combat or pending operation and five fresh quiet
  seconds. The exception expires with the preparation or at 80 s,
  whichever comes first. A dry rest retains its full cooldown.
- Two paid kit purchases at the same uniquely placed indoor vendor
  can prompt a healthy, kitless traveller with cash to look within
  460 m. The evidence expires in at most six hours. The traveller
  must get a live quote and cannot keep retrying a blocked shop.
  Ward-study paid 17 per kit twice at 08:31 UTC. Fresh-depth chose
  the same shop at 08:38 and reached another entrance. The appraisal
  showed an open door, but physics still blocked passage. No purchase
  or personal quote was credited for that attempt.
- At 08:41 UTC a stamina warning at 57/211 preceded a kill and a
  heal without movement. Another lock formed four seconds later and
  the pilot died at 08:42. During acute fatigue, a confirmed kill
  now reserves a four-second first step. Time actually spent on
  supplies can restore at most three seconds per step. A dropped
  lock cannot renew the window.
- The kit search also outlasted the six-fight sample. At 153% load,
  two different blocked entrances near the pilot plus an inaccessible
  quoted kit seller can justify a return to a proven outdoor buyer
  and supplier. Require a minute without XP and ten minutes with only
  low tiers, proven low payouts or no fights. The usual capacity,
  safety, purchase, sale and price checks still apply. Keep the
  hunting load limits and level statistics unchanged.
- At 08:53 UTC an exhausted pilot took seven more locks in the
  minute after a timed-out break. It withdrew at 43/146 HP, reached
  12 HP, then died at 08:55. Three receipts showed zero restored
  with one stamina before use and zero afterward. The no-progress
  hold continued as stamina recovered.
  - A fresh hit during this cooldown can now start a 20-second
    withdrawal. Movement, current locks and the rest cooldown retain
    their usual rules.
  - At or below 25% HP a quiet withdrawing pilot may use the same
    kit once during the hold after a confirmed zero heal and real
    stamina recovery. The emergency setting, item refusals and
    cooldowns still apply. A replay exercises seven uses, the actual
    hold and a single retry. Profile consumables are unaffected.
  - An [optional ACE patch](../../docs/rynth-ace-doors/README.md)
    covers missing door recipients after a reconnect. It was tested
    separately. The server in these field trials is unchanged.
- Three single sightings prompted the level-28 pilot to pursue
  level-20 targets 2,036, 1,813 and 2,159 m away. The walks ended in
  exhaustion, withdrawal and a stall. After a lower-tier trip fails
  before arrival with at least 150 s spent and over 240 m remaining,
  require more than one distant sighting for 15 minutes. A second
  report, nearby peer placements or peer awards can support that
  choice. Leads within 1,200 m and in-band hunts remain available.
- In twelve hours five deaths occurred within 1.5 m of a recent
  detour on a withdrawal or stamina walk. Preserve the detour's
  original position through combat and healing. When a pilot has
  taken damage without moving, let normal blocked-heading selection
  try a different direction once the action owner releases.
- At 09:09 UTC an outdoor Banderling hunt entered an unnamed
  building. Two Drudge Slaves downstairs and two Drudge Prowlers
  upstairs were distinct placements. The existing four-of-one-kind
  warning missed the group. The atlas has 332 same-type groups in
  309 rooms after requiring two distinct placements. At 40% stamina
  or less an exit attempt can now use that evidence with two
  matching live residents in the same room, one already locked.
  A viable return can reserve the next acquisition tick without
  dropping the current fight or claiming a successful recall.
- At 09:04 UTC the level 28 pilot spent 30,380 XP on Coordination
  while three ranks behind its Health target. Pressure subsided
  before enough XP accumulated. Test protecting a single live Health
  price after two deaths at least a minute apart in 45 played
  minutes, the more recent within 30 minutes. Include indoor losses.
  A confirmed Health raise clears the pair. From level 10 compare
  permanent ranks to a trial allocation of 15% of the ACC level
  budget capped by earned XP. Limit one such price to 2% of the
  budget. Protect the last half only while XP is coming in. This
  leaves the ordinary injury response and admission checks intact.
  At 09:20 replay selected ranks 79 and 67 under respective targets
  of 83 and 68. Neither of the other two pilots qualified.
- At 09:23 the four live campaigns gave repeat credit to 290
  creature and square combinations with fewer than two direct
  receipts in six played hours. A different creature could refresh
  the whole square. On replay the removals were outside the peer
  band, inflating both lower-level leads and the counts against
  mixed groups. Using each creature's own receipts shifted some
  peer centres by up to 74 metres. Keep the six most recent
  positioned awards per type in each retained 144 m square. Age
  each vote independently at selection and periodically discard
  old coordinates. Preserve the separate long-run XP comparison.
- At 09:29 UTC a level 28 pilot reached Yaraq via the Town
  Network. The Royal Guard reported 14 of 15 and the next level 30
  Mukkir brought the counter to 15. The 250 m reporting walk failed
  at the 30 s leg limit despite covering 215 m. On the next approach
  the guard paid 156,000 XP at 09:34:27. Use the existing 72 m
  outdoor steps for contract talks and trophy hand-ins. Preserve
  the ordinary deadline, check terrain again on each leg, and
  still require the exact recipient and reward evidence.
- Reaching quota interrupted the Yaraq field comparison after
  one matching receipt. Three more arrived 11, 18 and 28 seconds
  later, each 45 m from the centre. Preserve the two-hour cooldown
  and the original interrupted result. After five minutes the same
  checks as a stalled approach can admit a group backed by two
  later receipts within 96 m of both the site and the destination.
  At 09:39:19 the old rule selected two level 30 sightings 1,741 m
  away. A read-only replay using the latest sample and decaying
  injury score chose the level 30 Mukkir group 1,507 m away with
  eight observations. This comparison does not predict a safe walk.
- The Sanamar transfer at 09:38:16 reached the right landing.
  After 5.185 seconds the XP check cancelled the supply walk
  despite closing 16.69 m of 400.04 m. At the first replan in
  the first twelve seconds require both 12 m and 2 m/s of net
  progress. Retain 24 m on every subsequent check and all ordinary
  movement limits. Completed reports require a matching contact,
  subject, quarry and full quota before the same check can apply.
- At 09:40:40 the level 22 pilot spent 14,067 XP on Health rank
  68 with an ordinary deficit of zero. The sheet confirmed the
  reserve purchase and cleared the two losses. The four Health
  ranks bought with the Royal Guard award preceded this rollout.

### Failed return to a known shop, 17 December

At 09:27:58 the level 16 pilot failed to re-enter a previously
paid shop. By 09:47 there was only one known level 8 award in the
encounter sample, too little to establish a weak hunting area.
The pilot had no kit and 4,514 pyreals. A second shop in Sanamar
had also sold this pilot a kit for 17. A replay admitted that
transfer after ten minutes without a useful fight. A real purchase
still requires checking the destination, vendor, live quote and pack.

For this exception require an attempted entrance in the last 30
minutes after a verified purchase, a second personally paid shop
within 420 m of a landing and three independent reports. Both
receipts expire after six hours of play. Keep the ordinary checks
on combat, health, load, travel and cooldowns. This exception
provides no evidence for hunting in either area.

### Measuring the gap between refills

From 05:48:54 to 09:48:54 UTC on 17 December the four pilots spent
157.8 combined minutes at zero healing charges. Three of 56 known
awards fell within 80–120% of character level and there were six
deaths. With six or more charges, the figures were 702.3 minutes,
131 of 783 awards and 14 deaths. The one-to-five charge group is
separate. The comparison uses the last pack reading. Location,
injury and level can all affect both supply and target choice.

ACC healing-skill-kits-20261103h-26 lists 20 uses per Handy Healing
Kit. The local world gives WCID 628 a burden of 50. Two kits bought
at 08:51 for 17 each ran out by 09:21. That buyer had only two
main slots free after the purchase at 153% burden, so would still
leave with two. The 08:31 buyer had ten free at 137% burden.

After a measured kitless rest, permit one more kit only in reach
of the live vendor that just sold the second Handy kit. Verify
both kits and 21–40 charges, retain 100 pyreals, require at least
three free main slots and five free overall, and stop below 149%
burden. The quote must match the price just paid and cost at most
20. The opportunity lasts ten seconds of play. Existing magic and
sale orders take precedence. Track the decision and purchase as
`reserveKit`. Keep the two-kit rule for choosing travel.

### Recovery after the search for a quiet site

At 09:50:01 UTC a level 16 pilot with 66 of 95 HP started looking
for a quiet stop. After 104 seconds and further hits the first
30-second rest recovered four HP. The second gained three before
the 150-second budget expired. At 09:53 health fell to 34. The
pilot died at 10:00:16. The previous personal rate for requesting
lying down was 6.35 HP per 30 seconds over seven trials. ACC
attributes-vitals-20261103h-57 ranks lying down first. A request
alone cannot prove posture or a particular rate.

Only a full, productive stop in the last 45 seconds can extend
recovery. Require three HP gained, no kits, and a personal rate
consistent with reaching the travel threshold in five more rests.
Allow at most another 150 seconds at the same spot. Contact,
movement, damage or a loss of scan coverage cancels the extension.
Keep the original 15-minute retry clock. This is a test of time
recovered, with no assumption about the outcome of that fight.

The withdrawal check originally received a fresh scan only on a
locked journey. Pass the same scan to a settled stop before checking
whether it can continue. A controller test covers the first clear
tick and a new contact 20 m away on the next tick.

### Recovering an interrupted shop approach

At 10:01 an empty level 22 traveller was 380 m from the town landing
but 765 m from the shop. A second transfer was ineligible, the stall
had left the normal 480 m search, and the previous approach had timed
out. The character had paid that exact outdoor shop 17 for a kit.

For a single eligible timeout retry from at most 900 m, compare the
existing terrain-checked scouts for up to two minutes. Require 24 m
of progress per leg, check health, stamina and burden, and retain a
96 m clearance from known high-level hazards. The direct shop leg
requires 420 m or less and a clear corridor. Vendor interaction,
the live quote and payment confirmation remain independent checks.

The nominal line from (10325, 41914) to the stall clipped the buffer
around eight level 200 generators. A deterministic test using these
placements and the ordinary scout generator finds a clear bearing
and reaches the normal shop plan. This checks geometry. The live
terrain, other creatures and inventory can change that result.

### A pair after a field comparison

At 10:07:45 a level 31 pilot ended an empty comparison. Five seconds
later the pilot defended against WCID 217. ACC
creatures-minor-families-3-20261103h-0 distinguishes the wiki and
world levels. The local world and ACC index agree on level 50.
The pilot dropped from 149 HP to 43 in about 14 seconds and requested
retreat at 19 HP with 170 stamina. The lock persisted until death.

After a hunt ends, allow the same short withdrawal window for two
distinct enemies both above 120% of character level and more than
three levels higher. Require a quarter-bar loss in ten seconds,
less than 45% HP and both enemies within 15 m on the same floor,
including the current lock. Recheck the pair on release, along
with the ordinary timed damage, combat, transaction, proximity and
finishing checks. Test with a replay of the health samples and
synthetic nearby actors. No live escape is inferred from this test.

### Supply access after a distant death

The level 16 pilot died at 10:00 and 10:16 while out of kits.
The 15-minute injury estimate continued to block the supply trip
after the two-minute danger interval. At 10:19 a read-only replay
found 75 of 90 HP, full stamina, a 96 HP unpenalised estimate,
1,136 pyreals and a gate 264 m away. ACC
death-vitae-corpses-20261103h-30 describes the reduction to maximum
health. The Pumpkin Buffer generator beside the lifestone has an
October event reference (seasonal-quests-events-20261104g-48).
Use the existing seasonal check at this confirmed landing. A live
or recorded sighting still vetoes the route.

For seven minutes after the danger interval, allow a nearby gate
to a recently paid outdoor shop even if the earlier death still
contributes to injury pressure. Require the confirmed return point,
the death at least 720 m away, no subsequent major injury, a clear
scan, at least 80% of both vitals, a weak sample, a failed supplier
and the full purchase evidence. This grants no extra recall,
hunting permission or authority to buy.

### A review during the first steps after a shop transfer

The same pilot chose the network at 10:23:09 and confirmed the
Sanamar landing at 10:23:58. A five-minute XP review cancelled
the 400 m shop approach 2.585 s later with 0.8 m gained. Once the
120 s cooldown elapsed, the pilot walked to that shop and paid
17 pyreals each for three kits by 10:27:01. The pack reported 60
uses. This run exercised the recovery rule above and the original
cooldown. It predates the new first-step exception.

Record the verified landing time on the existing supply visit.
Allow one early review in the first four seconds for a kitless
pilot already walking to the same stall, started within one second
of arrival, with at least 0.5 m measured progress. Keep the original
clock and require 24 m of fresh progress at subsequent reviews.
Test both the observed timing and stationary and unrelated visits.

### Which sighting is worth walking to?

In the twelve hours ending 10:29 UTC on Dec 17 the three original
pilots earned 45 near-level awards on 32 trips selected from mapped
placements and 11 on 38 trips selected from historical sightings.
Among the latter, twelve trips with at least two regional peer votes
paid for only one peer encounter. These are observational counts.
The trips differ in location, character, travel time and duration.

One 1,408 m Mite Squire trip stalled after 244 seconds. All six nearby
peer awards were for other creatures. Match the exact creature type
within 144 m separately from the regional mix. Keep recent personal
peer wins and current contacts. A single unsupported report at least
900 m away can yield to an equal or higher tier that saves at least
20% of the distance including the gate, recall and transfer costs.

* A surface alternative needs a matching nearby award, two matching
  placements, at most five eligible placements and no tight group of
  four. The Stonehold group of five rats within 12 m fails this test.
* A dungeon needs at least eight residents, 80% in range, and the
  existing transfer, approach and return checks. ACC locates Tumerok
  Cave and Tumerok Cavern near Redspire (dungeons-northwest-20261103h-226
  and -234). They have 73 and 51 level 30 placements respectively.
* Compare each exit against the local alternative before picking a
  winner. Log the displaced sighting. A plan counts as neither arrival
  nor XP. Test the case where a crowded high-scoring first exit masks
  a second usable one. No improvement is inferred from the replay.

### The stamina forecast needs a usable posture

At 10:33:49 UTC a level 23 pilot planned a Folthid Cellar break
from 59 to 144 stamina. It gained 45 in 90.5 s and timed out.
Two 20 s stops restored 15 and 12 while standing. The character's
three measured trials with the lying input averaged 36.84 per
20 s, against 11.80 standing. ACC attributes-vitals-20261103h-58
describes triple regeneration. The measurements compare inputs.
They cannot confirm a posture by themselves.

The scan at 10:34:43 contained a Drudge Skulker and a Drudge Slinker
at about 59 and 57 m. Both templates (19257 and 19258) have ACE
tolerance 64 and level 8. During a matching, current preparation,
allow the usual posture comparison beyond 48 m after five seconds
of stable observations. Limit this to two passive neighbours and a
stocked, healthy character with at least two measured breaks per
input and a benefit exceeding 20%. Recheck every tick. Keep the
original rest budget, cooldown, stamina target and departure checks.
The synthetic replay tests interruption and the inner limit. A real
departure still needs evidence from a subsequent run.

### A return that the last two charges could fund

On Dec 17 at 10:42 UTC a level 29 pilot had two charges, 108
pyreals and 15 free main slots. The general 200-pyreal travel check
blocked the previously paid Sanamar stall. Its last matching purchase
and quote were 17, and the fixed shop was 300 m from the confirmed
return point. The pilot spent the final charges and later recalled
under fire. That was an emergency recall, not a supply purchase.

For one or two remaining uses, allow the trip from 100 pyreals
only for the exact placed outdoor seller, three or more supporting
observations, matching personal terms under six hours old, clear
approach, space and at least 50 pyreals remaining after the quoted
cost. Preserve ordinary travel, local supplier and threat checks.
Resolve the actual stall again after landing. The later transaction
still requires live terms. Test a stale quote, a price change, an
intervening threat and the last affordable pyreal.

### One emergency return after a successful rescue

The level 23 pilot confirmed a lifestone rescue at 10:31:41. On a
later walk it stood at the same sampled coordinates from 10:43:07
to 10:44:14. Healing raised HP from 61 to 114, then stamina fell to
zero. Death followed at 10:44:17 with 40 healing charges left.
The 15-minute local delay excluded the entire damage series.

ACC lifestones-20261104L-9 records a roughly 15 s stationary
animation and half the current mana. The local ACE
Player_Location.HandleActionTeleToLifestone checks PK restrictions,
academy access, busy state, attunement and displacement. Keep every
server check and the ordinary travel delay. Within minutes 10–15
after one confirmed physical field rescue, permit a second rescue
only on a new outdoor walk at least 720 m from the landing. Require
at most 25% stamina, at least 40% HP remaining and three or more hits
totalling 35% of max HP at one spot over at least 15 s. Exclude
pending transactions, travel, loot, combat locks, rest and movement.
No second exception can be earned from this extra rescue.

The replay first qualifies at 10:43:26, 51 s before death. It
tests a decision, not the outcome of an attempted recall. The
sampled 08:42 death on a different pilot included movement and
would not pass this test.

### One dungeon departure after a paid town stop

A verified Sanamar supply landing at 10:50:16 started the same
20-minute network delay as a hunting trip. At 10:51:23 the pack
held 60 charges. At 10:52:51 the level 32 pilot committed to a
2,033 m sighting with seven in-range votes out of 38 and zero of
two peer awards. A full-health replay found the separate entrance
to Tumerok Cavern, 424 m from Redspire. ACC puts that dungeon at
40.2 N, 84.7 W (dungeons-northwest-20261103h-234). All 51 mapped
residents are level 30. In the recorded position replay the normal
health guard declined 139 and 148 HP and accepted 149 of 156.
The original pilot still walked toward the sighting.

After the two-minute arrival pause, only during the same ten-minute
supply visit, consider a different town's dungeon when the exact
stall has a matching paid quote, at least two kits and 20 charges.
Preserve the original town exclusion and departure and arrival
checks. Require the nearby gate on foot, at least 80% of eight or
more residents in range and a weak field. Protect live contacts
and paid leads. Replacing a sparse or unsupported distant sighting
must save 20% including both walking legs and transfer allowance.
An attempt changes the transfer clocks and consumes the opportunity.
This supplies no extra recall or retry.

### First sighting during an outdoor walk

At 10:54:56 UTC a level 17 pilot began a 48 m scout to leave a
loop. The first lock at 10:55:04 was a level 20 Male Tusker,
3.6 m away. A level 15 Female Tusker followed. The pilot died at
10:55:25. Habitat history cannot tell us whether either creature
was visible at the start. A chased creature can also appear in
several remembered tiles. Do not reconstruct a live crowd from them.

On a new scout, keep the first position and time of each of up to
256 distinct outdoor actors until the goal changes. On a live
lock, report the elapsed time to first observation, distance then,
time before lock and count within 26 m and four metres elevation.
Include the target in the count and record the initial group only
when the target was present then. Keep IDs and positions out of
this summary. This observation alone changes no routing decisions.

### Comparing possible outdoor encounters with the actual approach

At 10:57 UTC the level 29 pilot landed outside Al-Jalima for four
level 30 Wild Monougas. Eight avoidance decisions later it gave up
521 m short. The atlas had zero placements in 8288. The ACE world
had outdoor encounter points with generator 21178, including direct
rolls for level 50 Banderlings and level 60 Granite Golems. These
also appeared in the pilot's live observations.

Use an optional local export of the static world tables. Follow ACE
`Landblock.PlaceEncounter` for the 24 m grid and use the intervals
between increasing profile thresholds, normalized by their total,
for a first draw. Use ACC creature levels, excluding conflicts. Keep
unresolved draws, nested camps and unsupported profiles unknown.
Ignore building rejection, respawn state and occupancy. The result
is a relative estimate, never a count of monsters on the ground.

For 242 completed approaches with a recoverable origin and endpoint
in the preceding 19 hours, 142 targeted the 80–120% band. In that
subset, 98 trips with zero estimated draws above both 1.5× level
and level + 6 reached 70 destinations and earned 51 peer awards.
Six trips with at least four such draws reached one destination and
earned none. The walks differed in length and prior evidence. This
small observational sample motivates a bounded ranking adjustment.

Count points within 80 m of the proposed outdoor leg. Ignore the
first expected high draw and deduct half a point per additional
draw, capped at 2.5. The Al-Jalima walk had 22 points, 6.68 high,
1.89 peer and 5.71 unknown. In a healthy comparison without the
later sightings and stall, its score went from 5.8 to 3.3. Two
level 30 Mukkir pairs stayed at 4.4 and 4.3. Check live results
separately. A possible encounter cannot create a destination.

### Leave a draining crowd while the pilot can still run

At 11:09:00 a level 17 pilot had a rapid-drain warning with
68/97 HP and 43/143 stamina. The field journey finished. Combat
held the same level 15 target until 11:09:20, when the release
recorded 25 hits, 124 cumulative HP lost across heals and only
eight stamina. The pilot reached zero stamina, exhausted the last
four charges and escaped with eight HP. ACC combat-basics-20261104L-2
and movement-run-jump-20261103h-7 describe the cost to defense and
movement at zero stamina.

Let the existing prolonged-lock release consider a live crowd of
three after a rapid-drain warning. Keep the warning, time on target,
30% stamina loss, 50% cumulative HP loss, recent hits and combat
checks together. A synthetic trace with the observed warning and
three distinct actors in reach released at 33 stamina. The journal
cannot establish who was within 15 m at that earlier instant.

### Two groups on opposite sides of a junction

At 11:17:24 the level 23 pilot entered the Abandoned Tumerok
Site at full health. It saw four creatures near one route. On an
alternative it opened the entrance door, reached cell 021B and
chose a hunt in 0222. The estimate on that walk was two. The side
door opened at 11:17:37 without a corresponding pilot use. Four
creatures reached the pilot in 0216 and it died during recall.

ACE `Door.OnCollideObject` allows creatures with AiOptions 1 to
open doors. Both Olthoi Harvester identities have a 24 m awareness
range. Export explicit ranges only for aggressive openers. Require
agreement with the ACC level, a live actor in the site's population
and a connected, same-floor approach. Count each actor once across
the first 32 m, with at most 24 m of awareness and 32 m of walking
through up to eight connections. A door excluded by routing still
blocks the approach. Reject walks adding enough pursuers to reach
the existing planning limit. Keep the live contact count separate.

Replayed the geometry from 021B with one actor at each of three
observed locations in 022D, 022F and 0222. These are synthetic
identities since habitat records cannot prove simultaneous presence.
The 24 m preview missed the southern approach at 26 m. At 32 m it
kept the retreat via 0214, suppressing the southern pull only with
all three connected actors and the lower three-contact limit.

### Two physical passage checks on one shop departure

At 11:23 the level 17 pilot paid for kits in an A9B4 shop. One
exit goal tried both doors. Each was appraised open without a
physics update or return crossing. The exit failed at 11:23:54.
The appraisals protected the doors from being toggled again for
two minutes. Three failed goals finally led to a recall at 11:26:17.

When both checks have ended in the current visit and both doors
are still unavailable, test a copy of the building graph with just
those doors removed. Require a usable route before the checks and
none after, a purchase in the building, a recent outdoor return
point, the same failed exit and 90 seconds indoors without XP.
Keep the ordinary recall and assignment holds. Static replay on the
123-cell map with the two observed doors matched both openings and
qualified at the 90-second boundary. This fallback still requires
confirmation of the actual landing.

### Stay at a productive stop when preparing to buy kits

The level 17 pilot recorded 18 interrupted lying inputs during
health breaks. We observed Buffing during a rest at 11:17:19,
although the last confirmed weapon aura preceded it by 15 minutes.
The journal does not identify every action that stood the pilot up.
Record the first one and let a new buff wait for the pilot's current
20 s stamina or 30 s health break. Keep casts already underway,
threats, supplies and loot ahead of the stop.

At 11:18:42 the pilot left a quiet site with 54/97 HP after gaining
three points. Nine seconds later it began looking for a supply rest.
The new stop lasted half a second. It resumed hunting without kits
and died at 11:21:36. A qualifying recovery can now continue into
the supply rest at the same site after 15 seconds of rest and a
gain of at least two HP. Require a fresh clear scan, no recent loss
and the ordinary measured rate and supply evidence. Movement, damage,
an approaching creature, a restored bar or the deadline ends the
opportunity. Preserve the 15-minute retry interval.

### Test a dungeon against one nearby sighting

At 11:28 and 11:30 a level 32 pilot had one peer in 13 and 16
fights respectively. An unconfirmed report 285 m and later 433 m
away kept the network out of consideration. Only six of 38 weighted
observations there were in range. None of the three award votes were.
Allow a modest detour only when the pilot, area and award samples
agree. Protect live groups, paid leads and recent peer wins. Require
an eligible town route to a dungeon with at least eight listed residents,
80% peers, no approach penalty and a travel estimate within both 900 m
and 600 m of the local walk.

In a reconstruction with the observed home landing and recovery
history, both stamina samples (40 and 44 of 225) justified resting
to 176. With restored vitals the planner chose Redspire and Tumerok
Cavern (51 of 51 level 30). These are forecasts. Check supplies,
vitals, actual portals, arrival, fights and return separately.

### A brief opening after a kill while pinned

At 11:38:59 a level 32 pilot stopped at 55/225 stamina. The
11:39:10 kill left 31 stamina after a heal. The pilot reacquired
a target, reached zero stamina and began recall at 11:39:28.
Death interrupted it nine seconds later. ACC combat-basics-20261104L-2
describes the loss of melee and missile defense at zero stamina.

In an early fatigue escape, check for a new kill during the same
stationary damage sequence. Allow the pilot to spend the next
5.5 seconds settling for recall if three other live foes remain,
the losses pass both stamina and HP checks and the ordinary rescue
conditions hold. Preserve the lock and pending supply or loot actions.
The sampled vitals pass in a replay with three surviving foes. Only
the later release had a confirmed live count in the original log.
Track pinned returns and confirmed landings separately.

### A preparation deadline between two rests

On the 11:43:55 Redspire attempt, finding a clear stop took 67 s.
Clean-adaptive then gained 36 stamina in 20.5 s, leaving 27 to go.
The 90 s limit fell 3.3 s into the five-second safety check before
the next break. Most preparation timeouts have no such gain.

At this boundary, credit at most one more break at the measured
rate from the same preparation, with a clear scan, unchanged position,
no losses or competing actions and a gap of at most 6.5 s. Keep the
five-second safety check and 135 s overall cap. A fresh assessment
must still choose the trip.

### Preserve the original path during a blocked indoor step

In the Abandoned Tumerok Site at 11:47, two different goals each
tried three detours without moving in cell 01BD. Each third point
matched the first. The next perpendicular was being computed against
the failed correction, which also stayed on the route as a requirement.
Across four journals, 25 of 377 indoor detours with no recorded nearby
door repeated a point at the same stop within 20 s.

Only replace a temporary step if both it and the next real leg still
match by identity and movement is at most half a metre in the same
cell. Try both sides of the original leg, then back up, preferring a
recent position on the same floor. Keep the original three-attempt
limit, approach and door legs. Test with the measured stop and record
replacements for comparison with live crossings.

### The reserve for a new higher-level pursuit

At 11:55:17 Clean-adaptive started a 52 m pursuit of a Ruschk
Fledgemaster. ACC creatures-minor-families-4-20261103h-89 and the
world template agree on level 30. The character was level 29 with
no earlier win against this template. Healing restored HP to 152
while stamina fell to 57/217. The pilot lost 136 HP between samples,
a kit failed and the character died at 11:55:48. The journal cannot
attribute every hit or establish that more stamina would have saved it.

Apply the existing 35% challenge reserve before voluntarily pursuing
a higher-level creature without prior wins or with HP below 90%.
Keep immediate defense, equal-level hunts and quest contacts available.

### Resupply during a hunting cooldown

At 11:53:52 Fresh-depth returned from Folthid Cellar. By 11:56:50
it had recovered both bars, held one kit with four uses, had 95
pyreals and had earned four peer awards in 16. It began a 1,040 m
walk. By 12:06:47 it had no kit left. It requested recall at 8 HP at
12:09:11 and landed 16 seconds later.

In a replay with the observed landing and an empty local scan, a
357 m walk to the network opened a route to a Sanamar counter where
the same pilot had paid 17 pyreals. During the hunting cooldown,
check for a recent, undamaged return, recovered bars, a clear scan,
weak awards and one kit with at most four charges. Require the same
recent price, at least 50 pyreals left over, pack space and a
corroborated outdoor placement. Recheck on arrival. A transfer
does not authorize a purchase and cannot shorten the original
cooldown. A later visit needs its own shop and purchase receipts.

### Keep avoidance through the idle scan

Through 12:14 UTC, five unselected outdoor locks started beyond
2.5 m without an incoming attack, against an opponent above both
120% of the pilot's level and level plus three. Four began as an
avoidance scout succeeded. At 12:03:49 the level 32 pilot finished
running from level 50 Olthoi. Half a second later it acquired a
Worker 11.4 m away. It followed the Worker back to the group,
earned a kill, lost 85 HP across heals in the next lock, released
the lock at 12:04:46 and died at 12:05:34 without moving again.

Keep the 2.5 m contact range for at most two seconds between a
short, successful avoidance walk and the next goal. An incoming
attack, an existing lock, a contract or a trial still has its
ordinary range. Check subsequent idle locks, peer awards and
deaths separately. Two of the other three walks led to kills.

### Allow for the next health tick

Fresh-depth lost a productive rest at 03:11:38, 08:28:00 and
12:13:37. Each time it gained seven HP in 30 seconds and stopped
3.0 to 3.5 seconds into the next interval with no further gain.
At the last stop that left it walking at 54/130 without a kit.
ACC attributes-vitals-20261103h-57 ranks lying down ahead of
crouching for natural health recovery. Use the pilot's own
measured rate, about seven HP per 30 seconds at the last stop.

When the next health rest begins within the three-second handoff,
allow up to eight seconds from the preceding gain at that same
spot. Require two prior lying trials averaging at least five HP
per interval. A dry interval cannot renew the extension. Keep
the existing scan, health ceiling, movement and attack checks.

### First scan of a resumed campaign

From the start of the four journals' observation period through
12:21 UTC all twelve outdoor locks beyond 25 m had exactly the
same campaign time as session start. Eleven had a known ACC
level, either four or eight. Clean-adaptive acquired a level eight
creature 39.6 m away at level 29 at 12:17:30. That lock cleared
by the first sample. Count it as an acquisition only.

The heartbeat could start before installation. Even with the
controller attached the kernel runs before the first campaign
sheet. An exception on the missing level restored the 40 m default
in a real combat-loop fixture. Keep listener order, start the
campaign heartbeat after installation and limit voluntary pulls
to 2.5 m until the first sheet. Attacks retain the field or
indoor perimeter. The same fixture now reports 2.5 m.

### Remember failed entrances relative to the landing

Fresh-depth recalled at 8/130 with no healing kit. After landing
at 12:09:27 it missed two different healers' doors, 157 m and
350 m from the stone. By 12:22 it had walked beyond both while
recovering. Neither had quoted a price. Its 107 pyreals were
less than the 200 required for an untested alternate vendor.

After ten minutes without a useful field award, check for two
observed, failed shop entrances near the same confirmed return.
Require three attempts, at least one healer, no subsequent injury,
the normal recall clock and a clear departure. With at least 100
pyreals and enough to retain 50, consider a personally paid outdoor
vendor at the same price. Recheck the terms and pack on arrival.
The 12:25 replay with only health raised from 88 to 102 chose
Sanamar via the gate 86 m from the stone. That is a routing
decision, with no simulated purchase or XP.

### A short hunt can cross the last loss

At 12:24:52 the level 32 traveller chose a remembered level 20
Elaniwood Golem 177 m away, after its field comparison had ended.
The straight segment to the reported tile passed within about
22 m of its 12:05:34 loss. A later avoidance scout ended 14 m
from the loss. Another voluntary level 50 acquisition followed,
and the traveller died at 12:25:51 about 18 m from the first spot.

Apply the journey's existing 96 m margin and loss expiry to
remembered hunt approaches between trips. Use the actual goal
position. Keep live contacts, assigned tasks and all scout choices.
If no local scout is available, preserve the original ranking.

### Fund the next kit before the pack fills

At 12:29 the fourth pilot had 31 pyreals, one charge, thirteen
open slots and ten spares. It had already sold jewellery to the
gem seller near its stone. The space check suppressed all sales
while the 100-pyreal shopping budget suppressed another kit.

With zero or one charge, consider an outdoor buyer who actually
paid this pilot within six hours. Require a recent matching
quote and enough expected credit from one unequipped, unbound,
looted duplicate to reach 100. Seek the least valuable qualifying
copy. Recheck the live vendor, accepted categories, value limits,
multiplier, count and purse at the counter. A confirmed sale
ends this exception once the budget is restored. Leave ordinary
space management and the purchase checks intact.

### Four stopped campaigns, 17 December 2026

This review used existing journals and Jev receipts only. The 3,115
live decisions ran from 03:30:32 to 12:35:36 UTC. Exclude replay,
delayed, pending and censored decisions. Starting with the earliest
remaining decision per character, take the next one at least 180 seconds
later. This leaves 566 intervals. A peer win requires positive direct
combat XP against a creature at 80–120% of the character's level.
The fractions below exclude unknown outcomes separately for each task.

| Campaign | Intervals | Peer win with no charges | Peer win with charges | Jev missed losses / actual losses |
| --- | ---: | ---: | ---: | ---: |
| field-holt | 150 | 0/6 | 42/137 | 10/11 |
| clean-adaptive | 144 | 0/10 | 24/131 | 9/14 |
| fresh-depth | 138 | 3/48 | 31/83 | 12/18 |
| ward-study | 134 | 1/19 | 29/100 | 17/24 |
| Total | 566 | 4/83 | 126/451 | 48/67 |

Jev suggested relocating 422 times, including 53 of the 95 intervals
that started empty. Of those 53, 37 still produced combat XP or a
dungeon entry. None of the 48 with known peer outcomes produced a peer
win. The model never selected supply as the bottleneck. It missed 48
deaths or drops below 35% HP, 43 from starts at or above 75% HP.
There were 33 false alarms. Use those figures to compare future reviews
alongside their sample sizes. The old reviews averaged 18,256 input
tokens. Version 2 trims repeated history and adds current encounters,
approach progress and comparable past outcomes.

In the campaign journals from the same start through shutdown, match
each confirmed one-charge kit receipt to a sample at the same played
millisecond. Estimate pre-use HP by subtracting the recorded net change
from the sample. Above 60% through 75%, 83 of 84 reported positive
healing. Above 40% through 50%, 27 of 33 did. At or below 40%, only
15 of 34 did, with ten failures and nine zero heals. These observations
mix different stamina reserves, skills and incoming damage. Record HP
at the actual use decision going forward. Start earlier and buy up to
twelve kits while already at the counter.

Match each challenge journey to its result by character and destination
key, keeping stalled approaches. Of 135 trips targeting at least 80% of
the pilot's level, 28 recorded at least two suitable placed residents
within 96 metres. Fourteen yielded peer wins at the site, 45 wins in
158 played minutes. Of the other 107 trips, 21 yielded peer wins at
the site, 36 wins in 442 minutes. Refresh placements on leaving the adjacent
blocks and favor distinct spawns backed by local peer awards. Keep
the hazard, admission, stamina and loss checks.

These are observations of earlier controller builds. No campaign,
replay, test suite or paid review ran for this change. The effects
on survival, peer wins per minute and forecast errors remain unknown.

### A failed return to a healer with one charge left

The level 17 pilot completed a 72-pyreal sale at 12:36 UTC on
17 December. After resuming, it tried both doors of a healer's shop.
At 13:27 both appraisals said open. Neither approach produced a
crossing or a purchase. The pilot had 103 pyreals, 94/94 HP under
vitae and a receipt for a 17-pyreal outdoor kit in another town.
Another shopkeeper within 180 metres had 16 stock observations
without kits. The local ACE vendor list agreed. Keep the local
option if a sale, stock report or guide contradicts that evidence.

After a failed return to a shop that sold this pilot a kit, allow
a trip with one charge left to a proven outdoor supplier.
Require at least 90% of the expected maximum HP and 95% of current
capacity. An empty pilot with a poor encounter sample and no vitae
can prepare to leave at 81% HP. Both cases require 75% stamina,
a clear scan and an admissible route. If no gate is within 480 m,
check the last confirmed landing for a gate within 180 m and honor
the recall cooldown. Verify arrival and reassess the stall again.
Replaying the level 17 state at 13:34 with a clear scan held the
trip until the cooldown cleared. This forecast does not count as
a transfer or a purchase.

### Familiar pairs and the last few percent of vitae

The level 32 pilot finished two walks to level 30 targets at
13:33 and 13:40 UTC without matching the intended tier at either
site. At 13:43 it chose a single sighting 1,124 m away. It had
35 awards for Small Fledgling Mukkirs, including six near two ACC
placements 709 m from the Shoushi landing. The transfer rule capped
the level of a familiar pair at 80% while recovering, excluding level
30 at every character level from 31 through 37.

During a small penalty, allow an isolated pair strictly below the
character's level. Keep the existing capacity and kit checks,
require distinct placements, and screen the approach at both ends.
Only replace an uncorroborated distant report when the entire trip
is shorter, the score improves by at least 0.5 and the population
is competitive. A replay using the earlier memory, a clear scan
and no other experiment still rejected travel at 142/154 HP and
156/220 stamina. With those bars full it preferred Shoushi. The
replay cannot establish the outcome of a real transfer.

### A long rest and the first pull after scouting

At 13:43 UTC on 17 December the level 23 pilot began a measured
supply rest at 65/130 HP. At 13:45 the path detector counted nine
returns during the stop. When HP reached 106 the pilot departed.
The first scout diverted around a Virulent Grievver. After the next
scout, combat locked that same level of creature (ACC 7979, level
50) at 11.13 m between goals. The pilot was not under attack, had
no selected target and died shortly afterwards.

The regression reproduces the departure before the fix. A settled
supply rest now starts a new path while keeping earlier headings.
Expired or moving stops still trigger the detector, as do genuine
returns after healing. Both target selectors also check an outdoor
autonomous first pull on their own snapshot. Preserve close defence,
existing locks, unknown levels and assigned encounters. Neither test
proves that a subsequent shop trip will succeed.

### Count peers while recovering from vitae

At 12:34 UTC, three Small Fledgling Mukkirs (level 30) and three
level 8 creatures had just paid the level 32 pilot 18,720 XP in
74 seconds. The pilot had 127/149 HP, 139/211 stamina and 14 kit
uses. It chose a recovery trip to the Abandoned Tumerok Site with
no trophy objective. All 32 mapped residents were level 20. Seven
prior receipts confirmed zero peers. This visit earned 3,640 XP
in 103 seconds.

Replaying the latest saved memory with those six receipts, the
observed vital bars and Hub access reproduced that choice. Delay
only a known weak repeat within 96 m of the successful group for
up to 90 seconds since the last peer. Keep the existing local loss,
danger and supply checks. The replay then deferred the visit, and
offered it again after expiry. This gives no extra permission to
pursue the group during vitae.

### A heal between two fights

At 13:56:22 UTC a failed charge left the level 17 pilot at 14 HP
with 27 uses. Its next recorded heal attempt was 62 seconds later.
Several recent attempts had started around 72% and restored more
than 20 points. The old journal cannot distinguish a supplies hold
from all other reasons for this delay.

In a deterministic reproduction, six server-confirmed heals starting
at 72/102 HP followed by a failure at 19 HP blocked the next use
at 14 HP. Comparing only the HP at the start of each use missed
every gain. A session kit now credits the smaller of the observed
net gain and matching receipt after the charge decreases. A missing
or mismatched receipt, zero, failure or damage erasing the gain
still triggered the stop in tests. Record both edges of a health
hold in the journal to distinguish future incidents.

### Count the group even when the lock is on a weaker creature

At 14:01 UTC the level 30 and level 18 pilots died 21 seconds apart.
Both had five creatures within 12 metres, had taken hits and were
below 40% stamina. One had just ended a journey and fought a level 8
creature. The other spent the last stamina with 12 kit charges left.
Both continued fighting until the ordinary low health withdrawal.

Start a short withdrawal after losing at least 10% of maximum HP
within ten seconds at or below 80% health and 40% stamina. Require
an attack, four distinct level-identified creatures within 12 metres
on the same floor including the lock, and at least one at 60% of the
pilot's level or higher. For an early combat release, check the
group again and require multiple hits costing at least 15% of
maximum health during that lock. Preserve the existing vetoes for
a nearly finished enemy, pending item, cast, transaction or kill.
The fixture covers changed locks, missing scans and duplicate
contacts. Historical aggregate scans cannot prove all those checks
would have passed during either fight.

### Keep indoor retries through a consumed hop, and fill the yield record

In the first local Academy run, the character was pinned at z=1.61 over
a z=0 cell floor. Ninety-seven detours followed the same three-step
sequence because the router retired the temporary hop or the body
drifted under 1 m; the third attempt reset to the first side instead of
backing up. Keep the retry sequence for the same stop even after the
router advances to the original leg. A real move of 1 m, a new path or
a different cell still resets it.

A guarded forward hop uses the existing jump primitive only when the
measured drop is 0.75-2.5 m, no portal is within 12 m, and combat and
supplies are safe. The one observed hop (before the hold was shortened
to a 250 ms walk-step) dropped the character onto the floor and into
new cells. The campaign then reached level 7 with 112 discoveries and
one death.

Two evidence paths were repaired. XP receipts arrive before the kill
confirmation, so accumulate recent unattributed XP for 8 seconds and
attribute it when the kill confirms. Low-wcid creatures absent from ACC
have no Level property; TryGetCreatureLevel checks the direct property,
then the appraisal snapshot, and requests at most one appraisal per
creature per minute. The next open question is resupply: the pilot held
10,000 pyreals and 0 kits while the healer (715) failed twice and
shopkeeper 718 was blocked.

### A near-band-dominant mixed dungeon is a peer destination

After the switch to official ACE master, the level-13 regular-player
character produced 0-1 near-level wins per 25-minute window while still
killing dozens of creatures. The dungeon review logged `candidates:0`
with `peak:16` rejections. The current atlas shows Rithwic Crypt
(near 0.965), Banderling Hovel (0.833) and Seaside Lair (1.000) are
peer-rich at level 13, but each was rejected because `peak` (20/20/15)
exceeded `Math.min(level+2, level*1.1)` (14.3). Rithwic Crypt also
exceeded the 600 m approach cap in `connectedSite`. Holtburg Dungeon
(near 0.559) stays excluded by the population fit.

`mixedPeerSite(site,level)` admits a site when no wiki-only alternate
peak is recorded, at least 80% of placements are in the 80-120% band
and the mean is at or below `level*1.2`. `connectedSite` uses it to
allow a 900 m approach and to tolerate a higher peak. `assessSites`
adds a first-visit `mixedPeer` step-up guarded by the same healthy
sheet, spare charges and stress limits as an all-peer hub destination.
A prior withdrawal or close call still forces the shorter-sample path,
so the first-visit guard is required.

Targeted run: `capped-build node --test --test-concurrency=1
tests/rynth_autonomy.test.mjs tests/rynth_cybernetic.test.mjs
tests/rynth_dungeons.test.mjs` -> 523 pass, 0 fail. New unit tests
cover the predicate and its counterexamples (below-80% population,
alternate peak, mean above the band). Field effect unproven; the next
two clean post-restart windows are the test.

### Trade notes protect excess cash from death loss (2026-12-19)

In the official ACE master checkout, `Player_Death.GetNumCoinsDropped`
drops `coins / 2` loose pyreals at level >5; trade notes are bonded and
excluded from death item loss. `Vendor.GetSellCost` charges 1.15x face
for a promissory note and `GetBuyCost` pays 1.0x face. The rates are the
same at every vendor: there is no cross-vendor arbitrage. A round trip
loses 15% of face (13.04% of cash spent); relative to a 50% cash drop,
the break-even unrecovered-death risk is about 26.1%.

`trade_notes.js` protects excess above a 10,000-pyreal working reserve
(35,000 while a Foci is missing), keeps one small note (<=5,000) when
protecting more than 20,000, requires bulk notes at least
`min(50,000, max(1,000, excess/10))`, and sells the smallest sufficient
note (or up to six smaller notes) when cash falls below 2,000. It
suppresses buying for 30 minutes after a sale. `noteMarkets` records
live vendor stock and buyer profiles; `note-quote`, `note-policy` and
`note-trade` events record fees and ledger totals.

Live at ~03:23Z: with 192,021 loose pyreals the character recalled
18.1 km to Holtburg. Vendor 9423 had no notes, 2304 showed faces
100..250,000 and bought notes, and 712 showed small notes only. After
skipping 712 for bulk it bought a 150,000 note (WCID 20628) for 172,500
at 2304, taking cash from 191,259 to 18,759 and note face to 184,000.
Ledger: 30 buys, 183,000 face, 27,450 fees (the first 29 small buys
predate the budget-scaled floor). Targeted run: trade_notes + autonomy +
cybernetic + dungeons = 532 pass, 0 fail under `capped-build`.

### Repeated dungeon visits with no near-level awards

In a sample of 41 entered visits, one dungeon accounted for 15 visits
and 3,588.5 seconds including travel and return. All 51 matched indoor
awards were below the near-level band. At the last visit, 21% of mapped
residents were in band. Several dry trips still beat the preceding
field XP rate and earned another chance after only 15 minutes.

Replay plans and entered results in order by site. At level 10 or
higher, consider mixed populations with a positive near-level share
under one third and a peak no higher than the pilot. After two indoor
samples with at least three matched awards each and no near-level wins,
defer ordinary returns for two played hours if the latest visit ended
dry or measured. Omit deferred visits from subsequent evidence. Protect
recovery, new trophy objectives, and trials. Keep the safety cooldown
independent. A new near-level result clears the extra delay.

This replay deferred seven visits at the same site, totalling 1,552.82
seconds with 22 matched awards and no near-level wins. It retained all
42 near-level wins in the sample, including five at another dungeon
with only 31% of placements in band. Alternative trips are unknown.
Measure future returns, wins per played minute, and safety separately.

### Check the last part of a stamina walk after recovery

At level 25 a recovery walk continued for four seconds after fatigue
ended. Three above-band creatures were visible before contact. Retreat
began with a level 50 pursuer and the pilot died about 15 seconds later.
Run the existing pre-contact group check on the remaining scout leg
after verified recovery during that leg. Preserve active fatigue, rest
timeouts, current locks, safe headings and the three-creature minimum.
Exact earlier positions are unknown, so the synthetic crossing test
establishes eligibility to turn, not whether the pilot would survive.

Offline projections at two earlier forecast times recovered diversion
levels 115 and 100 without changing the review trigger. An additional
cut seven seconds before the latest death recovered the level 50 retreat
report. These checks establish visibility only. Compare future missed
losses and false alarms separately for each review version.
