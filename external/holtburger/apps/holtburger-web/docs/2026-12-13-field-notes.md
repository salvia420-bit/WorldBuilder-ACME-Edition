# Holtburger field notes · 13–15 December 2026

## What to look at first

- [Final client on the outdoor and dungeon route](#final-client-on-the-outdoor-and-dungeon-route) compares the release build with the starting revision. [The earlier comparison](#seven-stop-field-comparison) includes a separate experiment with distant character batching.
- [Resolution and texture uploads](#choosing-a-resolution) explains the defaults and how to keep full resolution on high-density screens. [The frame meter](#reading-frame-time-while-playing) shows slow frames during play.
- [Scenery motion](#keeping-scenery-steady-when-the-camera-moves) tests fine movements near walls. [Depth and lighting](#depth-lighting-and-motion) covers flicker, materials and effects.
- [Hellcat flights](#clouds-over-timaru-and-the-hellcat) follow the climb and descent. [Waterfalls](#keeping-the-top-of-a-waterfall-level) compares the flow at four locations. [Character rendering](#character-rendering-and-texture-traffic) and [spell effects](#first-flash-and-overlapping-particles) use separate passes for image and timing checks.
- [The terminal](#terminal-and-warehouse), [forklift queue](#five-forklifts-requesting-a-route-together), [towns](#town-status) and [navigation](#rynth-navigation) cover freight, deployables and travel.

All measurements came from local testing for this change. Different
experiments isolate different costs. Their frame-rate gains cannot be
added together. The measurement files and replay scripts mentioned below
are in the accompanying field data archive.

## Repeating the measurements

These runs used the browser client, a local WebSocket bridge and a local ACE test shard with the game data installed. The render host was a GTX 1080 with headless Chromium, ANGLE and EGL. The main comparisons used a 1280 × 720 drawing buffer, High, clouds on, adaptive resolution off. Captures, shader readbacks and CPU profiles ran separately from the ordinary frame samples. The headless session had a 60 Hz ceiling. The numbers describe individual views and workloads.

Start the existing local client server on port 8765, bridge on 8080 and ACE on 9000. Use a dedicated local test character with the necessary ACE command access. Set `ACCOUNT`, `PASSWORD`, `HB_CHROME` and `HB_PLAYWRIGHT_CORE` in the environment. Keep driver output private. From `apps/holtburger-web`, launch the driver in one terminal.

```sh
OUT=/tmp/holtburger-field HB_RENDER_DIAG=on HB_WIDTH=1280 HB_HEIGHT=720 \
  HB_QUALITY=high HB_CLOUDS=on HB_ENTITY_BATCH=off node harness/ingame-driver.mjs
```

Use a second terminal once the character is in the world.

```sh
node harness/field-survey.mjs --label still --duration 6000 > still.json
node harness/field-survey.mjs --label towns --travel sanamar,shoushi,arwic \
  --warmup 24000 --duration 6000 --windows 3 > towns.json
node harness/field-survey.mjs --label water --travel cragstone,sabella > water.json
node harness/field-survey.mjs --label cells --travel drudge,nest,catacombs > cells.json
node harness/field-survey.mjs --label props --travel wisp,bones,network,moar,tusker,lich,drudge,penguins,catacombs,frost,mud \
  --follow --cameraSweep --warmup 12000 --duration 2400 > props.json
node harness/field-survey.mjs --label walls --travel olthoi,nest,crystal,tusker,penguins,robber,drudge,wisp,storm,lich,bones,moar,moss,mud \
  --follow --zoomSweep --warmup 11200 --duration 2150 > walls.json
node harness/field-survey.mjs --follow --label lairs --travel fire,frost,acid,storm,wisp,mud,bones,tusker,lich,moar,nest,network,catacombs > lairs.json
node harness/field-survey.mjs --label roofs --travel highlands,cragTown,rithwic,nantoSouth,sanamar \
  --cameraSweep --warmup 20000 > roofs.json
```

Use `--follow` for the normal camera when testing room entrances, collisions and the view behind the player. Fixed comparison cameras can pass through walls. Each window records active particles by effect ID in the static and world managers, including a separate count of particles hidden by the room check. The `actorSetups` field groups nearby visible creature roots, including the player, by setup ID within 40 m. These are simulation and scene counts. The depth buffer can hide some of them.

Without `--travel` the survey records the current view. Named stops use local `@teleloc` destinations and leave the character at the last stop. The survey checks the player's local pose for arrival and releases its camera when travel ends. Each record includes a PNG path, viewer cell, camera, settings, frame times, counters and the raw frame samples. Repeated windows share one screenshot taken after the last sample at the stop. Check the destination, loading state and changes in program and texture counts before comparing runs. A busy portal exit can take longer than the default warmup.

The original `nanto` stop put the player at 274.55 m, about 200 m above the valley. Its lighting, cloud, scenery and frame-time samples are aerial views. Use `nanto` now to land on the ground at 74.58 m. For the old framing, `nantoVista` sets the camera above the valley while keeping the player on the ground. The loading pattern can differ. `nantoSouth` visits a separate camp. I checked 21 outdoor landings against the local terrain mesh. All landed within 1.6 cm of the surface.

On this ACE build, `@attackable off` prevents unprovoked monster attacks. `@god` saves and raises character stats. The two commands are independent. For the field runs, the character was on foot before teleporting, with a released camera. The location format is `@teleloc 0xCELL x y z qw qx qy qz` with local coordinates. End any special test state with `@ungod` and `@attackable on` on the test character. The survey itself never changes either setting.

## What the renderer measurements mean

FPS uses the number of completed frame intervals divided by elapsed time. Draw counts are renderer calls per frame. The table compares a single change at a time with the same scene or workload, so the gains cannot be added. A lower draw count does not guarantee a shorter frame on a CPU-bound camera.

| Workload | Before | After | Scope |
|---|---:|---:|---|
| Warehouse, near | 2,322 calls · 15.0 FPS | 464 calls · 42.7 FPS | 256 pallets, 8 forklifts and 16 mobile robots |
| Warehouse, wide | 2,388 calls · 16.7 FPS | 530 calls · 42.6 FPS | Same stress scene seen from the yard |
| Sanamar wall | 773 calls · 36.78 FPS | 584 calls · 39.91 FPS | Optional `?entityBatch=far` |
| Shoushi materials | 675 calls · 33.38 FPS | 675 calls · 35.26 FPS | Packed cavity and roughness maps |
| Holtburg | 3.348 ms | 2.721 ms | Terrain GPU pass |
| Marsh | 2.945 ms | 2.197 ms | Terrain GPU pass |
| Aerial view above Holtburg | 2.450 ms | 2.065 ms | Terrain GPU pass |
| Ridge | 2.350 ms | 1.835 ms | Terrain GPU pass |
| Distant forest | 131,031 triangles | 59,714 triangles | One draw in each case |
| Drudge Hideout | 307 calls | 175 calls | Sealed-room culling, similar frame rate |
| Black Death Catacombs | 477 calls | 279 calls | Front view, sealed-room culling |

The warehouse comparison alternated the cargo renderers over six 4.6-second windows per camera. Both variants were resident, and other tests shared the host. A separate run of the shipping renderer reached 58.5 FPS near and 53.6 FPS wide. The local terminal and its warehouse are client simulations.

For the terrain comparison, each camera used eight alternating windows of 87 GPU samples, or 348 per arm. The shader coalesces identical material taps, skips zero weights and keeps explicit gradients. A fixed-view readback across 3,847,677 pixels found no changed pixels. The terrain numbers exclude the rest of the frame.

### Reading frame time while playing

Open **Options → Config → Renderer → Show frame rate** to show FPS and the 95th percentile of frame times. A p95 of 25 ms means that 95% of frame intervals lasted at most 25 ms. The display counts game renders over roughly one second and resets after hiding the tab. The setting starts off. It takes effect immediately, supports Cancel and is saved with the graphics settings.

In Yaraq I sampled the render timestamps separately over about 5.2 seconds per setting. At 15 FPS the browser delivered 294 animation callbacks and the game rendered 79 frames. All six readings showed 15 FPS. The other caps produced the same agreement.

| Cap | Browser callbacks | Rendered frames | Measured rate | Meter |
|---|---:|---:|---:|---:|
| 15 | 294 | 79 | 14.99 | 15 |
| 30 | 313 | 157 | 30.01 | 30 |
| Uncapped | 313 | 313 | 60.01 | 60 |

The complete readings are in `measurements/frame-meter.json`. Toggling the display and cancelling in both directions kept the live shader program count at 254. After this test I moved the display away from the lower-right vehicle instruments. It now sits beside the radar or below the status strip depending on HUD scale. From the Hellcat I checked nine window sizes from 320 × 700 to 1920 × 1080. At the default layout, the meter stayed on screen and clear of the radar, vitals, chat, toolbar and instruments. I returned to 1280 × 720 and checked the meter during takeoff and climb.

### Weather and connection controls

The minimized weather button covered 11 by 15 pixels of the connection
indicator at normal scale. Hovering or clicking there went to weather. The
browser also left only 5.3 pixels of width for the cloud icon. The two
minimized icons are now 16 pixels wide in their 20-pixel buttons. The
status strip starts eight pixels beyond the weather button. The initial
position of the vitals leaves room for the strip including Log off.
Players who dragged the strip keep their own position.

I mounted the real HUD components over a plain background in Chromium,
with sample vitals and a running frame meter. I tested 15 viewport sizes
between 320 and 3,440 pixels wide with three orb scales apiece. In all
45 layouts two of the three probes on the connection icon used to hit the
weather button. No probe missed in the revised layout. I also changed
weather by mouse and keyboard and restored and minimized the bar at
320, 470 and 1,280 pixels wide. See `measurements/hud-docks.json`.

### Choosing a resolution

Open **Options → Config → Renderer → Resolution**. Automatic starts near the display's native pixel count up to a budget of 3.7 million pixels, then adjusts for GPU load. Fixed scale holds the percentage you choose. To pin 100% on a high-density screen, select Fixed scale and leave the slider at 100%. The HUD stays the same size.

An older settings file can contain `renderScale: 1` from a change as small as hiding the frame meter. That value was also how a player could save a deliberate 100%. Both now open in Automatic until the player explicitly selects Fixed scale. Other saved percentages retain their fixed setting. A valid `?renderScale=` in the launch link overrides the choice for that session.

**Texture uploads** controls the work before a camera turn. Automatic prepares textures when the camera is still on High and Ultra with BC7 support, except on devices reporting 4 GiB or less. While idle opts in on other configurations. On demand saves graphics memory at the cost of more work when an object first comes into view. Reload the page after changing this setting.

I used a 1920 × 1080 Chromium viewport at device pixel ratio 2. Automatic began at 2564 × 1442, Fixed 100% gave 3840 × 2160 and a launch link with `?renderScale=.55` gave 2112 × 1188. The logical viewport stayed put. Cancel resumes the last automatic scale in effect when the player switches modes. The controller can still adjust that scale while the panel is open.

A one-pixel border from the regular page still shifted the picture on the full-window client. In one live Cancel test, the logical height was 1080 but the canvas content was 1079. The full-window and fullscreen layouts now remove that border and keep the canvas from shrinking as the renderer changes resolution. The regular page keeps its border.

In a separate Chromium layout check I varied the canvas backing size across 11 viewports, four simulated pixel ratios and nine render scales. The full-window client, fullscreen document and fullscreen canvas column each had 92 visible size errors and 396 origin offsets in 396 cases. After the change each had zero of both. All 396 regular-page checks retained their original dimensions and border. The test used the page styles and actual fullscreen transitions without starting the game. See `measurements/canvas-layout.json` and `repeat/canvas-layout.mjs`.

#### Loading at double pixel density

In Sanamar I paired four fresh logins per controller on High with a GTX 1080. Both started at 66.8%. An animation callback marked each frame. Time starts at the ready signal, while the scene is still loading. The camera turned at 12–24.5 and 35.5–48 seconds. Two pairs ran the original first and two ran the revision first.

The original controller could increase resolution while uploads and shader compilation held up the main thread. A nearly idle GPU was enough to trigger a resize. The first 30 seconds already prevent an automatic reduction. During that time the revision requires fast frames to raise resolution. Afterward both controllers also consider spare GPU time.

| Window | FPS, original → revised | 95th percentile frame time | Automatic resizes | Mean scale per axis |
|---|---:|---:|---:|---:|
| First 30 s | 8.2 → 11.2 | 333 → 250 ms | 11 → 0 | 86.8 → 66.8% |
| First orbit | 7.5 → 11.0 | 367 → 267 ms | 7 → 0 | 91.2 → 66.8% |
| 30–48 s | 20.2 → 25.3 | 100 → 83 ms | 19 → 11 | 76.6 → 70.5% |
| Full 48 s | 12.7 → 16.6 | 217 → 183 ms | 30 → 11 | 80.7 → 68.9% |

All four pairs gained FPS over the full window. The cost is softer detail while loading. Long stalls remain, especially on the first orbit. Of 2,401 original and 3,105 revised intervals, 385 and 361 exceeded 100 ms. Total time inside scale changes fell from 1,448 to 426 ms across the four sessions per version. That measures synchronous work only. Later differences can reflect earlier scale choices, loading progress and variation between logins.

`measurements/resolution-startup.json` contains the callback times, draw counts, scale changes and per-window summaries. Each summary pools consecutive intervals within the selected window across sessions, divides total interval count by total time and weights each frame equally for mean scale. The texture study below used a different viewport.

#### After the first two turns

I repeated that route with two more turns at 60–72.5 and 83.5–96 seconds. These four independent logins ran in the order revised, original, original, revised. Each version had 216 seconds of observation across two sessions.

| Window | FPS, original → revised | 95th percentile frame time | Automatic resizes | Mean scale per axis |
|---|---:|---:|---:|---:|
| First 30 s | 7.7 → 10.8 | 333 → 250 ms | 6 → 0 | 91.6 → 66.8% |
| 30–48 s | 18.6 → 20.4 | 100 → 83 ms | 12 → 8 | 74.9 → 77.9% |
| Final minute | 27.0 → 36.1 | 50 → 33 ms | 2 → 0 | 90.5 → 78.8% |
| Full 108 s | 20.4 → 26.6 | 100 → 83 ms | 20 → 8 | 88.2 → 77.4% |

Both revised runs held 3025 × 1702 in the final minute. The lower resolution carried into regular movement and made distant detail softer. Choose **Fixed** if you want to keep a particular scale throughout a session. Across the full runs the time spent switching sizes fell from 1,187 to 391 ms. Intervals above 250 ms fell from 58 to 39. Those remaining long waits all occurred in the first 48 seconds. See `measurements/resolution-extended.json` for the frame times and `measurements/resolution-controls.json` for the live setting changes.

### Changing the HUD and shadows

**Options → Gameplay → Vitals orbs** switches between orbs and compact bars while playing. Orb scale follows the setting up to the size the window can fit. Dragging a pane gives it a custom position. The health pane stayed at the same position when I switched styles, changed scale from 91% to 69%, and logged in again.

**Options → Config → Sun shadows** offers Off, Nearby and Cascaded. Apply and reload to change the shadow maps. In a fresh Sanamar session, Nearby produced one 2,048-pixel depth map. The frame meter, chat fade and vitals respond immediately. Cancel restored the previous HUD and the character's weather setting, including after switching tabs.

I checked 33 states across six window sizes from 356 × 772 to 1920 × 1080 and five scales from 50% to 150%. All 252 sampled points in the orbs hit the expected vital. A separate run of 24 style changes removed the previous controls each time and balanced additions and removals for all 13 event types I tracked. Both tests used a mouse in Chromium. Touch input still needs a device check.

### Checking Nearby shadows

Previously, with cascades disabled the physical sun could replace the light whose shadow the client had configured. Grouped scenery could also miss reception because its group origin was far from the actual objects. Switching reception on those groups off and back on made no pixel difference in 36 test views. **Nearby** now follows the active sun, aligns the map to shadow texels, shares the light's depth texture with the terrain and keeps reception on the scenery groups. It fades the map at night and in closed dungeons.

I held the shadow map still and compared the same views with each class of receivers enabled and disabled. From six headings at each of ten outdoor positions or times, reception on the ground changed 2,965,548 pixels, and reception on grouped scenery changed 2,027,272 pixels. All 180 comparisons, including the full-scene check, had exact repeated controls. The **Daylight** gallery shows the Shoushi courtyard.

Repeating the reception tests with logarithmic depth, reverse depth and a failed atmosphere import gave another 216 comparisons with matching controls. The fallback used the original directional light. With shadows **Off**, all 735 measured frames skipped shadow draws. The same route with cascades active submitted shadow geometry on 225 frames. The still and turning samples are in `measurements/single-shadow.json`.

### Where the frame time went

I timed Nanto, Arwic, the highlands, Shoushi, Holtburg and Sanamar at a fixed follow angle. Each login provided 208 frames per stop. I rotated GPU timers among four groups of passes so that a parent and child never ran queries together. The scene changed between logins. The differences include NPCs, sun position, draw counts and shadow settings.

| Median in milliseconds | Cascaded | Nearby |
|---|---:|---:|
| Preparing the render list on the CPU | 1.55 | 1.30 |
| Sorting it on the CPU | 0.40 | 0.30 |
| World render on the CPU | 10.85 | 8.20 |
| World render on the GPU | 6.12 | 4.21 |
| GPU shadow pass when it redrew | 0.25 | 0.35 |
| GPU ambient occlusion | 0.28 | 0.27 |
| GPU particles above clouds | 0.053 | 0.050 |
| Full graphics pipeline on the GPU | 12.39 | 9.82 |

Several rows overlap. The main render includes visibility and sorting. CPU submission and GPU execution can run at the same time. Cascades submitted shadow geometry on 176 of 1,248 frames and Nearby on 105. The median elapsed GPU time for each full graphics pipeline comes from 312 timer samples. See `measurements/world-frames.json` for all 2,496 frames.

In a separate comparison I toggled shadow reception on grouped scenery over 5,568 frames. Turning it on with Nearby changed the median world GPU time by +0.013 ms across the six sites. Individual sites ranged from −0.50 to +0.20 ms. The same flag does nothing to the custom cascade shader, which gave a useful repeat measurement of +0.007 ms with a wider range. There was no clear performance reason to remove reception.

Disabling Nearby reception changed 1,614,726 pixels across 36 views with the shadow map held still. To test cascades I had to turn down the shader's cascade strength on the grouped materials. That changed 1,611,786 pixels. In both cases all repeat controls matched and the affected surfaces got brighter when the shadows disappeared. See `measurements/shadow-receiver.json`.

### Final client on the outdoor and dungeon route

I returned to all seven views with the final build. The starting
revision used its original JavaScript and WebAssembly package. The
second login used the updated JavaScript and a fresh release build of
WebAssembly. I verified the files served to the browser. The test used
High at 1280 × 720, clouds on, distant actor batching off, sky time 10
and a fixed resolution.

At each stop I waited 22 seconds, recorded three five-second intervals,
then took a screenshot. The table gives the median of each metric in
the last two intervals, starting revision first. Calls and triangles
are per frame. In all 14 visits the camera stayed within 3 cm of the
reference. The complete recording includes 10,359 frame intervals.

| View | FPS | Calls | p95, ms | Triangles |
|---|---:|---:|---:|---:|
| Holtburg | 41.33 → 50.86 | 641.0 → 404.0 | 29.55 → 24.15 | 1,074,466 → 1,330,037 |
| Sanamar | 33.38 → 51.27 | 798.0 → 487.0 | 36.20 → 23.40 | 639,286 → 682,974 |
| Shoushi | 29.51 → 52.17 | 757.0 → 434.0 | 40.35 → 22.45 | 1,227,241 → 1,398,575 |
| Arwic | 36.63 → 47.72 | 564.0 → 320.5 | 32.95 → 25.70 | 1,437,929 → 1,252,307 |
| Cataracts of Sabella | 54.52 → 59.99 | 243.0 → 107.0 | 21.30 → 18.75 | 965,024 → 724,544 |
| Drudge Hideout | 59.99 → 60.00 | 302.0 → 106.0 | 18.25 → 18.15 | 6,068 → 3,112 |
| Olthoi nest | 60.00 → 59.99 | 131.0 → 33.0 | 18.85 → 18.65 | 1,685 → 1,163 |

Giving the four towns equal weight, average frame rate went from
35.2 to 50.5 FPS and mean p95 frame time from 34.8 to 23.9 ms.
The average draw count fell from 690.0 to 411.4. Triangle count rose
from 1.095 to 1.166 million per frame. Larger groups can send more
geometry through the GPU with fewer submissions.

The game reported 60, 84, 117 and 136 entities respectively in the
four towns in both runs. At the end of those visits, scenery emitter
counts totalled 16,638 and 853. The corresponding active particle counts were
471 and 460. These are sums of snapshots, so nearby stops can include
the same emitters. The later Shoushi view showed 120 active particles
compared with 114 in the original view.

The texture count was still changing during the second window of the
updated Sanamar and Arwic visits. Using just the final window gave
35.7 and 49.3 FPS across the towns. The updated Arwic visit had one
72.3 ms frame. Across **all three windows** in all four towns, counts
above 50 ms fell from 25 of 2,025 intervals to 1 of 3,000. All 25 in
the earlier run occurred in the first window.

At Sabella the camera location matched but the game reported 20
entities in the first run and 18 in the second. In a 768 × 200 crop
at (256, 340), the share with all RGB channels at least 245 fell
from 96.56% to 0%. The active scenery particle counts were 773 and
769. The spray moves, so a single frame can exaggerate the effect.
See the repeated captures below and the isolated water measurements.

In Drudge Hideout both visits included 22 entities. The torchlit floor,
the player and the gate were clearer in the new capture. In the central
1,024 × 370 crop the share of pixels with all three channels at or
below 12 fell from 21.26% to 7.42%. The frame rate stayed near 60 FPS
while draws fell from 302 to 106.

This is one visit per build. Loading, weather, caches and different
creatures can affect the result. The earlier six-login comparison
below kept WebAssembly fixed. The final pair includes changes to both
WebAssembly and JavaScript. Use the **Final pair** button in the
report or open `measurements/field-final.json`,
`measurements/field-final-samples.json`,
`measurements/field-final-streaming.json` and
`measurements/field-final-pixels.json`.

### Seven-stop field comparison

The starting revision (`28178547`), updated client and updated client with distant-character batching each ran twice. Six separate logins visited the stops below in table order. The second set reversed the order of the three clients. Each used the same local shard, WASM build and data, high quality, clouds on, fixed sky time 10, adaptive resolution off and a 60 Hz display. The server already had the updated public fixture locations. All 42 visits matched the reference camera within 3 cm. NPCs, particles and weather could vary.

Each stop had 22 seconds to settle, three adjacent five-second measurements and then a screenshot. The full trace contains 28,055 frame intervals. The table compares the starting and updated clients with character batching off, taking the median of each metric from the last two windows of both visits. Half calls come from averaging the two middle values. Each p95 is a frame time in milliseconds.

| View | FPS | Calls per frame | p95 |
|---|---:|---:|---:|
| Holtburg | 37.17 → 38.94 | 640 → 587 | 32.30 → 31.45 |
| Sanamar | 34.09 → 36.68 | 806 → 775 | 35.55 → 35.15 |
| Shoushi | 27.00 → 31.78 | 760.5 → 705.5 | 46.65 → 37.30 |
| Arwic | 34.75 → 36.28 | 570.5 → 456.5 | 34.35 → 31.95 |
| Cataracts of Sabella | 59.93 → 59.78 | 243 → 173 | 19.45 → 19.30 |
| Drudge Hideout | 59.89 → 60.01 | 299.5 → 174 | 19.50 → 19.00 |
| Olthoi nest | 60.00 → 60.00 | 131 → 102 | 19.15 → 19.30 |

All four towns ran faster on this host. The two rooms and waterfall stayed near the display limit. In Sanamar the optional distant-character path cut the updated client's median calls from 775 to 573.5, with 35.26 FPS versus 36.68. Its isolated comparison above kept the batch bookkeeping running on both sides. Leave this option off for normal play.

The Sabella screenshots illustrate the effect of particle phase. In a 768 × 200 crop at (256, 340), pixels with all RGB channels at least 245 occupied 74.40% and 0.57% of the two starting views. Each of the four updated views measured 0%. The fixed camera shows the scale of the whiteout when the original spray filled the frame.

### Hellcat runs

The initial moving comparison used four fresh logins in the order original, updated, updated, original. All started at the Holtburg compass, facing north after `@teleloc`. After boarding, wait 3.8 seconds, then apply 86% throttle with neutral roll and yaw. Set pitch to `clamp((270 - z) / 85, -0.3, 0.8)` every 95 ms or the next available frame. Each 30-second run covered 1.69 km, ending at 69 m/s near 270 m above sea level. Screenshots and detailed profiling were separate. This comparison preceded the additional world terrain work below.

| Stage | Mean FPS | Median calls | p95 ms | Frames over 50 ms | Frames over 100 ms |
|---|---:|---:|---:|---:|---:|
| Launch, 0–6 s | 21.6 → 24.8 | 768 → 740 | 76.0 → 65.4 | 53 → 40 | 6 → 4 |
| Climb, 6–18 s | 35.2 → 40.3 | 343 → 312 | 46.8 → 47.2 | 36 → 45 | 5 → 11 |
| Cruise, 18–30 s | 32.9 → 42.3 | 335 → 320 | 49.8 → 36.7 | 38 → 16 | 1 → 0 |
| Full run | 31.5 → 37.8 | 346 → 319 | 54.7 → 48.7 | 129 → 103 | 12 → 16 |

Frame counts are totals. Other metrics average the two per-run readings. A phase excludes intervals spanning its boundaries, so phase counts can sum to less than the full run. The updated build's longest stall was 371 ms near 6.3 s. The slower climb frames warrant separate investigation despite the gain in overall throughput.

### Isolating loading cost in flight

The next comparison held JavaScript fixed and changed the WebAssembly build. Eight fresh sessions started on foot in Holtburg, visited the nest for 13.2 seconds plus a 1.3 second sample, then returned to Holtburg for 34 seconds plus a two-second sample before boarding. The flights used the same controls as above. Original went first in pairs 1 and 4. Each run covered 1,686–1,690 m. The client had 46 buildings and either 149 or 157 terrain blocks at takeoff. The weather and order in which blocks finished loading still varied.

| Stage | Mean FPS | p95 ms | Frames over 50 ms | Frames over 100 ms |
|---|---:|---:|---:|---:|
| Launch | 25.2 → 27.0 | 74.5 → 61.3 | 68 → 59 | 9 → 4 |
| Climb | 40.3 → 44.4 | 43.3 → 36.0 | 65 → 46 | 13 → 10 |
| Cruise | 39.1 → 40.6 | 44.6 → 43.2 | 65 → 72 | 4 → 2 |
| Full run | 36.7 → 39.4 | 49.2 → 43.9 | 202 → 178 | 29 → 16 |

Counts are totals from four flights per build. FPS, p95 and typical draw counts average the four run readings. Draws stayed near 295. Summing the part of every frame beyond 50 ms gave an average of 1,291 ms per flight with the original loader and 879 ms with the revision. Pair 4 went the other way on FPS (36.6 → 34.9) and had six frames over 100 ms on each build. A repeated burst of texture and scenery work around 11 seconds remained on both builds.

### Spreading distant scenery work across flight frames

In flight, the client can receive a whole row of distant landblocks together. Each build previously took up to 6 ms before it joined the frame scheduler. Six builds could all start on the same frame. Above 40 m over the ground, the first chunk now waits for the scheduler too. Each chunk takes a budget of 0.6–3 ms according to the remaining time. Urgent blocks near the player, ground travel, `?flightLight=off`, `?frameWork=off` and `?noStaticsTimeSlice=1` keep their existing scheduling.

I tested the change in the browser before integrating it. Five fresh flights followed the same nest and Holtburg route. I alternated the original and candidate with one extra flight in the middle that queued the first chunk but kept the old 6 ms budget. All five processed the same 70 distant blocks, 6,844 placements and 9,048 nodes during the throttle window.

| Flight result | Immediate | Queued with smaller chunks |
| --- | ---: | ---: |
| Median wait to start building | 0.0 ms | 50.8 ms |
| Peak build and pooling time in one frame | 35.0 ms | 12.4 ms |
| p95 build and pooling time on frames doing that work | 31.2 ms | 8.8 ms |
| Those frames taking over 50 ms in total | 19 of 52 | 5 of 145 |
| All intervals over 50 ms | 72 | 72 |
| Total time beyond 50 ms per slow interval, summed per flight | 718 ms | 603 ms |
| Mean FPS | 40.5 | 39.5 |

These are two runs per arm. I chose the smaller chunks for their lower peak cost. The longest wait for a distant block was 153 ms, about 11 m of travel at cruise speed. The extra 6 ms trial averaged 36.6 FPS, with 802 ms spent beyond the 50 ms threshold. Other slow frames occurred outside the scenery builds. Browser timings include host contention and garbage collection. The five traces and per-block delays are in `measurements/scenery-scheduling.json`.

### Testing visibility on large scenery groups

The renderer normally submits a visible opaque scenery group as a unit. I switched the same groups to individual frustum tests at seven stops. For the image checks I held the scene still, changed yaw six times at each stop and read back a 1280 × 720 RGBA16F color target in both modes, then repeated the original setting. All 42 comparisons matched, including alpha. Those renders went from 12,516 to 11,667 calls and 28,819,421 to 14,802,971 triangles. They exclude postprocessing.

The live tests used alternating windows, with the camera held still or orbiting the player. A second login tested two triangle cutoffs for opaque groups of outdoor scenery that span landblocks. Smaller groups and buildings kept the whole-group path. All 30 additional views at 4,096 matched the reference. The timing rows report the mean of each stop's FPS and 95th-percentile interval. The final column counts all intervals above 50 ms across the stops.

| Stops | Camera | Individual tests | FPS | p95 in ms | Over 50 ms |
|---|---|---|---:|---:|---:|
| 7 | Still | None | 43.62 | 30.64 | 15 / 3,584 |
| 7 | Still | All eligible groups | 42.72 | 31.97 | 27 / 3,584 |
| 7 | Turn | None | 42.06 | 33.77 | 24 / 4,536 |
| 7 | Turn | All eligible groups | 40.72 | 34.53 | 29 / 4,536 |
| 5 | Still | None | 39.10 | 35.60 | 35 / 2,260 |
| 5 | Still | At least 4,096 triangles | 39.11 | 35.54 | 26 / 2,260 |
| 5 | Still | At least 8,192 triangles | 39.68 | 33.58 | 14 / 2,260 |
| 5 | Turn | None | 36.57 | 39.62 | 54 / 3,600 |
| 5 | Turn | At least 4,096 triangles | 37.55 | 36.78 | 21 / 3,600 |
| 5 | Turn | At least 8,192 triangles | 37.31 | 37.86 | 33 / 3,600 |

Shoushi, Arwic, Sanamar, Holtburg and the marsh were in both runs. The first run included the market and Nanto South. The stationary camera at Nanto South was inside a roof. Five follow-camera angles there were clear. The market and marsh have their own fixed views. The orbits there repeat Sanamar and Holtburg respectively. Compare rows within a run. Results vary between towns and even between visits to the same location.

I reversed the threshold sequence on nine stops over two further logins. With the 4,096 threshold the 54 still-image checks again matched the original, including alpha. The draws went from 15,032 to 14,573 and the triangles from 41,395,373 to 25,009,986. Fewer triangles gave mixed results in live play, so the normal early-out remains in place. See `measurements/static-threshold-repeat.json`.

| Camera | Threshold | Mean FPS | Mean p95 in ms | Over 50 ms |
|---|---|---:|---:|---:|
| Still | None | 47.79 | 26.64 | 15 / 4,068 |
| Still | 4,096 | 48.28 | 26.36 | 5 / 4,068 |
| Still | 8,192 | 46.73 | 27.67 | 17 / 4,068 |
| Turn | None | 44.25 | 31.40 | 30 / 6,480 |
| Turn | 4,096 | 43.72 | 31.63 | 30 / 6,480 |
| Turn | 8,192 | 44.46 | 31.21 | 19 / 6,480 |

### Storage for scenery that spans landblocks

Many small groups used to start with space for 1,024 vertices and 256 instances. The first group now sets the initial allocation, with a minimum of 128 vertices and 64 instances. Large index lists contribute to that estimate. On a later arrival the batch reserves room for the entire group of instances at once. Mixed indexed and non-indexed geometry still takes the existing fallback.

I logged into Sanamar four times. Each time I triggered the same 12 visual effects, visited the Drudge room, Shoushi, the view above Nanto, Arwic, the highlands and Holtburg, then returned to Sanamar. The table counts live typed arrays at the seven stops and cumulative WebGL uploads from login. Each allocation policy ran once with the spell warmup and once without.

| Run | Mean MiB at stops | Largest sample MiB | Uploaded MiB | Upload calls | Resizes |
|---|---:|---:|---:|---:|---:|
| Before 1 | 27.39 | 37.70 | 134.13 | 10,572 | 90 |
| After 1 | 11.29 | 15.27 | 60.27 | 10,671 | 632 |
| After 2 | 11.26 | 15.18 | 59.04 | 10,542 | 651 |
| Before 2 | 27.48 | 37.37 | 134.24 | 10,581 | 89 |

Smaller buffers needed more resizes. Upload calls stayed close while transferred bytes fell 56%. The totals cover geometry, indices, matrices, draw IDs and instance colours owned by these batches. They exclude alternate camera copies, run textures and other world assets. Use `__statBatchXStats().capacity` for the live sizes. GPU residency and transient allocations can differ.

I replayed 552,854 placement attempts on five recorded routes. With deterministic test geometry matching the original sizes and sharing, the two versions agreed at 40 checkpoints on used geometry, transforms, visible IDs and fallback placements. In eight alternating timing pairs on the first route, median grouping time in Node fell from 575 to 420 ms across 549 feeds. These timings exclude drawing.

Separately, I expanded the small buffers to the previous minima and restored them in the live client. The test explicitly requested texture uploads after resizing because it bypassed normal insertion. All 33,177,600 RGBA16F pixels and 4,106 scenery draws matched both times across 36 headings at six stops. See `measurements/scenery-storage.json`, `repeat/scenery-storage.mjs` and `repeat/scenery-view.mjs` in the field archive.

### Keeping mixed triangle lists in a batch

In the five recorded scenery feeds, the first geometry for a material determined whether the group could accept indexed triangles or flat lists. The new path gives each flat list consecutive indices before copying it to the group. The original mesh stays unchanged. Each batch can still reject meshes with incompatible attributes.

Across 552,854 placement attempts this reduced the number returned for separate rendering from 1,997 to zero. At 40 checkpoints the active buffers used an extra 83.3 KiB on average and at most 219.0 KiB. The replay checked every stored placement, matrix, material and visibility flag, including parked landblocks. All 6,416,175 triangle indices across the snapshots matched their input. These are recorded submissions with deterministic test vertices. The number of actual draws depends on the camera and on how the renderer groups the fallback placements. See `measurements/scenery-layout.json`.

### Comparing scenery group sizes

I gave the same placement stream to two sets of scenery groups. One set divided the world into squares three landblocks wide. The other used five. I compared both sets at Shoushi, Nanto, Arwic, the highlands, Holtburg and Sanamar. Across those six snapshots, 154,551 placement records agreed, including 101,035 live placements. Counts include overlap between stops.

At each stop I held the scene still and drew six headings, repeating the original before and after switching groups. One RGB pixel out of 33,177,600 differed, in the trees above Sanamar. Its largest channel change was 0.0221 in linear light. All alpha samples matched. Repeated controls matched exactly.

The wider groups used fewer calls, 3,111 versus 4,087 across the 36 views. They submitted more triangles, 35.42 million versus 24.62 million. A larger visible group can contain more off-screen trees. These counts cover just the scenery shared between landblocks. See `measurements/scenery-views.json`.

### Group width on the outdoor route

I tested squares from two to nine landblocks across. I logged in once per size, then again in reverse order. I visited the Drudge dungeon before each circuit of Shoushi, Nanto, Arwic, the highlands, Holtburg and Sanamar. The client already sized each buffer to the group. This test predates the extra visibility check, regional origins and changes to wind.

The 96 visits cover 34,176 frame intervals. Each visit includes a 180-frame turn between two 88-frame stills. Each table entry averages 12 measurements, two per stop. For p95 I took the 95th percentile within each turn first. The CPU and GPU columns measure just the world pass. The frame and submission counts cover the whole frame.

| Width | Still FPS | Turn FPS | Turn p95, ms | Calls in a turn frame | Triangles in a turn frame | CPU, ms | GPU, ms |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 2 | 52.73 | 51.66 | 25.61 | 424.7 | 706,863 | 10.67 | 6.86 |
| 3 | 50.95 | 49.70 | 26.62 | 382.4 | 871,548 | 11.35 | 7.24 |
| 4 | 51.67 | 49.93 | 27.25 | 364.7 | 994,761 | 10.99 | 7.01 |
| 5 | 53.03 | 52.75 | 25.05 | 361.4 | 1,162,425 | 9.97 | 6.48 |
| 6 | 54.07 | 53.37 | 23.63 | 334.3 | 1,194,792 | 9.94 | 6.59 |
| 7 | 52.56 | 51.39 | 25.44 | 331.9 | 1,281,691 | 10.39 | 6.75 |
| 8 | 55.78 | 53.94 | 23.86 | 345.5 | 1,341,702 | 9.33 | 6.16 |
| 9 | 53.96 | 52.07 | 25.71 | 329.1 | 1,327,465 | 9.79 | 6.42 |

All 16 visits to Shoushi counted the same 19,707 active placements and 1,700,337 triangles in the groups observed across 24 headings. In Nanto the size of the groups sometimes exposed eight more placements to this count. The number of spheres inside the camera frustum summed to 91,004 across the headings each time. Sanamar varied from 6,582 to 6,593 placements. Even visits with matching scenery can have different creatures, weather and caches. I kept one interval in the highlands that included two submissions of the main world pass.

At Shoushi the two turns at width three ran at 36.1 and 39.6 FPS. Both turns at eight stayed above 44 FPS. At Sanamar, nine averaged 49.5 FPS while six averaged 58.9. See `measurements/scenery-regions.json`.

### Measuring grouping changes on the same stream

I loaded two sets of groups from the same scenery stream. In each visit
the main multisampled draw alternated between them. I kept shadow caching
on the first set. Weather, particles and actors continued to move. I used
four 72-frame stills and four 120-frame turns per setting at each stop.
Consecutive stops alternated which setting ran first. All groups used
the local coordinates described below. The size trials kept individual
wind-animated plants separate. The plant trial used six-block groups.

Each pair reads from left to right. The timing columns are the time spent
submitting the main world pass on the CPU and drawing it on the GPU.
The frame rate and draw counts cover the entire frame.

| Change | Visits | Turning FPS | Mean p95, ms | Calls | Triangles, thousands | CPU, ms | GPU, ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| Width 3 → 6 | 6 | 45.90 → 47.10 | 29.05 → 27.72 | 356 → 322 | 724 → 962 | 12.13 → 11.51 | 7.65 → 7.31 |
| Width 3 → 8 | 6 | 48.08 → 50.10 | 27.25 → 26.03 | 359 → 318 | 723 → 1,104 | 11.53 → 10.66 | 7.36 → 6.86 |
| Separate plants → grouped | 12 | 51.03 → 51.16 | 25.34 → 25.23 | 325 → 302 | 957 → 972 | 10.36 → 10.18 | 6.69 → 6.54 |
| Width 6 → 8 | 20 | 53.63 → 54.21 | 23.67 → 23.11 | 261 → 253 | 770 → 866 | 8.95 → 8.66 | 5.80 → 5.70 |

The last comparison added Yaraq, Rithwic, Kara, Glenden Wood, Cragstone,
Sabella, Hebian-To, Al-Jalima, Yanshi, Plateau Village, Khayyaban, Eastham,
Westwatch and Ithaenc to the six stops above. I repeated four timing sets
after scenery arrived mid-run. The wider groups used fewer calls in 16 of
the 20 turns. Thirteen turns ran faster. Standing still, the average frame
rates were 55.94 and 55.88. See `measurements/scenery-paired.json`.

**Where the triangles went.** I recorded the actual instance lists for
six camera directions at each of Arwic, Hebian-To, Nanto, Shoushi,
Sabella and Ithaenc. The six- and eight-block layouts submitted 22.82 and
28.32 million triangles. At both widths, 9,603,728 belonged to objects
whose spheres touched the frustum. The wider groups included 5.46 million
extra triangles whose spheres missed a plane by at least 10 m plus 10%
of their camera distance. This counts unbent geometry, before occlusion.

**What changed on screen.** At 20 stops I drew six frozen views apiece
in linear RGBA16F at 1280 × 720. The unchanged repeats matched exactly.
Changing group size affected 1,200 of 110,592,000 pixels by more than
0.01 in any channel, including alpha. In the separate six-stop pass above,
370 pixels crossed that threshold. Counting RGB alone gave 360, with
three over 0.1. At a wall in Arwic the highest contrast change was one
pixel in a nine-by-nine crop. At Ithaenc a small patch of leaves changed
brightness. I traced the pixel at (969, 121) through each draw. Two
transparent canopies at about 555 and 568 m landed in one group at
width eight and separate groups at six. The last surface to contribute
changed. The client keeps the original three-block sort boundaries for
blended materials. See `measurements/scenery-contours.json`.

**Plant shadows.** A single plant can now join an existing group with
the same material and render state. The preset determines whether a
group receives shadows. Separate placements also have a live distance
check at 80 m. I compared both ways of handling reception and the
camera visibility test at six stops. Holding the wind time fixed, 15
pixels out of 33,177,600 changed by over 0.01. Applying the group
settings to the separate plants produced the same count.

While shadow shaders were loading I found 44 placements with different
casting flags between widths six and eight. I tracked all 16 affected
draw objects. Every one was casting after the comparison. I also saw
two casting differences at Arwic in an earlier plant run that lacked
object identifiers. In a repeat, the one affected batch had a pending
shadow shader and was casting again by the final check.

### Keeping scenery steady when the camera moves

The GPU used to add a vertex to an instance position tens of kilometres
from the map origin. Rounding at that scale could move an edge by whole
pixels at arm's length. Instances now store offsets from a fixed regional
origin. The camera translation and the group translation combine in
double precision. An axis already near zero keeps zero as its origin.
The renderer also checks how each offset rounds when a wind or fade
shader adds the origin back.

At the same six outdoor stops I moved a camera by one eighth of a pixel
at the centre of the subject per step. I drew one solid and one cutout
shape at each stop over 32 frames each. I compared their coverage before
antialiasing to that of the individual mesh. The reference repeats
agreed. The two solid series differed from the reference at 7,506 and
39 pixel samples, the cutouts at 4,695 and 75. The updated version
reduced disagreements in all 12 sequences.

I also projected actual vertices on the GPU over 33 poses. The table
measures position error against double precision. A stalled step has no
measurable horizontal motion. For the last column I added a test point
one millimetre behind each vertex and counted equal view depths.

| Distance | Positions | Mean pixel error | Stalled steps | Equal depths |
|---|---:|---:|---:|---:|
| 2 m | 94,753 | 0.5507 → 0.0053 | 69,806 → 0 | 59,565 → 0 |
| 6 m | 130,779 | 0.1838 → 0.0019 | 60,186 → 0 | 81,807 → 0 |
| 24 m | 158,268 | 0.0452 → 0.0005 | 0 → 0 | 97,614 → 0 |
| 120 m | 160,479 | 0.0088 → 0.0001 | 0 → 0 | 99,330 → 0 |

This probe isolates arithmetic before depth-buffer quantisation.
Coplanar surfaces can still fight. The archive includes a frame
scrubber in `holtburger-motion.html` and numeric results in
`measurements/scenery-precision.json`.

### Cost of individual visibility checks in dense groups

I repeated the individual visibility experiment with the updated
scenery layout. This time I only enabled it for opaque groups above
two different triangle counts. The six outdoor stops each used four
54-frame stills and four 120-frame turns per setting. I changed the
order on alternate stops.

| Minimum triangles | Still FPS | Turn FPS | Calls in a turn | Triangles | CPU, ms | GPU, ms |
|---|---:|---:|---:|---:|---:|---:|
| Whole groups only | 51.01 | 49.20 | 290.1 | 1,100,694 | 10.97 | 6.62 |
| 16,000 | 49.78 | 47.36 | 290.0 | 574,852 | 11.83 | 7.09 |
| 48,000 | 49.27 | 48.97 | 289.2 | 755,499 | 11.28 | 6.82 |

The time columns measure the main world pass while turning. The
16,000-triangle threshold nearly halved the triangle count, with
little effect on the number of calls. Neither threshold improved
the average frame rate. I kept the check that can reject an entire
group. See `measurements/scenery-density.json`.

### Checking the parts of a building

A building group has a broad bounding sphere. A camera can look through
empty space between its long walls and still intersect that sphere. When
the sphere passes, the renderer now checks the individual boxes against
the six planes. It keeps the entire group on the first possible hit and
leaves 5 cm of extra room for rounding. The test uses the current object
transforms and visibility. Incomplete groups keep the original behaviour.

I took eight headings at each of 12 stops. In 96 frozen views the
building draws dropped from 1,676 to 1,410 for the camera. Across three
regenerated shadow maps they dropped from 5,490 to 4,540. Both the
unchanged repeats and the filtered draws matched the references for all
88,473,600 colour pixels and all 905,969,664 shadow depths.

I also switched the camera check on and off during eight live 90-frame
turns per stop. I kept the shadow cache active throughout. Across 4,320
intervals each way, average total calls went from 259.8 to 256.4. The
main world draw averaged 9.64 and 9.49 ms on the CPU and 6.12 and 5.99 ms
on the GPU. Overall frame rates were close at 54.18 and 54.23 FPS. One
Highlands interval included two world passes. Dropping that heading from
all eight turns there changed the difference by less than 0.01 FPS.
See `measurements/building-bounds.json`.

### Ordering and skipping opaque draws

Startup was overriding the depth sort setting with one depth band per octave. Restoring program and material order as the default keeps more objects on the same shader between draws. `?depthBandSort=1` restores the old order. I alternated both choices at Holtburg, Sanamar, Arwic, Shoushi, the highlands, Cragstone, Rithwic, the view above Nanto and Yaraq. Each stop used four windows per setting after warmup. I averaged the nine site results equally.

| Camera | Order | FPS | Mean p95 in ms | At least 50 ms | Calls | State-only setup calls |
|---|---|---:|---:|---:|---:|---:|
| Still | Depth | 48.36 | 26.36 | 8 / 4,572 | 419.9 | 62.2 |
| Still | Material | 50.44 | 25.68 | 1 / 4,572 | 419.8 | 28.2 |
| Turning | Depth | 44.66 | 30.41 | 22 / 6,480 | 419.3 | 70.7 |
| Turning | Material | 46.77 | 29.16 | 13 / 6,480 | 419.0 | 30.3 |

All nine turns were faster. The stationary view at Yaraq went from 57.13 to 56.27 FPS. A separate timer query for the multisampled world pass measured 6.88 ms GPU time for depth order, 6.18 ms for one band every four octaves and 5.90 ms for material order. These are means of per-site medians. In 54 frozen comparisons without multisampling, two pixels changed in RGB, with no change in alpha. Both stayed below the threshold in `measurements/depth-order.json`.

I also tested `?sceneryOcclusion=on` with material order. It checks padded bounds of opaque, stationary scenery against depth after the camera settles. The renderer discards the results on a camera change. No scenery was skipped on 865 changed frames. After settling, average calls fell from 419 to 375 but FPS rose only from 50.39 to 50.63. Five views gained speed. A moving occluder can briefly hide newly exposed scenery while the next query is in flight, so this stays opt-in.

In 27 frozen pairs this skipped 1,306 submissions and changed zero pixels without multisampling. At 4× MSAA I saw 737 changed RGB pixels, compared with 754 when drawing the unchanged control twice. See `measurements/scenery-occlusion.json` for per-view results and `measurements/visibility-windows.json` for intervals, calls and triangle counts.

I also tested rejecting whole scenery batches when none of their parts
could be on screen. At each of Shoushi, Arwic, Sanamar, Holtburg and
the Highlands, each side drew 472 stationary frames and 720 turning
frames. Checking individual instances cut about 21 draws per turning
frame and averaged 44.02 FPS against 44.21 FPS with it disabled.
Grouping the checks into 90 m cells saved 19 draws and about 132,000
triangles per turning frame, at 51.95 FPS against 52.80 in its own
control. I left both experiments out. See
`measurements/scenery-frustum.json` in the archive.

### Skipping a complete group before drawing

I tried a narrower check while building the lists for the camera and each shadow map. Three still checks the sphere around the whole group first. For unsorted regional scenery with cached bounds, the new check looks for one object that might be visible. It takes wind movement into account. Shear, an unknown deformation or an uncertain bound keeps the group. The renderer can skip the group for one light and still draw it for another. This uses the existing `staticEarlyOut` and `statBatchSphere` controls.

I visited 11 locations on two logins, reversing the order of the first ten on the second trip. I alternated the old and new checks in place for 300 frames on each side at rest and another 300 during turns at each stop. The first trip tried a general frustum hook. The table shows the second trip with the narrower hook, giving each site equal weight. Times include active measurement probes.

| Camera | FPS | Draws per frame | Triangles per frame | World submit, ms | World GPU, ms |
|---|---:|---:|---:|---:|---:|
| Still | 56.81 → 56.28 | 273 → 256 | 720,987 → 616,935 | 7.48 → 7.48 | 4.67 → 4.53 |
| Turning | 53.11 → 53.88 | 324 → 305 | 676,934 → 559,620 | 9.92 → 9.56 | 6.63 → 6.25 |

FPS varied. Two longer stationary repeats in Holtburg went from 56.06 to 56.78 and 56.96 to 58.21. In Sanamar the longer turns went from 56.97 to 54.44 and 57.15 to 57.51. I kept the narrower check for its lower GPU times and fewer calls across both camera modes. The speedup depends on what limits a given frame.

With the camera held, every one of 121,651,200 pixels in 132 colour and alpha comparisons matched. The candidate removed 2,047 draws and 14,615,512 triangles across those views. In a separate shadow test I used six light directions per site and froze the wind clock. All 38,928,384 shadow depth samples matched, including 3,353,532 with geometry. The shared scenery list needed 2,994 draws instead of 5,126. The comparison uses a clear value of zero with reversed depth. I repeated Fiun after correcting that value in the measurement. See `measurements/group-visibility.json` for both full runs, the 5,760 extra frames and the depth tests.

### Sharing scenery textures

The optional `?statArrayMerge=on` path tried to recover a model's wind settings using a surface ID. The client now carries the actual vertex effects and settings into the shared material. Compressed layers keep their mip levels, including during growth. If an upgrade is pending, the scenery keeps its live material. This lets its preview give way to the full texture without pinning a blurry copy in the pool. Both paths now clear pending markers on the corresponding cached variants. A texture swap that leaves the shader inputs unchanged can reuse the current program.

For each pass I visited Shoushi, Arwic, Sanamar, the view above Nanto and Holtburg. The two diagnostic runs used six angles at each site. I set the wind clock to 1.25 s, then 1.91 s, then 1.25 s again and compared the RGBA16F images. I also compared compressed CPU arrays with the source materials while the game was running.

| Check across five stops | With wind and mip fixes | Also defer preview admission |
|---|---:|---:|
| Live sources whose texture changed after admission | 175 | 0 |
| Compressed levels compared and matched | 2,998 | 3,141 |
| Bytes compared | 286,363,776 | 246,785,408 |
| Pooled wind draws bound to the animation clock | 1,209 / 1,209 | 1,102 / 1,102 |
| Changed pixels on returning to the same clock | 0 | 0 |

Textures count once per live source at each stop. Twelve weak references had expired in the earlier pass. All were available on the repeat. The comparison covers the levels retained at measurement time. The clock test checks for motion and repeatability within a run.

The corrected optional path averaged 548.8 calls and 38.1 FPS, against 552.4 calls and 47.2 FPS with it off in the preceding run. The regional static draws in five separate diagnostic views fell from 712 to 621, but additional CPU texture storage averaged 157.1 MiB. These were independent logins with different scene populations. **Keep this option off for normal play.** The archive includes both earlier trials and the revisions in `measurements/scenery-textures.json`.

### Distant terrain

The world atlas holds base terrain in layers 0–31 and roads in layer 32. Masking the decoded layer with 31 selected BarrenRock for roads. The fix keeps the packed-byte mask at the decode site and passes the complete layer to the atlas. At six positions above Holtburg the road fix alone changed 5,613 covered pixels.

The fragment shader also calculates gradients before branching and reuses identical atlas samples at the corners of a cell. Comparing the shader with and without reuse gave identical output over 2,870,554 covered pixels, including roads and mixed terrain. Each of three shaders ran in four 75-frame windows per view. GPU time for this draw went from 0.364 to 0.259 ms, using the median of the per-view medians. This uses the WebGL timer query on the world terrain mesh. The foreground terrain and clouds have separate costs.

The nearer terrain now hides a distant patch before submission when all 16 blocks and their 20 neighbors have terrain coverage above 127 in the shared byte texture. The test runs after the presence update. Moving the window, parking one block, crossing the fade threshold or changing the coverage of a diagonal neighbor can restore the patch in that frame. The all-edges setting keeps its strips. A fixed view 798 m above sea level already disabled this terrain layer.

I tested the whole-patch rule and a second prototype that also removed covered parts of a patch. Both matched the original at six headings in each of eight views. Across the 48 views, skipping whole patches saved 88 calls. Each GPU time below is the mean for the patch draws in 336 frames per setting. These are small changes within the terrain pass. The more complicated prototype saved at most another 0.010 ms per frame on average in any one view. The client keeps the original index buffers.

| View | Calls | GPU time in µs |
|---|---:|---:|
| Holtburg | 15 → 13 | 79.8 → 44.9 |
| Marsh | 5 → 4 | 44.5 → 11.5 |
| Overlook | 14 → 12 | 90.1 → 73.6 |
| Shoushi | 18 → 17 | 172.8 → 150.3 |
| Sanamar | 16 → 14 | 133.9 → 108.6 |
| Cragstone Falls | 4 → 2 | 20.4 → 1.2 |
| Fiun | 8 → 4 | 45.2 → 8.4 |

For a moving coverage check I flew the Hellcat 1.69 km north from Holtburg, reaching 69 m/s and 270 m above sea level. Across 1,248 sampled frames I compared each distant patch's visibility with the near terrain at the centre and four corners of every landblock in the patch. All 52,416 checks agreed, including 2,121 fully covered and 11,447 partly covered patch observations. The route crossed ten landblocks. I took five pictures along the way, so this run is excluded from the speed comparisons. The archive includes `repeat/flight-coverage.mjs` and `measurements/terrain-in-flight.json`.

### The ocean off Timaru

Three surfaces overlap in low flight. Detailed landblocks give way to cached patches and finally a coarser world grid. The cached patches now use the same sky cube, water settings, time and filtered swells as the world grid. All three tiers use the same frame of the cloud shadow with a soft transition at each cascade edge. A solid, sea-level fallback ring had also been drawing over the ocean from 2 km to 12 km. It now yields once the world grid is drawing and returns when that coverage ends.

I compared the fragment programs captured from `28178547` with the updated programs on the same geometry, cached albedo, camera, light and weather. Fourteen views off Timaru ranged from 85 to 639 m above sea level. I repeated eight of these views at two additional cloud coverages. Each of the 30 comparisons drew three terrain layers into a single-sample floating-point target with 32-bit floating-point depth. High uses a two-sample scene target. The isolated comparison excludes the fallback ring and postprocessing. The screenshots come from separate live logins, so clouds and sunlit patches move.

| Timaru measurement | Original | Updated |
| --- | ---: | ---: |
| Relative brightness step across 19,662 adjacent detailed and cached water pixel pairs | 17.63% | 1.39% |
| Relative brightness step across 18,258 cached and world water pairs | 7.09% | 0.72% |
| Coarse grid wins among 2,696,777 water samples shared with the finer patch | 114,500 | 1 |
| Vertical changes of winner inside that overlap | 161,008 | 2 |

Both pixels had over 98% water weight. The brightness statistic averages `2 × abs(Y1 − Y2) / (0.015 + Y1 + Y2)` in linear light, weighted by the number of pairs. I used the updated layer boundaries for both programs. The depth comparison replays both depth settings and counts overlap only where the two surfaces agree to 3 cm in elevation. Coarse terrain can legitimately win on sloping ground. On the 24-bit fallback the coarser draw now also yields exact depth ties to the patches drawn first.

The evidence archive contains `measurements/timaru.json` and the live readback script `repeat/terrain.mjs`. Its extra rendering and readback are excluded from the FPS runs.

### Ripples across the river

From above, the same highlights formed a grid on the water. I measured
the underlying texture with time held still at nine locations. For each
view I compared the image with copies shifted by 8 to 84 m in different
directions. The strongest correlation measures how easy it is to find a
repeat. The distant layer was almost a perfect copy of itself one tile
away. One distant marsh sample had too little open water for this test.

| Median peak correlation | Previous | Two waves | Four waves |
|---|---:|---:|---:|
| Detailed water, 9 views | 0.715 | 0.233 | 0.099 |
| World mesh, 8 views | 1.000 | 0.240 | 0.093 |

The four-wave version won all 17 comparisons. Both terrain shaders use
the same offsets in world metres. The second distant layer also keeps its
phase as it crosses a 24 m cell. Turning off surface drift removes both
changes to the moving texture. Across 54 captures with 22,239,578 water
samples, repeated draws and the water coverage mask matched exactly.

I reran the 30 Timaru views above with the earlier fix for overlapping
meshes, then added the new surface and foam. The average brightness step
at the first boundary changed from 1.116% to 1.118%, and at the second
from 0.427% to 0.428%. The world mesh won the same **one** sample among
2,696,777 shared water samples both times. The historical shaders won
111,894 of those samples in this run. The new patterns have very little
effect on the seams.

### Whitewater in motion

A pixel can cover several thin streaks viewed across a waterfall.
Sampling one point makes bright patches appear and disappear during
a pan. The filter estimates the area covered by the pixel in each of
the two moving textures. It attenuates fine noise first. Elongated
streaks can still resolve along the direction of flow.

I averaged 16 subpixels from the previous shader for each reference pixel.
The test compares the whitewater contribution before mixing in the pool.
It excludes edges where the single sample and the reference disagree
about the amount of available foam or the slope. I tuned the filter on
50 fixed crops and checked it on 16 moving sequences at Timaru,
Ithaenc, Sabella, Cragstone and a bend in the river.

| Test | Previous | Filtered |
|---|---:|---:|
| RMS opacity error, 7,681,823 fixed samples | 0.01372 | 0.00956 |
| Fixed samples with opacity error over 0.10 | 30,858 | 10,378 |
| RMS error in opacity change, 11,264,101 consecutive pairs | 0.01995 | 0.00859 |
| Pairs with error in the change over 0.10 | 86,827 | 8,850 |

For each moving frame the camera travelled 3.5 cm sideways and the clock
advanced by 1/60 second. Subtracting the change in the high-resolution
reference lets genuine foam movement count as correct.

Across nine more views the foam still moved with the height of the
water when only surface drift was disabled. With both `?waterScroll=off`
and `?waterWave=off`, all 18,662,400 comparisons of the filtered foam
were identical across time. Stationary foam can still look softer than
before. Disabling foam eliminated its contribution in every view.

I timed the isolated terrain draw into a 1920 × 1080 half-float buffer
in all six orders, with 72 GPU readings per variant per view. Across 17
views the mean of the view medians was 5.196 ms initially, 5.279 ms with
the ripple change and 5.386 ms with both changes. The additional detail
costs about 0.19 ms in this test. These timings exclude clearing,
postprocessing, readback and presentation.

The measurements are in `water-repetition.json`, `timaru-water.json`,
`foam-sampling.json`, `water-switches.json` and `water-timing.json`.

### Glare at Ithaenc Falls

The wall of water behind the tree at Ithaenc was so bright that it hid
the current. Switching off one light source at a time showed that colour
bouncing off the landscape caused most of the glare. The shader now reduces
that contribution above 0.012 linear luminance. It leaves the foam, sky
reflection and direct sunlight alone.

I checked seven views each of Ithaenc, Timaru, Sabella, Cragstone and a
river bend at 960 × 540. The seven Ithaenc views covered 703,548 pixels of
falling water. Mean linear luminance before tone mapping fell from 0.1000 to
0.0584. The share above 0.18 fell from 22.09% to 0.095%. The other sites
changed little. All 8,243,130 samples of level water stayed identical.
See `measurements/cascade-light.json` for the light switches and the
strength comparison.

### Keeping the top of a waterfall level

The shared normals near a sharp drop included part of the cliff below.
The shader treated the level shelf as falling water and used its height
to stretch the flow coordinates. At Ithaenc this covered the current
with a bright strip. The shader now checks the actual triangle in
undisplaced landblock coordinates. Water within about seven degrees of
horizontal uses level flow. The interpolated normal still determines
the streaks on a falling sheet. The normal used to shade dry ground is
unchanged.

I took ten views at Ithaenc, eight at Sabella and four each at Cragstone
and Timaru. I read the terrain alone at 768 × 432, advancing the water
by 1/60 second between poses in each sequence. The original repeats
agreed across all 41,803,776 samples. These are linear light readings
before exposure. The shelf sample requires at least 96% water coverage
and an interpolated normal whose vertical component is below 0.985.

| Location | Shelf samples | Mean luminance | Share over 0.18 |
|---|---:|---:|---:|
| Ithaenc | 8,830,701 | 0.1785 → 0.0649 | 40.03% → 4.03% |
| Sabella | 4,364,680 | 0.0128 → 0.0124 | 0.104% → 0.105% |
| Cragstone | 415,809 | 0.0223 → 0.0224 | 0.605% → 0.608% |
| Timaru | 841,062 | 0.0521 → 0.0515 | 1.490% → 1.494% |

Partly wet banks also changed. On steeper water 33 of 7,663,240 samples
differed, with a largest channel difference of 0.056. The largest change
below 0.1% water coverage was 0.00019. In close views the underlying
foam pattern is still visible. I kept the existing texture and movement
on the pool. See `measurements/waterfall-lips.json`.

### Local water reflections

`?waterPass=on` enables screen-space reflections on terrain water.
The browser default stays off. The original pass tried to bind the 2D
environment atlas as a cube, producing WebGL error 1282. After giving
the preview a valid sky cube, I compared its sea-level plane against
the incoming HDR colour on each frame. Putting the plane 5,000 m below
sea level changed zero pixels at all nine stops.

The terrain now marks visible water and the ripple slope along the
view direction while the composer is drawing. The post pass substitutes
local scenery for part of the sky reflection. It leaves the original
sky in place where the ray misses or exits the view. Steep falls and
shoreline transitions use the terrain's existing shader. In a sealed
dungeon the whole pass, including the buffer swap, is skipped.

| 1280 × 720, High | RGB pixels changed by plane | Changed with mask | Median GPU time |
|---|---:|---:|---:|
| Mud | 921,600 | 0 | Skipped |
| Catacombs | 622,880 | 0 | Skipped |
| Drudge Hideout | 519,297 | 0 | Skipped |
| Desert | 769,349 | 0 | 0.039 ms |
| Holtburg marsh | 0 | 17 | 0.079 ms |
| Cataracts of Sabella | 0 | 164,286 | 0.114 ms |
| Timaru Dam | 526,371 | 113,566 | 0.134 ms |
| Cragstone Falls | 0 | 44,775 | 0.108 ms |
| Fiun shore | 644,556 | 1,599 | 0.085 ms |

I used separate visits for the two versions. Each comparison uses
the same frame for input and output. The figures measure how much of
the image the stage touched. They do not score reflection quality.
Two additional low angles at Fiun included the iceberg and a floe.
Across all eleven views, only fully marked water changed. All 9,007
partially marked pixels kept their RGB. Each active view has 144
timer samples. Another 200 frames moving around the iceberg measured
0.139 ms median and 0.144 ms at the 95th percentile for the water stage.

Repeat with `HB_WATER_PASS=on` and the archive's `repeat/water.mjs`.
I checked the mask at 8× MSAA and repeated four cameras with
`HB_MSAA=0 HB_REVERSED_Z=off`. The GPU smoke test in
`harness/glsl_smoke/terrain_water_smoke.mjs` also covers a red wall
reflected in a pool 30 m below and 280 m above sea level. With both
depth encodings the GTX 1080 reflected the wall in 1,722 pixels and
SwiftShader in 1,723. Dropping the cube or supplying a 2D texture gave
zero changes. Restoring the cube reproduced the original counts.

### Foliage and grass

At Shoushi I found triangles in tree setup `0x020002D7` that occupied the same space and used the same cutout and UVs but had different normals. Which one drew last changed the lighting. The duplicate check now runs when preparing double-sided wind foliage. It preserves different UVs, unresolved textures, other levels of detail, transparency and overlays. In this setup it removed 25 of the second surface's 48 triangles. It leaves the original geometry available to other users.

To isolate depth ties I froze the scene and reversed opaque draws within matching render orders. In eight Shoushi views, 4,146 pixels crossed the threshold in the first trial. Removing the coincident faces brought that to 6. The second trial went from 4,151 to 10, while a new login with the fix installed had one such pixel. Repeating each order gave zero. In a separate close view, 14,190 pixels differed by more than four 8-bit levels in at least one channel before the change and 167 after. These are order sensitivity tests. They cannot count every flicker in motion. See `measurements/canopy-faces.json` for the thresholds, cameras and follow-up views in Cragstone and Yaraq.

In the original particle distance test a shrub about 77 m from the camera measured nearly 49 km away. The particle manager now transforms the attachment point from the static group's AC coordinates into the camera's world coordinates. The simulation still uses the local attachment. Pollen, fireflies and falling leaves start up to 48 m before their draw radius and retire 96 m beyond it. Scripted bursts and blocking effects keep their original lifetime.

I rendered the 372 setups that had a single automatic pollen or wind tag, then checked the silhouettes, cutouts, nearby placements and available names. The catalog now excludes 188 false pollen tags and 49 false wind tags, including architectural parts. It keeps ambiguous models and authored combinations. `measurements/foliage-models.json` identifies the reviewed overrides.

In three logins I visited Shoushi, the nest, Drudge Hideout, Holtburg, Arwic, Sanamar, Nanto South Camp and Black Death Catacombs. Each census followed 144 timed frames. The table sums eight snapshots. Slots count the particle storage attached to resident emitters. Active emitters passed the manager's visibility checks.

| Static particles | Original | Correct positions and lifetimes | Plus catalog corrections |
| --- | ---: | ---: | ---: |
| Resident emitters | 22,043 | 1,814 | 1,757 |
| Allocated particle slots | 218,640 | 16,291 | 15,772 |
| Active emitters | 75 | 113 | 105 |
| Mean of eight median manager times | 1.43 ms | 0.85 ms | 0.82 ms |

Sanamar went from 8 active emitters to 25. Shoushi kept 21 while its resident slot count fell from 42,374 to 864. The manager time measures CPU work inside the static particle update. The three sessions had different weather and streaming activity. Use `?foliageResidency=off` to isolate the effect of the lifetime change. `?foliageParticleRadius=0` disables the radius limit.

Grass now uses the height extrema and surface codes of the terrain cells touching each patch. I compared the candidate with the previous landblock bounds in the same camera frame, rendering just the grass into a 1280 × 720 target. At 11 stops with three views each, submitted instances fell from 1,141,704 to 500,760. All 746,849 covered pixels matched in RGB. Another 13 orbits near Nanto matched on 632,316 covered pixels. The measurements compare culling with the blade shader held constant.

Closer views split each wide grass card into tapered leaves. The gaps close as the leaves approach pixel size. At the 11 follow cameras I timed the four grass draws with GPU queries in both orders, 92 frames per variant at each stop. The mean of the site medians was 0.158 ms originally, 0.124 ms with the new bounds alone and 0.133 ms with the new leaves too. Shoushi and Yaraq cost an extra 0.037 and 0.007 ms respectively. The other nine stops improved. The per-frame samples are in `measurements/grass.json`.

The first version of the tapered leaves had hard edges. With the view panning by one fifth of a pixel per frame I counted brief flashes in an isolated grass mask. A flash is a jump of more than 200 levels in the red channel followed by a return to within 40 of the original value. Over seven Nanto views and 77 intervals, wide cards averaged 9.0 flashes per interval, hard cutouts 31.8 and the final multisampled cutouts 9.4. The last two variants covered nearly the same area. On the follow camera this cost 0.008 ms extra per frame, with no measurable change at two close cameras.

On multisampled targets where ambient occlusion needs the grass mask, sample coverage now shapes the blade edge. The covered samples still write zero alpha for the occlusion pass. On single-sample targets or without the mask, the shader uses ordinary cutouts. A fresh login exercised 44 target and marker combinations at four orbits. Every orbit returned to the same coverage on switching back to two samples, without adding programs after the first switch. See `measurements/grass-motion.json`.

### Model loading

The surface classifier uses a lookup table of normalized channel values. Classification needs only the first pass. Callers requesting full statistics still receive standard deviations. In a WebAssembly test using 556 live surfaces (27,072,135 pixels), all statistics and material classifications agreed with the previous code. A separate timed subset of 77 larger textures took 29.09 ms per megapixel for full statistics followed by classification and 3.05 ms for direct classification. The harness kept the full stats observable in the first arm. These are function timings.

Architectural trim uses an early size and sidedness check. The size test includes the actual part transform. Testing all 15,318 local graphics objects skipped detailed topology work for 12,480 in their original orientation. A second pass rotated and translated each object. Both checks reproduced every gate decision and all 698,728 trim triangles in the same order, with identical parent IDs, coordinates, UVs and normals. The native identity pass took 566 ms, down from 1,565 ms, excluding DAT decoding.

Animation prefetch reads setup and part headers, including swapped parts. The final model build constructs each mesh. Temporary texture or palette misses leave displacement data eligible for a retry. With `gfxSubdivLevel=0`, only the structural trim runs. The shader's normal maps are independent of this setting.

I replayed 306 captured model requests from Sanamar, Shoushi, Nanto South Camp, Drudge Hideout and Black Death Catacombs on two separate logins. The comparison covered 5,946 parts, 7,414 animation frames, 134,375 triangles and 7,434 surface slots. Temporary IDs changed on 192 requests because they depend on load order. After resolving the aliases, every model, frame and surface digest matched, with zero missing parts. The surface checks included material properties and 210,791,232 pixels of decoded textures, counted once per distinct combination at each site.

I repeated all 306 requests with the final WebAssembly build. All 5,946
parts were present again. Animation, geometry, material and decoded
pixel hashes matched the verified build at all five stops. Temporary
surface IDs differed on 192 requests. The comparison resolves them to
their actual textures. See `measurements/actor-parts.json`.

The first trial illustrates why the level check matters. Correcting cold texture misses without that check caused an existing dependency walk to populate hundreds of unused height fields. During a 30-second flight, the profiler attributed 3.88 seconds to this step, including 1,075 ms of a 1,132 ms frame. Removing that redundant work kept the main instance's height field count at zero on High. A manual check can read `gfx_relief_diag()` from the already initialized web module. Check both `subdivLevel` and `heightFields`.

### Preparing groups of actors

The client used to build and discard a default pose for each model when gathering the files for a group of spawns. The optional second argument to `fetchEntityAnimationKeyframesBatch` now lets the client stop after finding those records. Individual spawns still build their own appearance. Calls without the option return their usual batch, including repeated entries.

I visited eight stops with the new client. It made 11 automatic batch requests. In a separate check at each stop I selected up to 64 distinct models present, added two repeated entries and checked a normal batch on both sides of a request for records alone. I also compared the distinct models with ordinary single requests. Both comparisons matched at every stop. The batch check included 303 entries, 2,301 meshes, 63,738 triangles and 6,590,693 bytes of typed arrays. These were rest poses with no moving frames or animation hooks. The moving model check above uses different requests.

| Location | Models | Full batch, ms | Files only, ms |
|---|---:|---:|---:|
| Sanamar | 28 | 6.80 | 0.60 |
| Holtburg | 37 | 10.95 | 0.90 |
| Drudge Hideout | 29 | 9.30 | 0.80 |
| Olthoi nest | 14 | 3.50 | 0.50 |
| Nanto | 17 | 3.05 | 0.40 |
| Shoushi | 35 | 9.20 | 0.90 |
| Arwic | 64 | 22.10 | 1.35 |
| Sanamar on return | 63 | 22.80 | 1.50 |

The table uses 24 pairs per stop after two practice pairs. I alternated the order in blocks of four, using the distinct models and timing each warm request through disposal in the browser. The median of the eight site medians fell from 9.25 to 0.85 ms. Network waits, the final build for each character and rendering are outside this measurement. The raw pairs and byte counts are in `measurements/actor-warmup.json`.

### Seeing the player after login

In Sanamar, the player waited for a distance-based model choice on every control login. At that point the camera was close enough for the full model in all six controls. The moving camera already kept that model on the local player. The client now applies the same rule at spawn, including a cold login. NPCs and other players retain their distance checks.

I alternated the order within each pair of fresh logins. Both clients used automatic sky generation, native ground masks and the same outfit. Each version had six logins with 84 actors each. All 17 outfit surfaces loaded every time, including 14 custom textures decoded on the main thread and three others on the worker. The two decoders can run concurrently.

| Median | Check distance | Full local model |
|---|---:|---:|
| Waiting for the distance check, s | 5.26 | 0.00 |
| Sky pipeline ready, s | 9.52 | 9.41 |
| First ground draw, s | 8.44 | 8.64 |
| First player draw, s | 16.08 | 12.57 |
| Actors present after 15 s | 25.0 | 35.0 |
| Last actor enters, s | 20.88 | 20.22 |
| Callback rate, 10–30 s | 13.35 | 13.85 |
| p95 interval, 10–30 s, ms | 211.9 | 209.5 |
| p95 interval, first ten seconds after arrival, ms | 196.9 | 325.8 |

The slowest login using the full local model took 18.32 seconds to draw the player, compared with 17.34 seconds in the slowest control. The median improvement does not rule out slow individual logins.

The times start at navigation except for the duration of the distance check. Arrival requires the ground, player and sky. The two p95 rows measure browser animation callbacks. With earlier arrival, the first ten seconds include more of the long pauses as the remaining scene loads. The same-clock window shows that shortening the wait for the player did little for frame pacing.

A separate trial let the player enter the scene without waiting for shader preparation. Across three logins per arm, the first player draw took a median 15.48 seconds with the wait and 16.68 seconds without it. I kept the shader wait.

### Player priority before the position arrives

The player ID sometimes reaches the client before either position used for a distance check. The animation request could then sit behind a crowd of nearby NPCs. In a separate set of 16 logins, nine missed priority. The median first player draw was 19.56 s for those nine and 12.55 s for the other seven.

To isolate that race I ran four fresh Sanamar logins per version, changing the order each round. The control treats the position as unknown for the initial player animation request. The other versions use the local player ID to prioritize the request when streaming priority is enabled. Remote actors retain their distance rules.

| Median | Missed priority | Player ID | Also prefetch palettes | Also move textures to front |
|---|---:|---:|---:|---:|
| Texture queue wait, ms | 3,653.2 | 0.1 | 0.1 | 0.1 |
| First player draw, s | 18.99 | 12.09 | 11.83 | 12.01 |
| Actors present after 15 s | 26.5 | 38.5 | 33.5 | 34.5 |
| Last actor enters, s | 20.00 | 20.95 | 20.29 | 20.69 |
| Callback rate, 10–30 s | 14.5 | 13.2 | 14.4 | 14.2 |
| p95 interval, 10–30 s, ms | 206.1 | 216.7 | 191.5 | 215.1 |

I kept the ID check. Its benefit depends on which message arrives first. An earlier player draw also brings some work forward, and the callback rate dropped in this window. All 16 runs produced the same 17 surfaces and the same 4,030,720 bytes of decoded appearance data.

Two earlier sets of 16 logins compared palette prefetch, reducing the priority of distant NPCs, and moving the three base surfaces back to the main thread. Deferring distant actors left just 16.5 actors present at 15 s versus 31.5 with the same palette settings and normal priorities. Fetching all surfaces on the main thread did not consistently improve the first player draw. The client still shares that work with the texture worker. It keeps the last model assignment for each part before issuing requests so superseded models do not load.

### Terrain startup and texture packing

At Nanto South Camp I logged in five times in A–B–B–A–B order. The only change was whether the first landblocks and the preview shared the pending atlas build. Each scene used the local RGBA8 fallback, 33 layers of 1024 × 1024 pixels. I held weak references to the texture and buffer from each build and forced collection before counting them. All five runs had 145 terrain materials.

| Terrain startup | Independent builds | Shared build |
| --- | ---: | ---: |
| Distinct buffers still held | 9, 9 | 1, 1, 1 |
| Pixel data retained per login | 1,188 MiB | 132 MiB |
| First build start to last texture ready | 7.89 s, 6.26 s | 1.72 s, 1.87 s, 3.63 s |

The 1,056 MiB saving is CPU backing storage for this particular RGBA8 path. Compressed terrain already shared the large BC7 build, and which tiles load together depends on spawn location. A failed shared build is retryable. Each landblock still resolves its own LOD settings and centre. The time interval includes waiting on tile data and overlapping work. It measures one stage of login.

I traced later material packing over nine visits, ending with return trips to Holtburg, Sanamar and Nanto. In the original release path, the renderer could drop an uploaded normal or height map before a pool needed it. Worker-generated maps have no identical source in the main-thread DAT memo. That path now keeps their pixels. Other eligible textures can release their CPU copy after an exact source check.

| Nine-stop diagnostic | Prior release | Release disabled | Updated release and shared terrain |
| --- | ---: | ---: | ---: |
| Layer packs, including repacks | 310 | 318 | 308 |
| Expected normal unavailable | 129 | 0 | 0 |
| Expected height unavailable | 112 | 0 | 0 |
| Median browser backing storage after collection | 2,238 MiB | 2,398 MiB | 1,372 MiB |

Those are three fresh sessions with slightly different streaming schedules. Retaining the needed pixels costs memory. The final column includes both changes. The browser numbers are Chrome DevTools `Runtime.getHeapUsage` backing storage on the main isolate. They exclude dedicated GPU memory.

Separately, I ran both packing algorithms on the same 158 live Nanto materials. All 66,716,932 output bytes, return values and layer counters matched. The new loop reads matching planes in place and resizes the others with per-column indices. Median total CPU time over eight paired passes fell from 460.3 to 199.3 ms, spread across groups with a frame between them. Growing a 256 × 256 array from 64 to 128 layers took 26.45 ms versus 60.15 ms by copying the prefix once and filling only the new layers. Raw timings and atlas hashes are in `measurements/atlas.json`.

### Sky and terrain at login

I ran a separate series of fresh logins on the Sanamar platform. High quality, 1280 × 720 and the local GTX 1080. The installed terrain has 33 colour layers at 512 × 512 and no higher-resolution material pack. The terrain builder now keeps that size when the quality preset requests an upgrade that would only interpolate the same pixels. The CPU atlas occupies 33 MiB before mipmaps, down from 132 MiB for one shared build. Higher-resolution packs and explicit size settings still take priority.

In the first series I profiled 20 logins. With automatic sky generation, the median time in the atlas builder fell from 668 to 106 ms. With the sky files loaded on the main thread, it fell from 887 to 95 ms. Four logins per version. A further four used the texture workers for sky files. In an isolated browser comparison, all four decoded sky textures matched the reference loader, including the half-float data. Two reads through the workers had longest timer gaps of 36.5 and 41.5 ms. Two through the direct loader had gaps of 592.7 and 537.4 ms. This measures the effect on the page while loading, separate from how long the download takes.

The second series recorded actual draws. The first three columns of time measure from navigation. The combined column uses the last of the three milestones on each login, then takes the median. All times are seconds. The original used the larger atlas. The three alternatives used the native-size atlas. Four logins per version.

| Sky preparation | Pipeline ready | Terrain | Avatar | All three | Sky work including waits |
|---|---:|---:|---:|---:|---:|
| Original | 47.96 | 15.16 | 14.05 | 47.96 | 41.43 |
| Idle callback with 80 ms timeout | 8.27 | 14.79 | 15.60 | 15.64 | 2.80 |
| Microtask per step | 8.89 | 18.40 | 18.48 | 19.29 | 1.34 |
| Download files and use workers | 10.84 | 18.72 | 20.27 | 20.27 | 4.11 |

The generator waits for the browser between steps. The longest gap between consecutive steps had a median of 31.48 s in the original and 0.76 s with a timeout. An occupied main thread can still delay an idle callback. The timeout applies to the sky generator only. Other features get the browser's own scheduler and cancellation. Automatic generation saves 7,707,605 bytes in EXR downloads. Low bandwidth holds automatic generation until the game has entered the world. Three more logins covered the hold, explicit generation and file loading without workers.

The sky arrives sooner with the revised schedule. The avatar alone took longer in this sample. Median animation callbacks per second in the first 22 s after entering the world went from 7.73 to 7.86, with substantial pauses as assets arrived. The results describe startup on this host. See `measurements/startup.json` for all 39 sessions and the texture checks.

### Compiling the sky programs earlier

I tried two changes to shader timing on the Sanamar platform with automatic sky generation. The first prepared the material that draws the sky. The second linked the atmosphere generator programs before their first use. Each version occupied each position once across four blocks of four cold starts. The table gives medians. The wait column sums the time spent querying active uniforms when using each linked program for the first time. This can include earlier work in the graphics queue.

| Preparation | Wait, s | Ground, s | Player, s | Player and ground after entering world, s | First ten seconds, FPS | p95 frame interval, ms | Intervals over 200 ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| Existing timing | 2.76 | 8.75 | 14.85 | 10.82 | 12.0 | 226 | 9 |
| Sky material | 2.37 | 8.72 | 14.69 | 11.19 | 10.6 | 250 | 10.5 |
| Generator programs | 2.50 | 8.74 | 13.51 | 9.56 | 9.9 | 293 | 10.5 |
| Both | 2.03 | 8.47 | 14.43 | 10.96 | 12.8 | 243 | 10.5 |

Ground and player are first draws measured from navigation. The ten seconds start once both have appeared and the client is ready. Rates count animation callbacks while the surroundings continue loading. With both changes the median longest gap in that window fell from 555 to 393 ms. The p95 and the count of long intervals got worse. I kept the existing timing. The improvements to sky scheduling and ground textures were active throughout these trials. See `measurements/sky-programs.json`.

### Nightfall and cave reflections

A lighting change could pause the whole scene. The first sky capture and the light inside a sealed dungeon used 256-pixel cube faces. The periodic outdoor update used 128 pixels. Three includes the resulting reflection atlas height in each lit material's shader key. A change from 1,024 to 512 rows triggered new shaders and a texture replacement.

The client now uses **128 pixels** for all three paths. This keeps the 384 × 512 atlas and the original outdoor reflection resolution. The dawn, daytime and night samples below use the same raw water texture. No reflective objects were removed.

| Six fresh logins, two per setting | Original | Fixed 128 | Fixed 256 |
|---|---:|---:|---:|
| Shader programs with a changed atlas height | 138 | 0 | 0 |
| Median longest frame during first night changes | 677.5 ms | 34.3 ms | 38.6 ms |
| Largest such frame | 1,046.5 ms | 78.9 ms | 40.5 ms |
| Median GPU time for final outdoor filtering | 7.63 ms | 5.72 ms | 13.09 ms |
| Median GPU time on entering the cave | 49.99 ms | 16.83 ms | 26.90 ms |

Each visit changed the sky to 02:00 in Sanamar, went through Drudge and repeated the change in Arwic. Each measurement includes two full camera turns. The largest interval with fixed 128 occurred during the turn. Before the turns began its longest night-change interval was 34.4 ms. The first daylight orbit can still expose textures that haven't reached the GPU. The **When the light changes** chart separates these events.

I held the scene, shadows and time still and compared captures at both sizes over eight headings at four stops. On 29,491,200 pixels before postprocessing, the largest mean absolute difference per RGB channel was 0.224 of an 8-bit step after sRGB encoding. The highest single-channel difference was 21 steps near dawn. At night and in Drudge the maximum was one step. All 32 full-precision repeat controls matched. See `measurements/sky-reflections.json`.

### Updating the same reflection texture

For the periodic outdoor update Three can write its filtered cube into an existing target. This avoids a temporary texture and a full image copy. The initial sky, cave and immediate refreshes use a scene capture with different filtering. They still need a separate target. The client also checks the current environment, format, dimensions and GPU allocation before writing in place.

After the six logins I timed 48 updates per path in Sanamar. Reuse changed median GPU time from 4.80 to 1.54 ms and CPU submission from 0.60 to 0.40 ms. These timings isolate filtering and copying. They exclude capturing the sky. The complete floating point atlas matched the copy path twice at each of four lighting settings. The `direct` section of `measurements/sky-reflections.json` contains the samples.

### When the sky cannot load

A visible world could still time out during login if the atmosphere module or its lookup tables failed. Two old sessions entered the world, drew objects and showed an error around 93 seconds after page start. Other systems were still waiting for the first usable scene. I moved failure handling to the start of sky loading. The client now tells those systems that the scene is ready after setup and a successful fallback frame. A failed connection or a renderer error still needs attention.

The direct render path also sent linear landscape colours straight to the screen. This made the ground nearly black. When the sky is unavailable, the client now renders through a colour target and applies exposure and display encoding. It uses the landscape fog colour and sunlight for the sky backdrop. Clouds and atmospheric effects require the full sky.

In separate Sanamar logins, a rejected table load reached ready at 4.97 seconds, a missing runtime at 5.48 and a missing sky module at 9.10. Loading everything normally took 9.13 seconds in this set. The faulty sessions each had zero unhandled promise rejections. Two patches of ground had median brightness 3 and 3 on an 8-bit scale with the old direct path, 41 and 38 with the new one and 55 and 59 with the full atmosphere. The player sample measured 15 with either display path in the updated client.

I also followed both lighting paths from Sanamar through Nanto, Drudge and Holtburg and back to Sanamar. The captures had an active sun map outdoors, no WebGL errors and no failed shader programs. The **Daylight** gallery shows the missing-sky case. See `measurements/sky-failure.json` for the failure cases and exposure trials.

At Holtburg I could still see a white strip on the hill behind the roof. In the fallback draw the fog reached a brighter colour than the sky before exposure. I matched their input colours during that draw and restored the scene's original fog afterwards. Custom skies and environment colours keep their own settings. The 203 by 46 pixel strip at (52, 126) had 1,291 pixels above 210 on all three channels before the change and zero after. I also checked Holtburg at night, Sanamar in daylight and darkness, and the sealed Drudge room. All five views restored their fog and render target, with no graphics errors. The crystal and other effects kept moving between captures.

### Loading the sky files

With `?atmosphereLut=load` I tried starting the EXR module sooner. The same 7,707,605 bytes came from the local server in 16 fresh logins at Sanamar. I rotated the order so each variant ran in each slot once. The last two columns describe browser frame callbacks in the ten seconds after the sky, terrain and player were ready.

| Preparation | Sky work, s | Pipeline ready, s | Player, s | Callbacks per second | Intervals over 200 ms |
|---|---:|---:|---:|---:|---:|
| On demand | 4.81 | 10.58 | 15.94 | 9.4 | 9 |
| Static import | 2.85 | 9.51 | 15.80 | 11.6 | 9.5 |
| Static import and early decoder setup | 2.28 | 8.80 | 16.46 | 13.1 | 8.5 |
| Static import with texture workers disabled | 2.04 | 8.19 | 15.64 | 6.8 | 18.5 |

These are medians. File transfer times also varied, and low-priority analysis shared the host in some runs. Disabling texture workers affected all textures. The static import would bring the EXR decoder into the default startup path even when generating the sky locally. I kept the loader on demand. See `measurements/sky-files.json`.

### Ground layers at login

I logged into Sanamar 12 more times with the idle timeout and the 512-pixel colour layers. The first nine requests in a typical login all needed the same terrain layers. The loader now shares each unfinished read and can start reading independent layers together. Median calls into the detail texture source went from nine to one. A call may hit cached data, so these counts do not measure network traffic.

| Four logins per version | Layer preparation | First ground | First player | Ground, player and sky |
|---|---:|---:|---:|---:|
| Serial | 8.73 | 14.38 | 14.50 | 15.28 |
| Concurrent, shared | 3.51 | 8.97 | 15.45 | 15.45 |
| Shared with full-size weights | 3.35 | 8.79 | 15.33 | 15.33 |

Medians in seconds. Preparation starts with the first layer request. The remaining columns measure from navigation. The ground appeared sooner. The player appeared later in this series and the combined result changed by only 54 ms. See `measurements/terrain-startup.json`.

### Detail along paths

All eight blending masks had identical red, green and blue channels and fully opaque alpha. Storing a single channel keeps all 2,097,152 original weights in 2 MiB before mipmaps, the same space as four channels at half the resolution. I compared each weight with the source in the live client. All matched. The median elapsed time in the mask builder fell from 1,931 to 32 ms, including time yielded to other work.

I revisited Sanamar, Arwic, Nanto, Yaraq, Holtburg and Shoushi. For each of 28 views I rendered the original textures, the new pair, and each change on its own. A wall filled much of one close-up in Arwic. I kept that view in the totals. I compared linear half-float values with the camera and simulation held still. Repeating the same setting within a comparison gave the same pixels every time.

* The full change increased the sum of absolute local luminance differences by 17.6% over changed pixels. I used the four nearest neighbours. This measure includes noise. Most of the change came from keeping the original colour samples.
* With just the weight change, 3,011,367 pixels changed out of 25,804,800. The largest absolute luminance difference was 0.00254.
* I timed the ground draws separately for 3,720 frames per setting in seven panoramas and two street views. The median of the nine median GPU times was 1.907 ms before and 1.949 ms after. Pooling all 3,720 frames per setting instead gives medians of 1.938 and 1.937 ms. The small differences vary by location. I count the gain as detail, memory and load time.

See `measurements/terrain-weights.json` for the mask checks, pixel counts, camera poses and individual frame timings.

Extra detail can make small camera movements more visible. In six Sanamar views I sampled a grid of 16 subpixel offsets. The largest increase in the RMS luminance change for a quarter-pixel step was at 19 m. It went from 0.000635 to 0.000900 in linear light, while local contrast rose 40%. In the 75 m view the change was under 1%. The shipping camera and anti-aliasing can alter how that looks in motion. See `measurements/terrain-jitter.json`.

### Repeating texture edges

The original filtering left a line through the ground beside a stone in Sanamar. It followed the same world coordinate in every view, even with shadows, detailed lighting and the road overlay disabled. The shader had wrapped the texture coordinates at 12 m. The texture sampler still stopped at the last texel, so the filter jumped to the first texel in one step.

The base colour and surface maps now repeat within each array layer. A filter can reach the opposite edge of the same image. Array layers remain separate. Cell-specific blending masks still stop at the edge. I verified the material settings in the uncompressed, normal and BC7 constructors. Live runs used the installed uncompressed colour layers.

I pointed the camera straight down at 18 tile boundaries in Sanamar and drew just the terrain. At each boundary I measured 480 pairs of neighbouring pixels, perpendicular to the edge. The colour step is twice the sum of the absolute RGB differences divided by the six channel values summed together plus 0.03. The table gives the median of the 18 means. The last column uses nearby pixels 16 to 30 pixels away in the original draw.

| Camera height | Clamp | Repeat | Nearby |
|---|---:|---:|---:|
| 1.4 m | 0.2004 | 0.0226 | 0.0172 |
| 5 m | 0.2046 | 0.0696 | 0.0551 |
| 18 m | 0.2085 | 0.2085 | 0.1458 |

Both close views improved at every location. At 18 m the pair usually spans more than a texel and the median was unchanged. I also tested the 33 installed colour layers on both axes at nine mip levels. At 1/16 of a texel separation across the wrap, mean absolute RGB channel difference went from 0.01530 to 0.00095. All 811,800 control channels beyond reach of either edge matched exactly.

GPU medians on 376 frames per setting and camera went from 1.858 to 1.797 ms on a turn and 1.642 to 1.640 ms at street level. I saw no material cost in this sample. See `measurements/terrain-repeat.json`.

### Lighting across terrain edges

A corner can belong to four landblocks. Blending two at a time made the last-loaded neighbour determine its lighting. The stitcher now averages the original normals from every available block at that vertex in a fixed order. It restores the surviving normals when a block leaves and updates the slot actually drawn by the terrain batch. Returning an old texture to the pool leaves any newer owner of the same location alone.

I used the Rust `retail_land_normals` calculation and the installed 24 m height grid to load and unload 1,452 landblocks. Each of 12 sites used an 11 × 11 square. The table counts disagreements between stored normal bytes at matching edge vertices. The checks include endpoints on each edge. The loading and eviction tests include repeated comparisons after every nine resident blocks.

| Stage | Points compared | Before | After |
|---|---:|---:|---:|
| Loading | 107,442 | 8,612 | 0 |
| All present | 23,760 | 2,422 | 0 |
| Eviction | 107,559 | 10,589 | 0 |

A separate four-block test covered all 24 arrival orders. Every order had at least one disagreement at the fully loaded corner before the change. All 384 normal comparisons across arrival and eviction matched the reference after the change. These measures cover the lighting strip used by the bevel, separate from the shape of the ground. See `measurements/terrain-borders.json`.

### Hills at sunrise and sunset

The shader was reading columns 36–44 of a ground texture just 36 columns wide. At low sun the hills cast no terrain shade. At night the invalid read on this GPU also darkened the ground, including ambient light. Other drivers can return different values for those reads.

The live sun path I measured runs east to west. At each ground vertex the client now checks eight 24 m steps each way for the steepest rise. It puts the sine of each angle in the two spare channels beside the normal. One linear lookup gives both values. The stronger of the terrain and cascade shadows wins on the retail sun term. A low sun eases the effect in and out. An overhead sun or a dark night needs no lookup. This models the relief within 192 m and fades for custom sky directions well off the east–west axis. Use `?terrainHorizon=off` to turn it off.

I checked 157,464 directions on the installed height grid. Every byte matched the reference and 562,284 shared values agreed during loading and eviction. Live, I checked Arwic, Holtburg, Sanamar, Ithaenc, Nanto and Sabella twice per time of day, using a view of the valley and one centred on the character. I reset the ground light tick after advancing the local clock and checked the actual light direction. An earlier Sabella pass with a stale light is excluded.

| Local hour | Views with hill shade out of 12 | Pixels changed | Over 10% darker |
|---|---:|---:|---:|
| 6.32 | 10 | 1,434,668 | 599,457 |
| 20.65 | 11 | 1,243,601 | 628,880 |
| 13.5 | 0 | 0 | 0 |
| 2 | 0 | 0 | 0 |

The table compares the horizon term off and on in frozen 1280 × 720 linear half-float renders. The last column counts reductions over 10% for control luminance above 0.003. Repeating the control changed zero pixels. A separate comparison against the old shader showed 5,714,330 night pixels gaining over 10% by the same rule. I found no differences in 57,024 shared-edge checks or 1,122,336 bytes compared with the backing arrays for the active terrain batch. These include repeated locations.

The main ground pass stayed at one draw. In twelve paired runs at the low sun angles, the median of the per-run GPU medians was 2.004 ms before and 1.999 ms after. Pooling 7,848 samples per version gave 2.026 and 2.032 ms respectively. The frame rates were 54.48 and 53.89 FPS across the same runs. I see no convincing speed difference. See `measurements/terrain-horizon.json` and `repeat/terrain-horizon.mjs`.

### Per-frame terrain work

An effect registration used to put a group in the scene even when it had no meshes. The renderer now creates it on first use. Before changing this I alternated between attached and detached empty groups in the same live scene. Each row uses 460 frames per setting. The timing is for the entire scene matrix update.

| View | Empty groups | Visible | Before, ms | Detached, ms | FPS before | FPS detached |
|---|---:|---:|---:|---:|---:|---:|
| Above Nanto | 553 | 154 | 0.76 | 0.61 | 59.63 | 59.35 |
| Rithwic | 225 | 145 | 1.11 | 1.00 | 49.57 | 51.95 |
| Cragstone | 296 | 217 | 1.04 | 0.73 | 57.51 | 58.34 |
| Highlands | 270 | 146 | 0.59 | 0.53 | 59.98 | 58.45 |

Matrix time fell at all four sites. The effect on overall frame rate varied. None of the empty groups had drawn pixels. The manager still ticks registered effects and releases them on eviction.

The terrain materials now share 12 shadow uniforms per scene. The three ground matrices stay separate from those used for objects with a different shadow bias. I switched 146–149 ground materials between private and shared slots at Holtburg, Sanamar, Arwic, Shoushi and the market. At each site the median cost of a shadow refresh fell from 30–39 μs to 4–5 μs. I checked all values with depth fitting enabled and disabled, at shadow strengths 0, 0.35 and 1. All 30 image pairs matched including alpha. See `measurements/scene-updates.json`.

### Ground effects on foot

The Rust scatter planner now converts the moving window into two wrapped axes once per batch. A full pass without writes at the same centre lets it advance the cursor without rechecking identical cells. Movement, incoming work and changes to the resolved state break that shortcut.

I recorded the seven active pools and replayed their inputs through both WebAssembly builds. The checks compare every requested slot and grid position, write and edge counts, logical scans and cursor, including frames with no placements. The times below are median milliseconds per active frame across six pairs in alternating order. They include planner setup and replaying the recorded outcomes in Node. Terrain sampling, instance uploads and drawing are outside the timer.

| Route | Frames | Placements | Before, ms | After, ms |
|---|---:|---:|---:|---:|
| Parked at the berth | 2,602 | 0 | 0.447 | 0.001 |
| Holtburg, 119 m on foot | 776 | 30,281 | 0.437 | 0.086 |
| Cragstone, 135 m through water and up the bank | 954 | 34,516 | 0.441 | 0.127 |
| Highlands, 14 m then stopped against a wall | 977 | 3,245 | 0.427 | 0.036 |

All five traces passed including a separate Hellcat run. Only 416 frames of that flight exercised the planner. At cruising altitude the client already suspends ground effects. See `measurements/scatter.json`, `traces/` and `repeat/scatter.mjs` in the field archive.

### Close to the ground

The original pebbles were sunk far enough that sometimes only the tip showed. Under passing clouds they could stay bright even as the ground darkened. Stones now rest against the slope, with a darker base, grain that fades with distance and the same cloud attenuation as the ground. The green Olthoi shards keep their own light. The revised mesh uses nine shared vertices and 14 triangles in place of 24 vertices and eight triangles. This adds triangles while cutting the vertex data and preserving a single instanced draw.

I used the same scatter positions, scale, rotation and random values on each side of a comparison. I restored the earlier shape, vertical offset, tint and shaders on a separate copy. For each camera I also rendered the bare ground twice. Both copies of the bare ground matched in all 30 comparisons. At one close camera in Sanamar neither set produced a visible stone. I kept that negative control. The four other sites covered barren rock, sedimentary rock, semi-barren rock and Olthoi ground.

| Site | Active stones | Old GPU time, μs | New GPU time, μs |
|---|---:|---:|---:|
| Sanamar orbit | 2,936 | 77 | 47 |
| Barren | 7,077 | 55 | 53 |
| Sedimentary | 5,953 | 59 | 36 |
| Semi-barren | 4,976 | 61 | 47 |
| Olthoi | 4,226 | 61 | 54 |

Each time is the median GPU duration for just the stone draw. The orbit used 376 frames per version. The four standing views used 244 each. At this scale the saving has little effect on total FPS.

Across the four non-emissive sites, 66.8% of the visible stone pixels were more than twice as bright as the ground they covered. That fell to 17.7%. The footprint grew from 72,955 to 316,198 pixels, so the absolute count of such pixels went up from 48,710 to 56,037. The fraction below half ground brightness rose from 0.7% to 19.6%. These are measurements of contrast on each version’s own footprint. In the Olthoi area, removing the glow darkened all 53,854 stone pixels. It had no effect elsewhere. Removing cloud shade made 226,244 pixels brighter across the five sites. See `measurements/terrain-stones.json`.

### Tree edges at Ithaenc Falls

From the opposite cliff, the leaves on a row of trees looked like white lace. In the installed texture for setup `0x020007D4`, 151,078 of 151,296 fully transparent samples had all three colour channels above 210. Texture filtering mixed the white backing into visible edges, especially when the leaves were small on screen.

For this tree the material now blends pale, partially covered samples towards the green of the interior leaves. It uses the colour already sampled by the shader, including on the surface that reuses that image for glow. This leaves opaque bark, alpha, shadow cuts and other trees alone. No source texture changes are required.

I compared the shader on and off at seven positions at dawn, afternoon, dusk and night. In each comparison I repeated the original draw to check that nothing else moved. Across 25,804,800 scene pixels, repeat differences and alpha changes both totalled zero. The colour changed on 815,700 pixels. Two fixed crops from **separate displayed frames** gave these counts of near-white pixels (all channels above 210 out of 255).

| Crop, summed over four times | Original | Repaired |
| --- | ---: | ---: |
| Above the cliff | 1,773 | 0 |
| Across the river | 2,575 | 6 |

The screenshots include wind and lighting. Neither night crop had near-white pixels in either version. The repair added little cost in two 1,088-frame trials. Median GPU time for this tree's draws went from 1.447 to 1.455 ms while turning and 1.649 to 1.667 ms from the bank. See `measurements/canopy-matte.json` for the crops, isolated samples, repeats and timers.

### Distant flagpoles

At a distance, Sanamar's flags could look suspended in the air. As the camera moves, a narrow post can pass between every sample on the screen. The animated scenery shader now projects the width of a four-sided shaft perpendicular to its axis. It aims for 1.04 pixels across, leaves a wider post alone and caps expansion at eight times the authored width. The adjustment requires a matching shaft and flag assembly. Cloth and nearby scenery keep their original shapes.

I projected the posts in isolation from 11 views, moving the sample grid in fractions of a pixel. The table counts rows between the endpoints with at least one covered sample. The last two columns count projected posts that disappeared entirely, including all offsets.

| Height | Multisampling | Projections | Rows covered before | After | Missing before | After |
|---|---|---:|---:|---:|---:|---:|
| 540 | Off | 344 | 66.09% | 99.86% | 179 | 2 |
| 720 | Off | 688 | 72.68% | 100% | 298 | 0 |
| 720 | 2× | 344 | 88.35% | 100% | 68 | 0 |
| 720 | 4× | 344 | 97.27% | 100% | 8 | 0 |
| 1080 | Off | 344 | 82.69% | 100% | 100 | 0 |

At 720p the average width of a post closer than 70 m stayed at 2.45 pixels. Beyond 200 m, it changed from 0.25 to 1.05 pixels. Full-scene comparisons at 720p changed 571 pixels across 11 images. Both versions submitted 1,707 calls and 8,537,650 triangles in total. Two repeats agreed for each version. The remaining misses at 540p were both beyond 200 m.

### Animated scenery

In a dense outdoor block the visible animation is already drawn by shared meshes. Each plant or butterfly also has a small empty group used for placement and visibility. The renderer now skips a whole landblock of those groups at a time. Individual placements can still be hidden, parked, returned from the cache or evicted. Indoor animations remain under their rooms. Use `?animSceneryGroups=off` for the previous layout.

I alternated grouped and individual placement in the same sessions for 12 windows of 112 frames per site. I discarded the first 17 frames after each switch. The matrix column gives mean CPU time per visit to the scene matrix update. Render time includes that visit and any wait on the graphics driver.

| View | Anchors grouped | Groups | Matrix ms | Render ms per frame | FPS | p95 ms |
|---|---:|---:|---:|---:|---:|---:|
| Shoushi | 834 | 41 | 0.765 → 0.621 | 14.19 → 13.70 | 43.13 → 44.42 | 29.84 → 27.50 |
| Arwic | 907 | 45 | 1.113 → 0.979 | 11.07 → 11.07 | 44.51 → 44.07 | 28.00 → 27.04 |
| Above Nanto | 2,060 | 77 | 0.900 → 0.466 | 9.35 → 8.09 | 59.25 → 59.81 | 20.40 → 19.60 |
| Rithwic | 1,888 | 67 | 0.738 → 0.450 | 8.33 → 7.39 | 58.35 → 60.09 | 21.40 → 20.70 |

For each of six headings per town I drew the individual layout, grouped layout and individual layout again without advancing the scene. All 24 sets matched pixel for pixel in a private 1280 × 720 RGBA16F target with multisampling and shadow updates disabled. At seven headings the first draw submitted more work than the repeat. Grouped draws and their individual repeats always submitted equal numbers of calls and triangles. Visibility checks agreed after all 48 timed windows. See `measurements/animated-scenery.json`.

### Preparing normal and material maps

I collected RGB8 maps during a flight session over Holtburg and read the ambient occlusion and roughness planes from the live material cache. I compared the bytes of each candidate loop with the scalar implementation before timing. The little-endian paths now expand three normal channels with an unaligned read and pack two material channels with a 256-entry lookup. The last normal texel is read separately to stay inside the source view.

| Source | Maps | Bytes checked | Differences | Original | Updated |
| --- | ---: | ---: | ---: | ---: | ---: |
| RGB normals to RGBA | 400 | 64,023,040 | 0 | 121.80 ms | 63.25 ms |
| Occlusion and roughness to RG | 333 | 26,685,696 | 0 | 146.60 ms | 40.65 ms |

Each time is the median of ten passes over the full collection in Chrome. I rotated the loop order between batches and included output allocation. This isolates CPU conversion cost and excludes GPU uploads. The game spreads those conversions across many frames. See `measurements/texture-packing.json` for batch timings and the other loops I tested.

### Recovering from context loss

At Nanto South Camp I forced a context loss with `__loseContext()`, waited one second, then ran `__restoreContext()`. The pause callback threw because the function that releases the frame driver was out of scope. Chrome also reported attempts to delete handles owned by the previous context. A trace counted 236 such calls on a second restore, mostly from disposing old terrain patches and resizing render targets.

The frame loop now owns the pause helper. The browser build of Three.js revokes its old cleanup callbacks at context loss. Two repeat traces at Nanto South Camp and one at Holtburg after flying had zero stale deletions. However, Chrome reported 291 invalid compressed uploads across the three recoveries, even though the texture registry reported success.

Some scene batches still owned maps that had left the material cache. Those BC7 maps now keep their reload callback until disposal or collection. Releasing the CPU copy of one map leaves the other copies intact, and a rejected opaque texture cannot replace the cutout chosen for the original upload. A loss invalidates the upload flag before the cache can evict any restored pixels.

After a trip from Black Death Catacombs to Arwic the sky refresh tried to bind two stale framebuffers. A separate color-copy test returned transparent black from a source of RGBA (51, 102, 153, 255). It also exposed a third old framebuffer for drawing mip levels. All three now renew with the context.

The last session exercised five losses, two in Nanto South Camp, one in Holtburg and one back at each after traveling through Sanamar, Shoushi, the catacombs, Arwic, Timaru, the Olthoi nest and Yaraq. Across those traces, 4,566 BC7 uploads had the expected length, all 183,199 non-null framebuffer bindings used current handles, 141 texture refills succeeded, and all five color copies matched. Chrome reported no GL errors. The texture stage alone took up to 4.04 seconds. A dark status panel now covers the blank viewport during recovery, with progress as the client checks textures. The game still pauses during that time. These tests triggered the browser's loss extension while on foot. They do not exercise a physical GPU reset or preserving a vehicle seat. See `measurements/context-recovery.json`.

### Memory and repeated downloads

I logged in at Sanamar, visited Arwic, Nanto and Shoushi, and returned to
Sanamar. At each stop I turned the camera through two 105-frame sweeps. The
main resource source used to start before it received the web cache setting.
I now set the budget before construction and pass the same values to the
bake worker. Both instances protect active readers. Encoded suite artwork
can leave Wasm once the renderer has its copy.

The pressure monitor now keeps two counts. It uses live allocations when
available and falls back to linear memory size for instances that lack a
valid reading. It still reports reserved bytes separately. Wasm can reuse
space without shrinking its linear memory. Both versions below used the
same live-allocation signal. The measurements cover Wasm, excluding the JS
heap, GPU allocations and browser disk cache.

| Service worker | Live MiB on return | Reserved MiB on return | World records sent by server, MiB | Of those, repeats in MiB |
| --- | ---: | ---: | ---: | ---: |
| On, revised first | 774 → 367 | 844 → 500 | 414.0 → 410.8 | 0 → 0 |
| On, original first | 772 → 378 | 843 → 498 | 415.3 → 412.1 | 0 → 0 |
| Off, original first | 774 → 387 | 843 → 496 | 532.0 → 659.3 | 118.1 → 248.2 |

Each row compares the original storage settings with one artwork cache
and a soft record budget of **160 MiB per Wasm instance**. Each login had
a fresh local origin. I left browser caching enabled and counted successful
world record response lengths independently at the client and server.
The service worker handled all 2,819 and 2,928 repeat requests locally
in the revised runs. Without the worker, the server sent **127.3 MiB
more** during this trip. The small differences in unique bytes with the
worker on are within the variation between runs. Slow links and clients
that cannot cache locally may benefit from a higher limit.

I also compared eight logins with both HTTP and service worker caches
disabled. Removing the second artwork copy alone saved 141 MiB on return.
With a 128 MiB budget and a 120 s floor the main instance still held
244 MiB of records. The selected 160 MiB and 20 s settings kept the main
instance at 141 and 149 MiB on return. I observed zero frames in emergency
mode in both trials, compared with 7,147 of 8,850 with the original cache
settings. The trials had no recorded decode misses or leaked prefetch
pins. The budget is soft because recently used records stay available.

Use `?shardBudgetMB=off` to keep records indefinitely or adjust
`?shardBudgetMB=192&shardMinAgeS=30` before login. Set
`shardMinAgeS=0` to allow immediate eviction. The defaults here belong
to the web app. Other hosts can still use the Rust defaults. In the field
archive, see `measurements/cache-pressure.json` for the eight trials and
`measurements/cache-delivery.json` for the six fresh server measurements.

### Drawing nearby ground first

In the terrain batch the renderer already tests each landblock's
bounding sphere against the camera frustum. It now uses the same
sphere's depth to draw visible blocks front to back. A nearby ridge
can reject hidden ground before the terrain shader runs. The batch
still uses one multidraw. Use `?terrainBatchSort=off` for the previous
order.

I compared both orders on 24 fixed views with shadows held constant.
All 22,118,400 RGB pixels matched at 1280 × 720 in half precision.
The mean of the median terrain times fell from 2.167 to 2.096 ms.
I also tried moving the entire batch around the opaque draw list.
Of the five orders tested, sorting the landblocks in place had the
lowest average terrain time.

Then I flew the camera around nine sites at two distances. At each
distance I alternated the two orders across four 128-frame orbits.
The CPU cost of preparing the batch rose from 0.113 to 0.129 ms.
Terrain GPU time fell from 2.332 to 2.257 ms and improved in 16 of
18 routes. The whole main view fell from 5.929 to 5.781 ms. Some
frames in Sanamar were unusually slow. Excluding both Sanamar
routes still gave a 0.063 ms improvement for terrain and 0.067 ms
for the main view.

The GPU timer alternated between the terrain draw and the main view
on successive camera angles. Of 2,304 angles, 2,285 had a terrain
draw and valid readings on all four passes. The world streamed during
these tests, so other objects could change. See
`measurements/terrain-order-still.json` and
`measurements/terrain-order.json`.

### Crossing a ground texture boundary

The old shadow mode blends captured ground colour into the base of
objects. This requires a 1024 × 1024 texture covering 128 m, refreshed
on a 16 m grid. The default lighting path applies the shadow to direct
light. It has no sampler for this texture. The renderer now checks the
receiver before allocating the target or rendering the extra terrain
pass. The legacy path waits for the terrain material and rebuilds on
context recovery, even if the camera has not moved.

I traced five 579-frame routes at Sanamar, Shoushi, Arwic, the bay
and the Drudge dungeon. They included close and wide orbits. In the last
two loops of each route I suppressed the extra submission as a control.
During the measured loops the original renderer submitted 104 passes,
including 19 with no visible terrain in the dungeon. GPU time for those
submissions totalled 153.5 ms, excluding the preceding clears.
The revision submitted zero. Across the five routes, none of the
programs used in 974,110 other draws on the original renderer had an
active ground sampler.

I checked 25 revised views at 960 × 540 by forcing the cache on with
a magenta texture and by turning it off. In each comparison all
12,960,000 pixels were identical. In the three towns on the legacy
path (`?csmDirectOnly=off`), the magenta test changed 694,355 pixels
of 7,776,000. That path still renders the tile. Explicitly switching
it off with `?nearRvt=off` in Sanamar matched the disabled control.

The first grid crossing could also trigger compilation of a second
terrain shader. To measure the pause I used eight new Sanamar logins,
four per version at 1280 × 720 on High. In all four original runs
the additional shader linked during the first 105-frame orbit. The
first request for its active uniforms blocked the calling thread for
2,681.8, 105.6, 102.3 and 105.5 ms. This includes pending driver work.
The revised runs never requested that program.

| Median across logins | Original | Skip unused cache |
|---|---:|---:|
| First orbit, FPS | 36.0 | 40.9 |
| First orbit, p95 frame time | 52.4 ms | 51.9 ms |
| First orbit, p99 frame time | 110.1 ms | 63.2 ms |
| Longest frame in first orbit | 146.8 ms | 97.7 ms |
| Repeat orbit, FPS | 57.4 | 57.1 |
| Longest frame in repeat orbit | 29.2 ms | 42.0 ms |

The improvement was concentrated in the first turn. Two revised
repeats had a frame over 50 ms. The viewer shows every recorded frame.
See `ground-cache-usage.json` and `ground-cache-startup.json` for the
active programs, GPU timers, frame samples and login order.

### Keeping the ground texture aligned

I tested the optional ground blend again with `?csmDirectOnly=off`.
The top-down camera looks down the Y axis, with negative Z pointing
up in the image. The material had sampled positive Z in that direction.
It also repeated the nearest tile on more distant walls. The projection
now matches the camera. The blend starts fading 32 m from the viewer
and ends at 47 m, inside the 64 m half-width even after a 16 m grid
step.

I held the main camera still for five headings each in Sanamar, Arwic,
Shoushi, the Highlands and Holtburg. I moved the tile 16 m north and
south, returning it home between steps. Across the 50 comparisons at
960 × 540, the original shader produced 66,810 pixels whose sum of
absolute linear RGB differences exceeded 0.005. The aligned projection
reduced this to 101. The corresponding repeats at the original grid
point had 290 and 80. These measurements used separate sessions, so
each comparison uses its own frozen reference.

The live terrain group also received sunlight while the tile was
captured. The revision switches the group's materials to unlit colour
only during that draw, clears uncovered texels to transparent black and
restores lighting and renderer state even on a failed render. The
north and south comparison then had no differences above 0.005.
There were 28,125 smaller differences. Changing ambient and sun colours
to 30% during the tile draw alone changed 1,196,959 pixels in the
lit version and none in the revision. The Drudge dungeon had no
ground coverage in five views. The empty texture made no change.
See `measurements/terrain-colour.json`.

### Preparing the visibility queries

The visibility test draws boxes with two small shader programs. When
parallel compilation is available, the first eligible object now starts
preparing those programs. A scene without candidates skips that work.

Across eight fresh Sanamar logins on High, the median combined wait
during the first two WebGL queries for active uniforms fell from 14.3 ms
to 0.45 ms. The worst observed wait fell from 323.3 ms to 0.8 ms. These
measurements include queued graphics work on the calling thread.

On the first turn the medians changed from 36.8 to 37.4 FPS and from
61.0 to 54.6 ms at the 95th percentile. Individual turns varied. One
control login shared CPU time with tests during startup, before the
measured turn. See `early-occlusion.json` for the order and individual
timings.

### Preparing the right shadow program

The custom depth material of an object with a moving shadow was warming
up in the foggy colour scene. Three.js includes the presence of fog in
the program key even when the shader never reads it. The shadow pass
then had to prepare a different program. The client now prepares custom
depth materials in a separate pass with the same visible lights and no
fog or environment. Objects start casting again once both programs are
ready.

I ran four logins per case in Sanamar. All eight logins that used the
separate pass had zero depth programs with the fog bit set. I also tried
preparing nine extra programs at startup. The scene used only three of
them, so I left that experiment out.

| Preparation | Resident depth programs | Depth queries | Frame p95 | FPS |
|---|---:|---:|---:|---:|
| Together | 12.5 | 382.5 ms | 210.3 ms | 13.95 |
| Separate | 10 | 262.6 ms | 201.1 ms | 13.82 |
| Together plus nine extra programs | 18.5 | 185.3 ms | 209.3 ms | 13.75 |
| Separate plus nine extra programs | 17 | 115.6 ms | 206.4 ms | 14.32 |

Rows show medians. Depth queries measure the sum of waits for WebGL
to return each depth program's active uniform count. Some of that wait
can move to different calls. Over all programs the median sum rose from
2,571 to 2,835 ms with separate preparation. The 10–30 second
frame window showed no consistent FPS gain. See
`measurements/shadow-startup.json` for the individual runs.

### Verifying downloads and preparing lighting

I logged into Sanamar 16 times with the same camera and recorded calls to
WebGL and the browser's digest function. The client can now skip a light
buffer lookup when it saw both shader sources and neither declares a light
block. It still queries unknown programs. On browsers with native SHA-256,
a worker verifies packs of 128 KiB or larger. The client transfers the
buffer to the worker and back before releasing the bytes to their consumer.

| Version | Digest calls on main thread | Light block queries | Missing blocks | FPS | Frame p95 |
|---|---:|---:|---:|---:|---:|
| Previous | 791.9 ms | 384.6 ms | 369 | 13.5 | 223.2 ms |
| Skip absent light blocks | 776.8 ms | 8.9 ms | 0 | 14.1 | 206.0 ms |
| Worker for large packs | 20.3 ms | 681.0 ms | 365 | 14.3 | 216.7 ms |
| Both changes | 5.7 ms | 1.7 ms | 0 | 15.7 | 190.0 ms |

Each row averages four runs. FPS and p95 cover seconds 10–30 on the page.
The first two timing columns sum the time in the calls over the entire
recording. Digest timing ends when each call returns a promise. Waiting
for the GPU can move between WebGL calls. These columns cannot be added
to estimate a reduction in login time. The number of packs and programs
varied between sessions. All 16 sessions passed the checks for asset
digests, light buffer layouts and the local character's appearance.

After entry I orbited the camera twice in each session. Over 104 frame
intervals per turn, the first pass averaged 31.1 FPS and the repeat
54.6 FPS. On average, storage was allocated for 1,205 textures on the
first turn and 24 on repeat. The browser spent 497 and 6 ms respectively
inside texture calls, including stalls. This test predates idle texture
preparation. See `measurements/entry-checks.json` for the individual
trials and frame intervals.

### Turning to face new scenery

The first turn at a new stop could stall even after shader compilation.
An object behind the camera could already have a texture in system memory
but still need to transfer it to the GPU. The client now uses spare time
after rendering to prepare material maps already in the scene. It pauses
during camera movement, active streaming, portal travel and memory pressure.
It starts no additional downloads.

In 25 logins I compared upload budgets, layer sizes, delays and
the number of transfers allowed per frame. The version selected for the
client used up to 448 MiB of transfers per location. Each idle frame can
start at most four transfers totalling at most 6 MiB. The 0.6 ms time
budget limits when work starts. A single driver call can still run longer.
The longest background call I recorded in the selected runs was
49.6 ms.

These readings pool 4 pairs of fresh logins at 1280 × 720 on High.
Each first turn and immediate repeat covered 360° in 105 rendered frames
at each stop. There were 2,100 first-turn intervals
per setting. The selected version had a faster first turn in 4 of
the 4 comparisons. Idle FPS covers the final 11 seconds before turning.
The upload column gives mean MiB per five-stop trip during first turns.
The last column is the largest whole-board reading in MiB just before or
after a pair of turns. It includes the rest of the desktop.

| Texture setting | First FPS | First p95 | First p99 | Over 50 ms | Uploads | Repeat FPS | Idle FPS | GPU MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| On demand | 33.58 | 61.2 ms | 127.9 ms | 191 | 1399 | 46.64 | 50.25 | 2,768 |
| While idle | 39.06 | 46.2 ms | 71.5 ms | 76 | 252 | 48.40 | 51.42 | 2,955 |

| Stop | First FPS | First p95 | Over 50 ms | First uploads in MiB per visit |
|---|---:|---:|---:|---:|
| Sanamar | 28.94 → 36.56 | 91.7 → 53.6 ms | 62 → 24 | 418.0 → 39.8 |
| Arwic | 31.65 → 32.79 | 65.0 → 56.9 ms | 53 → 35 | 292.0 → 92.6 |
| Nanto | 52.42 → 52.74 | 29.9 → 26.5 ms | 7 → 7 | 45.1 → 11.2 |
| Shoushi | 27.38 → 32.39 | 58.3 → 44.2 ms | 41 → 6 | 214.1 → 12.6 |
| Sanamar return | 36.80 → 49.18 | 51.7 → 32.6 ms | 28 → 4 | 430.3 → 96.1 |

I also checked for pauses while standing still. In the last 24 seconds
before the turns, on-demand uploads had 617 intervals over 50 ms
out of 21,431. Preparing textures early had 546 out of
21,965. Across the full waits, 5,928 frames included
background transfers. Processing took up to
1.4 ms in 95% of these frames. There were
13 above 8 ms. These timings include the
CPU cost of finding materials and submitting transfers.

I also tried pausing for 300 ms after a burst of new textures. In the
two runs where I tried both approaches, the pause cut the longest
background transfer from 32.7 to 9.6 ms. The cost showed up elsewhere.
First-turn p95 rose from 43.6 to 48.2 ms, and the stationary views had
271 frames over 50 ms compared with 262. I kept the simpler policy.

The measured peak with idle uploads rose by 187 MiB over the four paired
logins. The 448 MiB allowance limits transfers after a move of more than
64 m. It does not cap resident GPU memory. Players short on VRAM can
choose On demand.

A split array keeps the original dirty layers until the final transfer.
A turn in the middle can still force a complete upload. Sampling all
mip levels in 8 arrays at several interruption points matched
the full-upload result at all 550,912 sampled pixels. The test uses
a separate renderer and releases its temporary textures. See
`measurements/texture-turns.json` for the frame intervals, the other
settings and the layer checks.

To repeat the camera path, start the local driver with
`HB_TEXTURE_WARMUP=off`, then repeat from a fresh login with
`HB_TEXTURE_WARMUP=auto`. The survey reads the normal frame counters.
The transfer figures above used extra WebGL instrumentation, with the
service worker disabled. Compare matching runs on the same machine.

```sh
node harness/field-survey.mjs --turns --warmup 28000 --duration 11000 \
  --travel sanamar,arwic,nanto,shoushi,sanamar > turns.json
```

To check array uploads in the game console after visiting Sanamar, run

```js
const check = await import("./harness/verify-texture-warmup.mjs");
check.verifyTextureWarmup(window.liveScene3d);
```

### Reading compressed assets

The local portal DAT contained 18,264 compressed textures. A palette census exposed a panic when the reader treated their zlib headers as legacy LRS data. The native DAT reader now detects zlib, limits output to the declared length and checks the result. It still supports legacy streams, including overlapping copies. The fix applies to tools that read DATs directly. Deployed web packs have their own format.

I checked each compressed entry twice, using the Rust reader and a separate Python block-chain reader with zlib. Both produced the same SHA-256 hashes across 460,281,788 decoded bytes. All seven additional web tests using the DATs and deployed packs passed, including the palette census.

The scenery loader also checks the fingerprint shipped alongside each landblock. The writer formats each float once. Reformatting on read lost the sign of values like `-0.000000` and logged a spurious warning. The new check folds the parsed bits while reading each record. The detached sidecar request needs only the hash and count, saving another copy of the records. Both local directories contained 65,025 sidecars. Across 3,151,737 placements in `scenery` and 3,786,620 in `scenery-retail`, the original check disagreed once and 3,741 times respectively. The revision matched every sidecar. A separate mutation test checks that changing the source object index still changes the fingerprint.

### Character rendering and texture traffic

- The default material path stores compatible linear AO and roughness in the red and green channels of one RG8 map. Separate maps remain supported. Use `?packedTexchan=off` to compare. In Shoushi, 75 matched materials dropped from 35,624,000 to 14,249,600 bytes of base-level texels. A GPU readback compared the two channels over 630 mip levels and 9,499,723 texels with zero differences. This measures texture data, excluding driver allocations.
- A second comparison alternated ten windows in the full scene. With identical geometry, the median frame interval moved from 28.8 to 27.8 ms and p95 from 40.3 to 34.0 ms. A separate WebGL call trace counted 2,128 versus 1,878 texture binds per frame in that view.
- `?entityBatch=far` is opt-in. It uses a conservative projected bound, entering at 48 pixels and returning to individual materials above 64 pixels. Eligible maps use existing mip levels with a maximum edge of 64. Large or unsupported rigs keep the normal path. `?entityBatch=on` still selects the full-resolution experiment.
- The Sanamar measurement alternated twelve windows. The distant path used 3 array pages (6 MiB), with 569 leaves on 25 rigs in 68 runs. p95 moved from 32.2 to 28.6 ms. At the same frozen pose, 5 of 497 covered pixels changed in the small-rig comparison, with a maximum channel delta of 13 and identical silhouettes. This path trades some distant texture detail for lower submission cost.
- Outfit and head material categories survive the WASM surface lifetime. Skin and other nonmetal head surfaces retain a rough finish while metal accents use their own material. Check a nearby NPC as well as a distant crowd.
- After the first handoff, the batch bounds follow the current articulated pose. In 15 rooms, 16 frames per room, all 865,824 transformed vertices fit. Applying the old and new bounds to the same poses left 3,488 of 4,048 material groups in the camera frustum. These are potential submissions before any other passes. The distant-only sample in six rooms kept all 272 groups. Two Tuskie Gunners at the top of the view had vertices about 0.29 m inside the frustum and correctly stayed visible.

I profiled four 8.3-second windows per camera with V8, grouping distant characters in the first and last windows. The middle windows stopped the group updates and restored the individual meshes. In Sanamar the same 12 rigs reduced median calls from 760 to 568. Checking the groups cost about 0.49 ms per frame. In Shoushi the same seven rigs saved 41 calls for about 0.33 ms of checks. The market went from nine to ten grouped characters. In Arwic, 14 hidden rigs left the group during the last window. Those two comparisons include a changing workload. No rigs qualified at the Holtburg camera.

I also tried keeping hidden character batches for 780 frames during camera turns. Four diagnostic logins visited Sanamar, Arwic, Shoushi and the market, with 5,828 measured frames per setting across looks away, returns and full turns. The longer hold reduced builds from 120 to 52, but frames above 50 ms went from 29 to 48. Mean FPS across the four locations fell from 49.2 to 47.5. Skipping some pose updates while hidden gave 45.5 FPS. Also skipping group updates for fully hidden groups gave 44.2 FPS. Populations varied and profiling adds work, so these trials support keeping the existing 240-frame setting for distant actors. The extra retention and skip paths were local experiments.

### Drawing adjacent character parts

The regular colour pass can draw up to 16 opaque parts of one actor with up to eight original textures. The renderer groups adjacent submissions after sorting and culling, preserving the texture filters, pose, material finish and triangle order. Selection, effects and shadow casting still see the individual meshes. The original draw remains available during upload or shader compilation. Use `?rigPalette=off` to compare. Either optional `entityBatch` mode also bypasses this path.

I measured eight windows of 112 callbacks per view, alternating ABBA then BAAB and reversing the sequence between stops. Both modes kept their buffers warm. There were 4,928 frame intervals per setting and two above 50 ms in each. The last two columns come from a separate 160 pairs per view drawing just the opaque character parts at matching poses. CPU time includes checking eligibility in the full scene. All 1,760 pairs matched in triangle count.

| View | Whole frame draws | FPS | Character CPU ms | Character GPU ms |
|---|---:|---:|---:|---:|
| Shoushi | 709 → 563 | 37.80 → 37.80 | 1.91 → 1.34 | 2.52 → 1.31 |
| Sanamar | 262 → 196 | 59.49 → 59.93 | 0.80 → 0.51 | 0.17 → 0.08 |
| Market | 589 → 416 | 46.97 → 50.01 | 1.86 → 1.28 | 1.04 → 0.75 |
| Above the stalls | 762 → 515 | 45.16 → 46.63 | 2.30 → 1.45 | 2.34 → 1.36 |
| Clerk | 279 → 260 | 59.86 → 59.88 | 0.28 → 0.21 | 0.10 → 0.10 |
| Arwic | 486 → 427 | 48.14 → 46.38 | 0.71 → 0.44 | 0.22 → 0.08 |
| Yaraq | 293 → 236 | 59.98 → 59.39 | 0.60 → 0.42 | 0.12 → 0.08 |
| Holtburg | 509 → 439 | 54.06 → 55.17 | 1.07 → 0.80 | 0.38 → 0.18 |
| Catacombs | 128 → 107 | 60.07 → 60.01 | 0.62 → 0.52 | 0.18 → 0.18 |
| Robber | 186 → 162 | 59.11 → 60.01 | 0.68 → 0.72 | 0.24 → 0.26 |
| Wisp | 96 → 75 | 60.00 → 60.00 | 0.38 → 0.26 | 0.07 → 0.07 |

Four views share one visit to Sanamar. Averaging the 11 views equally, calls went from 390.7 to 308.7 and FPS from 53.69 to 54.11. The character pass saved time in the busiest views but the frame rate also depends on other work. At Robber the character timing itself was slightly worse. In a separate moving trial in Sanamar, 988 frames per setting gave 575 → 393 draws and 47.79 → 49.01 FPS.

For 44 poses without MSAA, RGBA16F readbacks matched exactly across 40,550,400 scene pixels and 3,606,257 covered pixels with the characters isolated. For 22 poses at 4× MSAA, two unchanged renders differed at 2,020 scene pixels. Switching to groups changed 1,504 versus the second render. Only one was over 0.01 in any channel, in the fourth channel of a market pixel. With the characters isolated the two counts were 1,166 and 1,176, with a maximum absolute change below 0.0015. There were no mismatches in 61,421 draw state checks. See `measurements/rig-palette.json`, `measurements/rig-samples.json` and `repeat/rig-colour.mjs`.

### Character shadows

Rigid character parts with solid, double-sided materials can cast one directional shadow together. A draw carries up to 32 view matrices updated for the current pose and light. The shadow pass operates independently of colour grouping. Cutouts, custom shadow shaders, unlabelled attachments and custom bounding spheres keep their normal shadow path. Compare with `window.__shadowCasterList.rigOff = true` and restore it to `false` afterwards.

Each visit used eight 2.6 s windows with 18 settling frames between settings. I alternated ABBA blocks and reversed the first setting between stops. Across 9,228 render intervals, 953 frames submitted a directional shadow pass. The draw and timing columns average just those frames. CPU time covers the shadow call including preparation. GPU timer queries can include time spent waiting for the CPU. FPS covers the whole window.

| Follow camera | Shadow draws | CPU ms | GPU ms | FPS |
|---|---:|---:|---:|---:|
| Shoushi | 361 → 206 | 5.32 → 4.60 | 1.54 → 1.21 | 38.08 → 37.81 |
| Sanamar, first visit | 192 → 143 | 3.35 → 3.11 | 0.34 → 0.22 | 59.82 → 59.87 |
| Sanamar, repeat | 196 → 142 | 3.19 → 2.97 | 0.33 → 0.23 | 59.82 → 60.01 |
| Holtburg | 252 → 147 | 3.10 → 2.68 | 0.61 → 0.52 | 57.92 → 58.25 |
| Yaraq | 166 → 102 | 2.36 → 2.10 | 0.22 → 0.19 | 60.03 → 59.61 |
| Arwic | 224 → 154 | 3.80 → 3.35 | 1.56 → 1.35 | 45.32 → 45.58 |

The Olthoi nest and Drudge room had no directional passes and held about 60 FPS in both settings. The outdoor savings had little effect on total FPS. The regular frame counter excludes shadows. I separately counted all draws in two Hellcat climbs. From 7 to 34 seconds, 26 samples per flight gave 69.7 → 3.7 character shadow draws and 383.3 → 326.0 total draws per sampled frame. The regular counter averaged 279.8 → 281.1.

At Holtburg I compared every depth bit for five live characters at five light angles. All 25 pairs matched, including 1,016,022 non-background samples. I also checked a group of 15 copies in 13 poses from two angles. All 26 pairs matched. In a timed stress test at that density, three 768 × 768 maps took 1,035 → 45 character draws and median CPU submission time fell from 4.2 to 0.7 ms. An eight-cycle allocation test released all 75 temporary geometries. See `measurements/rig-shadows.json` and `repeat/rig-shadows.mjs`.

### Shadows under characters

Small shadows under the feet help show where an actor meets the floor. The old renderer sent the full matrix and opacity buffers even when no actors moved. The revised code tracks the first and last changed instance of each attribute, preserves edits until a draw and skips unchanged attributes.

I compared both update paths on the same live poses, including a separate copy of the terrain cache. For transfer measurements I alternated the active draw across four blocks of 110 frames per site, twice with a stationary camera and twice while orbiting. The slots can contain different actors as they move. The outdoor slots processed 5,377 original and 5,398 revised poses. At each tick I compared all 16 matrix entries and the opacity per actor. There were zero differences. Replaying the two WebGL upload calls into a CPU copy found no stale entries when the mesh drew.

| Sites | Frames per version | Uploads | Bytes uploaded | Draws |
|---|---:|---:|---:|---:|
| Highlands, Sanamar, Shoushi, Arwic | 880 | 1,756 → 328 | 15,284,224 → 36,400 | 878 → 880 |
| Drudge, Olthoi nest, storm | 660 | 0 → 110 | 0 → 4,828 | 0 → 660 |

The dungeon increase restores a missing draw. When the landscape disappears in a sealed dungeon its shadows used to disappear too. The mesh now follows the character layer. A separate layer switch drew it on 120 of 120 indoor frames, up from zero, and 32 of 32 outdoor frames in both cases.

The old blue tint made the floor glow when I first enabled that indoor draw. I compared hidden, tinted, black and reduced black shadows at four angles each in Drudge, the nest, Sanamar and Highlands. With the tint, 30,819 of 35,622 sampled pixels near the character’s feet in the two dungeons gained more than three blue levels over the hidden reference. With the neutral shadow at 65% strength, none did. Outdoor mean display luminance was 63.2 with the tint and 63.5 with the revision, on a 0–255 scale. These samples include anything in the projected region, even when the floor is occluded.

There was another reason for missing shadows. Dungeon coordinates can sit under outdoor water. The player kept an outdoor spawn cell across teleports. The client now checks the current player cell for the local character, and the latest position update for other actors. Entering an interior also removes a creature from the underwater pass.

In a separate 14-stop run the live player and last server update agreed in 84 of 84 samples, including 66 indoors. I ran the old surface check on copies of those actors at the same time. On both visits to each of storm, fire, acid and the catacombs, the old check reported water and the nearest contact was more than a metre away. The revised mesh had a contact within 10 cm of the player in all 84 samples. This measures shadow placement. A manually positioned camera may still be behind a wall.

The measurements are in `contact-updates.json`, `contact-colour.json` and `contact-cells.json` under `measurements/`. The update benchmark preceded the colour and cell changes. Its timings include multiple copies of the simulation.

### Reading detail in daylight

Use **Options → Config → Environment → Daylight in shade**. It starts at 35%. At zero, the previous colors and contrast return. The control adjusts the color of diffuse light from the sky and ground. With the Neutral tone curve and color grading active it also recovers some detail lost when the darkest channel gets compressed. This takes place in the existing final pass. The adjustment fades with daylight and leaves enclosed rooms to **Extra dungeon light**.

I compared 0%, 35%, 100%, 0% and 35% again at each fixed camera. At Arwic, the median displayed brightness of the shaded tunic went from 3.9 to 14.1 and from 3.8 to 13.9 on repeat. In sunlight at Shoushi the equivalent changes were 78.3 to 85.2 and 78.4 to 83.6. The crop was 32 × 43 at (624, 306) and brightness uses the Rec. 709 coefficients on the displayed RGB bytes. These are live screenshots, so posture, weather and particles can change. The program count stayed at 235 at Arwic and 220 at Shoushi. The slider, Cancel and OK were also checked from the game at Fiun.

### Clouds over Timaru and the Hellcat

In flight over Timaru, I saw a vertical wall dividing the ocean view. It stayed aligned to the same map longitude as weather drifted. In the cube-sphere projection, subtracting nearly equal numbers snapped the cloud texture across hundreds of metres. The same formula affected shadows. Evaluating the equivalent quotient on the GPU restored all 1,024 distinct positions along a test row spaced one metre apart. Before the change there were six. Over a 1,024 × 128 patch the median positional error against the double precision projection went from 103.33 m to 0.11 m. In a separate grid over Dereth, 1,332 nonfinite coordinates fell to zero.

After that correction the low bank still flickered when the camera crossed its edge. On High, the first cloud sample could land up to 168 m from the start of the visible volume. The shader now shortens the steps near the camera, limits the jitter and clips the last segment to the scene. It recovers the regular step by sample five.

I held camera and weather within each view, replayed the cloud march through 16 noise phases and compared mean opacity with a four-metre reference march. These are percentages of the full opacity scale before the temporal resolve. The reference stops at 9.6 km, so the level and upward views can include differences in far cloud coverage.

| View | Count | Mean absolute error before | Projection only | Both changes | Mean pixel SD before → after |
|---|---:|---:|---:|---:|---:|
| Looking down | 24 | 22.05% | 0.25% | 0.51% | 3.86% → 0.26% |
| Looking up | 10 | 6.94% | 1.41% | 1.61% | 1.49% → 0.40% |
| Level | 10 | 9.03% | 1.58% | 1.62% | 0.93% → 0.15% |
| Crossing the lower edge | 40 | 8.64% | 2.32% | 0.45% | 1.53% → 0.19% |

I kept the shorter samples for the reduction in flicker and the better edge crossing. Projection alone had slightly smaller mean error in the other three groups. Across seven separate live views, the median GPU time for the cloud march changed by −0.14 to +0.12 ms. The shadow draw was within 0.02 ms of its earlier time. See `measurements/cloud-sampling.json`.

At full coverage the cloud resolve could still obscure a nearby chase aircraft. I recorded 24 high-altitude readbacks on the private shard, with the ceiling temporarily raised to 2,000 m and restored to zero afterwards. For each frame I replayed the composite with the same scene and history, changing only the short-distance overlay fade. Over 13 level frames at 850 m the resolved cloud opacity over the right wing was about 0.97. Fading the overlay from 18 to 65 m raised median wing-to-sky contrast in linear luminance from 0.0030 to 0.0257. All 48,139 samples in three surrounding control rectangles were identical. The screenshots show nearby frames. The paired GPU readbacks in `measurements/cloud-flight.json` provide the same-frame check.

### Sky against tree branches, ridges and wings

Above Nanto I saw a row of blue dots appear along an otherwise straight ridge. In Rithwic the same grid appeared around a pine. The cloud pass samples one pixel per 4 × 4 square. At an edge, a few fresh samples can bound the previous frame so tightly that an entire square blinks between values. The resolve now mixes the mean of the new sky samples into the previous sky color. Where a filtered history sample would cross the silhouette, the shader takes the nearest sky texel. Newly exposed sky still rejects foreground history.

I replayed the same color, motion and depth inputs into two independent history buffers. Each stationary test used 96 consecutive frames. Each flight used 329. The chase camera followed the Hellcat for 1,039 m. A second take underneath the aircraft covered 1,101 m. I measured sky within four pixels of an object or the horizon. An outlier sits more than nine brightness steps outside its immediate sky neighbors' range on an eight-bit scale.

| Camera | Size | Outlier share before → after | Mean frame-to-frame brightness change |
|---|---|---:|---:|
| Above Nanto | 1280 × 720 | 5.19% → 0% | 5.45 → 2.10 |
| Rithwic | 1280 × 720 | 3.75% → 0.34% | 2.02 → 0.92 |
| Chase | 1280 × 720 | 0.75% → 0.07% | 1.78 → 0.90 |
| Above Nanto | 1279 × 719 | 4.04% → 0.001% | 3.71 → 2.18 |
| Rithwic | 1279 × 719 | 3.51% → 0.36% | 2.02 → 1.06 |
| Under the wing | 1279 × 719 | 0.11% → 0.013% | 1.32 → 1.12 |

These differences include camera motion and weather. Opacity variation rose at the odd resolution in Nanto (4.49 → 6.21 steps) and underneath the aircraft (0.28 → 0.36). Foreground pixels matched exactly in the four stationary tests. In the chase, 1,172 of 65,370,387 foreground samples changed opacity by over 0.02. The underside flight had zero such changes. The two shaders shared the GPU and the capture read back pixels every frame. Use `measurements/cloud-edges.json` to compare quality, separate flight runs to compare speed.

### Looking down through clouds

From above Timaru I could see evenly spaced bright specks across a cloud bank. Each frame refreshes one in sixteen pixels. Looking down through a cloud at the ground left those fresh samples unfiltered. The resolve now corrects their position for jitter when the ground is over 120 m away and the cloud front is at least 24 m closer. It clamps opacity to the current local range. New opacity contributes 14% at low speed and 6.5% during fast motion.

I ran two independent histories from the same cloud march, before the subsequent changes to sampling and wing boundaries. Each observation compared two pixels in each 4 × 4 block of a central region. A spike exceeded the range of its four axial neighbours by over nine steps. Brightness uses 255 × Y / (Y + 0.15) with linear luminance Y. Opacity uses a 0–255 scale. The residual is the absolute difference from the previous frame at the position predicted by the motion vector.

| View | Frames | Brightness spikes | Opacity spikes | Mean brightness residual |
|---|---:|---:|---:|---:|
| Stationary | 730 | 15.184% → <0.001% | 0.322% → 0.003% | 5.23 → 1.10 |
| Turning | 1,180 | 12.736% → 0.001% | 0.886% → 0.003% | 5.06 → 1.07 |
| Hellcat climb | 2,040 | 19.541% → 0.737% | 2.583% → 0.327% | 10.17 → 4.20 |

The last row covers 56,866,730 samples across time. The smoother result also differed more from each new noisy sample. I checked the underlying march separately in 30 combinations of location, camera and weather at Holtburg and Timaru. Moving the first few samples closer to the centre of their steps and narrowing the jitter on the light rays reduced temporal standard deviation from 2.71 to 1.85. Mean absolute error against a dense reference with 4 m steps and a 2,400 step cap fell from 2.55 to 1.69. These raw 320 × 180 comparisons use 255 × √Y. Average brightness moved slightly further above the reference, from 29.88 to 30.27 against 29.34.

The wing and distant ground also need separate samples. I flew to 1,209 m with coverage fixed at 0.59 and compared the result around the aircraft to a second render in which a flat plane filled the aircraft pixels. The plane is only an estimate of the obscured background. Across 2,959,753 samples two or six pixels from close geometry, mean absolute opacity error fell from 35.63 to 1.18 and brightness error from 16.43 to 1.90. An earlier version still showed dots until the same rule covered freshly marched pixels. See `measurements/over-clouds.json`.

The final speed test isolates a separate change. The cloud pass stores the depth class and a contribution bit in the spare channel of its motion buffer. The resolve can then skip nine scene depth lookups and recognize empty foreground neighbourhoods. I compared it against the same algorithm reading scene depth directly. The full cloud output, opacity and shaft lengths agreed across 416,622,444 pixel comparisons. The low-resolution colour, motion and depth also matched. Each view used 28 readbacks and 88 timed frames in alternating order, after 13 warmup frames.

| Camera | Size | Median GPU time for march plus resolve |
|---|---|---:|
| Follow | 1279 × 719 | 0.849 → 0.647 ms |
| Follow | 1280 × 720 | 0.734 → 0.561 ms |
| Follow | 1366 × 765 | 0.808 → 0.614 ms |
| Follow | 1920 × 1080 | 1.704 → 1.328 ms |
| Open sky | 1920 × 1080 | 1.401 → 1.350 ms |
| Looking down | 1920 × 1080 | 1.097 → 1.042 ms |

The largest gain was in the normal follow view with much of the sky occluded. Two further variants that moved velocity sampling into the same loop changed pixels at the border. I dropped both. `measurements/cloud-gpu.json` includes the rejected cases and all twelve final camera and size combinations.

### The horizon in flight

From the Hellcat I could see two edges. The sky lookup changes where a ray
starts to intersect the planet. The landscape ends at the camera's far plane,
often dozens of pixels away. The sky now averages radiance from both sides
of the tangent within about one degree. The sun, moon and stars keep the
transmission of the actual view ray.

The terrain fades to the same sky colour before the camera clips it.
The fade tracks the continuous flight fog distance as the far plane steps
up and down. The last kilometre of a 57 km view needs special care. With
reversed depth, subtracting the sampled value from one can round a distant
surface to clear sky. The composite uses the positive raw depth to finish
the fade there. With clouds disabled, it also accounts for the 40% of the
original terrain colour that AC fog adds back. Nearby haze and explicit
`?aerialOpacity=` settings retain their usual control. To compare the
original sky and fog use `?flightHorizon=off`.

I logged in with clouds disabled and switched the fade off and on at eight
camera poses over the mountains and ocean. In each 1280 × 720 screenshot I
averaged the RGB values across the middle 1,102 pixels of each row near the
projected edge. The table shows the largest distance between adjacent row
colours in 8-bit RGB. It includes real scenery, weather and the sky gradient.

| Camera height and view | Previous | Updated |
|---|---:|---:|
| 120 m, low over the coast | 27.9 | 6.4 |
| 703 m, facing the mountains | 46.4 | 13.0 |
| 918 m, above the ridge | 27.3 | 18.9 |
| 2,059 m, north | 40.8 | 7.9 |
| 2,059 m, south | 47.4 | 13.9 |
| 2,059 m, side view | 76.6 | 7.7 |
| 2,059 m, looking slightly down | 29.2 | 7.8 |
| 5,000 m | 97.7 | 7.2 |

The median fell from 43.6 to 7.9. A softer band remains visible over the
ridge. In a separate 481-frame climb and descent the sky and aerial fog
agreed on their distances and fade weight through seven far-plane settings.
On the GTX 1080 with clouds enabled, 1,536 alternating GPU timings measured
0.134 → 0.139 ms for the sky and 0.336 → 0.363 ms for the atmosphere pass
at the median. These comparisons switch the blend within one shader.
See `measurements/flight-horizon.json` for poses, frame data, separate
logarithmic depth checks and timing samples.

### Cracks in the flight terrain

Looking down at a mountain near 15,408 east and 4,608 north, I could see
dark blue triangles just below the snow. Moving the camera changed their
shape. A smaller example appeared in open water. An angled pass missed
one pixel 15.9 m into the move, on the grid line at 18,432 east.

A fine tile collapses pairs of vertices onto its parent grid. A parent
vertex at the join can already be moving toward the next coarser grid.
The child stopped at the parent's starting point. It now follows that
movement too. The same spacing sets the normal on either side, with a
continuous change during the slide. Two additional levels cover the
shortest supported range of 800 m. The default remains 2,304 m.

I used each of the 2,984 positions recorded on the two long Hellcat flights
as a virtual eye. I checked both profiles of every join between levels,
including joins outside the flight camera's view. Of 495,348 edge samples,
143,600 had some vertical separation before the change. All 16,346,484
vertex pairs agreed in position and normal sampling distance afterward.
This is a geometry test. Many of those edges were behind the aircraft,
under nearer scenery or beyond the fog.

I then aimed the browser camera at 144 difficult joins from a separate
map sweep. I drew just the game grid with an opaque mask. Within the
central 384 × 384 pixels I counted rays that would meet sea level before
94% of the far plane. This excludes sky and uncertain clipping. Each
reference draw was repeated. The two reference counts always agreed.

| Selected views | Valid samples | Uncovered before | Uncovered after |
| --- | ---: | ---: | ---: |
| Default range, 48 still views | 6,091,776 | 1,824 | 0 |
| All ranges, 144 still views | 17,994,240 | 14,144 | 0 |
| Default range, 216 moving frames | 30,564,864 | 22,303 | 0 |
| All ranges, 288 moving frames | 41,181,696 | 90,303 | 0 |

Each group of moving frames starts at a still view. These are selected
stress cases. The rows overlap. The correction changed the mean of the
per-view median GPU draw times from 0.684 to 0.686 ms in a separate
14-view comparison. Four more complicated ways to sample the grid gave
the same colours on 10,898,739 pixels, with no consistent speed advantage.

Run the regression from the web app with
`node harness/glsl_smoke/terrain_joins_smoke.mjs`. It reads the live vertex
shader's output through WebGL transform feedback on a steep synthetic
height field. It covers both continents, the open sea and a two-level jump.

### The sandbars and the reflected sun

The outer islands looked like sheets of bright orange. Parking the player
on the island revealed a second problem. Fixing only the distant shader
left a rectangle with a different grain in the middle. Both terrain tiers
now use the same wind-aligned sand detail at altitude. The close texture
fades on those beaches as the shared detail takes over. Raised dunes,
roads and the baked terrain atlas retain their ground treatment.

On the western and southern edges I also found 1,685 and 1,689 isolated
vertices of type 11. All were at sea level with deep water directly
inland. A thin pale line ran along each edge. The world shader connects
the water only for the corresponding unflagged edge types at sea level.
The source maps, collision and pathfinding remain unchanged.

I moved to the west beach at 43,296 east and 46,944 north to put the
boundary between detailed and distant tiles through the sun reflection.
The original had two defects. Periodic waves arranged the highlights in
rows. Once the waves became too small to see, a few bright texels from the
sky cube painted a square on the ocean. Two wind fields now vary the
slopes, the sun highlight grows wider as the ripples shrink below a pixel
and the sky contribution is limited around the bright solar disc. The
same calculation runs on distant water in the detailed tiles. Close water
keeps its existing ripples, flow and reflection pass.

In a daylight pass 2,300 m up, I measured the central 256 × 256 pixels
at 60 steps per second. The camera moved 68 m east and 20.4 m south per
second for 36 frames. The mean linear brightness was 0.07182 before and
0.07179 after. The fraction of adjacent-frame pixel pairs changing by
more than 0.05 fell from 12.95% to 4.02%. Across four short sequences
at that height, the strongest repeating pair of spatial frequencies fell
from 2.03% to 0.46% of the measured detail power. At 580 m, the nearly
stationary square now has moving waves. Movement there increased.

I timed all three changes together on the GTX 1080 in High at 1280 × 720,
clouds off. The shader skips redundant road and terrain blends on cells
with four identical layers and no road. It also skips land detail on
full water. Across 26 alternating comparisons with 8,320 GPU timings,
the mean of the per-view median terrain draws rose from 0.524 to 0.543 ms.
The largest cost was 0.091 ms over the sand-covered island. These times
measure the world grid draw alone. They include the grid alignment,
shore detail and water changes.

In a separate floating-point readback, I held geometry and water lighting
constant. The road, inland sand and other ground controls all matched.
Three of 15,354,831 samples classified as water differed by less than
0.00000008. Checking all three again showed tiny sand contributions to
each of those shore pixels. The original mask treated 99.999% water
coverage as full water. There were no alpha, repeat or WebGL errors.

### Daylight at login

The first environment capture could read the initial zero direction of
the sun. The lighting probe already had the new direction, so the angular
refresh check could keep a dark texture until the sun moved. With clouds
off and game time held at ten in the morning, one manual refresh increased
the peak luminance near the sun from 0.0055 to 122 at mip 2.5. The sun
and camera stayed in the same place.

I traced first captures on eight fresh logins, half with shader
precompilation disabled. Three of four original captures had a zero sun
direction. The fourth got a one-frame delay from shader compilation.
All four runs with sky and dome updates first captured daylight on the
first refresh. Each used one capture. The environment now uses the active
viewer's camera when it refreshes, including after leaving a sealed space.
The browser probes include both the stale and refreshed lighting runs.
The water measurements above use the refreshed sky in both arms.

### Speckles along the horizon

When the camera looks past a distant ridge, cloud samples on either side
of the far clip plane can belong to the same cloud. The low resolution
pass used to reject neighbours on the opposite side of that line. It can
now blend these distant samples if the camera sees beyond 12 km and the
centre and neighbour both clear 7.5 km. Nearby silhouettes still separate
the sky from the aircraft and the ground. The history test still checks
the original depth classes.

I ran the two filters with independent histories from the same cloud
samples. Each measurement counted pixels brighter or darker than the
average of their left and right neighbours by over 0.012 in linear
luminance. This includes fine cloud detail. The nine high views used
the sparse cloud mode to exercise the filter at every altitude.

| Camera | Frames | Pixels per filter | Previous count | Updated count |
|---|---:|---:|---:|---:|
| Parked | 1,392 | 67,005,312 | 544,744 | 107,752 |
| Turning 0.0015 radians per frame | 1,392 | 67,005,312 | 349,844 | 51,904 |

The two control views at the quay and at 120 m were identical. At 96
paired GPU timings per view across all eleven positions, the median
change in filter cost was +0.006 ms. At full cloud resolution the game
can skip an extra draw that classified depth for upsampling. I counted
2,692 skipped draws in 8,701 cloud frames during the second climb and
descent. See `measurements/cloud-speckles.json` and
`measurements/cloud-descent.json`.

### Weather at the camera

The local rain and lightning estimate now uses the cloud shader's projection, wrap, drift, texture orientation and moving origin. The previous calculation applied the 100-fold repeat twice. Resizing with canvas also discarded the lower decks wherever the storm channel was transparent. The packaged maps now each have a 16 KiB grid of independent channels. Regenerate with `python3 tools/clouds/weather_grid.py` and verify with `--check` after replacing a map.

On all three maps I compared the estimate with the same channel weights applied to GPU texture samples at mip 3. Across 36,864 positions and three combinations of drift, repeat and origin, mean absolute error fell from 0.2480 to 0.0018 on a 0–1 scale. This measures agreement with the weather field at 1 km altitude. The volumetric shader also uses height, lighting and procedural noise. See `measurements/weather-grid.json`.

### Rain over the wing

Thin streaks broke into rows of bright dots against the Hellcat's wings.
The rain material estimates the width of a pixel across each streak from
the drawing buffer, camera and drop direction. It widens fine streaks
and reduces opacity in proportion, so a lower render scale does not
make the storm brighter.

I rendered 90 repeatable storms with the game material. For each pixel
I averaged 36 samples of the previous shader as a reference. Over
3,326,400 comparisons, RMS opacity error fell from 0.00726 to 0.00096
and errors above 0.08 fell from 5,062 to 3. Total opacity across the
crops changed by 0.02%. The separate width calibration and individual
GPU results are in `measurements/rain-aliasing.json`.

### Depth, lighting and motion

- The Hellcat's star-and-bar markings partition the original wing and fuselage triangles. This removes the extra surface that could flicker or intersect the skin. The flight check included ground views, close wing views and straight flight near 69 m/s at roughly 270 m altitude.
- The warehouse floor and quay use consistent depth ordering under reversed Z. Reversing submission order in the floor readback produced no changed pixels. The floor geometry dropped from 12,818 to 3,918 triangles at six draws.
- Cloud shadow output is bounded for RGBA16F, and temporal resolve rejects nonfinite history. In a fixed storm view, the three 512 × 512 layers had 647,749 nonfinite texels before the fix and zero afterwards. The cloud shader changes are reflected in both the vendored source and its browser build.
- The ambient occlusion pass reconstructs depth at pixel centers. Test both 1280 × 720 and 1279 × 719. The minimum value on the flat-plane GPU test changed from 0.359 to 1.0.
- At Cragstone Falls, the central crop went from 63.6% near-white to 0% in the sampled frames. The changes separate mist from streaks, fit falling sheets to the terrain and keep late effects aligned. Other views included the Cataracts of Sabella, Timaru Dam, Blue Ghost Falls and Ithaenc.
- Water pads sample the terrain swell. A 16-phase GPU test compared single, instanced and batched views at different terrain detail levels. At Fiun the ice edge now damps swell while open water continues moving. In a separate 24-phase capture, the compass lost at least 20% of its blue coverage in 8 frames before the fix and 0 afterwards, including a new login.

See [URL flags](url-flags.md) for the renderer switches. The live visual checks complement the isolated GPU and JavaScript tests.

## Playing through the changes

### Reading the Hellcat instruments

Two live northbound flights from Holtburg covered 1,939 m and 1,918 m at
up to 69 m/s. Each flight cycled through the same 18 window sizes. The
original heading, attitude, and side panels overlapped each other or the
game HUD 20 times in 11 sizes. No tracked boxes overlapped on the second
flight. The threshold was more than 1.2 CSS pixels in both directions.
At 640 × 360 the speed reading grew from 7.4 to 14 CSS pixels. At
320 × 700 it grew from 6.4 to 14. Speed and altitude keep their own
lines, with conversions and rate information below them.

A separate browser check measured 100 window sizes at six HUD multipliers
in a climb and a steep descent. It reserved an extra line in
the status panel and checked the instrument boxes against the space for
chat, radar, vitals and the hotbar. All 1,200 layouts fit. Primary text
in the two side panels stayed at least 14 CSS pixels and secondary text
at least 10, with no wrap or overflow in either panel. This check uses
the real instrument and scaling modules with simulated flight inputs.
The in-game driver accepts `/view?size=640x360` for repeatable resizes.

The side panels could still cover the wings on descent. Their spacing
now follows window height as long as the panel text fits horizontally.
I also checked the outermost fifth of each wing against both panel
positions in the same chase camera. The earlier layout covered at least
one projected point in 421 of 1,492 samples, including all 406 samples
during the descent check. The new layout kept at least 36 CSS pixels
clear in that flight at 1280 × 720. The test uses 148 projected vertices
and ignores depth. I repeated the 1,200 layout checks after moving the
panels. See `measurements/wing-clearance.json`.

The instrument comparison follows two climbs from Holtburg to 2,089 m.
I held the render scale at 70% on ascent and returned it to full size
above the clouds. The second flight averaged 57.1 FPS over 152 seconds
including screenshots and diagnostics. Use the flight viewer to scrub
the two recorded runs. Individual weather and aircraft poses vary.

### Camera and dungeon arrivals

The ordinary outdoor follow camera now checks its remaining line of sight against the visible sides of opaque building triangles after the physics sweeps. It reuses the placement geometry even when batching moves a mesh or its material leaves the cache. Cutouts, moving setups and indoor cells keep their existing collision paths. Use `?camBuildingSight=off` to compare.

The camera survey runs after the timed samples. It tries 6, 9 and 12 m distances, six pitch angles from 0 to 1.1 radians and 72 yaw angles. Each pair uses the same player pose. The first record for each stop includes the affected viewpoints in `sweep.changed`. The field check independently intersected the final segments with world-space triangles from the local DAT and checked screenshots of the affected views.

| Location | Blocked after physics | Blocked after correction | Previously clear views moved |
|---|---:|---:|---:|
| Highlands Trading Post | 27 | 0 | 0 |
| Cragstone town | 0 | 0 | 0 |
| Rithwic | 3 | 0 | 0 |
| Nanto South Camp | 22 | 0 | 0 |
| Sanamar | 0 | 0 | 0 |

Median cost per line-of-sight check ranged from 3 to 53 microseconds in the five scenes. These timings come from batches of 96 queries with a warm cache. The independent check covers the nearby building shells at these five poses.

In a dungeon, the follow camera also checks the opaque faces of nearby props after the physics sweeps. Large crystals in the wisp room could still hide the character. The camera tests the middle and lower edge of the eye sphere, then shortens the boom to the closest hit. Use `?camCellSight=off` to compare. This also follows the `camIndoorObjects` setting.

At 11 indoor stops the sweep used 4, 6 and 9 m, with the same 72 headings and six pitches. A separate raycast through the visible props found 507 blocked views among 14,256 before correction and zero after. Of those, 68 involved only the lower edge. All 13,749 clear views stayed put. The wisp arrival alone accounted for 157 affected views. At the normal follow angle, moving the camera forward about 1.45 m revealed the character between the crystals. Median query cost ranged from 4.17 to 108.33 microseconds by room after grouping nearby triangles for the sight test.

For indoor surveys, the fixed camera orbits at 4 m to stay inside the arrival room. In the Olthoi nest, the red and green map marker on top of the player is now hidden. Use `?cellDropMarkers=on` to inspect it. The portal destinations and server objects are unchanged.

### Zooming beside walls

At the Olthoi bend the character arrived at the expected location, but the screen filled with the wall behind them. A 0.3 m camera sphere hit the wall on a short sweep and went through it on a longer sweep along the same line. Near world Y = 47,964 m the spacing of single-precision coordinates is about 3.9 mm. The old test rounded the sphere center and closest point separately in world space and used a 1 mm tolerance.

The camera now works relative to the pivot 1.5 m above the player. It checks contact with faces, edges and vertices. The client maintains a bounding box for the actual physics triangles of each room and skips rooms entirely outside the sweep. The final contact calculation uses double precision for the remaining triangles. A separate generated test of 1.6 million sweeps included thin and wide triangles, edge grazes, overlapping starts and long camera moves. The final code agreed with a separate NumPy calculation on hit or miss and to within 1 mm on contact distance. The Rust tests include reduced failures from that comparison.

Use `--zoomSweep` on a loaded dungeon stop. The live check used 72 headings, seven pitches and eight lengths on a 1/256 m grid. If even one length disagreed with the first observed contact by at least 1 cm, that counted as one inconsistent direction. Pivots were held fixed across packages. In the storm chamber I repeated the casts from the recorded position after the player settled 6 mm away on a return visit.

| Measurement at 14 positions | Earlier | Relative coordinates and edges | Skip distant rooms | Final precision |
| --- | ---: | ---: | ---: | ---: |
| Inconsistent directions out of 7,056 | 489 | 0 | 0 | 0 |
| Median of room times per sweep in µs | 21.96 | 21.53 | 4.95 | 5.90 |

The room filter preserved all 56,448 distances at the 0.01 mm recording precision. Each room time is the median of seven batches of 576 queries, including the WebAssembly call, visible cell list transfer and hit release. These are separate visits. The timing covers the room mesh sweep alone. At the Olthoi bend 115 of 504 directions were inconsistent in the first pass. The final follow camera pulled in and crossed the cell boundary to the corridor side. See `measurements/zoom-sweep.json` and `measurements/zoom-distances.json`.

I also checked the final camera against visible geometry in 19 rooms. From each arrival pose I tested 1,296 angles and traced both the center and lower edge of the camera back toward the player. Of the 24,624 ideal positions before any collision handling, 13,120 had at least one line crossing a nearby opaque wall triangle in the visible cell batches. None still crossed after correction. With physics active, testing the visible room props separately cleared 602 obstructions, including 154 in the wisp room. All the other views stayed put when the prop check was enabled. Wall and prop counts can overlap. This covers loaded geometry at the tested positions. See `measurements/zoom-visibility.json`.

### Repeated dungeon props

Once the room props attach, opaque meshes in the visible cells can share a draw if they use the same material, transform and vertex format. Each camera and shadow cascade selects only the spans it can see. The original per-cell meshes continue to handle picking and camera clipping. The client builds at most one group per frame and releases its buffers when the associated cells leave the scene. Grouping only applies to sealed interiors on the standard cell layer. Use `?cellStaticGroups=off` or set `HB_CELL_STATIC_GROUPS=off` on the local driver to compare.

Nine of 15 rooms had eligible groups. At each of those stops I captured five full-scene views to a 1280 × 720 RGBA16F target. One view hid every third participating cell. Within each view I drew the original props, the grouped props and the originals again without advancing gameplay. All 45 comparisons matched exactly in colour, alpha and submitted prop triangles. For those props the calls fell from 832 to 287. The count excludes all other scene objects. The biggest set of extra geometry was 2.16 MiB in the portal hall. The six remaining rooms kept their per-cell draws.

Run `repeat/props.mjs --local-props` from the evidence archive with the driver logged in, `HB_CELL_STATIC_GROUPS=on`, `HB_ENTITY_BATCH=off` and `HB_CAM_CELL_SIGHT=off` for the original arrival angles. Data is in `measurements/prop-groups.json`. The follow camera comparison separately measured the accelerated traversal of merged triangle runs. In the wisp room the median time per check went from 501 to 60 microseconds. Across 15 rooms and 4,320 endpoints the largest difference in the returned segment fraction was below 1e-12.

### First teleport after login

After spawning outdoors I waited 17 seconds, started a 28-second V8 profile, and teleported to the wisp room. Each trial used a new Chromium process with the same local assets, High preset and follow camera. Cross-cell prop grouping was off. The two original trials preceded the two updated trials. Disk and driver caches may carry over.

| Trial | New links | Blocking first uniform queries | Worst frame | Frames over 100 ms | Particle matrix CPU | Warm frame p95 |
|---|---:|---:|---:|---:|---:|---:|
| Before 1 | 32 | 650 ms | 274 ms | 10 | 1,035 ms | 21.8 ms |
| Before 2 | 29 | 663 ms | 327 ms | 11 | 1,070 ms | 21.3 ms |
| Updated 1 | 11 | 22 ms | 188 ms | 9 | 100 ms | 22.4 ms |
| Updated 2 | 9 | 13 ms | 163 ms | 8 | 117 ms | 22.3 ms |

The warmup camera included both lightning lights. The indoor draw camera excluded them, forcing a second program for each affected material. Both cameras now see the same lights. During a strike, the indoor mask still zeros both lights and hides the bolt. Time spent in the first WebGL active-uniform query for each program comes from direct timers. The other frame pauses include asset loading, garbage collection and time off the main thread.

Particle timing covers the interval from 6.2 to 27 seconds of each profile. The matrix writer on detached particle slots now uses a direct Float32 buffer copy. A replay after each updated trial compared 1,885 live matrices in total against Three.js and found zero changed bytes. The warm frame p95 did not improve. See `measurements/teleport.json` for individual intervals, programs and matrix timings.

### Returning to dungeons

**Fade character near walls** in the camera settings lets you see through the player when a wall forces the camera close. It begins to help once the camera is over half a metre closer than requested. The effect reaches full strength with a metre of lost distance. As the camera backs out, the extra fade now eases off between 0.35 m and 2.35 m from the pivot. Turning the setting off keeps the usual fade right next to the character.

I made 24 turns in each of six dungeons. The camera remained indoors through all 3,168 frames. In some of the tightest turns the character's shoulders filled the screen. I recorded how often the player's meshes covered each pixel at 384 × 216 in a second test across six dungeons and Sanamar. The table estimates how much of the central 128 × 72 pixels the character blocked. It uses each pixel's layer count and the opacity that would apply at that distance. Actual colours depend on the lighting, texture and depth order.

| Camera pose | Views | Ordinary fade only | Wall fade ending at 1.25 m | Wall fade ending at 2.35 m |
| --- | ---: | ---: | ---: | ---: |
| Requested at least 4 m, actual below 1.25 m | 265 | 88.5% | 27.0% | 10.0% |
| Requested below 4 m, lost over 0.5 m | 65 | 79.6% | 36.7% | 29.3% |
| Within half a metre of requested distance or farther | 485 | 15.6% | 15.6% | 15.6% |
| All views, including intermediate distances | 1,232 | 34.2% | 18.7% | 14.5% |

In the first row, 46 views still exceeded 60% coverage with the shorter wall fade. Extending it to 2.35 m cleared all 46. Twelve close zooms against walls still exceeded 60%. Extending the fade to 2.65 m affected another 233 comparisons without reducing the total number of heavily obscured views. The revised setting matched the ordinary fade in all 485 unobstructed or lightly compressed views.

I then rotated the live follow camera with the setting on, off and on again at four dungeons and Sanamar. Each site also had 48 checks at different zooms and headings. Across 3,000 moving samples and 54 settled views, the opacity applied to the player always matched the expected value to the client's 1/128 step. See `measurements/follow-walls.json`, `measurements/follow-coverage.json` and `measurements/follow-toggle.json` for the successive tests.

**Extra dungeon light** in the graphics settings starts at zero, offers 5% steps and leaves daylight alone. With the default Neutral tone curve the slider recovers detail in shadows during the existing color pass. The adjustment tapers to zero before bright highlights. An area with no color stays black. Alternative curves and clients with grading disabled use the ambient light. Cancel restores the starting brightness.

I tested 18 indoor stops plus an outdoor control in Holtburg. At each stop I used the same camera for six captures, with the slider off, at the previous full ambient boost, at 35%, 70%, 100% and finally off. The two close views by the Olthoi Worker and the Drudge Robber use parked cameras. The rest use the follow camera. The figures below measure display brightness in a 1,256 × 437 crop below the status bars, using 0.2126 R + 0.7152 G + 0.0722 B on the 0–255 image channels. Moving lights and creatures can change between shots.

| Share of the crop | Off | Full ambient boost | Full shadow adjustment |
| --- | ---: | ---: | ---: |
| Olthoi nest below 20 | 98.7% | 69.2% | 33.8% |
| Catacombs below 20 | 76.9% | 50.9% | 10.0% |
| Penguin cave below 20 | 55.6% | 14.9% | 5.8% |
| Crystal chamber above 223 | <0.1% | 63.0% | <0.1% |

At maximum strength the floor in the crystal chamber kept its pink tint. The close view of the Olthoi Worker remained very dark, with 76.2% below 20. Dark colors are still limited by the source texture, and full strength can reduce contrast in midtones. At Holtburg the dungeon adjustment stayed at zero and daylight stayed at 35% through every step. See `measurements/dungeon-light.json` for the readings.

The camera could reach a returning dungeon while its texture tile was marked empty. Keep the occupied tile available when sealing the interior, let the current room submit its surfaces on return and retire pending work with the old cell. A late BC7 texture can now join an existing draw pool. Its individual mesh stays visible until the pooled replacement commits. Pages reclaim only layers without a live owner, including checks for parked geometry and pending work. The page budget includes compressed mip levels and the actual size of the normal and relief maps.

I used the 13-stop `--follow` route above, each time starting from Holtburg with a fresh login, clouds enabled, High at 1280 × 720 and character batching off. After 6.8 s per stop I measured two 2.75 s windows. Every pass reached the same 13 viewer cells and camera positions. Each room contributes equally to the mean of its two draw counts.

| Change included | Mean draws | Frames over 50 ms | Frames sampled | CPU array space at last room |
|---|---:|---:|---:|---:|
| Draw pools off | 190.31 | 7 | 4,263 | — |
| Preserve the occupied tile | 149.54 | 7 | 4,250 | — |
| Recover delayed textures | 136.73 | 4 | 4,270 | 97.0 MiB |
| Reuse free layers, correct seams and fade | 129.81 | 2 | 4,279 | 82.1 MiB |
| Size compressed pages and allow the returning room to load | 118.69 | 1 | 4,276 | 102.3 MiB |

The last pass submitted 20.6% fewer draws than the occupied-tile pass. Median FPS stayed at 60 on this display. The storm room went from 119 draws to 67 and the Olthoi nest from 102 to 53. The wisp chamber stayed at 145. The Moarsman room went from 194 to 195.5. Population and query scheduling can vary between visits.

After texture recovery alone, 4,042 attempts to add layers had met full pages. After resizing and reuse, that counter stayed at zero through 14 further visits including the penguin cave. Across the 27 snapshots, all 4,612 requested pooled surfaces on the destination tiles showed as visible. This checks pool bookkeeping after warmup. Depth, occlusion and other scenery can still hide surfaces. The final CPU arrays after the return leg occupied 132.9 MiB. Driver allocations can differ.

The new coverage exposed a shader problem. A packed relief map could turn most of a wall black. In a fixed 1220 × 465 crop, the percentage of pixels with display luminance below 5/255 fell from 67.7% to 8.1% in the Moarsman room and from 66.8% to 13.3% in the Tusker corridor. The corresponding figures with pooling off were 7.2% and 12.8%. The crevice term now uses ordered smoothstep edges and follows the ambient occlusion setting.

### Light sources and character detail

An Ember's held flame can outlive the room where the Ember was visible. The light selector now checks the carrier chain, including equipment with no cell of its own. In an early run, eight lights from hidden carriers survived the jump into the frost room. On the repeat run that count fell to zero.

The old falloff substitution included comments absent from the distributed three r184 shader. It left the inverse-square response in place. The correction applies linear falloff to finite point and spot lights before softly limiting the brightest channel to six linear units. The whole colour scales together. The limit accounts for three folding intensity into colour and keeps the angle and distance response at the edge of the light. The sun and unbounded lights are unchanged. Use `?lightClamp=physical` to compare with the unmodified three response.

### First flash and overlapping particles

For 56 shield, skill, attribute and enchantment scripts the immediate cue uses the script colour. Gains expand and losses contract. `?castPlaceholder=off` still suppresses the temporary cue when the character has a script table.

I triggered 33 effects in Sanamar and repeated seven in the Drudge room and Shoushi. Each local `@effect` played at full strength. At each sample I froze the scene and rendered the old and new profiles twice in alternating order. The table counts pixels with all three RGB channels at least 235 in the central 512 × 520 pixels of each finished frame.

| Location | Distance | Casts | Samples | Near-white before | Near-white after |
|---|---:|---:|---:|---:|---:|
| Sanamar | 4.45 m | 33 | 66 | 843,152 | 67,207 |
| Drudge room | 4.45 m | 7 | 23 | 91,622 | 9,536 |
| Shoushi | 9 m | 7 | 23 | 85,381 | 15,041 |

The repeated pair across those 112 samples gave 1,020,054 and 91,779 pixels. Postprocessing history can move a few pixels across the threshold. This set deliberately includes dense effects. The result measures loss of colour detail where bright sprites overlap. It cannot measure how easy it is to read every effect.

The first stop isolates the 31 changes to analytic sprites. Level and augmentation effects share several rings. The other stops also soften the extra Level Up shell while it overlaps the rings. In a separate four-frame Sanamar check that changed only the shell, near-white pixels fell from 27,670 to 23,526 over the whole crop but increased from 1,225 to 1,638 in its central 100 × 296 strip. See `measurements/spell-light.json` for both pairs of renders and the individual spell timings. `tools/particle-fx/tier2_overrides.json` keeps the authored values when refreshing the catalog.

### When each spell appears

I logged in eight times at the Sanamar compass. Each time I let the scene settle for 65 seconds, moved the camera to 4.45 m and played Level Up, Shield Up Green, Skill Up Blue and Dispel All three times in that order. Every emitter appeared in a draw, then cleared. I ran the four configurations in one order and then reversed the order.

The table measures two moments. The client first draws a temporary shape to acknowledge the spell. It also loads a script, creates emitters and draws their particles. Each measurement starts at the local game event and ends when the renderer has submitted the corresponding frame. This excludes the network trip and the display refresh. Shown are medians in milliseconds across eight first casts and sixteen repeats per row. Program links are totals during the first casts. Later spells can share programs from earlier spells.

| Preparation | Links | First flash | First particles | Repeat flash | Repeat particles |
|---|---:|---:|---:|---:|---:|
| Original | 20 | 46.45 | 163.20 | 11.10 | 71.25 |
| Warm shapes and apply new colours | 4 | 17.60 | 137.65 | 11.35 | 70.65 |
| Also warm shared aura materials | 0 | 18.30 | 143.35 | 12.05 | 62.95 |
| Also dispatch due hooks sooner | 0 | 17.05 | 134.80 | 11.55 | 55.95 |

Three shapes use different shader programs in the fogged world and glow passes. Detached copies prepare both versions without moving a live portal or aura. After the script loads, a hook due now can run in a microtask. Future hooks keep their timer and place in the queue. On repeats the median time from scheduling to the first attachment changed from 16.0 to 1.0 ms with that last change. See `measurements/spell-response.json` for all 96 events, including individual spell timings.

### Preparing the player's spells

On eight more logins I kept the improved cue and shader preparation on both clients. Each login loaded six entity tables and the shared effect list. The original order filled the player's first 16 slots with several strengths of a few attribute changes. Now the player table tries full-strength effects first and reads up to four scripts at a time. Other tables keep their original order. Each table still selects up to 16 scripts. The warmers share a list of record IDs and release their temporary WebAssembly objects before a cast.

I checked the script and all create-particle emitters selected at strength 1 for each of the 139 entries in the player's table. The records for 57 effects were ready, up from 41. All 41 stayed covered in this scene. The warmers made 400 calls to WebAssembly per login, down from 563. The extra distinct records cost 4,448 bytes in the installed catalog. Those sizes exclude transport overhead and cache hits. Elapsed time for the player's reads fell from a median 7.78 s to 4.19 s during loading. Other game work ran throughout.

| Time to first particles, ms | Table order | Player first |
|---|---:|---:|
| Level Up | 129.1 | 55.5 |
| Shield Up Green | 132.7 | 142.9 |
| Skill Up Blue | 122.5 | 79.3 |
| Dispel All | 157.1 | 102.7 |
| All first casts | 131.1 | 88.6 |
| All repeat casts | 59.0 | 59.6 |

Four fresh logins per version, two rounds of those four spells per login, with 60 seconds to settle before casting. Each version went first in two pairs. Shield Up Green already had all its records in both versions. Its first draw was slower in this sample. Initial flash times across first casts were similar at 17.85 and 18.80 ms. See `measurements/spell-preload.json` for the 64 events and the lists of ready effects.

### Preparing particle models

I tested eight effects twice per login, starting two names later on each of four rotations. Every version used the same script priorities, cue shaders, weather settings and camera, with the precomputed sky files. I waited for the background reads to finish, then played the effects at strength 1 on a local server. The clock starts at the local event. The first render that submits a particle batch for a new emitter counts as its appearance. Batches can include other particles.

| Preparation | Pixel requests during first casts | First render number | First particles | First casts ≥100 ms | Repeat particles |
|---|---:|---:|---:|---:|---:|
| Scripts and emitters | 49 | 5 | 111.65 ms | 20 / 32 | 59.35 ms |
| Also 11 priority models | 24 | 4.5 | 104.00 ms | 16 / 32 | 60.45 ms |
| Also 47 common models | 0 | 2 | 62.95 ms | 5 / 32 | 61.55 ms |

Render numbers and times are medians across 32 casts per column for each version. The mean render interval per cast had medians of 17.0, 17.1 and 17.4 ms in the first round. The initial flash stayed close to 17 ms. The median of the longest emitter creation per cast changed from 60.75 to 1.90 ms. The 84 emitter requests in each first round all succeeded. I matched surfaces to the hardware models of the spell to exclude four unrelated scenery requests in the repeated rounds.

The difference varied by spell. Shield Up Green went from 144.35 to 87.75 ms and Enchant Down Orange from 150.0 to 48.1 ms. Level Up took 48.2 and 50.45 ms. Each has four first casts per version. The 47 models share 26 textures containing 188 KiB of RGBA pixels before mipmaps. The installed catalog links 83 effects with particles to subsets of these models at full strength. Their records can still take time to arrive.

The last wave of model reads finished a median 46.36 seconds after navigation in this trial. An immediate cast can still be cold. Low bandwidth and wireframe skip the background model reads. Each manager shares a promise for a shape between its geometry and material factories. Unused WebAssembly parts are released along with the first part. Closing the manager frees the geometry, buckets and material pool. See `measurements/spell-models.json` for the 192 events.

### Waiting for spells after arrival

The first test waited for the shared cast scripts before it loaded any of the models. I tried starting the common player effects as soon as the player’s own scripts and emitter links were available. Both orders load the same 47 models. I used local sky generation and four fresh logins per order at Sanamar, then played each of the eight effects once per login.

| Order | Arrival, s | Player scripts, s | First 11 models, s | All 47, s | Arrival to first 11, s |
|---|---:|---:|---:|---:|---:|
| Together | 15.23 | 24.49 | 36.74 | 40.46 | 21.32 |
| Player first | 14.86 | 23.93 | 26.91 | 39.26 | 12.18 |

Arrival is the last of three milestones, when the sky is ready and the ground and player have both drawn. The first four columns are medians from the start of navigation. The last column uses the difference on each login. The client now shares requests for the same records and starts the first group earlier. A nearby NPC can start the same script load first without preventing the player from getting priority.

All 64 casts came after the background work finished. The 168 matching surface lookups up to the first drawing frame all hit the cache. The median first drawing frame was the second in both groups. Unrelated activity later in the recording is excluded. An earlier cast can still need to load a model.

### Checking a single pass on spell rings

Translucent rings can draw their front and back faces together. I compared separate and combined draws in both orders using Shield Up Green, Shield Down Orange and Dispel All. In each of 18 full frames the ring took one draw per pass, down from two. Neither Shield spell changed any RGB channel by more than one display level in the paired comparison. The Dispel frames differed even when I repeated the same setting. They provide a poor test of the ring alone.

I made nine more casts to isolate the geometry, transform and material from the moving world. Three camera angles, two ages and two fog settings gave 36 pairs of 1280 × 720 half-float renders. Repeating a setting produced identical buffers. Combining the draws changed RGB values in 145,396 of 355,446 lit pixels as the order of additions changed. To put those differences in perspective, the largest channel change after mapping each linear value `x` to `255x / (1+x)` was 0.063 of one level, rounded up. The game uses a separate display transform. Both tests are in `measurements/spell-response.json`.

### Terminal and warehouse

With a local warehouse and a moored ship, select a warehouse pad in the ship display. Use **Unload** to move cargo from the vessel, **Load** for the return leg and **Watch cargo** to follow the handoffs. The display tracks the selected vessel, crane, yard truck, stack and pad. A moored ship can remain under autopilot while boarded.

**Moving several boxes.** Select the first pad, then **+ Pads** and the other pads in the order you want them served. A gold dot marks an occupied pad. Choose empty pads to unload or occupied pads to load. Check the preview for each container number and size. **Single** returns to one move. Once started, **Stop after this transfer** lets the current box reach its destination. Leaving the bridge also drops pending moves. A replacement container or a changed deck slot requires a new preview. The preview uses a copy of the deck and its lift reservations. It does not assign a new serial number on the actual ship.

The narrow display keeps each manifest entry on one line. I checked 11 viewport sizes from 320 × 568 portrait and 568 × 320 landscape to 1920 × 1080. Each of three states included a return to 1280 × 720. In the 36 captures, all 204 displayed controls and labels fit and were reachable at their centres.

**Quay traffic.** An eastbound tractor leaves berth two by the east ramp. A tractor returning empty to the other berth can back along the rail instead of turning under the gantry. Consecutive exports reuse a chassis. These moves can take longer. The cargo camera stays 15 m above the yard on the raised quay and follows the deck with its aim. In 124,569 tractor views sampled every third simulation step at 15 Hz, the former height intercepted a crane beam 795 times. The revised camera and mast layout kept the centre clear. Peripheral rays can still intersect the structure.

Across 36 simulated sequences at 15, 30 and 60 Hz, all 234 transfers completed with the planned box numbers. The tests covered both berths, all six three-pad orders and changes of berth between transfers. An offline check compared oriented cab and trailer footprints with the other tractors, stacked boxes, crane sills and light mast bases at 1,009,255 steps. The smallest separating-axis margin in that model was 0.36 m. This check covers the scripted roads and sampled poses. It does not simulate contact with every detail of the mesh.

I also ran two round trips at normal speed using the bridge controls in C3, C2, C1 order. Kestrel returned with the same boxes and all 12 loaded pallet slots. Windward kept its own manifest. Unloading and loading took 975 and 463 simulation seconds on the first route, then 996 and 524 on the revised route. The return status log has a 15.8 s gap while travelling empty. The camera trace continued across it. The second trip exposed two blocked views in 7,733 samples. Moving the floodlights cleared both on replay. A separate tick-by-tick test caught the camera dropping back to the bridge between consecutive jobs. It now holds the last view until the next job begins.

**Equipment updates.** Crane and tractor instance buffers now follow the parts that change. I recorded 8,500 live frames of the return trip, replayed every fifth equipment pose and also replayed the lines on both moored ships over 540 frames. The world transforms and instance buffers produced the same hash. Buffer updates for the five cranes and three trucks fell from 27,200 to 1,266 across 1,700 poses. The mooring lines changed on every frame. In Chromium a direct copy into the line buffer took a median 3.9 µs for both ships, down from 21.7 µs across 20 intervals per method. Node showed the opposite result for those two sets of lines, 2.2 to 2.6 µs. See `crane-updates.json`, `freight-hud.json`, `bridge-round-trips.json` and `quay-road-tests.json` in the measurement archive.

The berth-two check used two loaded ships, 42 containers and 70 TEU apiece, with 299 containers in the yard. The original handoff could pick a container up 189.5 m from the tractor. The tractor now stops beside the pad, aligns the deck and moves the box laterally over nine seconds. The C3 round trip followed a 20-foot reefer through both cranes and both trucks, then checked the cargo manifest and the untouched ship. Additional checks covered C1, C2, both berths and 15, 20, 30 and 60 Hz simulation steps. Use `node harness/port_e2e/run_e2e.mjs --tier=all` for the deterministic terminal tests.

The warehouse reuses obstacle snapshots only while the input geometry still matches. During route evaluation, nearby candidates cover the motion between searches. Precise corner and separating-axis tests still run in the original order. A trial pose uses the same motion and interlock code as a live forklift and skips copying wheel animation and status data. The stress test and real-time navigation run on the client. Moving reroutes and special docking paths still run on the main thread. A long search there can delay a frame.

For a direct comparison, the warehouse manager and kinematics from `28178547` and the updated pair ran against the same seven route groups (43–45, 47 and 49–51 in `tests/vehicle_warehouse_manager.test.mjs`). Runs used three logical CPUs in the order original, updated, updated, original. Per-case hashes of position, heading, speed, status, carried item and fork height matched on all four runs, with 295,972 ticks across 162 cases per run. Pooled first-tick median fell from 251 to 168 ms and p95 from 1,001 to 707 ms. Background game activity can affect these timings.

### Looking closely at the cargo

I staged the ship, yard, crane load and walkable models at Flatland. To check depth conflicts I held the camera still, repeated the frame and then reversed the order of the body's triangles. In the 13,277-pixel mask over a high cube's yellow and black corner bands, two ordinary frames agreed. Reversing the order changed 492 pixels. Moving the bands 4 mm clear of the post brought that to zero. A second defect was visible even with a stationary camera. The door bars on a shipboard high cube extended 1.23 m above the roof and the same distance below the floor. The bars and central gasket now fit within one tier.

The table counts RGB differences over 4 in any channel out of 255. I moved the camera sideways in 16 steps of 1/16 pixel at the panel centre. Perspective changes that distance elsewhere. Counts include the ordinary movement of edges, so the order check above is a better test of z-fighting.

| Surface | Comparisons | Before | After |
| --- | ---: | ---: | ---: |
| Bands on the crane load | 212,432 | 57,577 | 297 |
| Tops of the two walkable containers, 16 views | 4,391,648 | 82,887 | 5,534 |
| Crane load roofs | 555,152 | 23,167 | 3,261 |
| Yard roofs | 555,152 | 21,996 | 2,977 |
| Shipboard roofs | 555,152 | 20,377 | 3,589 |
| Side panels, 28 elevated views | 8,757,568 | 54,761 | 1,115 |

The roofs and sides use continuous pressed sheets. Blowing sand crossed some ground-level side masks, so I repeated those views 13 m up. The three finishes changed 11, 1,115 and 2,563 samples respectively. In the first set of pictures it was hard to make out the ribs on the shadowed side of the red box. I kept the middle setting. All stationary and order controls in the elevated run agreed.

### Viewing the terminal from sea and land

I loaded 80 boxes on the feeder ship and 500 in the yard at the north-coast terminal. The ship's cargo went from 57,984 to 46,144 triangles, the yard from 451,976 to 357,976. Each uses at most six draws per pass. Refrigerated high cubes now use the tall body as well as the tall stacking height. The yard also recognises the cooling unit from the cargo code.

The client refreshes bounds when the manifest changes. It checks each pool against the current camera and each shadow frustum separately. With the new models in both runs, I toggled these checks over 12 cameras and 12 rotations per camera. All 132,710,400 RGBA16F pixels agreed before postprocessing. Six light views per camera matched across 42,467,328 depth texels, including 2,177,989 occupied texels. The shadow passes submitted 712 cargo draws with the checks and 864 without them.

On High at 1280 × 720 on the GTX 1080, each camera track used four blocks of 90 frame intervals per setting. From the sea the checks reduced the average main-camera cargo count from 12 draws to 6 and from 404,120 triangles to 46,144. GPU time for the scene including shadows went from 1.45 to 1.28 ms. At the quay the count fell to 4.58 draws and 32,718 triangles on average. Looking down on the whole yard still needed 12 draws. The complete before and after run there averaged 60.06 and 60.01 FPS respectively.

### Waiting for a forklift

A live, stopped forklift can now plan an ordinary single-destination departure in a module worker. The truck shows a violet lamp, stays parked and holds its reservation while planning. The next tick checks the obstacle snapshot and compares the layout, start, destination, heading and load. The manager checks live robots and applies the normal traffic rules. If the yard changes, the truck waits for a replacement route. After three consecutive outdated answers for the same departure it plans locally against the current yard. This can cause a long frame in a continuously changing yard. Failed workers also fall back to local planning. Use `?warehouseRoutes=sync` to force local planning.

Up to eight completed paths can be reused for identical requests on the same obstacle snapshot. The manager receives a fresh copy each time. A change of 0.01 mm at the start position caused a miss in the regression test. Clearing the hub drops pending requests and saved routes.

I measured a loaded departure from the turntable toward the centre container on the flatland apron. Eight managers each ran twice in each session, alternating planner types in ABBA BAAB order. The timer ran from queuing a trip through five animation frames after planning. The rest of each trip used accelerated playback with a fixed 1/60 s step. All 32 trips matched for 2,554 driving ticks, including heading, cargo, fork height and status.

| Session | Planner | Trips | Median peak frame | Median peak manager tick | Median wait to drive |
|---|---|---:|---:|---:|---:|
| Before reuse | Local | 8 | 345.4 ms | 326.7 ms | 326.8 ms |
| Before reuse | Worker | 8 | 24.7 ms | 1.2 ms | 632.7 ms |
| Updated | Local | 8 | 316.0 ms | 302.3 ms | 302.3 ms |
| Updated | First background search | 4 | 23.2 ms | 1.9 ms | 664.4 ms |
| Updated | Identical repeat | 4 | 18.3 ms | 0.9 ms | 0.9 ms |

The background search took longer to get moving. It kept the game responsive. All 16 local trials had a frame over 50 ms. None of the other 16 trials did. Reuse applies to a truck sent from exactly the same spot. Ordinary driving can end with a different pose. Run `node "$FIELD/repeat/warehouse.mjs" --local-warehouse` from the client with `FIELD` pointing at the extracted evidence archive to repeat the second session.

Trucks requesting exactly the same departure can now share a pending
search. Each truck receives its own waypoints. Cancelling one waiter
leaves the others in the queue. Any reply restarts the worker's 30-second
timeout so a busy queue can keep moving. The tests in
`tests/warehouse_routes.test.mjs` simulate both a stopped worker and
repeated movement of the containers. After the third invalidation the
loaded forklift matched the local planner for 64 more driving ticks.

### Shortening the first forklift search

I repeated the loaded turntable departure with the same starting point,
three container positions and destination. The forklift checks each
proposed turn in a simulation before driving. It now discards a required
arrival if even a straight line at the maximum permitted speed could
not reach the waypoint in time. It still simulates partial routes and
requests for a failure pose. Nearby obstacles are gathered with a metre
of extra clearance for the next few simulation steps. Each step still
checks the original collision bounds.

A retry that moves the destination away from an edge can reuse identical
approach turns for the same departure. The planner checks every coordinate
and driving option without rounding the waypoint. The fallback checks
all obstacle positions, rotations and filters before sharing its snapshot.
My first pass saved fewer steps on the main thread because that path
recreated the list even when all the obstacles were unchanged.

I alternated the original and revised planners in one browser. Each of
16 managers sent the truck twice. All 32 drives matched over 2,554 ticks
each, including heading, position, load, fork height and status. Both
planners still ran a complete simulated drive at 60 Hz after the timed
departure. The revised search projected 64,285 steps before driving,
down from 144,523.

| Planner | Trips per version | Median peak frame | Median wait to drive |
|---|---:|---:|---:|
| Local fallback | 8 | 322.35 → 192.60 ms | 309.55 → 181.10 ms |
| First worker request | 4 | 21.60 → 20.95 ms | 642.90 → 534.15 ms |
| Exact repeat with worker | 4 | 18.70 → 18.55 ms | 0.95 → 0.95 ms |

All 16 local searches still had a frame over 50 ms. No worker or repeat
trial did. Median solve time within the worker fell from 569.15 to 460.40 ms.
Starting a worker, sending the request and waiting for the next tick add to
the driver's wait. See `measurements/forklift-browser.json`.

#### Replaying the full departure set

After closing the game I ran 265 requests in four new Node 22 processes,
in the order earlier, revised, revised, earlier. All four runs reproduced
the 253 routes and 12 failure messages exactly. Inputs were unchanged.
I averaged the two times per request for each version before calculating
the percentiles. These times cover the search alone, including the
first call in each process.

| Requests | Median, ms | p95, ms | Slowest, ms | Total, s |
|---|---:|---:|---:|---:|
| All 265 | 34.96 → 28.51 | 661.09 → 445.77 | 16,774.41 → 3,413.65 | 88.13 → 34.23 |
| 253 routes | 29.60 → 25.55 | 255.54 → 181.27 | 1,006.34 → 818.44 | 19.65 → 15.73 |
| 12 unreachable | 5,065.53 → 1,471.53 | 16,774.41 → 3,413.65 | 16,774.41 → 3,413.65 | 68.49 → 18.51 |

The revised search was faster on 215 of the 265 requests.
Some cases still took seconds. In the game, a worker usually keeps
that wait off the rendering thread. Local fallback can still pause the
game. See `measurements/forklift-replay.json`. The earlier
`measurements/forklift-departures.json` provides the reference hashes
and an intermediate timing trial. Run `repeat/forklift.mjs` from the
web client directory to check the same routes.

### Five forklifts requesting a route together

The route worker searches one path at a time. Other requests now wait
in a queue on the client until the worker is available. A truck can
withdraw while it is waiting. If a container moves, the waiting trucks
plan against its new position. The truck already in a search checks the
result before moving. It can still retry or fall back to local planning.

I tested four fresh logins in the order original, queued, queued,
original. Within each login I used four fresh managers and the same
five loaded trucks. I reversed the scenario order for the second pair.
The changes happened just after the first tick, while all five were
waiting. I turned a container by 0.01 radians, replaced truck 112 to
cancel its drive, did both, or left the yard alone.

| Scenario | Searches sent | Outdated results | Median time until all continuing trucks were ready |
|---|---:|---:|---:|
| No change | 10 → 10 | 0 → 0 | 2.41 → 2.60 s |
| Turn container | 20 → 12 | 10 → 2 | 3.87 → 2.59 s |
| Replace one truck | 10 → 8 | 0 → 0 | 2.37 → 1.70 s |
| Both | 18 → 10 | 8 → 2 | 3.36 → 1.97 s |

Each row covers two managers per version. Across the eight managers
the median wait went from 2.92 to 2.26 seconds. The queue did add time
in the unchanged yard. All 36 completed drives per version produced
identical hashes of the simulation poses. No truck moved while waiting.
There were no worker failures, pending jobs or local fallbacks at the
end of these runs. The replays use temporary models in the browser.
See `measurements/warehouse-queue.json`.

### Rechecking a changing container yard

I repeated the turntable test with the installed client. Each condition
used four managers with a worker and four with local planning. Each
manager started the same drive twice. For the local reference I placed
the container at its final angle before requesting a route. In the worker
runs I changed its angle when a search was sent.

| Changes | First drive | Wait, ms | Peak frame, ms | Second drive | Wait, ms | Peak frame, ms |
|---:|---|---:|---:|---|---:|---:|
| 0 | Worker | 501 | 20.4 | Reused | 0.95 | 17.9 |
| 1 | Worker retry | 766 | 22.2 | Reused | 1.00 | 18.7 |
| 3 | Local fallback | 1,131 | 186.7 | Worker | 175 | 18.6 |

The time columns show medians across four departures. Three successive
stale results still cause a long frame when the local planner takes over.
All 48 drives including the local references had identical sequences of
2,554 poses. See `measurements/warehouse-delivery.json`.

### Town status

On foot, approach the compass or depot, then press **R** or click the prompt. **Escape** closes town status. The client requests information from ACE and shows the response for that town. A read-only inspection makes no ownership change.

The close button stays in view while the reports scroll. After dismissal, passive reports update the cache silently. Inspect again to reopen. Orders and facilities belong to the selected town, and convoys can arrive or depart there. Survey messages lack town IDs, so an inspected town only shows deposits referenced by one of its reporting facilities.

Net power uses the latest readings from the reported units. ACE sends a positive magnitude for both demand and generation. The client uses equipment type for direction and respects inactive zero readings. For example, a 150 kW generator and a 28 kW borehole miner show a 122 kW surplus. A missing reading or an unknown nonzero load produces “Net unknown”. Battery charge uses the combined reported capacity.

Compass and depot surfaces follow the actual terrain triangles, including across cell diagonals. The kiosk and lamps stay upright. The live checks in Glenden Wood and Hebian-To sampled the surface against the terrain before and after fitting. At Glenden Wood 4,077 out of 9,393 samples originally had at most 3 mm of clearance and 3,390 floated over 12 cm above the ground. Both counts fell to zero. Grass masks use the same deployed footprints.

[ACE patch 0031](vehicles-2026-11-01/ace/0031-fix-economy-place-town-fixtures-on-open-ground.patch) is optional. Of 54 fixtures in 27 affected towns, 41 initially spawned. ACE logged 13 placement failures. The revised sites move 12 compasses and 24 depots, keeping the same registry anchors. All 54 spawned. For every fixture, the local player approached within interaction range, R opened the matching town panel, ACE returned the correct ID and Escape closed the panel. Checks included the Dryreach well, Eastwatch Life Stone, Wai Jhou portal, Fiun Layeel and the raised structures at Linvak Tukal and Xarabydun. The test shard ran ACE World 0.9.296. Other world datasets can have different spawns.

### Yanshi North Outpost

The first visit to B971 showed a fern and a boulder. At B973 I found the North Yanshi Outpost sign, the Life Stone and the ruins. Loading that block made the server create the compass and depot 384 m south of the outpost. On my return to B971 the new compass opened the Yanshi North panel.

[Optional ACE patch 0032](vehicles-2026-11-01/ace/0032-fix-economy-align-yanshi-north-with-its-outpost.patch) aligns the coordinates with the existing town ID and block. I repeated the two landings on the rebuilt server. Both fixtures now appeared in B973, clear of the ruins. At each, **R** opened town 59 and **Escape** closed the panel. Both floors were level at 40 m.

The rebuilt [freight graph](../data/logistics_nav_graph.json) has a level 20.76 m connection to the road, down from 54.70 m. Five segments near the outpost changed. The graph and registry agree on all 101 locations. A server test sampled the end of a road journey from Holtburg. See `measurements/outpost.json` for positions and route changes. Use [the matching graph with the server](vehicles-2026-11-01/ace/README.md) when upgrading. A saved convoy that follows a changed road can resume at a different point.

### Looking down on a town

At 65° of pitch in Sanamar the brass ring used to cross the character’s face. A first pass cleared steep views. At shallower angles, parts of the marker still appeared behind the mana orb or at the top of the screen.

When you stand in the centre of a town compass, the raised crystal and ring now clear the follow camera through its normal zoom range. The four corner lamps, compass rose and inspect action stay. Stepping out restores the marker once it clears the player. The visibility check uses a slightly larger exit distance to avoid flicker near the boundary.

On the live compasses at Sanamar, Nanto, Arwic and Shoushi I tested 60 headings per distance and pitch. Each test projected the spinning ring and jewel triangles into the same 1280 × 720 view for both visibility rules. A triangle crossing the mana panel counts even behind another object. These counts measure projected overlap. They do not measure the number of lit pixels.

| Camera | Views | Across mana panel | Clipped at top | On screen |
|---|---:|---:|---:|---:|
| Follow at 5–10 m | 2,640 | 2,122 → 0 | 1,119 → 0 | 2,543 → 0 |
| Forced to 12, 13 or 16 m | 720 | 128 → 12 | 74 → 0 | 697 → 572 |

All 12 remaining panel overlaps were in Shoushi outside normal zoom. The camera can also pull in against a nearby wall. At those longer settings 138 of 180 Shoushi views came back inside 10.05 m. I checked the lamp triangle count at every angle. See `measurements/compass-camera.json` for poses, visibility decisions, screen tests and actual eye positions.

The original grass test used a fixed band around the fixture’s centre. On a slope, the uphill part of a fitted floor can be above that band. In Nanto I saw blades growing between the yellow stripes. The test now uses the measured height range of the fitted floor, including creases between triangles. Its horizontal footprint stays the same.

| Grass test | Towns | Sample points | Misses before | Misses after |
|---|---:|---:|---:|---:|
| In-game vertex shader | 11 | 31,614 | 2,124 | 0 |
| CPU replay of Dereth sites | 60 | 172,440 | 2,122 | 0 |
| GPU data format replay | 60 | 172,440 | 2,205 | 0 |

The final build repeated all eleven town visits after the ledger move.
The CPU checks, GPU data replay and live shader covered the same 13,211
compass points and 18,403 depot points. No grass points inside the
floors were missed. See `measurements/town-ground-final.json`.

Each fixture received a 41 × 41 grid clipped to its walking surface. A miss means grass could grow there. The figures count potential roots, regardless of local grass density. In game, 13 of 22 fixtures had misses, including 406 of the 1,673 points on Nanto’s apron. A separate replay used captured terrain, three neighbouring blocks and just the two civic models at each site, with placements through ACE patch 0032. See `measurements/town-ground.json` for the individual sites and camera checks.

### Sightlines across the loading pad

I stood on the centre stripe at four depots and rotated the normal follow camera in 3° steps. The upright kiosk covered the player on the way past the lamp. Its raised section now disappears when it crosses the view of the torso. The foot, loading guides and inspection shortcut remain. Turning away restores the kiosk. The test uses the height of the fitted sign, which matters on the slopes at Kara and Nanto.

| Depot | Camera views | Obstructed before | Obstructed after | Extra views with the sign hidden |
|---|---:|---:|---:|---:|
| Yanshi North Outpost | 720 | 41 | 0 | 7 |
| Sanamar | 720 | 41 | 0 | 7 |
| Nanto | 720 | 53 | 0 | 7 |
| Kara | 720 | 43 | 0 | 8 |

For each of six turns I traced nine rays per frame to three heights on the centre line and 14 cm either side. A single hit on the upright section counts as an obstruction. All nine rays hit in 53 frames before the change. The clearance margin hid the sign in 29 otherwise clear frames. A separate replay used seven positions per pad at all 60 surveyed sites. It cleared 18,948 obstructed views out of 226,800, with the sign also hidden in 3,064 clear views. The replay used the recorded terrain without the live camera's building collision response. See `measurements/depot-camera.json` and `traces/depot-*.json`.

### Clearing the gate at Al-Jalima

A blue-clad resident appeared to be standing against the ledger. From
the side I could see the gap to the resident and the gate post passing
through the roof. In four live views 12 of the 666 gate vertices fell
inside the box around the kiosk.

I moved the ledger 48 cm towards the end of the pad, from local
(−1.77, −2.20) to (−1.77, −2.68) metres. In four repeat views the
bounding boxes had 14.47 cm between them along the pad. I also checked
the new position in Holtburg. The kiosk stays within the loading pad
and its sign and lights still follow the terrain.

The loading pad measurements above used the earlier offset. I replayed
all 226,800 views at the new location. With the sign always in view,
15,970 views had an obstruction, down from 18,948. With the visibility
check enabled all 15,970 cleared. The margin also hid the sign in
2,772 clear views, down from 3,064. See `measurements/depot-post.json`.

### Town facilities

The public hearth has a stone arch and a level pad. Its fire stays attached to the fuel as it flickers. A working mint turns its wheel, and a powered workshop shows heat in the vents and under the hood. Stowing a facility or cutting its power hides the lit surfaces. The depot trim sits clear of the deck.

I placed temporary client previews by the Holtburg depot and captured the same cameras with each set of models. The test left the town state unchanged.

| Model | Triangles before → after | Visible draws before → after | Coplanar pairs before → after |
|---|---:|---:|---:|
| Public hearth | 236 → 1,465 | 2 → 2 | 19 → 0 |
| Mint, powered | 164 → 1,384 | 3 → 3 | 2 → 0 |
| Workshop, powered | 156 → 1,214 | 2 → 2 | 24 → 0 |
| Depot apron | 884 → 884 | — | 4 → 0 |

Turning off either machine removed one draw. I checked all six civic models at rest for triangles in a shared plane. The test ignores adjacent edges and counts overlapping areas, including partial overlaps and reversed faces. Of the original 49 pairs, 32 faced the same direction. The town control node and beacon started and finished clear. Run `node tests/vehicle_economy_models.test.mjs` to check the geometry and power transitions.

### Power and portable equipment

Standing beside fixed equipment shows live output, demand, remaining fuel or stored energy. A generator can be connected with an empty tank. Its fan and indicator now follow the output reading. Portable equipment keeps **R** for stowing. Successful toggles let the next action appear immediately. Refusals still appear. Prospecting lamps turn off when stowed or without power.

At Samsur, the old 18 MJ battery showed five green bars and a stow action at zero joules. I connected a flux pod and 150 kW generator, then replaced the generator with a 75 kW smelter. The battery reached capacity in about 120 s and supported the smelter for 240 s. All 121 distinct charge readings and 241 discharge readings agreed with the meter. Screen checks counted the expected number of lit bands in all six states in each direction. One bar represents each completed 20%. All segments share one draw, skipped when empty.

The smelter reported **No power** with 290 J left in the battery. ACE needs enough charge for the full next tick. I adjusted the low-charge display to preserve the remaining kilojoules. That formatting change came after the recorded cycle.

### Rynth navigation

The [sidecar notes](../../rynthnav-sidecar/README.md) describe the updated RynthSuite snapshot, tile bake and data refresh. Pass character restrictions with route requests when available. A portal without verified rules is still a possible route. The server decides admission. In the paired level test, the route used a bypass at level 11 and the restricted portal at level 12. Outdoor movement assistance was checked by traveling from Holtburg through a portal and comparing the server arrival cell to the planned destination.

Open **Navigation** and enter signed latitude and longitude. **Preview** or Enter in a coordinate field plans from the current position, leaving the character where it is. **Go** requests a fresh route. **Skip portal shortcuts** applies to both actions. Warnings identify terrain-only routes and straight sections that can cross obstacles. At 40.7391° N, 47.2032° E, the portal plan required 621 m on foot. The walking-only preview estimated 3.28 km outside mapped paths. I tested the walking-only control by travelling 26 m on a mapped path. I did not follow that unmapped 3.28 km line.

I held back a route response until after pressing **Stop moving**. Previously, the late response started walking, reaching 1.64 m from the origin at the first check and 2.68 m at the end. The cancelled planner now discards that response. The character stayed at the start in three repeats.

| From Holtburg to the Wilderness Cottages portal | Measured result |
|---|---|
| Terrain map, 572 m on foot | Stuck at a building, rerouted and arrived in 67.0 s |
| Buildings, statics and scenery, 621 m | Cleared the building, stalled entering block `0xAAB2`, stopped after 106.3 s |
| Refresh the surrounding terrain as the character crosses blocks | Reached `0xBAB2001B` in 42.1 s |
| Also retry ground contact while waiting in the air | 41.9 and 41.6 s to the same cell |
| Same movement, locally delayed terrain | 42.7 and 42.8 s to the same cell |

The old stream could see the new centre in cache and skip filling the rest of the 3 × 3 neighbourhood. Entering the missing block left the character airborne without an active movement request. With the fix I delayed the terrain handoff by 614 and 604 ms after entry. Ground was missing for 23 and 26 simulation steps. The player resumed moving after it arrived. The delay probe was in a local diagnostic build. The **Walk** tab compares the first three trips. See `measurements/navigation-preview.json` for the other runs and event timing.

For narrow screens, the Navigation tab makes room for the coordinates, the route summary and **Stop moving**. I sent Enter from the longitude field and checked 14 viewport sizes from 320 × 568 to 1920 × 1080, including 568 × 320. In each case the summary and all six controls fit their scroll areas, the centre of each control received input, and the character stayed in place.

### Long overland previews

I used the 56 Holtburg tiles with buildings, statics and scenery and the same 817 portal records in two local sidecars. On an ordinary short walk both check tile paths directly. A long overland plan can cross tens of thousands of unbaked blocks, each with its own file probe. After the first 220 probes the new router can list a small directory and visit just the relevant tiles and cached entries in landblock order. The pathfinder and the cap of 220 successful loads stay the same.

I sent the same 12 endpoint pairs in forward and reverse order, swapping which server answered first. Times include the loopback HTTP request and reading the complete response. The main table covers eight rounds per mode after two warmups, in separate gaps between game logins.

| Mode | Pairs | Median in ms | p95 in ms |
| --- | ---: | ---: | ---: |
| Skip portal shortcuts | 96 | 15.41 → 3.81 | 72.92 → 10.03 |
| Subset crossing more than 10,000 possible blocks | 40 | 55.93 → 5.82 | 77.54 → 15.63 |
| Allow portals | 96 | 10.35 → 10.01 | 20.08 → 21.53 |

The replies matched byte for byte in all 192 pairs and a further 144 pairs during scene warmup. Nanto to Fiun spans 33,276 positions without portals. The 1,405-leg straight route fell from a median 63.43 to 5.74 ms. A short 11-leg walk on the mesh stayed at 3.93 and 3.95 ms. Portal hops typically skip the large rectangle, with little change either way. These are planning times. A fast preview can still contain uncovered straight segments through scenery. The positions, coverage, leg counts, checksums and timings are in `measurements/navigation-latency.json`.

### Reading the route on the world map

Use **Centre on me** and zoom in to see roads, contours, water and the
footprints of nearby buildings. The local view uses the terrain grids already
loaded for flight. It can reach about two screen pixels per metre. Turn
**Terrain** off to use the original map, including its zoom limits. Regions
without a flight grid and clients without module workers keep that map.
Building footprints approximate the plan from the loaded surfaces. Missing
buildings can mean their models have yet to stream in. The view does not test
whether a road or door is passable.

In Holtburg I opened short walks, regional trips and portal routes with
RynthSuite idle. I resized the screen nine ways in one session, including
320 × 568 and 568 × 320. The old window extended off screen at seven sizes,
and the hide button was unreachable at five. I can now use it at all nine.
A pinch stays centred between the fingers. Lifting one finger carries on
panning. Cancelling a gesture leaves the pin alone. On four touch layouts the
largest pinch drift was under 0.03 CSS pixels. I also zoomed under a still
pointer. The earlier build kept the tooltip for a chicken that was now over
40 pixels from the pointer. The click now places a pin there and selecting
the chicken still works on its new dot. I intercepted selection for this
test. None of these previews started travel.

In Holtburg, Rithwic, Yaraq and Sanamar I set four pins each. All 16 were
within a metre of their intended position. The close view copies just the
visible portion of the grids with a margin. Its first draw includes a small
colour preview while a worker shades the full image. Fast zooms get one
outstanding request at a time. Small pans reuse the previous raster.

Across these visits I timed 524 full local-map paints. The median was 0.4 ms
and the 95th percentile 1.1 ms. Creating and uploading the initial preview
cost 0.6 ms at the median, 2.1 ms at worst in 41 samples. Across 64 detail
requests, elapsed time from request to worker reply, including scheduling,
fell from 79 to 64 ms at the median and 272 to 151 ms at the 95th percentile.
I compared the optimized rasterizer against the earlier per-pixel version
at seven positions and six scales, including open water, Dericost and grid
edges. All 32,630,276 RGBA pixels matched.

### Walking around obstacles

The route planner now tests the full length of each walking segment against requested avoidance circles. A circle can fit inside one large navigation polygon, where a check of only the polygon centre or endpoints misses it. The sidecar checks the polygon, tries short detours on either side and verifies their ground contact and clearance. If the destination lies inside the circle it marks the unresolved section as a gap.

I used 56 tiles around Holtburg and placed synthetic obstacles across previously mapped routes. An independent check measured the closest point on every segment, including the approach to the first waypoint. The number of complete routes clear of the obstacle went from 67 to 186 of 186 long trips and from 18 to 307 of 307 short trips. At a 6 m radius the median detour was 2.74 m on the longer routes and 7.07 m on the shorter ones. All 672 offset and paired cases cleared their circles. All 112 enclosed destinations produced a gap. These counts measure route plans. See `measurements/navigation-avoidance.json`.

I then walked the detours in the browser against a local ACE server. Before allowing for early turns, the planned segments cleared each circle but the moving character crossed the line on three of eight walks. On a 22 m walk west with a 6 m circle, the plan allowed 47 cm of room and the character cut 20 cm inside. The revised plan left 1.19 m and the recorded walk stayed 45 cm outside.

All eight repeated walks and eight more with other distances and angles reached the controller's arrival range. Across 2,542 recorded positions the shortest margin was 42 cm and the median per walk was 84 cm. The controller stopped 2.03 to 2.96 m from the goal. The check follows the character's centre along straight segments between consecutive samples. It does not measure the body's outer edge or unseen motion between frames. The longest gap between samples was 167 ms. The route tab lets you inspect both the plan and the actual path. Raw positions are in `measurements/navigation-walks.json`.

## Follow-up checks

- Inspect the console for shader or WebGL errors after a long series of teleports. Use separate runs for software WebGL and hardware frame measurements.
- Check both halves of an actor transition. Approach until the individual materials take over and back away until the rig batches again. Use `__entityBatch.verify()` when enabled.
- Compare frame time, submission count and appearance at the same camera. A new login, cold texture cache, background compilation and a different population all affect timing.
