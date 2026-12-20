> **Current player instructions** are in [Playing in an unfamiliar world](PLAYER.md). The older experiments and commands below describe the previous guided controller.

# Cybernetic campaigns

This is an opt-in controller for a normal local ACE character. It uses the same
Holtburger session, Rynth kernel and VTank layer as the web client. There is no
model call, model key, TUI process or API relay in the control loop. The
[experiment journal](EXPERIMENTS.md) records what actually happened in ACE.

The [Live API command list](../../live-api/contract.mjs) exposes the sheet
through `GET /v1/self/sheet` and update events. It has no XP-spending command.
Inside the browser the [Rynth web host](../webhost.js) reads ranks, unspent
XP and next-rank costs and can raise attributes, vitals and skills. The
controller confirms each increase against a later snapshot. An autonomous
pilot can spend eight earned credits to train Item Enchantment after the
Academy when both the sheet and ACC support the purchase. The
[native CLI character tab](../../../holtburger-cli/src/pages/game/panels/dashboard/tabs/character/tab.rs)
also has its own Level Up and Train actions.

## Run a campaign

Work from `external/holtburger/apps/holtburger-web`. Use Node 22.13 or newer,
Python 3.10+, the app's installed dependencies (`npm ci` on a clean checkout),
and Chromium for Playwright. Set `CHROME_PATH` to a local executable if
Playwright has no installed browser.

Use the existing local web build with its WASM and DAT assets, wsbridge
on loopback port 8080 and a **private local ACE test world** with automatic
account creation. The web server defaults to
`http://127.0.0.1:8765/apps/holtburger-web/index.html` and can be started with
`python3 ../../scripts/serve.py --bind 127.0.0.1 --port 8765`. Use `RYNTH_URL`
for a different loopback HTTP path. Check that the bridge targets the local
test world and the server grants player access. This ACE build promotes the
first new account after a server restart if it has no administrator, even
when player accounts already exist. Initialize the world separately before
starting experiments. The runner pauses on elevated flags reported by the
client. These flags alone cannot establish the server's account policy.

