# rynthnav-sidecar — the RynthNav GLOBAL router (report 09, Option A)

The route-producing half of report 09's nav split: offline navmesh bake (Recast) +
runtime Detour query + portal-graph Dijkstra, served over HTTP to the in-page leg
executor (`apps/holtburger-web/rynth/router.js`, which walks `[{lb,x,y,z,portal?}]`
legs via `moveToPosition`). The JS client is `rynth/global_router.js` (`GlobalRouter`,
plan→walk→replan); `bot.goto(to)` and the control-channel `goto <ns> <ew>` ride it.

A holtburger-web **user needs no DAT files** — DATs are touched only at bake time by
the operator. At runtime the sidecar reads baked `.tile` files + `portals.tsv`, the
same static-artifact pattern as the dist shards.

## HTTP contract (mirrored in `rynth/global_router.js` — keep in sync)

```
GET  /health -> {"ok":true,"tiles":25,"portals":817,"lastBakeGeometry":"statics+scenery"}
POST /route  {"from":{"lb":<u32 objCellId>,"x":f,"y":f,"z":f},
              "to":{"lb":u32,"x":f,"y":f,"z":f} | {"ns":<deg>,"ew":<deg>},
              "avoid":[{"x":<world-m>,"y":<world-m>,"r":<m>}]?,
              "traveller":{"level":int?,"pkStatus":u32?,"olthoi":bool?,"vitae":bool?}?,
              "noPortals":bool?}
  -> {"ok":true,"legs":[{"lb":u32,"x":f,"y":f,"z":f,"portal":bool,"stitch":bool,"label":s}],
      "estUnits":f,"walkMetres":f,"straightMetres":f,
      "portalsUsed":n,"portalLandings":[{"leg":n,"ns":f,"ew":f}],
      "coverage":"detour"|"straight"|"mixed",
      "stitchedLegs":n,"partial":bool,"avoidApplied":n,
      "lastBakeGeometry":"statics+scenery"|"terrain-only"|"mixed"|"unknown"}
  -> {"ok":false,"error":"..."}   (planning failure is still HTTP 200)
```

`walkMetres` sums horizontal distances between waypoints, starting each segment
at the player or at a portal landing. It excludes the jump through the portal.
`straightMetres` counts the part of that walk on straight fallback legs. Either
can be zero. `estUnits` is the portal planner's cost, which includes penalties
for teleports and precedes detailed pathfinding.

Each `portalLandings` entry identifies the zero-based index of the portal
trigger in `legs` and the landing point in signed map degrees. The last
portal can land at the goal. Map previews draw the jump separately and
measure the next walk from its landing.

In the browser open **RynthSuite → Navigation**, enter signed /loc coordinates
and select **Preview**. This asks for an outdoor route from the current pose
without starting a walk or changing a mission. Older sidecars still supply the
legs and portal names. **Go** replans from the player's current position.
Check **Skip portal shortcuts** to walk the outdoor route. This setting also
applies when replanning around a blockage. If an older server still returns
a portal, the client stops and reports the unexpected shortcut. **Stop moving**
cancels a pending request as well as an active walk. A late response cannot
start that trip again.

`lastBakeGeometry` reports the most recent bake recorded in `bake-params.json`
when the service started. **Terrain only** means the bake had no static obstacle
triangles. **Mixed** indicates missing or malformed geometry in that bake.
The client warns about both cases, even on a route entirely inside the mesh.
An old or absent manifest returns `unknown`. This hint describes the last bake
in a directory, which can hold tiles from several bakes. It gives no guarantee
about an individual tile. Use separate output directories to compare bakes.

The web client sends the known player level, player killer status (property 134)
and whether a vitae penalty is active. The sidecar also accepts an explicit
`olthoi` flag. Missing level, status or vitae excludes a portal requiring that
fact. A five-column link lacks restrictions and remains usable. The server still
determines access, including quest or account requirements. `noPortals: true`
requests a walking route.

**Contract v2 (additive, backward-compatible).** As of v2 the sidecar flags legs the
Detour mesh could not validate so the client can treat them differently (the in-page
`rynth/global_router.js` consumes these fields — a straight `stitch` leg may cut
through a carved obstacle, e.g. Arwic's city wall):
- **`legs[].stitch`** — `true` for an uncovered walk, a gap-closing fallback or
  a segment crossing an avoidance circle, `false` for a validated Detour leg.
- **`stitchedLegs`** — count of legs with `stitch:true`.
- **`partial`** is true when the route includes a stitch. Coverage is `mixed` for
  a combination of stitched and mapped legs and `straight` for all stitches.
- **`avoid`** accepts world-space circles `{x,y,r}` in metres. Add local X and Y
  to their respective landblock indices multiplied by 192. Radius must be
  positive. Malformed entries produce HTTP 400.

  A short walk may share one polygon with the obstacle. The router checks
  the actual line, then tests one or two turns on either side of the blocked
  area against both the mesh and every circle. On leaving a corner, the
  clearance check allows for the web walker switching to the next target
  up to 1.5 metres early. This extra allowance narrows to zero at the
  target, keeping nearby destinations reachable. If those turns fail, the corridor
  search excludes polygons that touch any circle, including edges and
  enclosed centres. Start and goal snapping still uses the default filter.
  The final check covers each emitted segment, including portal offsets.
  An unavoidable crossing remains in the route as a flagged stitch.

  The client requests a new path after a blocked stitch (`avoidRetries`
  defaults to 1).
- **`avoidApplied`** (response) — count of `avoid` circles actually fed to the query
  (`0` when none supplied). A v1 client that ignores it is unaffected.

Error taxonomy (batch-2 input hardening — all carry CORS headers, all JSON):
- **200 `{ok:false}`** — planning failures (unroutable, out-of-coverage) AND `from==to`
  now returns `{ok:true}` with a single zero-distance arrival leg.
- **400** — malformed/empty JSON, non-finite coords, out-of-`u32` lb, a bogus outdoor
  cell low-word, `ns/ew` outside the world (`~±102.8°`), or an **ambiguous `to`** that
  sends both `{lb,x,y}` and `{ns,ew}`.
- **413** — request body over 64 KB (Kestrel `MaxRequestBodySize`).
- **404 / 405** — unknown path / non-POST to `/route` (`use POST /route`).
An out-of-map goal returns a 400 in ~30 ms; it never spins the router (the deep
`DetourRouter.LoadCorridor` bbox clamp backstops any non-HTTP caller).

Legs are emitted in router.js's frame: full 32-bit objCellId with correct outdoor
cell low-word (`1 + floor(x/24)*8 + floor(y/24)`), landblock-local AC Z-up metres,
≤ ~40 m strides. CORS (`Access-Control-Allow-Origin: *` + OPTIONS preflight) is on
every response — pages on :8765 fetch cross-origin; serve.py cannot proxy.

## Run (all commands from this directory)

```
# build (single-project dotnet is memory-safe on the laptop)
DOTNET_ROLL_FORWARD=LatestMajor ~/.local/bin/dotnet build -c Release

# serve (leave running; convention: setsid nohup + /mnt log, dies on reboot)
setsid nohup ~/.local/bin/dotnet bin/Release/net10.0/RynthNav.Sidecar.dll serve \
  --nav /mnt/wbterminal2/rynthnav-data --portals data/portals.tsv \
  --listen 127.0.0.1:8767 >> /mnt/wbterminal2/rynthnav_sidecar_console.log 2>&1 &
```

Smokes: `rynth_sidecar_smoke.cjs` (node-only contract test, FAST set) and
`rynth_globalroute_smoke.cjs` (live end-to-end walk, FULL set) in `apps/holtburger-web/`.

## Lifecycle on the sysvinit laptop

`scripts/rynthnav-sidecar-boot.sh` (repo `external/holtburger/scripts/`) owns process
lifecycle. It is idempotent — exits 0 immediately if `:8767` already answers
`/health` — so it is safe from cron, a watchdog, or by hand. Otherwise it launches
the exact serve command above (absolute paths, `setsid nohup`, console log appended
to `/mnt/wbterminal2/rynthnav_sidecar_console.log`) and fails non-zero unless
`/health` answers within 30 s. It refuses to double-start when something is
LISTENING on the port but failing `/health` (wedged sidecar / squatter). The check
is port-listen, deliberately not `pgrep -f`: any process quoting
"RynthNav.Sidecar.dll serve" in its cmdline (e.g. a Claude session carrying this
README in its prompt) is a pgrep false positive — proven on the buildbox fan-out.

Boot-time start is cron (`crontab -e` as the operator user):

```
@reboot /home/wbterminal/WorldBuilder-ACME-Edition/external/holtburger/scripts/rynthnav-sidecar-boot.sh >> /mnt/wbterminal2/rynthnav_sidecar_boot.log 2>&1
```

cron `@reboot` can fire before local mounts settle, so the script waits (≤120 s)
for the console-log directory (`/mnt/wbterminal2`) before launching. Env overrides
for non-default layouts (all optional): `RYNTHNAV_HOME`, `RYNTHNAV_DOTNET`,
`RYNTHNAV_DIR`, `RYNTHNAV_NAV`, `RYNTHNAV_LISTEN`, `RYNTHNAV_LOG`.

Monitoring is a separate concern from spawning: `rynth/supervisor.cjs` polls
`$RYNTH_SIDECAR_URL/health` (opt-in env, default unset = off) alongside bot-page
health each cycle and logs loudly on down/up transitions — but it NEVER spawns the
sidecar. The boot script is the single spawn owner, so a supervisor crash/restart
can't double-start the sidecar and a sidecar restart never recycles healthy bot
pages. Restart after a rebake (loaded tiles are not hot-reloaded — step 3 above)
— kill BY PORT, not by `pkill -f` (same false-positive trap as above):

```
fuser -k 8767/tcp        # or: kill $(ss -ltnp | awk '/:8767 /{...pid...}')
scripts/rynthnav-sidecar-boot.sh
```

## Bake pipeline (operator-only; DATs + dist scenery required)

```
# 1. extract collision geometry (buildings/statics from cell.dat LandBlockInfo,
#    scenery from the dist bake's per-LB jsonl) -> geom_{LB:X4}.jsonl
~/.local/bin/dotnet build tools/GeomExtract -c Release
~/.local/bin/dotnet tools/GeomExtract/bin/Release/net10.0/GeomExtract.dll \
  --ac ~/ac_base_dats --scenery /mnt/wbterminal2/holtburger-dist/scenery \
  --out /mnt/wbterminal2/rynthnav-data/geom --tiled A7,AB,B2,B6

# 2. bake tiles (hex lbX-min,max,lbY-min,max). --geom optional but WITHOUT it the
#    tiles are TERRAIN-ONLY and routes cut straight through buildings (live-proven
#    failure mode: the MoveTo servo grinds on walls forever, pursuitStatus stays 1).
~/.local/bin/dotnet bin/Release/net10.0/RynthNav.Sidecar.dll bake \
  --ac ~/ac_base_dats --out /mnt/wbterminal2/rynthnav-data \
  --tiled A7,AB,B2,B6 --geom /mnt/wbterminal2/rynthnav-data/geom

# 3. RESTART serve after rebaking existing tiles (already-loaded tiles are not
#    refreshed; /health tile count alone updating does not mean the mesh reloaded).
```

Bake provenance lands in `--out`: `bake-source.sha256`, `bake-params.json`
(records `"geometry":"statics+scenery"` when --geom was used). Big artifacts
(.tile, geom, logs) live on `/mnt/wbterminal2` only — the root disk is ~94% full.

## Traps (each cost real time)

- **Scenery Setups have NO physics polygons** — retail collides trees/rocks via the
  Setup's CylSphere/Sphere list. GeomExtract emits those as 8-sided prisms when a
  Setup's parts yield no physics tris; ~116 GfxObjs region-wide legitimately have
  no collision (grass). A "0 scenery tris" extraction means you hit this, not "done".
- **Decimal objCellId**: JS must send `lb >>> 0`. A wrong decimal id from an unbaked
  LB still returns a plausible-looking `coverage:"straight"` route — sanity-check
  `coverage=="detour"` inside baked regions.
- **maxTiles=1024** in DetourRouter (raised from 256, `DetourRouter.cs:131`,
  2026-07-23 re-verification — this trap previously said 256/no-eviction and was
  stale), **with LRU eviction**: `RYNTHNAV_TILE_HIGH_WATER` (default `maxTiles -
  64`) is the eviction high-water mark — tiles outside the current request's
  corridor bounding box are LRU-evicted once the loaded count crosses it; tiles
  inside the current corridor are never evicted (`DetourRouter.cs` eviction
  comments, ~L15-21). `RYNTHNAV_MAX_TILES` overrides the 1024 default. Still
  worth raising for a region that legitimately needs a working set larger than
  1024 tiles resident at once, but a single large region no longer silently
  hard-fails the way an uncapped/no-eviction 256 would have.
- **DtNavMeshQuery must be reconstructed after any tile add/remove** (upstream
  RynthNavPlugin.cs rule; already encoded in DetourRouter).
- The vendored terrain data reader and portal planner track
  [RynthSuite 2026.12.12.2](https://github.com/tombohar/RynthSuite/commit/960cd8eab974cbb4c50c0b555ed938a9cecdabbe)
  under the [MIT license](vendor/rynthsuite/LICENSE). The local baker keeps its
  water and extracted obstacle handling and adopts the upstream contour error
  bound for small agent radii. Rebuild tiles when changing bake parameters.
  `tools/GeomExtract` uses NuGet `Chorizite.DatReaderWriter 2.1.2` (the local
  `external/DatReaderWriter` checkout doesn't build standalone — missing
  SourceGenerator project).

## Outdoor portal data

The first five columns retain the precise local source and destination degrees
and name. An optional three integers give minimum level, maximum level and ACE
portal bitmask. Four more fields give the source cell (hex) and local X, Y, Z
in metres. Planning uses the selected edge's landing even for duplicate names.

125 of the 817 rows matched ACE World 0.9.296 at both ends, including 25
level checks. New matches require one outdoor entrance within 10 cm and a
landing within 1 m. The tool skips destroyed entrances and preserves existing
metadata. Run it on a copy containing the original first five columns when
rechecking a world update. Review the diff before replacing the data file.

```sh
cut -f1-5 data/portals.tsv > /tmp/portals-base.tsv
mysql -N ace_world < tools/portal_sources.sql | python3 tools/enrich_portals.py /tmp/portals-base.tsv > /tmp/portals-new.tsv
diff -u data/portals.tsv /tmp/portals-new.tsv
```

## Known limits / follow-ups

- **Indoor routing**: dungeon walls aren't baked (upstream Phase-3 gap carried over);
  indoor legs need the cell-graph A* path (report 09 §1b), not Detour.
- **Portal arrivals** can vary by server. 692 historical rows lack verified rules
  and exact entrance heights. Verify them on the target world before relying on them.
- **Coverage** depends on the directory supplied with `--nav`. Check the tile
  count on `/health` and the `coverage`, `straightMetres` and `stitchedLegs`
  fields on each route. The example Holtburg bake covers a small region.
  Long walks outside that region can include straight legs through obstacles.
- **Long previews** probe the first 220 positions in the padded rectangle
  directly. With at least 512 positions remaining, the router can list the
  directory once and visit files and resident tiles in landblock order.
  A large or unreadable directory falls back to individual probes. Only
  successful loads count toward the 220-tile limit. Restart after replacing
  existing tiles so resident copies and the last bake description refresh.