The [ACC download page](https://accwiki.pages.dev/downloads/data) lists the
Data and RAG archive. The compiler reads it directly and joins it with
`pipeline_data/enrichment/canonical_enrichment.json` from the repository.
The following commands pin the tested release.

```bash
export DERETH_HOME="${DERETH_HOME:-$HOME/.local/share/dereth}"
mkdir -p -m 700 "$DERETH_HOME"
curl -fsSL https://pub-d84ffcb0a3124c60afcb42bc52b4da21.r2.dev/release/2026/02-Data-Files/ACC-2026-Data-and-RAG.zip -o "$DERETH_HOME/acc.zip"
echo "cf093522357bc94be388baec37c72acdc68b2c0e49e704778db57223ce242f36  $DERETH_HOME/acc.zip" | sha256sum -c -
python3 rynth/cybernetic/compile_world.py "$DERETH_HOME/acc.zip" "$DERETH_HOME/world.sqlite"
npm run campaign -- start field-one --town Holtburg --academy exit --minutes 10
```

Each new ID creates a private directory and a dedicated account with a random
password. The runner uses the regular creation wizard's Aluvian Soldier template.
It only selects the expected character on a one-character account. Keep the
whole directory private, especially `login.json`. The bot never connects to
ACE databases. Use `inspect` or `pause` in a second shell.

```bash
npm run campaign -- inspect field-one
npm run campaign -- report field-one
npm run campaign -- pause field-one
npm run campaign -- resume field-one --minutes 120
```

For a private ACE world you administer, you can also export the outdoor
generator tables and creature traits. This optional input takes effect on the next
autonomous start or resume. Run the read-only query against the matching
world database and refresh it if the world's encounter tables change.

```bash
umask 077
mariadb --batch --skip-column-names ace_world < rynth/cybernetic/encounters.sql \
  > "$DERETH_HOME/encounters.tsv.tmp" &&
  mv "$DERETH_HOME/encounters.tsv.tmp" "$DERETH_HOME/encounters.tsv"
```

The campaign looks up creature levels in ACC and estimates the chance of
meeting stronger opponents along a walk. Only the ranking of alternatives
changes outdoors. An encounter roll cannot create a known target or a blocked road.
Indoors, the planner also checks whether two groups of live creatures
could meet at the same junction by opening nearby doors. The export
assumes the default ACE awareness multiplier of one. Regenerate an older
export to include the door traits. The run records the number of matching
creatures under `knowledge.doorOpeners`.
Keep this export beside `world.sqlite` and out of version control. Remove
`encounters.tsv` to use the ordinary atlas and campaign evidence alone.

Single runs budget wall time including boot. A resume adds another session
to the same character with its saved settings. The CLI uses the current code
and atlas on each launch. Each run records the Git revision, a policy digest
and source hashes. Pause and SIGINT finish the current sample, release
movement, disconnect and close the browser. An unclean process exit can be
resumed once the old PID is gone. The runner retries lost sessions, with a
20-second backoff and a limit of four consecutive boot failures.

To test a rebuilt client on a single character while others use the served
package, add `--wasm /path/to/holtburger_web_bg.wasm` to `start`, `resume` or
`series`. Use a trusted module built with matching wasm-bindgen JS bindings.
The runner checks the binary before creating a campaign and intercepts the
module request only in this browser. It does not overwrite the served file.
The option applies to this invocation. Pass it again on a later resume.
Each successful controller installation logs a `controller-build` event with
the current policy digest and, for an override, the SHA-256 of the module.
These appear under `installs` in the evidence export. Older journals may
only have a policy digest for the start of each run.

Outside self-directed campaigns, `--academy auto` starts training and considers Jonathan's early
exit after two minutes without strategic progress if the compiled ACC claim
supports it. `--academy train` disables this alternative. `--academy exit`
requests it immediately. Leaving the Academy is a **one-way in-game choice**.
The offer requires one of the four Academy Jonathan identities and the actual
token. The bot waits for the transfer and teleport. The 11,000 XP seen in
these trials is a measured outcome and is excluded from the field rate.
The baseline issues no campaign goals, including when an exit is requested.

## Self-directed campaigns

After compiling the atlas above, choose a new ID for the local test world.

```bash
npm run campaign -- world "Academy Token"
npm run campaign -- world quest-journal-contracts-system
npm run campaign -- start learner-one --autonomous --protocol --minutes 11
npm run campaign -- report learner-one
node rynth/cybernetic/campaign.mjs evidence learner-one > learner-one.json
npm run campaign -- resume learner-one --protocol --minutes 20
```

Use an exact name for claims across all ACC categories or a page slug for
the source tables and Q&A. The compiler keeps these pages in the local
atlas. Rebuild an older atlas with the same command above to include them.
The existing `research.py --ask` command searches the release by phrase.
Only the facts needed for a decision go to the gameplay client.

The ordinary creation defaults are a Soldier and the Holtburg starter.
With a confirmed Item Enchantment guide, a new autonomous character
without an explicit profession uses a melee Soldier allocation. It gives
up Missile Weapons and trains Dirty Fighting at the ordinary rank to free
the eight credits for Item Enchantment. Heavy Weapons stays specialized.
This uses normal creation rules and starter items. Pass
`--profession Soldier` to retain the original creation template.
Resuming never changes a character's starting allocation.
The character chooses the route, goals, purchases, equipment and raises.
**It can choose the one-way Academy exit immediately.** A new
`--autonomous` character saves this setting. It requires adaptive play and
automatic Academy selection, enables active learning and automatic outfit
assessment, and cannot be combined with `--town-tasks` or `--expedition`.
Use the older modes for prescribed expeditions and controlled comparisons.
Adding `--autonomous` only on a compatible resume enables it for that run.
An adaptive character originally created with `--academy exit` can also
try this after its journal confirms the one-way exit. Omit the flag on
a later resume to restore its earlier policy. Character progress and
the private experimental record survive both transitions.

`--protocol` is independent of the policy. It uses the ordinary browser
WASM session, events, movement, terrain and collision data without the
3D scene. It expects the default local app path, bridge and private ACE
ports. Repeat it on resume for a lower memory footprint. Omit it for
`--watch` or `--headed`. Never point multiple campaigns at one account.
Keep one `DERETH_HOME` per world. Two worlds with identical data releases
cannot be distinguished by the hashes alone.

### Continuous progression

Autonomous runs enable six independent switches. For a controlled comparison,
pass `--disable-execution=handoff,prepare` to the campaign command for one
run. Use `--disable-execution=all` to return to the previous dispatch path.
The run event records the effective switches. No change to a character's
saved goals, learning weights or account is required.

| Switch | Effect |
| --- | --- |
| `timing` | Pace progression with a monotonic 250 ms deadline and at most one dispatch per kernel heartbeat. A confirmed stance, equipment, door or vendor change can wake it early. Full observations still run every 500 ms. |
| `prepare` | Compute one possible next scout leg and 12 bearings while approaching or waiting. Use a copy of the random seed. Discard stale proposals and rank again from the actual pose with current terrain and risks. |
| `handoff` | At a plain outdoor scout arrival, let the same movement owner replace a single leg within the current heartbeat. Stop on a failed check, interruption or missing replacement. |
| `auras` | Check the resolved spell and family deadlines before a swap and during casting. Release a parked job, restore equipment and require an enchantment receipt for credit. |
| `recovery` | Back off repeated optional orders, break short alternating scout loops and let an advancing short walk finish across a replan. Keep stall, safety and goal timeouts. |
| `metrics` | Attach cumulative phase durations, counters and latency histograms to ordinary samples. No separate polling task runs. |

Movement stays subordinate to the kernel. The handoff can use the existing
3 m scout boundary only with a recent observation and a fresh nearby check.
Threats, injuries, pending work, recovery, doorways, portals and other
movement owners can veto it. Combat, healing, rest, loading and confirmed
transaction waits remain distinct from opportunities to dispatch work.
The existing played clock still governs learning, rewards and game deadlines.

Read `execution` in the normal offline review or field report. For example,
use `python3 -B rynth/cybernetic/review.py learner-one --minutes 25 --end "$end"`
with a completed interval and Unix end second. Compare disjoint intervals
of similar field activity. Check safety, interruptions, blocked walks,
retries and observed time alongside the following measures.

* `readyMsPerMinute` covers free progression with a prepared or just-finished
  scout and no known blocker. It is a narrow opportunity estimate.
  `stillMs` and `walkStillMs` measure displacement separately. Keep unknown
  phases and missing evidence separate from idle time.
* `latencyUpperMs` reports bucket upper bounds for p50 and p95. `dispatch`
  measures time inside the progression slot, `command` spans progression
  walk starts, stance requests and sent orders, and `handoff` measures
  accepted replacements. `scoutGap` covers a completed scout through the
  next scout command. These clocks cannot measure server rendering latency.
* `scoutDecisionMs` measures consecutive scout receipts on the coarse
  played clock, including historical runs. `auras.longMs` sums the full
  duration of attempts lasting at least 35 seconds. Neither gives a direct
  estimate of time saved.
* The optional Jev join counts reviewed route choices considered during
  a continuation. Only disjoint observed risk outcomes count towards
  losses. The controller's `handoffs` counter records actual replacements.
  Review reads existing local evidence without making model requests.

### Dungeon selection and character growth

Recompile `world.sqlite` with the command above after upgrading an older
installation. The compiler now includes dungeon, attribute and mechanic
claims. The tested ACC release yields 271 candidate sites and 22 identifiable
Facility Hub links. These counts describe the index. Only a subset has a
nearby entrance, suitable population, usable transport and level access for
any particular character. An older atlas without these claims cannot run
these checks. Inspect `dungeon-review`, `vital-query` and `health-review`
in the campaign journal.

After the Academy, `--autonomous` compares ordinary outdoor play with
possible dungeon trips. No expedition name, quest list or waypoint script
is needed. `guide.mjs` matches unique dungeon names to ACC entrances and
populations by landblock. It separates floor counts from level limits and
discards ambiguous names, unparsed restrictions and unresolved creature
levels. A higher documented alternate level can raise the safety check.
The three Black Spawn Dens have distinct ACE portal destinations. The
index checks each entrance against the corresponding ACC landblock.
Their mixed populations keep them out of the melee Tusker trials.
An explicit `alternate_access` claim can link a uniquely named Hub exit
to a building containing a distinct cellar portal. The same estate name
and level band must agree across the access claims. The portal remains
in its interior cell for routing through an exterior door and stairs.
The controller can use an observed Facility Hub Portal Gem from the pack.
The gem WCID comes from the tested client inventory. ACC supplies the
destination and usage claims. A known portal restriction observed in the
same world can narrow admission before a second character travels.

At level 10 or higher, a dungeon with some near-level residents but
fewer than one third of its population in band can earn a two-hour
break. Its peak must be at or below the pilot's level. Each of the
last two entries must have at least three matched indoor awards and
zero near-level wins. The second visit must end dry or measured during
ordinary hunting. The controller records the XP comparison separately
and checks `weakUntil` in played time when considering a return.
Recovery and new trophy objectives keep their normal safety checks.
A subsequent near-level indoor win clears this extra delay at return.

At level 30 or above, a healthy, equipped Heavy Weapons specialist
with two verified wins against level 50 or higher can compare a
level 60 Tusker hunt with recent field combat XP per minute. The
first estimate allows one minute to fight and two for travel. A
repeat uses measured combat XP and elapsed time through landing.
The controller checks both gates, a known exit, pack space, kits,
elixirs, Mana Conversion, four active auras and an appraised fire or
piercing weapon. A temporary weapon swap uses ordinary equipment
transactions and restores the previous hand after the trip.

An initial visit aims for one kill. A supplied specialist with at
least 220 Melee Defense and 235 Heavy Weapons can finish a group of
up to three level 60 residents if reserves hold. A fourth contact,
depleted supplies, a stalled fight or a rapid loss can end the visit.
The session can offer a verified +65 stamina elixir at half stamina
during a step up. Rynth retains control of health priority and item
cooldowns. A level 80 trial requires two quick wins on one successful
level 60 trip, a matching damage type, stronger skills and enough HP
and stamina. Check `hunt-weapon`, `dungeon-group` and the `test` field
on `dungeon-result` for the actual attempt and return.

At a free decision point, `dungeons.js` checks entrances within 1,100 m and
shortcuts reachable with the current inventory. It scores population
levels, density, travel time, past results and the value of learning about
an untried site. It accounts for recent field earnings and how long the
character has been doing the same thing. `dungeon-review` records the
main hold or counts of exclusions. `dungeon-plan` records the selection
and alternatives. A trial requires at least 78% health and 40% stamina.
Recent injury, a health deficit and previous stamina costs increase the
reserve. A burden of 160% or more delays departure. With one known kit
charge left, the creature ceiling falls to 75% of player level. With no
charges it falls to 60%. These are adjustable policy choices.
An untried mixed group within 550 m can qualify with one extra level at
the top when a linked quest supports it. The mean must be at most 85%
of player level. This requires spare charges, high reserves and no
conflicting level evidence. All hard restrictions still apply.

After ten played minutes outside, a long gap between near-level awards
can prompt a Town Network trip even when the previous hunt had a good
level mix. The trigger is four minutes without a peer award, or fewer
than three in ten minutes with none in the last 90 seconds. A live peer
within 96 m takes priority. The extra search requires at most 100%
burden, eight kit charges and a safe route to a dungeon with at least
eight residents, 80% of them near level. It uses the existing admission,
recovery and approach checks. The `sparse` field on `dungeon-review` and
`field-transit-plan` records the count and gap in milliseconds. A fresh
check from the actual landing is required before the approach.

The journal retains the level and maximum Health and Stamina on entry.
For a dangerous past trip the controller can discount a negative score
after three more levels and at least 15% growth in all three measures.
The ACC estimates and current sheet must both support the growth. This
requires low pressure, at most one death at that site and a peak creature
level no higher than 80% of the current level. The previous loss, waiting
period, charge budget and extra stamina requirement still apply.

If stamina is the only barrier, `dungeon-rest` records a candidate and
the estimated recovery needed. Quiet breaks can continue toward that
target. A productive break can continue past 90 seconds if the measured
gain puts the target within reach by 135 seconds. The controller rechecks
the pack, pressure, travel conditions
and other choices before committing. The preparation window expires
after 170 played seconds. A trip that uses it pays for that time in
its reported rate and uses the field earnings from before the break.
The default shortfall budget is 38% of maximum stamina up to 72 points.
Observed recovery during the character's own breaks can raise the
budget to five breaks' worth, up to 90 points. A change in stamina
can be measured even if the client never verifies the requested posture.

The character checks each live portal near the goal. `dungeon-gate` can
reveal a higher minimum than the ACC record. A refused shortcut can lead
to another eligible choice in the Hub. When ordinary Hub paths fail, the
router can consider a downward step through a matched pair of vertical
openings above a solid landing within six metres. That edge only goes
down. A portal receipt and the observed location must agree. The Hub,
an outdoor landing near the entrance and arrival inside are different
phases. A failed portal use in a flat Hub room can trigger one
`portal-reposition` toward its centre for a fresh approach. The route
must stay clear of other known gates. Only arrival in the intended
dungeon starts indoor accounting. `rooms.js` looks
for reachable unvisited rooms using door costs and the current route
exclusions. An unreachable room, an unsuccessful use or a walk alone
earns no dungeon credit. Live groups in connected rooms, including
those at the high end of a ramp, can cause a detour. If no acceptable
route remains after a second observation the character can withdraw.

The controller distinguishes an explicit portal refusal from a use with
no arrival. `dungeon-refusal` records a matching error number at the
selected gate. A quest prerequisite or a point-blank failure can prompt
one conversation with a unique nearby Warden, using both ACC placement
and live identity. `dungeon-contact` records the result. An answer allows
one new test of the gate. It never establishes admission. A matching
appraisal followed within three minutes by an explicit quest-required
receipt can also suggest asking that Warden first on a later visit.
The only shared fact is the prerequisite. Another character can still
try the gate if the conversation fails or the Warden is absent. Unsuccessful
gates have their own increasing delays. The controller can redirect
at most twice per Hub visit.

Previously failed portal steps expire between trips. Active cooldowns
still apply. After the current map loads, three failed route searches
in the same cell over at least six seconds produce `dungeon-no-path`.
Repeated path failures delay the site by 10, 20, 40 then 80 minutes.
Failure before reaching a live gate also delays other shortcuts by
6, 12 then 18 minutes, plus up to two minutes of random variation to
reduce simultaneous retries. A local walk can still be eligible.

Low reserves, sudden losses, an empty hunt or a time limit can end the
trial. The bot attempts ordinary recall and keeps sampling damage until
landing. It does not cancel an active combat lock or a pending transfer.
On a confirmed return, `recallLoss` measures the HP drop from deciding
to leave to the lowest reading during the return. If the cost was
greater than 15% of the current maximum HP, a later trip can leave
earlier at `returnFloor`. It budgets the observed loss plus 35% of
maximum HP, capped at 90%. A safer return can halve the estimate.
This history belongs to the same character and dungeon. The thresholds
are policy choices based on observed landings.
In `dungeon-result`, `indoorRate` measures indoor XP per minute inside,
`rate` includes incidental XP over the whole trip, and `comparisonRate`
uses indoor XP over the whole trip including travel and recall. Compare
the last value with `previousRate` from up to twelve prior field minutes.
A win also requires an indoor kill, positive indoor XP and a safe result.
If the character returns below 35% HP, `dungeon-recovery` separately
reports time until recovery, the next XP receipt or interruption. That
delay is excluded from the next outdoor baseline. Risk and repeated
failure defer a site, and a blocked Hub path has a shared cooldown.
An early damage warning can trigger a `controlled` return. This requires
one confirmed recall, at least 65% HP and 15% stamina throughout, at
least 70% HP on arrival, three remaining kit charges and indoor progress.
Positive credit is capped at 0.15. Such a trip cannot count as a win
and faces stricter reserve checks after a 45-minute pause. A dangerous
withdrawal, death or failed recall blocks the site for two played hours.
A bounded escape attempt in the same dungeon after failed recall is
tracked separately. It never starts a second visit.

The supervisor queries local ACC rows on level changes, deaths, trip
results and at two-minute played intervals. `readiness.js` compares the
sheet with base Endurance divided by two, rounded half up, plus trained
Health ranks. Base Stamina is Endurance plus trained Stamina ranks. A
temporary reduction in effective maximum health does not create missing
ranks. If the client reports an active Vitae multiplier and the ACC
effect, recovery and indicator claims agree, `health-review.vitae`
shows the multiplier and estimated reduced maxima. If the server also
supplies DeathLevel and VitaeCpPool, the review includes the estimated
XP to the next point and the balance to clear the entire penalty.
The estimate uses ACE's rounding for each point. Only a change to the
active enchantment establishes recovery. A shortfall alone cannot
identify the effect. While affected, the character favours easier
destinations and defers previously dangerous trips. ACC supplies the
costs and formulas. The initial training budgets
are hypotheses of 10–18% for Health and 7–14% for Stamina, applied to the
smaller of earned XP and the published level threshold when available.
The bot estimates intermediate ranks from the cost curve and uses the
client's actual next cost for every purchase. Recent injuries and large
stamina losses raise the suggested investment for up to 15 played minutes.
The estimated unaugmented carrying capacity is 150 times current Strength.
The live burden percentage governs travel and the decision to limit loot.

### What the character learns

1. `knowledge.mjs` joins the ACC release and WorldBuilder by WCID. The
   `world` command accepts an exact name, ignoring case. It separates
   catalog entries and placements, attributed claims, inferred relations
   and observations. It exposes conflicts and the source IDs of assumptions.
   On launch, it reads other local journals with matching source hashes.
   It shares coarse outdoor sightings, evidence of XP awards, verified
   exchanges, assignment cues, transfers, and shop access or stock. A blocked
   approach counts once per character and location. A later opening can
   reverse that vote. Only optional shopping trips are discounted.
   The new character starts with its own prices, eligibility, performance,
   danger memory, bandit, investment history and learned values.
2. `experiment.js` recomputes progression, survival, equipment, resources,
   mobility, exploration and stagnation from the sheet, pack, appraisals and
   played clock. It compares local opportunities, observed habitats, goals
   from the atlas and the existing planner's eligible alternatives.
   `planning.js` searches backwards from each objective through producers,
   prerequisites and consumed inputs. It dispatches one reachable step and
   replans against the next observation. `contracts.js` requires dialogue,
   a personal kill count and a separate reward receipt. Free text cannot
   authorize an item handoff. A typed lead still needs a supported action,
   a matching actor and the right inventory identity. Unbound leads stay
   queryable. The earlier explicit Academy and expedition handlers remain.
3. The existing LinUCB model learns whether XP follows a field decision
   within 30 seconds. A separate temporal-difference update learns longer
   strategy values by context. The measurement extends to the next decision
   or verified recovery. A shorter plan after a successful prerequisite can
   continue the same trial. Time walking, recovery, stalled time, consumed
   supplies, money and XP are observed separately. Opportunity XP is the
   pre-decision earning estimate times elapsed time. A gain during a trip can
   include an incidental encounter. It does not prove the target paid it.
4. First discoveries carry a diminishing bonus. A death records information
   and a cost. Repeated failures impose longer delays. A level increase,
   verified upgrade or twelve more ranks can reopen a failed strategy.
   A forced walk out of a loop has a separate strategy called `depart`.
   A successful leg needs at least 12 m of net outward movement to count
   as progress on its own. A voluntary scout can make progress by reaching
   a previously unseen tile. Both still pay travel and opportunity costs.
   A Page-Hinkley change detector discounts stale estimates after a sustained
   decline. `comparison.js` alternates the ordering of two comparably ranked
   nearby field options. The second must qualify again within 90 seconds.
   When short of space or supplies, it compares only visible hunts within
   60 m under low survival, mobility and stagnation pressure, with room
   in the pack. This leaves the normal scoring of a higher priority shop
   or handoff intact. Death, changed context, level or upgrades, drift and
   reconnects can censor a pair.
   `development.js` uses confirmed XP costs to apportion feedback across
   investments within a minute. It also searches for affordable prerequisites
   to an appraised upgrade. Mixed windows cannot isolate a single rank's effect.
5. `report` and the stopped-run `evidence` export include `research` for
   these characters. Check `plans`, `strategies`, `comparisons`,
   `investments`, censored counts and unresolved walks. The final unfinished
   walk is excluded from completed trials. Raw journals contain private
   positions and local identifiers. Share only the filtered export.

### Longer field trials

In autonomous play, `prospect.js` groups this character's confirmed
outdoor combat yields into 144 m squares. It retains up to 512 squares.
For older receipts without a position, only a living outdoor sample
within six seconds of the same encounter can supply it. A session,
teleport or death breaks the link. A quest XP receipt can affect the
previous earning rate but cannot identify a hunting ground.

After the Academy, a healthy traveller with stamina can investigate a
square 240–2,400 m away. It needs at least two kills worth 1.5 times
the recent mean. The planner discounts sparse evidence, deaths and
estimated walking time. It compares the resulting surplus over a proposed
15 minutes of hunting against travel at an assumed 7 m/s. These estimates
only choose a trial. The actual result uses played time and XP receipts.

The character chooses a new heading at each 48 m scouting step. It
penalizes turning back toward the last ten starting points, preserves
terrain checks and limits new locks to 4 m even between steps. A better
live target ahead can justify a detour of up to 24 m. On the way out,
a stocked traveller can defer a speculative shopping trip beyond 24 m
(`journey-defer-shop`). A confirmed buyer, a supplier or lack of space
can still take precedence. Directed scouting legs are excluded from the
short-term XP predictor.

`journey` records the hypothesis. Within 72 m, `journey-arrival`
releases the heading and restores ordinary acquisition. The experiment
can favor eligible live sightings for five minutes. `journey-result`
compares XP per played minute since departure with the preceding twelve
minutes. No arrival alone counts as a win. A full minute without closing
12 m, an unsafe encounter or leaving the area can end a trial early.
After four minutes on site, a departure beyond 240 m freezes site XP
and releases all steering. The full five-minute comparison still runs,
including any time and earnings outside the site. `awayMs` records the
time after departure. Earlier departures stay inconclusive.
The same area is normally unavailable for 30 minutes after a win or two
hours otherwise. Only the private journal stores the destination.

### Finding peers as the character grows

XP alone can keep an advanced character near the starting town. The
autonomous controller also asks the ACC world database for nearby
creature levels at each vital review. It keeps stronger neighbours in
the result so a mixed generator cannot appear safe through filtering.
A level comes from an unambiguous WCID. A placement cannot establish
a live target or a successful encounter.

After level 9, `encounter-review` looks at up to 16 matched outdoor
awards over twelve played minutes. Six form a sample. During a gap of
two minutes the controller can recover that sample from the last half
hour. It looks for a move if fewer than half were within 80–120% of the
current level and their mean was below 85%. A local trip can draw on
personal encounters, recent sightings and ACC clusters 90–2,400 m
away. The next step aims at the higher of 60% of the character level
and two levels above the sample mean, up to the 80% threshold.
Health, stamina, post-death penalties, supplies and nearby hazards
limit the upper end. These are policy estimates.

The journal distinguishes `matched` at the proposed difficulty from
`near` at the character's level. A level-25 character can recover
vitae from level-15 encounters without improving the second count.
No qualifying encounter in the first 90 seconds ends the probe. A
live hunt in progress or a close, observed peer combat lock at the
site can keep the observation open up to 125 seconds. A
`journey-contact` by itself earns no credit. After
three intermediate matches, a viable new peer group can end it early
for a fresh choice. The cooldown on intermediate trips leaves that
choice available. A healthy return from a site with at least two peers
can justify another look in 15 minutes. A single fatigue break on the
way to a peer group is included in the elapsed time.

An XP change with a sent NPC interaction outstanding can include a
one-off reward. The journal includes `contactXp` in total XP but
omits it from the recent baseline, the field rate used to compare
routes and the evidence for tying a return portal. This time overlap
alone does not identify a payout. In a journey result, `rate` uses
the whole increase on the sheet and `comparisonRate` excludes the
overlap. A higher wiki level can raise the risk estimate for a
dungeon but cannot put peers in an entirely lower-level world
population. Check `excluded.belowBand` in the dungeon review.

On a clear walk through outgrown terrain, `field-alert` records a
newly visible creature that prompts a fresh route comparison. An
alert alone establishes neither a successful detour nor a fight.
`chasesReleased` records the end of a draining melee chase with
another nearby threat and an active stamina warning. While recovering
from death, two minutes without XP can allow a short scan for one
familiar passive creature. The pilot still needs health, stamina,
healing charges, an unoccupied route and no suitable live peer.

An earlier personal landing near a dungeon entrance can also support
a separate outdoor trip via the Facility Hub. The planner checks the
approach to the group for hazards and verifies the actual landing again.
`field-transit-result` and the subsequent journey are separate from
entry, kills and XP inside a dungeon. The same distinction applies to
a Hub landing near an estate with a verified cellar portal.

### Combat during travel

Adaptive field play after the early exit now caps new acquisition at 5 m
in transit and 12 m while idle or near the selected quarry. It keeps tighter
VT limits, the 3.5 m indoor cap, and the existing special travel rules.
An unrelated kill ends an ordinary hunt walk. An absent nearby spawn
cannot pull the player back using only remembered coordinates. For an
ordinary remembered outdoor target, the planner now respects an empty
scan out to 54 m on a 60 m client. A live sighting still takes precedence.

The planner also checks whether the same creature keeps drawing the
player off course. Three fresh locks beyond 5 m within 12 seconds and
5 m of the starting position can reduce the next acquisition range to
5 m for this hunt. The check resets on observed damage, health progress
or a different target. Current locks and tighter limits are preserved.
The event `repeated-pull` records the response without a target identity.

In ordinary outdoor play after the Academy, a character at or below 20%
health stops starting hunts and new loot walks. Losing ten percentage
points of health in ten seconds can start withdrawal at or below 32%
when the pack has no kit or the sheet shows zero stamina. The planner favors nearby healers and
scouting legs clear of visible creatures. The acquisition cap is 4 m and
falls to zero for the first step and while making progress toward safety.
Existing locks, ongoing transactions and
the supplies loop keep their normal behavior. Ordinary planning resumes at
35% health or when the player leaves the field. The state survives a
client refresh. A manual expedition keeps its existing rules.

If the 48 m vicinity stays clear for five seconds and there is no recent
attack, the player can stop at the next clear endpoint, go to peace mode
and test 30 seconds of recovery. A lock, nearby creature, loss of health
or displacement ends the test. Two- and five-minute XP replans leave that
short test running under its own deadline. A failed mode change or no health gain
delays the next test by two played minutes. The observer reports net health
change, including any supplies used during the interval. The autonomous
model scores relief alongside time and resource costs. Withdrawal trips
are excluded from the ordinary XP model.

For an empty pack and a low encounter sample the controller can ask
whether recovering to 81% HP would enable a trip to a recently paid
outdoor supplier. It holds stamina, prices, available cash, cooldowns,
portal restrictions and hazards at the observed values. If that trip
would qualify and at least two lying trials predict recovery within
nine 30-second intervals, the pilot can stay at the same clear spot.
The deadline includes one extra interval for settling, up to five
played minutes overall. Damage, movement, a failed rest, a nearby
creature or a changed pack can end the attempt early. The forecast
does not start a trip. The planner checks again with actual vitals and
inventory. A further attempt must wait fifteen played minutes.

For an autonomous character, `posture.js` compares standing and sitting
during health breaks. The area must be clear to 60 m to start a posture
trial. It uses the web client's Sitting and Ready keys. Leaving the
progression slot or losing clearance releases its own sitting request.
Samples of the local movement state must confirm at least 25 seconds
of the posture in a 29–32 second break. Gaps above 2.5 seconds and
interrupted trials receive no credit for the missing time. This verifies
the local posture. Health changes come from the sheet and may include
other effects. The character keeps separate rates per 30 seconds. After
two samples of each it prefers sitting only for a gain over 20% above
standing and rechecks the alternative every fifth trial. Unsupported
clients keep the ordinary break.

Stamina below 20% raises resource pressure. At 5% or less the autonomous
model separates tired field decisions from routine comparisons. It can
also act at 12% or less after a loss of at least five percentage points
in 20 seconds. The character finishes its current encounter, gets four
seconds to move clear, then limits new locks to 4 m. Each 2 m of movement
on a stamina recovery walk renews the four seconds. The attempt ends
at 20% stamina, after 90 seconds or on an interruption. A timeout delays
the next attempt for a minute. A break already in progress can finish
within a hard limit of 110 seconds. A health withdrawal takes priority.

With a sustained drop across 6–20 seconds and at most 35 seconds left
at that rate, a traveller at 12–25% can start earlier and aim for 30%.
An early warning, repeated depletion or a journey interruption can
justify up to two productive stops targeting 40% at a clear location.
If the character is still exhausted and cannot move for twenty seconds
while losing health repeatedly, `field-rescue` can attempt an ordinary
recall to a known distant lifestone. Active combat, a transfer, movement
or lack of continuing damage prevents this recovery. It shares the
15-minute cooldown for ordinary field recalls.

At 60% health or higher the player can try a stamina break at a clear
endpoint. It lasts up to 20 seconds with a two-minute cooldown. The
target is 20% stamina while clearing a group or 10% for an ordinary
break. The controller scores net stamina gain separately from health,
rejects relief credit if the trial consumed supplies and counts the time
away from earning XP. It keeps walking during a forced departure.

If only stamina prevents a worthwhile trip, `dungeon-rest` can set a
higher short-term target. A positive break can continue after another
five seconds of clearance. The controller reassesses the whole choice
once rested. The target expires with the recovery attempt and another
such attempt must wait twelve played minutes. An eligible grounded
character can compare a 20-second standing break with a request to lie
down at a spot clear to 60 m. `inputMeasured` records a complete sample
of the change after the input. `verifiedMs` counts only intervals where
the local movement state matched the request. In particular, a stamina
gain with zero verified milliseconds cannot establish the actual posture.

After a death, two distinct kernel stand-downs for failure to enter
combat over at least two played minutes can request one client refresh.
The check ends on a successful stance or kill. Only the progression slot
can request it with no pending action or active lock. It shares the
15-minute cooldown used for persistent stagnation.

`roaming.js` samples the outdoor path about every five played seconds.
After at least 30 samples concentrated within 112 m of their center, two
nearby samples more than a minute old indicate a return. Even if XP keeps
arriving, a healthy character can try successive outward scouting legs
with a 4 m acquisition cap and no new corpse approaches. The attempt ends
at 144 m from the center, after 90 seconds or on an interruption. For the
next 150 seconds the planner prefers alternatives outside the old area.
It also keeps up to ten minutes of five-second outdoor samples across
successive departures. When two field trips score similarly, the planner
can prefer one that avoids going back to a route from 2.5 to 10 minutes
earlier. `avoidedPath` counts changed choices. `nearPathExits` counts
successful separations which still ended within 48 m of that older path,
out of `pathExits` with enough history. This is independent of the
five-to-ten-minute return rate measured throughout the entire walk.
Recovery, danger, active assignments, urgent trade and quest actions retain
priority. Death and teleport clear the path. The private log records
`departure`, `departure-result` and `field-lock`. Lock distances come from
the next observed snapshot and may differ from the exact acquisition range.

The [fresh-character results](autonomy-trials.json) predate the narrower
range. See the [field journal](EXPERIMENTS.md) for observations after reload.

### Measure encounter quality

Run a read-only comparison of adjacent 25-minute periods across one
or more campaigns. The report reads the existing journals and world
database once. It can run alongside active clients.

```bash
python3 rynth/cybernetic/review.py field-holt clean-adaptive fresh-depth --encounters
```

Pass `--end` and `--baseline-end` as Unix seconds to compare a later
period against a fixed earlier one. Both intervals have the same
length, exclude their start and include their end. They cannot overlap.
Use `--minutes` to change that length.

Each `combat-yield` pairs a single confirmed kill with XP and a WCID.
Count only positive levels from unambiguous ACC creature records. A
logged level that disagrees with the atlas is excluded. `near` counts
creatures at 80–120% of the player's level at the time of that receipt.
This is a working comparison band. Read it alongside `matched`, the
number of direct awards, all kills, deaths and XP per played minute.
The main rate is `60 × near / playedSec`. Pool counts and seconds before
dividing. Travel, trade, recovery and failed approaches all cost time.
A trip can earn XP even when the client cannot identify an individual
kill. Keep unmatched awards and the observed seconds at zero stamina
or over 100% burden visible when comparing policies.

### Review the route graph

[Holtburger route learning](ROUTE_GRAPH.md) describes the experiment.
Use the existing campaign journals and world database. The following
read-only command produces a self-contained report and the equivalent
JSON for six complete 25-minute windows. Set `--end` to a completed
Unix second to reproduce the same boundaries. The report needs no
model key and makes no paid requests.

```bash
node --no-warnings rynth/cybernetic/route_report.mjs \
  field-holt clean-adaptive fresh-depth ward-study \
  --windows 6 --warmup 12 --html /tmp/routes.html --json /tmp/routes.json
```

* Inspect each pilot's rate and coverage first. Select a window to
  filter its map, floors and flow of active minutes. The detailed trip,
  decision and Jev tables cover the full interval. Partial trips keep
  their time in the monitor and stay outside completed-trip averages.
  The map groups outdoor observations into 144 m squares and indoor
  observations by landblock and elevation. The flow assigns one activity
  and one eventual trip outcome to each observed segment. A planned
  recovery ends the previous local hunt. The following departure owns
  that rest even when the pilot withdraws without a fight. A trip that
  began before a restart stays partial on both sides of the break.
  Once an undeclared local hunt starts, each change of square or
  indoor floor starts a new visit. Keep visits with no kills. A kill
  can locate a crossing before the next sample. Compare these local
  visits only for ordinary scouting. A planned trip to the same square
  has its own record with the full cost of getting there.
* `route_feed.mjs` reads a fixed prefix of each compatible journal in time
  order. The warmup is in hours. Decisions use evidence available at that
  time. A later outcome can label only the chosen route. Old journals
  with missing alternatives, personal buffs or equipment evidence cannot
  reconstruct those facts. A busy journal clears the current suggestion
  and retries on the next refresh. A window containing an interruption,
  build change or restart stays out of the rollout comparison.
* The live supervisor uses twelve hours of observations. It shares
  verified, directed access and trade evidence and comparable trip
  totals. Keep each pilot's portal links, obligations and inventory
  local. A counter reopening is a separate transaction. A paid sale
  establishes a buyer, while the walk and each door side have their own
  success counts and durations. The cost per successful crossing includes
  the time spent on failed attempts. A new walk to a paid buyer uses
  the shared trial allowance at departure. After two recent personal
  failures, promoting that buyer requires a successful approach from
  the same area. Ordinary shopping and alternate entrances remain available.
* Autonomous runs default to `--routes shadow`. Use `off` to skip loading
  the graph. A bounded trial may enable **one** of `buyer`, `scout`,
  `field`, `town` or `dungeon` on one pilot. The ordinary controller still
  checks the current map, threats, inventory, prices, stamina and HP.
  A missing or stale graph leaves the ordinary choice in force.
  `route-choice` logs alternatives, estimates, disagreements and guards.
  The decision table separates missing evidence from past visits omitted
  for a different direction, level, readiness or starting area.
  Set a shared `--route-epoch` after an actual access or routing change
  to reduce the weight of earlier failures. Raw counts stay intact.
* A repeated transition requires a recent strongly connected component,
  three actual returns with similar readiness in 25 active minutes and
  no intervening progress. A poor rate can favor a safer supported
  alternative. When evidence runs out the controller may test one
  untried eligible route per window. Emergency exits remain available.
* A dry field needs at least eight active minutes and eight matched
  fights, at most one third near level and fewer than 0.24 near-level
  fights per minute. When the controller is already leaving for an
  untested field, `shorter-trial` can compare another untested site.
  Require a walk at least 15% shorter, two or more observations and a
  near-level target no higher than the pilot. Keep every usual check
  for hazards, passable terrain and reserves.
* For rollout, collect at least three comparable windows on the same
  pilot, build and epoch in each mode, with at least 20 active minutes
  and 80% observation coverage for both stamina and burden. A trial needs
  a real changed choice. Inspect the rate, deaths per minute, exhaustion
  and overload before extending its scope. The report never switches
  a pilot's mode. Treat short observational comparisons as provisional.

### Replay journeys and scouting decisions

Run the [offline field review](field_review.py) from the web app with
`DERETH_HOME` pointing to the atlas. Pass `--end` with a Unix second to
reproduce an earlier cutoff. The review reads one pilot, uses the existing
observer ledger when available and makes no requests or gameplay changes.

```sh
python3 -B rynth/cybernetic/field_review.py learner-one --minutes 50
```

* **Journeys.** Count a trip at its result. The review warms up on 50
  minutes of earlier observations and freezes a directed graph at departure.
  It groups outdoor samples into 12 m squares and 4 m elevation bands.
  Only continuous walks connect them. Reverse shortest paths estimate travel
  to previously observed positions inside the 72 m arrival radius. Sampling
  and grouping make this approximate. Gaps in the map yield unknown costs.
* **Warnings.** After 30 seconds without a 12 m improvement in either
  distance, flag two repeated directed turns or a 36 m setback. Count the
  time to the actual stall or arrival. Compare warned arrivals and genuine
  stalls before considering a steering change. The 60-second live rule
  remains in force. A protected activity resets the warning clock.
* **Scouting.** On a witnessed return at the same level with reserves,
  compare still-untried safe exits offered on an earlier visit. A poor
  route or an empty loop can prompt one hypothetical trial per 25 played
  minutes. The proposal identifies the zero-based option in the historical
  choice. The controller retains its own selection. Unchosen yield is unknown.
* **Forecasts.** Link live Jev route reviews by pilot and the signature of
  the original event sequence. Compare the 180-second peer, risk and
  progress forecasts with the saved local baseline on disjoint outcomes
  within this report. Use a single report for pooled comparisons.
  `liveUsd` includes only the listed live study receipts. It excludes
  checkpoints, reservations and other services. Correct forecasts alone
  cannot establish that an intervention would have helped.

The [synthetic regression cases](../../tests/test_rynth_field_review.py)
exercise safe detours, interruptions, exploratory returns and exact receipt
matching without a browser or a campaign.

### Dungeon trophies

An autonomous campaign can pursue a pincer or tusk when the ACC guide,
placed source, dungeon entrance, collector and town route agree. For
example, only three of the 17 Olthoi Gardeners in the Dark Lair match
the Gardener Pincer source. Room planning uses the live creature type,
door state, connected floors, crowd and withdrawal checks. A distant
placement is a lead until the pilot sees the creature.

The optional loot filter checks personal rights and accepts only the
specific trophy. A pickup records the inventory item for that character.
The Town Network and a verified local walk lead to the collector. A give
requires the exact live NPC in the same cell, the same item, and room
for the rewards. An uncertain submission stays blocked after a relog.
The 20-hour delay uses played time, so a long pause can defer a repeat
beyond the server timer.

Read `trophyPlans`, `trophyPickups`, `trophyTransfers`, `trophyTurnIns`
and `trophyUnconfirmed` separately. `trophyXp` requires the item to leave
inventory, a server XP award message and a matching increase on the
character sheet. It is already part of total XP. It never improves
the combat encounter distribution. An uncollected pincer is worth
zero measured XP.

On withdrawal the pilot can take a visible surface portal. It checks
the local destination against the ACC entrance, confirms the live
portal's cell and restrictions and checks every segment for other
portals, nearby creatures and changes of floor. The walk is limited
to 18 m, or 45 m after a pickup with health and stamina in reserve and
no attack. A blocked approach returns to recall. Read `surfaceAttempts`
and `surfaceArrivals` separately. Only an arrival signal and the
expected outdoor position confirm the latter.

For the Royal Guard in the Small Fledgling Mukkir task, an offer,
a personal kill counter, a payout and a cooldown are distinct. The
guard can pay an existing counter on the first visit. Confirmation
requires the guard's payment reply, the server's award and the
matching change on the character sheet. The report shows
`contractsAccepted`, `contractWaits`, `contractsCompleted` and
`contractGain`. Like trophy XP, this gain is already in total XP.

The four starter taverns share one personal broker counter. The guide
checks 41 jobs against ACC and both published reward tables against the
shard's assistant awards. At a nearby broker, a supplied pilot can buy
one Contract for Broker Contracts for 150 pyreals and use it. The client
reads contract 61 from the journal. A kill, a purchase, an ordinary task
or a repeated job cannot advance the observed count on its own.

| Distinct completions | XP at this step |
|---:|---:|
| 5 | 7,500,000 |
| 10 | 11,000,000 |
| 15 | 15,000,000 |
| 20 | 20,000,000 |
| 25 | 25,000,000 |
| 30 | 32,000,000 |
| 35 | 40,000,000 |

The pilot walks to a nearby assistant or compares the reachable Town
Network approaches. Shoushi's assistant is Ohayashi Hiroshi. Three
assistants say 25 for the last tier, so confirmation also requires the
expected 40 million award and matching sheet gain. Each 25-minute report
keeps the personal counter separate from `brokerTiersPaid`. The reported
`brokerXp` is already included in total XP. An absent tracker means the
total is unknown.

### Item Enchantment and repeat travel

The sheet, ACC, the Rynth skill ladder and the spell catalog must agree.
Look for `item-magic`, `issue` and `confirmed`. The skill credit balance,
training state, rank, known spellbook and active aura are separate receipts.
A wand alone cannot cast a spell. The shopping policy checks actual vendor
stock and prices, pack slots, mana, Foci of Artifice, Prismatic Tapers
and the scarab for each tier. A scroll counts only after its spell appears
in the book. Emergency health and stamina spending retain priority.

After a verified cast, a healthy, supplied pilot with Mana Conversion
can raise maximum mana toward the cost of the known weapon spells.
Four tier I auras require a budget of 40 mana before conversion. The
extra allowance stops at 50. A known recall retains its own reserve.

Rynth chooses the highest usable known tier of Blood Drinker, Heart Seeker,
Defender and Swift Killer. A quiet casting window allows a short switch
to a caster, a verified aura, then a return to the melee setup. Inspect
`aura-result` for the server effect and its remaining time. A `retained`
result means RynthSuite kept an existing enchantment and the pilot can
restore the weapon. Only a new verified effect earns a cast receipt.
The web host and buff loop share the first observation time for each
spell and layer until the session changes.

RynthSuite defaults to tiers III and IV at Item skill 135 and 185. With
Mana Conversion at 50 or above, a supplied caster who has already confirmed
an aura can try a quiet preparation at 120 or 170. ACE gives a spell at
Power + 20 about an 80% chance. The stream shows each family's highest
observed effect in Blood Drinker, Defender, Heart Seeker and Swift Killer
order. A lower enchantment can coexist while the stronger one is active.

Lifestone Tie, Lifestone Recall and all three portal recalls have Power 100.
Primary and secondary portal ties have Power 150. All seven travel spells
require 50 available mana, a Copper Scarab and three Prismatic Tapers with
the focus. Mana Conversion can reduce the actual debit. A sheltered first
life stone test can start at 115 with enough components for three casts
and an ordinary return available. Emergency and dungeon escapes keep the
default threshold. Check the book, live spell record, mana and component
reserve before considering any of them.

Portal Recall (2645) uses the last verified recallable portal without a
tie. A NoRecall crossing preserves that destination. Using another portal
with unknown eligibility clears the prediction until a new landing has
been verified. Primary and secondary ties belong to the character and
survive those crossings. Repeating a destination requires an eligible
assessed gate, a confirmed landing and a productive, safe personal hunt.
NoTie, level restrictions, uncertain destinations and failed returns can
disqualify a candidate. Inspect `magic-link`, `magic-recall` and
`magic-fallback`. A rejected spell can fall back to ordinary lifestone
recall after control returns. Compare the first recorded mana drop with
the pre-cast value. Regeneration between samples can reduce this delta.

### Trade notes and death protection

Above level 5, ACE drops half of carried loose pyreals on death; trade
notes are bonded and are excluded from death item loss. Vendors sell every
promissory note for 1.15x face and pay 1.0x face, so a round trip loses 15%
of face (13.04% of cash spent). The rates are fixed by item type across
vendors, so there is no vendor arbitrage. Relative to a 50% cash loss,
note protection breaks even at a 26.1% unrecovered-death risk.

`trade_notes.js` protects excess above a 10,000-pyreal working reserve
(35,000 while a Foci is still needed), keeps at least one small note
(<= 5,000) when protecting more than 20,000, and otherwise requires a bulk
face of at least min(50,000, max(1,000, excess/10)) so small-only vendors
are skipped while cash is large. Each purchase quotes one note and
checks the total number of units held across stacks against the cash debit.
Below 2,000 pyreals the pilot compares the smallest sufficient stack with
combinations of up to six smaller stacks. ACE redeems the whole selected
stack. The pilot checks room for the proceeds, verifies removal and exact
payment, then reassesses the remaining shortfall. A confirmed sale
suppresses new note purchases for 30 minutes of play. The pilot records
live vendor stock and buyer profiles in
`noteMarkets`; `note-quote`, `note-policy` and `note-trade` events record
denominations, fees and ledger totals.

Targeted check: `node --test tests/rynth_trade_notes.test.mjs` plus the
autonomy, cybernetic and dungeon suites = 537 pass in the local checkout.

### Optional Jev monitor

For the laptop setup see the [local runbook and opt-in guide](../../../../../../docs/rynth-vast/README.md).
From the web app directory, preview the inputs and check existing
coverage for free. Substitute your campaign ID for `learner-one`.

```bash
python3 rynth/cybernetic/jev_field.py --active
python3 rynth/cybernetic/review.py learner-one --encounters --jev-status
```

The following separate command opts into a **paid** foreground study.
Use campaign IDs in place of `--active` to restrict the study.

```bash
python3 rynth/cybernetic/jev_field.py --active --live --minutes 25
```

Both `--live` on the study command and `--jev` on the review command can
incur charges. Enter the key at the hidden terminal prompt. The foreground
monitor stops on Ctrl+C, at the end of the requested session, on loss of
the required rate or when all pilots leave for five minutes. It never saves
the key or starts another process. The gameplay controller continues
without an Internet connection or a model. The default study is 25
minutes. Pass `--origin SEC` to align the 25-minute checks with a past
Unix second or `--until SEC` to stop at an absolute time within 24 hours.

All pilots under one `DERETH_HOME` share a private `jev-usage.sqlite`.
Keep the ledger intact across restarts. Field reviews target $0.18 per
day ($0.0075 per hour) across all pilots. The required rate is $0.021
per million input tokens, with free output and at least a 50% discount.
At that rate a 10,000-token decision costs $0.00021. The shared wait is
the verified cost multiplied by 86,400 and divided by 0.18. That gives
100.8 seconds between reviews at this size, or about 403 seconds per
pilot for four equally active pilots. The monitor includes evidence
preparation and provider time in the interval. No unused allowance
accumulates during idle periods. Review size, activity and service
latency affect actual spend. The target leaves room for the shorter
25-minute checks.

Short checks, field reviews and replays share hard local caps of $0.20
over a rolling 24 hours and $11.30 total. The monitor checks the key's
reported spend and available credit too. It does not change provider
settings. Use one study directory per budget. External clients and
separate directories do not share the local rolling ledger.
Each request reserves $0.006 before transmission. Only a verified
provider, model, receipt, label set, token count and cost replace that
reservation with a charge. An unresolved reservation remains counted.
Never resubmit an unknown request or discard the ledger to clear it.

The monitor sends numeric projections and limited event categories to
the TypeSafe zero-retention endpoint. It excludes account details,
campaign names, coordinates, chat and raw identifiers. Uncertain route
comparisons get priority for 15 seconds, once per decision. Other slots
go first to pilots that have waited longest for a fresh review. Changes
to the clock alone do not qualify. Unused capacity can test older
decisions with future events hidden. `--no-replay` disables this.

The model supplies fixed choices and three forecasts. The next three
minutes test for a near-level win, death or HP below 35%, and progress
through direct combat XP or a confirmed dungeon arrival.
The model sees overlapping 20- and 60-second summaries of observed
HP falls and gains, stamina changes, kit use decreases and combat lock
occupancy. Consecutive samples can hide hits and heals between them.
The summaries stop at a gap over ten seconds, a clock reset, death,
session change, disconnection or arrival. A historical review always
ends at its original journal sequence, even for simultaneous events.

Field reviews 5 and 6 (ordinary and route) retain the highest reported
creature level above 120% of the pilot's level in the last 180 seconds.
`fieldThreat` contains only the event type, level and age. A diversion
or withdrawal is evidence of recent danger. It cannot establish ongoing
pursuit, earn a win or trigger a review by itself. Compact field reports
show observed losses, misses and false alarms for Jev and the local rule
on the same disjoint forecast windows.

Field review version 2 keeps the 25-minute totals and sends a shorter
history of recent decisions, fights and trips. The evidence is capped
at 20,000 bytes before adding the version, reference counts and questions.
`approach` gives the metres remaining on an open field journey and
net distance closed over up to one minute of continuous samples. Negative
progress means the pilot moved farther away. `seenWithin48m` counts
nearby creatures in the last outdoor scan and separates known stronger
contacts from unknown levels. The controller still owns every action.

Live reviews can include `past180s` from the participating pilots' settled
live observations over the preceding day. The monitor selects disjoint
intervals per pilot before matching the initial kit state (empty or
charged) and HP band (below 75% or at least 75%). Each forecast needs
12 known outcomes to show a reference count. The cache lasts up to
three minutes. Replays never receive these counts.

The scorecard compares forecasts to a local rule based on recent results and HP.
It separates live, delayed and historical decisions, removes overlapping
horizons and leaves interrupted windows unscored. A forecast cannot
establish that following a recommendation would have improved play.
Check `jev.study` for the counts and outcomes. Re-run a dated report
after three minutes of additional observations for mature scores.

Use the read-only diagnostic report to compare missed wins and missed
losses, including when one class dominates overall accuracy.

```bash
python3 rynth/cybernetic/jev_diagnostics.py learner-one learner-two --minutes 1440
```

The report groups repeated recommendations from weak encounter mixes
and counts observed outcomes. `byReview` separates the original and
version 2 forecasts after excluding overlaps. Compare missed losses,
false alarms and balanced accuracy alongside the empty-kit advice.
Changes to the controller, pilot mix or level can also affect these
figures. Adjacent windows can still be correlated.

For an exact-window check, run `review.py` with `--encounters --jev`
and the desired `--end SEC`. `--jev-status` only reads the ledger.
`--jev-also ID` reviews an extra pilot separately from the original
encounter cohort. Compare `onTimeReceipts` and `onTimeUsd` to the
expected coverage. Cached prior matches, backfills, unresolved requests
and missing samples have distinct statuses.

### Inspect a running pair

Run a single read-only check over the most recent half hour from the app root.

```bash
python3 rynth/cybernetic/review.py field-holt clean-adaptive --minutes 30
```

Use `--end` with Unix seconds to reproduce a window or compare adjacent
ones. The interval counts receipts after the start through the end, in UTC.
Played time uses the two journal sample boundaries. Rate calculations
exclude login, pauses and portal holds. A missing sample yields a null
rate. Check sample age, played seconds and the list of installed builds
before comparing runs. `lastRun` describes the last invocation in the window.
A reload can mix multiple policies and shorten exposure.

Add `--by-run` to compare launches that began during the interval.
Each launch ends at its own closing receipt, the next launch or the
specified time limit. The report sets `finished` only for a closing
receipt. A session that started before the window is omitted in this
view. Choose a window long enough to include the first launch you want
to compare. Login delays within a run do not add to played time.

The report counts new XP, confirmed raises and transactions, kills,
deaths, supplies used and pickups. Quiet time starts after 120 played
seconds without XP. Walking and action times are sample estimates and
can overlap. Outdoor motion is straight-line distance between adjacent
samples with long gaps, teleports and implausible jumps excluded.
`zones48m` counts distinct 48 m squares. A departure is counted as
separated only after reaching the distance threshold.

`returnPercent` measures how often a five-second outdoor position came
within 48 m of the path from five to ten played minutes earlier in the same
window. Only samples with enough history count. Sessions, transitions,
indoor samples and deaths reset this history. A return can be useful,
especially for shops and quests. `shortMemoryWalks` counts hunts begun
from remembered outdoor coordinates between 28 m and 54 m (exclusive of
54 m). `seconds.shortMemory` totals those completed in the same window.

For four played minutes after a successful or empty hunt, the same old
sighting at that tile no longer suggests another walk. A new observation,
including a live target, remains eligible under the usual checks. The
character can still choose a productive area based on its history.
`memoryHunts` counts decisions using a remembered sighting. The report
tracks completed walks within the window in `memoryFinished`, matched
targets in `memoryMatched` and empty arrivals in `memoryDry`.

A speculative hunt beyond 192 m can outlast the 30 s leg budget. When a
local scouting direction is available, set aside these distant estimates.
For five minutes after clearing a loop, also test whether a direct route
to a field destination cuts back through its inner 96 m. Keep live targets,
quest steps and supplies eligible. `avoidedLongHunt` and `avoidedLoop`
count replacement choices. `longHunts` counts hunt decisions beyond 192 m.

`longestLockRun` counts successive observed locks beyond 5 m on one hunt,
with at most 12 seconds between them. Activity, XP or a new goal ends
the run. The metric can include different creatures. The live controller
requires the same creature before shortening its acquisition range.

A scout that fails after a detour leaves a temporary record of the blocked
heading. Within 14 m of the obstruction for the next 75 played seconds,
the next scout prefers a direction at least 75 degrees away. A stall
on a cell boundary also discounts attempts to cross the same edge
within 36 m along it. Withdrawal checks this only among routes of
similar clearance. Interactions and named objectives keep priority.
`scoutTurns` counts changed decisions. `turnsSucceeded` and
`turnsFinished` count the corresponding outcomes, which can arrive in
a later window.

On a resident outdoor height map the planner samples floor normals in
each triangle crossed by the first 120 m of ordinary field walks. It uses
the same walkable slope threshold as the indoor router. If a clear scout
is available it sets aside candidates that cross steep ground. Close
contacts, quest steps, unknown terrain and an otherwise empty set retain
their fallbacks. The street search can detour around the same steep cells.
Autonomous scouts check each straight walk against loaded building walls.
If at most three headings remain and at least four failed, the planner
also tries distinct 24 m destinations on the rejected headings. Each
shorter walk has its own visit history and cooldown. `wallsSkipped` and
`shortStep` distinguish these decisions from rejected slopes.
After two minutes without progress near a vendor, ordinary hunting and
scouting also use the street search to leave town. `slopeDecisions` records
decisions with at least one candidate set aside.

`seconds.modeBlocked` estimates time in the kernel's failed mode
stand-down. `seconds.critical` measures time at or below 20% health on
clients that report maximum health. `retreatDecisions` counts replans
during withdrawal. `retreatHunts` should remain absent.

The usual withdrawal threshold is 20% health. Without a kit, losing at
least 10% of maximum health in ten seconds can start withdrawal at up to
32%. At 35% health normal planning resumes. The first unlocked step has
three seconds to start moving before the 4 m close defense limit applies.
Each 2 m of observed movement on a withdrawal walk renews the three
seconds. `retreat-stall` counts interruptions of a breadcrumb retreat
after damage and at least six seconds without 1.5 m of displacement.
On a hunt detour, three visible enemies at least 50% above the pilot
within 48 m can trigger `preContact` withdrawal if the walk gets closer.
A single caster can warrant releasing a melee lock after repeated damage
and at least three spent kit charges over ten seconds. The current scan,
active target and combat loop must still agree. A pending kill, heal,
recall or transaction retains control.

After a confirmed shop opening, `shop-quote` records observable terms,
eligible spares, how many pass the price and category checks, and the
cheapest quoted healing kit. `noBuyer` counts quotes for which the current
spares all fail those checks. A missing buyer profile is inconclusive.
Only a later inventory and currency change confirms a trade.

When the pack holds duplicates that ordinary shops refuse, the planner
can test a specialist whose title fits the category, such as a jeweler
for jewelry. A recent quote can also identify a buyer regardless of
title. The indoor approach limit for matching leads is 240 m.
`buyerTitle` and `buyerQuote` count trips, not sales. Every transaction
still checks the current vendor profile, the actual spare and a positive
credit. With two total slots left the controller may move an ordinary
item into the final empty side slot to put space for the first kit or
sale proceeds in the main pack. Repacking preserves total free space.

Each character remembers shop terms and successful transactions by
vendor type **and placement**. A recent quote can cancel a trip if none
of the current spares qualify and there is no affordable kit to buy.
It expires in one played hour. Three consecutive travel failures delay a
new approach from over 60 m away for 15 minutes. Further failures double
the wait up to one hour at an unproven location. A previous trade caps
the wait at 15 minutes. A confirmed opening clears the streak. Nearby
and live observations remain subject to the ordinary action cooldowns.
Injured characters retain the 300 m limit on speculative shopping even
while field learning is suspended.

Long outdoor approaches to merchants and previously productive areas
can exceed the router's 30-second limit for a single leg. Beyond 96 m,
the adaptive planner now tries a 72 m intermediate point, then checks the
real destination again with the newly loaded terrain. The intermediate
arrival does not count as a successful visit. Original per-leg deadlines,
the 120-second goal limit, portal and indoor rules still apply.

`dryThenSameType` flags a dry hunt followed within 1.2 played seconds by
a same-type XP and kill observation without an intervening decision or
transition. This is a timing diagnostic. It cannot establish the exact
spawn that paid out. The controller now waits for the next observed sheet
when the kernel's session kill count is ahead of the observer's counter.

## Watch gameplay

For the isolated laptop world, `--wire` selects one headless camera and
the four-panel dashboard. It requires the private client on loopback port
18765 and uses the local bridge and game ports 18080 and 19000. It renders
736 × 414 with solid wireframe fills, low detail, one neighbouring ring
and a 12 fps limit. The watch socket carries the dashboard as 960 × 540
VP8. Publishing and the optional decision panels run in the separate
local sender. The browser receives no streaming credentials. The laptop
supervisor selects this mode on resume when its wire flag is present.

Use `--watch` at launch or resume. It enables the 3D renderer and starts a
read-only viewer at `http://127.0.0.1:8770/`. The default experiment disables
rendering. Changing modes takes a new session. Use a full Chromium executable
with WebGL2, WebCodecs and canvas capture. On a Linux GPU server the runner
uses headless EGL. On a workstation with a desktop, `--headed` opens the
game window. Use both flags for a visible game and a separate viewer.

```bash
npm run campaign -- resume field-one --watch --minutes 120
```

For a remote host, forward the viewer through SSH from the viewing machine.
Substitute the same SSH destination and connection options you normally
use for the host. Choose `--watch-port` to change the port on both sides.

```bash
ssh -N -L 127.0.0.1:8770:127.0.0.1:8770 your-ssh-host
```

Open `http://127.0.0.1:8770/` in Chromium or add it as an OBS Browser
Source at 1280 × 720. Use `/?hud=0` for clean gameplay. If the OBS browser
lacks WebCodecs, capture a Chromium window displaying **only the viewer**.
The feed uses VP8 at up to 30 frames per second and targets 4 Mbit/s.
Watch mode caps the game renderer at 30 fps, uses high quality at 720p
and pins the client sky to 10 AM. Server time is unaffected.
It sends the game's WebGL canvas and selected counters. The optional bar
shows played time, level, current health, XP excluding the Academy exit,
kills, deaths and activity. It omits login UI, desktop, chat panels and audio.
The game world can still display names and effects. Review a preview first.
Encoding starts when a viewer connects. The feed closes with the campaign.

For one focused game at native 1920 × 1080, add `--focus` to both
`campaign.mjs resume field-one --watch` and the `broadcast.py` command.
The game window comes to the front in its browser context. This mode
uses the medium graphics preset and captures up to 60 frames per second.
Actual frame rate depends on rendering and CPU availability. The focused
viewer requires Chromium with H.264 WebCodecs support. The direct encoder
forwards its video with silent stereo audio, with no inset or stats bar.
Use the same local preview step before passing `--youtube`. Stop and
restart this sender if the focused camera closes.

For four live panels around one game, add `--dashboard` to the campaign
command alongside `--watch --focus`. Keep `--focus` on the sender. The
game renders at 1472 × 828 in the centre of the 1920 × 1080 video. Chromium
draws the panels before encoding, so they appear in both the local preview
and the broadcast. Omit `--dashboard` for full-frame gameplay.

The counters use the last 25 minutes of this character's played time.
Fights count combat XP awards. The near-level percentage uses only awards
with a verified creature level, between 80% and 120% of the player's
level at the time. The panel also shows the count and XP of kills above
120% of player level. Unmatched awards appear separately. Hourly pace
projects total XP over the displayed active interval, including rewards.
Verified kill XP and contract payments stay separate in the journal.
If a corpse replaces a target before its zero-health reading arrives,
a single private kill message can corroborate a fresh close-range lock
when the full name, landblock and independently known XP amount agree.
The controller discards the message at the next sheet sample.
Vital traces and the travel trail span three minutes. The trail resets
on transfers. The
panels show in-game coordinates and pack counts. They exclude chat,
account information, other pilots and operator settings.

The viewer is available to processes on the host. Keep it on loopback.
For YouTube, follow [YouTube's encoder guide](https://support.google.com/youtube/answer/2907883?hl=en).
Keep the stream key in OBS when using OBS. The campaign and its viewer
never receive a YouTube key or publish a stream.

### Optional direct encoder on a Linux host

`broadcast.py` runs in a second terminal on the rendering host. It reads
the same local video and stats as the browser viewer. Install Python 3.12,
DejaVu fonts and the following Python packages in a separate environment.
Check a local preview before broadcasting.

```bash
python3 -m venv "$HOME/.local/share/dereth/encoder"
source "$HOME/.local/share/dereth/encoder/bin/activate"
python3 -m pip install 'av==19.1.0' 'websocket-client==1.9.2' Pillow
python3 rynth/cybernetic/broadcast.py --preview "$HOME/dereth-preview.mp4" --seconds 15
```

**The next command can go live immediately.** Check the event, title,
visibility and auto-start setting in YouTube Studio first. The encoder
prompts for the key without echo. For unattended launches, `--key-file`
accepts a private owner-only file outside the checkout. Never pass a key
as an argument. [Reset an exposed key in Live Control Room](https://support.google.com/youtube/answer/9854503?hl=en).

```bash
python3 rynth/cybernetic/broadcast.py --youtube --seconds 3600
```

The encoder uses RTMPS, H.264 at 720p30 with a target of 8 Mbit/s, a
two-second keyframe interval, a separate stats overlay and silent stereo
AAC. Allow about 3.6 GB of outgoing data per hour. It does not manage
channel metadata, visibility or the broadcast lifecycle. Check Live Control
Room for preview, Go Live and End Stream. Ctrl+C in the encoder terminal
stops sending video without stopping the player. After a live output
error the encoder can retry after 3, 6 and 9 seconds. A minute of steady
output resets this allowance. Retries keep the original stop time.
A timed YouTube run can reconnect to the same camera if the viewer socket
closes. When the feed is missing the encoder displays a waiting screen and
stops after 90 seconds without frames. Use `--port` to select the local
viewer and `--title` for a short public label. A preview defaults to 15
seconds. Without a duration, a single camera stops on disconnect.
An optional `--inset-port` adds a second viewer. Only that mode can
promote another camera when the primary goes offline.

## Compare policies

```bash
npm run campaign -- series round-one --seed 1 --academy train --minutes 10
npm run campaign -- compare round-one-baseline round-one-explore round-one-atlas round-one-adaptive
npm run campaign -- report round-one-adaptive
npm run --silent campaign -- evidence round-one-baseline round-one-explore round-one-atlas round-one-adaptive > round-one.json
```

`report` breaks the session into ten-minute windows of played time, including
quiet windows. XP includes the exit grant in the window where it occurred.
`lootMs` estimates time in the loot loop from adjacent action samples.
`evidence` exports a [compact journal](trials.json) for stopped campaigns.
The export omits character names, positions, credentials and raw messages.
It keeps all short timelines. With more than 60 milestones it retains
level changes, the first and last XP gain and the first gain after each
respawn, along with arrivals, deaths, respawns, stall stages, supply
observations and confirmed exchanges.
In `afterDeaths`, use `nextXpMs - deathMs` to measure time to productive
play. A null `nextXpMs` means the bot has yet to earn XP after respawning
or died again first. A delayed reward while dead still counts as earned XP.
If a new login intervened, `resumedMs` records the first such session.
Check the journal for the reason before counting an autonomous recovery.
When a campaign spans several launches with recorded policies, `stops`
lists cumulative counters at each clean shutdown and the digest at launch.
Check `installs` for controller changes during the run before attributing
differences between stops to one policy. A resumed character retains its
level, inventory, location and history.

A series runs one fresh character per policy sequentially. Each gets the
same budget of **played time**. Seed rotates the order and determines scout
headings. The server, spawn times, latency and appearance generation remain
uncontrolled. Pause the active ID to stop the series. Repeating the same
command resumes its unfinished trials. The runner waits 360 seconds between
new characters because the local ACE build retains inactive landblocks for
five minutes. This reduces carryover without proving the world is reset.
For a separately managed fresh world per trial use `--one --settle-seconds 0`
and repeat the series command after each reset. The campaign process never
restarts a server. Use distinct prefixes for new seeds,
changed policies or world resets. A single ID cannot be claimed twice.

| Variant | Information and control |
| --- | --- |
| E0 `baseline` | Rynth and VTank with model control off. Observation only from this module. |
| E1 `explore` | Adds starter equipment, advancement, visible targets, quest predicates, frontier search and recovery. |
| E2 `atlas` | Adds ACC placements, claims and WCID facts enriched by WorldBuilder. |
| E3 `adaptive` | Also uses recent sightings and measured travel cost, reward, failures and risk. |

For matched ablations select the same explicit Academy mode. A series with
`auto` also tests the exit claim in E2 and E3. Compare several seeds. Report
time to first XP, post-exit XP per hour, longest gap, stalled share, confirmed
purchases and rewards, deaths, subsequent recovery and interventions.
Check the journal for interrupted runs or policy changes before pooling.
Use 10–30 minute diagnostics to select a change, then two hours without an
intervention, then an overnight run (`--minutes 480`) and another town.
Do not treat an extrapolated rate from the first few minutes as steady state.

## Test online learning on an adaptive character

```bash
npm run --silent campaign -- evaluate field-one
npm run --silent campaign -- evaluate field-one --through 3600
npm run campaign -- resume field-one --minutes 40 --learning switchback
```

The default is `--learning off`. The option is per launch and requires
the adaptive controller. `shadow` records predictions without changing
choices. `active` also applies them during eligible outdoor travel after
the Academy. `switchback` alternates three-minute blocks of shadow and
active in AB, BA pairs. A block boundary does not interrupt an ongoing
trip. Reconnecting within a launch preserves its schedule. A later
`resume` starts a new schedule. The four-policy `series` keeps learning off.

* An observation begins when a character selects a field goal. The five
  possible sources are visible creatures, remembered sightings, atlas
  placements, scouting and returns to hunting grounds. Credit the first
  XP increase after the decision, within 30 played seconds while the
  goal is still open. A goal ending without this evidence scores zero,
  including a death. A session change or arrival discards an unresolved
  observation. The XP may be incidental. Target confirmation remains
  separate.
* `learning.js` fits a separate regularized linear predictor for each
  source. The inputs are a constant, distance under 24 m, distance scaled
  to 120 m and time since XP scaled to two minutes. Scaled values saturate
  at one. LinUCB adds uncertainty to the mean for action selection. The
  adjustment is limited to ±12 planner points. A Page-Hinkley detector
  discounts older evidence for one source if it persistently overpredicts.
  The five small matrices live in the checkpoint. On login the runner
  reconstructs them from the character's private event journal so later
  launches include play with learning off. It never trains on other
  characters or on hypothetical outcomes.
* Active mode limits speculative shopping trips to 300 m and gives
  field work priority after a minute without XP. If a
  live target within 72 m or a productive return is eligible it can defer
  a longer shopping trip. A return that has moved 12 m and lasted under
  a minute can cross the two-minute replan threshold. Stuck detection
  remains enabled. The policy does not rerank travel below 40% health,
  at or above 185% burden, indoors or during forced exploration.
* `evaluate` replays the logged actions in order. `--through` limits the
  evaluation to that many played seconds. The Brier score is mean squared
  error on a zero-or-one outcome. Lower is better. It compares a running
  average, an average per source, a tabular one-step Q update and the
  contextual predictor. Every prediction precedes its own update. This
  measures predictive accuracy on selected actions. A separate live
  comparison is needed to establish whether choosing differently helps.
* For switchbacks the untruncated report includes XP, kills, deaths,
  trades, decisions, changes in first choice and time more than a minute
  past the last XP gain (`xpDryMs`) per block. The ordinary stagnation
  counter uses two minutes and also credits milestones. Compare complete
  adjacent pairs. Check for carryover from earlier trips, gear, spawn
  cycles and level changes before drawing conclusions.

## How decisions work

* `controller.js` samples the web host every half second. `drive.js` registers
  a progression slot and an advancement slot. Both yield to pending actions
  and urgent needs. During a fight the advancement slot can borrow a tick
  without releasing the combat lock. A short loot
  window and a change of priority once the required item is held prevent a
  busy spawn from permanently preempting a turn-in. Outdoors, 45 seconds
  spent looting without a pickup pauses new searches for 45 seconds.
  The current transaction can finish. On teleport arrival a campaign
  drops an old corpse approach or open retry. A pickup awaiting confirmation
  keeps its claim. During a recall it defers new targets and corpses.
  The controller cancels
  only its own router walk. Operator hold remains authoritative.
* `planner.js` scores candidates using distance, need, known difficulty,
  behavior and, for E3, measured outcomes. The indoor router searches the
  client's EnvCell graph. To approach a shop, look for a floor-level door
  or a merchant standing directly behind an open counter. Stop outside a
  counter. An ordinary use requires a matching live merchant within reach.
  A recessed counter can use a closer waypoint on the pavement, at least
  0.4 m outside the sill. The approach lines up with the center of the
  opening from 4.5 m away. The normal 2.7 m use range still applies.
  A solid door with collision geometry needs close contact (within
  0.45 m of the origin) or a measured stall within 1.65 m. The bot stops,
  waits at least 750 ms and rechecks the same door and route before use.
  Outdoor recovery uses the Live API's local sphere sweeps, with a bounded
  search around multiple corners for shop visits. A clear preview still
  requires observed displacement. In E3, `streets.js` also looks for paths
  through town gates on trips to a merchant and on return trips to hunting
  grounds from within 96 metres of an observed vendor. It samples placed building
  triangles at torso height and looks for a clear route across a four-metre
  grid in at most four blocks. A route through a gate can start by walking
  away from the destination. The controller waits at most ten played
  seconds for these meshes, then falls back to the local preview. The
  controller checks for newly loaded meshes again on a measured stall.
  A* on this grid uses terrain slopes where available and charges for
  crossing a registered closed door. The last few metres through narrow
  openings use the EnvCell portal polygons. A synthetic 72 m shopping
  waypoint inside a wall can move up to 24 m to a reachable street.
  After a measured stall beside a live statue matching an ACC placement,
  `fixture-detour` can try a short arc around it. It uses the actual
  stopping distance to estimate clearance, checks the arc against
  terrain and walls and keeps the entrance and threshold legs.
  The real destination and trip limit stay fixed. The planner reuses
  the streamed terrain codes to avoid crossing a block with all 81
  vertices classified as water in the default client. Partly wet shore
  blocks, unknown terrain and low elevation alone do not establish a wall.
* `doors.js` joins a live ACE door to a floor-level portal or to the
  placed building's exact model, origin and part index. A single GfxObj
  may represent a whole shop. Only a separate part that fits inside the
  door area can leave the wall grid. Locked leaves stay solid. A closed
  usable leaf adds 12 m of equivalent travel cost plus 8 m per recent
  failed attempt. Indoor A* ranks distinct openings even when they share
  a neighbour. These costs are initial estimates.
  The controller checks the walk ahead in world coordinates. An entity
  physics sweep can corroborate the live door, but a contact alone has
  no GUID. After stopping, the controller checks the live state again
  before issuing a normal use. `issue.source` records the evidence for
  each door request. The ethereal physics bit confirms opening, and
  `door-crossed` records subsequent movement beyond the doorway. A
  use-done response alone confirms neither. All decisions run on the
  client and use the same interfaces in protocol and rendered sessions.
  An appraisal requested during the current attempt can report Open
  while the physics bit remains clear. The planner then allows a
  6.5-second walk test, preserves an aligned approach and avoids toggling
  the door again. Actual entry can preserve a short return path.
  A stalled approach to a merchant can try one ordinary request from
  the sill with a clear line through that same opening. The live target,
  client interaction check and matching response are still required.
  A verified Hub portal within eight metres can use the same approach
  if all remaining threshold legs match one leaf, admission checks pass,
  the ray to the portal clears every sill and no other portal lies on it.
  `issue.viaDoor` records this attempt. A click cannot establish a crossing.
  A failed approach can lead to an observed step back or another entrance.
  A character caught in a thin vestibule can back out through the
  approach face, including through two aligned frames around one leaf.
  When the next leg turns a corner, both faces of the vestibule must match
  the same live leaf. The previous room can identify a skipped half-metre
  frame only through a unique reciprocal opening. An appraisal or a route
  estimate never changes the client's collision state.
  For a nearby destination within 36 m, a failed four-metre street search
  can retry on a bounded one-metre grid, checking each segment against the
  wall mesh and preserving the selected entrance.
* `compile_world.py` checks landblock IDs and entity references before atomic
  replacement. WCID/name conflicts go into a separate table. `store.mjs`
  supplies the current indoor block or a seven-by-seven outdoor neighborhood,
  indoor vendors in the surrounding three-by-three area and facts for newly
  seen WCIDs. The planner considers indoor merchants within 120 metres.
  E3 extends this to 180 metres after the Academy if the pack has no kit,
  funds for a shopping trip and at least two free main slots. A healthy
  autonomous character without a kit can walk up to 480 m to an unblocked
  outdoor supplier where it bought a kit in the last six played hours.
  It rechecks stock and price before spending coins. Static rows
  suggest destinations. All
  interactions resolve a live target near the character. Quest rules are
  explicit predicates for a small part of the Academy. Imported text never
  executes as commands.
* `actions.js` allows one pending transaction. It checks effects such as rank
  increases, actual inventory transfers, currency changes, door physics and
  teleport arrival. An unconfirmed gift can be retried once per goal while
  the exact item remains in the pack and the recipient is still nearby.
  A pending order is reconciled after reconnect. A crash
  between sending and saving is still possible. `economy.js` considers only
  identified spare loot in narrow categories for sale. ACE requires room
  for payment before removing sold items. Outside training, the controller
  keeps two slots free while looting. It can combine compatible stacks
  through VTank and verifies both stack counts. Burden at 150% or above
  also prioritizes selling eligible duplicates. Outside training, E3 pauses
  fresh corpse searches at 175% burden and favors Strength increases until
  burden drops below 160%. When there is room in a side pack but fewer
  than two free main slots, E3 can move an ordinary piece of unequipped,
  unbound loot to make room for a kit and change. It verifies the new
  container before acting again. It reserves 50 pyreals for
  other expenses and checks live stock and prices before buying a kit.
  A nonempty stock list with no kits suppresses E3 buying trips to that
  vendor for one played hour. The character can still sell eligible loot
  there. A new observation of kits immediately clears the restriction.
  After a successful trade E3 waits out the 1.5-second shop cooldown
  before selecting another walk.
  Autonomous pilots at level 10 or above aim to leave a proven counter
  with up to **12 healing kits**. Use the remaining field supply before
  making a dedicated kit trip. A convenient town stop can top up to 12
  with Handy Healing Kits. The ordinary batch checks a price of at most
  20 pyreals per kit, 100 pyreals left over, free slots and projected
  burden of at most 98% without relying on boosted Strength.
  Recompute sale offers after each receipt and try another suitable
  buyer for the unsold categories. Keep quest items, casting supplies,
  equipment and possible upgrades. Seek +65 elixirs even when a previous
  seller offered only +25 potions. Verify the inventory and coin change.
* Autonomous equipment checks include side packs. Compare a stowed weapon
  during an ordinary buff swap so active auras on the wielder do not inflate
  its roll. Choose a casting implement by mana conversion, then defense.
  Hermetic Link contributes only to positive base conversion and requires
  usable item spells. A plain spare can be sold only when two appraised
  alternatives match or beat both bonuses.
* ACE permits worn equipment to drop on ordinary deaths from level 35.
  Starting one level earlier, reserve a usable spare where one is available
  at half the observed armor level or better and up to 700 burden per
  location. Track coverage by body part, including the shield. Two stable
  surveys confirm gaps and exclude planned equipment changes. The
  `armor-coverage` event records newly bare slots, restored coverage and
  slots below 75% of their previous best armor level. A weaker temporary
  piece keeps the search for a better drop active. If a location remains
  bare or protected only by starter gear, check nearby armor shops during
  a town visit. Match ordinary stock before buying one piece, leave 4,000
  pyreals for supplies and keep projected burden at or below 98%. A paid
  receipt and an equipped replacement are separate observations.
* `provision.js` offers VTank the healing kits currently in the pack. E3 also
  examines unbound consumables acquired by looting, including potions and
  edible cooking ingredients. It requires an explicit positive health,
  stamina or mana boost and rejects known spells and quest flags. Request one
  appraisal per paid stack or incidental loot type, at most one every two seconds. The
  offers are tied to the individual items and expire without changing the
  user's profile. `supply-outcome` records a stack decrease and vital change
  separately. Regeneration and incoming damage can affect the same sample.
  `restored` also requires a matching restoration message during the use.
  A healing kit has charges. A successful heal or a failed skill check
  requires a matching message, a decrease by one charge and agreement
  on how many are left. The reported amount and the observed net HP
  change can differ. E3 withholds session kits at known zero stamina.
  After the Academy, autonomous pilots offer a combat kit at **75% HP**
  or sooner when a measured hunt or dungeon reserve warrants it. This
  extends the default VT combat threshold for session kits only. At
  **50% HP or below**, a pilot with stamina can retry after a zero heal
  and defers new loot and voluntary pulls beyond contact range for up to
  four seconds. Active fights, item cooldowns, the no-progress limit and
  explicit VT settings remain in effect. `hpPercentAtUse` records the
  decision reading alongside the outcome when available.
  With health at 60% or higher, E3 also defers top-offs when five times
  the remaining stamina cannot exceed 10% of maximum health. This keeps
  the kit available at lower health and preserves other consumable options.
  With the ACC Healing rules and live skill available, a minor scratch
  above 80% health or a stamina rest can also defer a top-off. Use counts
  come from current Structure values. A missing count stays unknown.
  The review counts entries into these holds separately from spent charges.
* `memory.js` distinguishes task activity from strategic progress. A kill alone,
  walking, opening doors and spending banked XP cannot reset the strategic
  clock. At two minutes the planner reevaluates, at five it tries a different
  area and at fifteen it saves diagnostics and requests a clean session refresh.
  E3 can keep a shopping trip across the two-minute check if it started
  less than a minute ago, closed 12 metres with at most 12 metres left,
  or closed 60 metres with at most 96 left. A first reroute to a different
  entrance can qualify for 30 seconds within the first 100 seconds of
  the trip. The usual walk and goal timeouts still apply.
  During a dry spell, E3 can return to an outdoor area within 192 metres
  where this character recorded at least two kills in the past hour.
  `grounds.js` groups positions into 48 m squares and requires a minute away.
  It avoids recent death sites. A nearby kill and an XP increase during
  that trip are required for a successful `revisit`. An empty visit parks
  the goal for three minutes. The movement target carries no object ID.
  In E3, `trail.js` remembers the walk from the last outdoor XP gain. After
  five minutes it can retrace that walk. Reaching the site without earning
  XP retires the trail until another gain. Withdrawal also retires a trail
  that begins within 48 m of the group being left. A death, teleport or gap
  over 40 metres invalidates the route. Older journals can reconstruct the trail from
  samples. Reaching the old location alone never counts as restored earnings.
  Three failed uses park the shared door edge for two minutes. A death
  cancels movement and pending work, keeps learned state, and temporarily
  lowers nearby hunt scores. Recovery waits for a live pose and positive HP.
  If the destination reported after death and the client pose stay in
  nonadjacent landblocks for eight played seconds, it requests a clean
  login before attempting another trip.
* When several doorways share an outdoor cell, the controller prefers the
  opening closest to its last nearby outdoor pose. It remembers a blocked
  opening for five minutes so it can try another. In E3, repeated failures
  at a building exit retry after 30 seconds.
  Near the doorway the controller gives the walk up to eight seconds
  to clear the threshold before acquiring a new target. After the Academy
  exit, five minutes without progress and at least three failed attempts
  at the current exit can trigger ordinary Lifestone Recall. Alternating
  failed exits within 24 m of the last street position can qualify after
  90 seconds inside without XP and three failed exits with a recent
  failure. This costs
  half the character's current mana in the test world. It requires a
  stationary character, remains subject to the server's restrictions and
  has a fifteen-minute retry interval. It checks for an arrival event and
  a new outdoor position. A recall does not reset the strategic clock.
  In the field the same fallback needs five minutes without progress,
  three continuous minutes within one metre of the same point and at
  least four distinct failed walks during that period. Movement, a gap
  in observations, a creature within 24 m, health below 55%, active
  assignments, pending orders or withdrawal preclude this field check.
  The supervisor first refreshes the session to check for stale client
  state. The field check shares the fifteen-minute refresh cooldown.
  Recall is eligible only after at least 30 further played seconds
  and continued immobility during that cooldown.
  A separate check covers an indoor floor with no reachable street
  exit and only unreachable portals in view. With no active assignment
  or creature present, it checks that every reachable room was visited
  or repeatedly tried, including a recent repeated attempt. Ordinary
  indoor scout goals require entry to the destination cell.

Each campaign has a SQLite database with current state, one-minute checkpoints
and ordered events. For long sessions, `--checkpoint-minutes 5` reduces space
used by historical copies of the entire growing memory. The first and final
snapshots, current state saves and event journal keep their normal behavior.
`events.jsonl` mirrors committed records. SQLite is the
source of truth after a crash. Inspect `decision`, `hunt-result`, `outcome`,
`confirmed`, `unconfirmed`, `death`, `respawn` and `diagnostic` records to
choose the next experiment. The bot does not rewrite its code. Improvements
are made between experiments and measured on new starts.

```bash
node --test tests/rynth_cybernetic.test.mjs tests/rynth_autonomy.test.mjs
python3 tests/test_rynth_cybernetic.py
python3 tests/test_rynth_broadcast.py
node harness/run-js-headless.mjs --only=rynth --quiet
```
