// tests/Program.cs — assert-runner for DetourRouter's tile budget + LRU eviction
// (RYNTHNAV_MAX_TILES / RYNTHNAV_TILE_HIGH_WATER, see DetourRouter.cs header).
//
// Needs a baked tile fixture covering lbX A7..AA x lbY B2..B5 (terrain-only is fine):
//   dotnet ../bin/Release/net10.0/RynthNav.Sidecar.dll bake \
//     --ac ~/ac_base_dats --out <dir> --tiled A7,AA,B2,B5
// Run:
//   dotnet run -c Release -- --nav <dir>        (or RYNTHNAV_TEST_NAV_DIR=<dir>)
//
// Why 4x4 and not smaller: LoadCorridor pads the bbox by +1 lb, so proving
// "eviction never touches the CURRENT corridor" needs two corridors whose padded
// bboxes are disjoint — corner routes in a 4x4 fixture are the smallest such pair.

using System.Reflection;
using RynthNav.Routing;
using RynthNav.Sidecar;

string? navDir = null;
for (int i = 0; i < args.Length - 1; i++)
    if (args[i] == "--nav") navDir = args[i + 1];
navDir ??= Environment.GetEnvironmentVariable("RYNTHNAV_TEST_NAV_DIR");
string[] required = (from x in Enumerable.Range(0xA7, 4)
                     from y in Enumerable.Range(0xB2, 4)
                     select $"nav_{x:X2}{y:X2}.tile").ToArray();
if (navDir == null || required.Any(name => !File.Exists(Path.Combine(navDir, name))))
{
    Console.Error.WriteLine("need --nav <dir> (or RYNTHNAV_TEST_NAV_DIR) pointing at a baked A7,AA,B2,B5 fixture — see header comment for the bake command");
    return 2;
}

// A larger bake brings extra neighbours into the padded corner routes and
// changes the cache order. Isolate the same 4x4 fixture in either case.
using var fixture = new TileFixture();
foreach (var name in required)
    File.Copy(Path.Combine(navDir, name), Path.Combine(fixture.DirectoryName, name));
navDir = fixture.DirectoryName;

int pass = 0, fail = 0;
void Check(bool cond, string name, string detail = "")
{
    if (cond) { pass++; Console.WriteLine($"PASS {name}"); }
    else { fail++; Console.WriteLine($"FAIL {name}{(detail.Length > 0 ? " — " + detail : "")}"); }
}

// A route on terrain-only tiles can pass through a building. Expose the
// most recent bake mode, never anything else from the operator's manifest.
{
    var temp = Directory.CreateTempSubdirectory();
    try
    {
        string Read() => new DetourRouter(temp.FullName, Path.Combine(temp.FullName, "missing.tsv")).LastBakeGeometry;
        Check(Read() == "unknown", "pre-manifest tiles are supported");
        foreach (var (text, expected) in new[] {
            ("{", "unknown"), ("[]", "unknown"), ("{\"geometry\":\"/private/path\"}", "unknown"),
            ("{\"terrainOnly\":true}", "terrain-only"),
            ("{\"geometry\":\"mixed\"}", "mixed"), ("{\"geometry\":\"statics+scenery\"}", "statics+scenery"),
        })
        {
            File.WriteAllText(Path.Combine(temp.FullName, "bake-params.json"), text);
            Check(Read() == expected, $"last bake geometry {expected}");
        }
    }
    finally { temp.Delete(recursive: true); }
}

// Env vars are read once in the ctor, so scope them to construction only.
DetourRouter MakeRouter(string? maxTiles, string? highWater)
{
    Environment.SetEnvironmentVariable("RYNTHNAV_MAX_TILES", maxTiles);
    Environment.SetEnvironmentVariable("RYNTHNAV_TILE_HIGH_WATER", highWater);
    try { return new DetourRouter(navDir!, Path.Combine(navDir!, "no-such-portals.tsv")); }
    finally
    {
        Environment.SetEnvironmentVariable("RYNTHNAV_MAX_TILES", null);
        Environment.SetEnvironmentVariable("RYNTHNAV_TILE_HIGH_WATER", null);
    }
}

// Fixture tiles span heights 28..126 (Recast Y); z=77 keeps FindNearestPoly's
// (8,64,8) vertical half-extent over the whole surface.
const double Z = 77.0;
WorldPt In(int lbX, int lbY, double x, double y)
    => DetourRouter.LbLocalToWorld((uint)((lbX << 24) | (lbY << 16) | 1), x, y, Z);
// A short route inside one landblock; corridor bbox = that lb +1 margin.
RouteOutcome RouteWithin(DetourRouter r, int lbX, int lbY)
    => r.Route(In(lbX, lbY, 24, 24), In(lbX, lbY, 168, 168));

uint[] Sorted(IEnumerable<uint> xs) => xs.OrderBy(x => x).ToArray();
string Hex(IEnumerable<uint> xs) => string.Join(",", xs.Select(x => x.ToString("X4")));
// Corner-corridor tile sets inside the 4x4 fixture (bbox +1 margin clipped to baked files).
var s1 = Sorted(new uint[] { 0xA7B2, 0xA7B3, 0xA8B2, 0xA8B3 }); // route within A7B2
var s2 = Sorted(new uint[] { 0xA9B4, 0xA9B5, 0xAAB4, 0xAAB5 }); // route within AAB5

// ── T1: env parsing — defaults, garbage, explicit, clamps ────────────────────
{
    var r = MakeRouter(null, null);
    Check(r.MaxTilesConfigured == 1024 && r.TileHighWater == 960, "T1a env unset -> 1024/960", $"got {r.MaxTilesConfigured}/{r.TileHighWater}");
    r = MakeRouter("banana", "-3");
    Check(r.MaxTilesConfigured == 1024 && r.TileHighWater == 960, "T1b garbage -> defaults", $"got {r.MaxTilesConfigured}/{r.TileHighWater}");
    r = MakeRouter("0", "0");
    Check(r.MaxTilesConfigured == 1024 && r.TileHighWater == 960, "T1c non-positive -> defaults", $"got {r.MaxTilesConfigured}/{r.TileHighWater}");
    r = MakeRouter("6", "4");
    Check(r.MaxTilesConfigured == 6 && r.TileHighWater == 4, "T1d explicit 6/4 honored", $"got {r.MaxTilesConfigured}/{r.TileHighWater}");
    r = MakeRouter("6", "99");
    Check(r.TileHighWater == 5, "T1e high water clamped to maxTiles-1", $"got {r.TileHighWater}");
    r = MakeRouter("1", null);
    Check(r.MaxTilesConfigured == 2 && r.TileHighWater == 1, "T1f maxTiles floor 2, default high water clamped to 1", $"got {r.MaxTilesConfigured}/{r.TileHighWater}");
}

// ── T2: LRU ordering under a roomy budget (no eviction involved) ─────────────
{
    var r = MakeRouter(null, null);
    var res1 = RouteWithin(r, 0xA7, 0xB2);
    Check(res1.Ok && res1.Coverage == "detour", "T2a corner-1 route ok/detour", $"ok={res1.Ok} cov={res1.Coverage} err={res1.Error}");
    Check(Sorted(r.LoadedTilesLruFirst()).SequenceEqual(s1), "T2b corner-1 loads exactly its 4 tiles", Hex(r.LoadedTilesLruFirst()));
    var res2 = RouteWithin(r, 0xAA, 0xB5);
    var lru = r.LoadedTilesLruFirst();
    Check(lru.Count == 8 && Sorted(lru.Take(4)).SequenceEqual(s1) && Sorted(lru.Skip(4)).SequenceEqual(s2),
        "T2c after corner-2: corner-1 tiles are LRU-first", Hex(lru));
    RouteWithin(r, 0xA7, 0xB2); // touch corner-1 again
    lru = r.LoadedTilesLruFirst();
    Check(lru.Count == 8 && Sorted(lru.Take(4)).SequenceEqual(s2) && Sorted(lru.Skip(4)).SequenceEqual(s1),
        "T2d re-touch flips LRU order", Hex(lru));
    // AAB5 is the fixture's water-heavy NE corner: its within-lb route legitimately mixes
    // real Detour legs with water-gap stitches (contract-v2 flags them; pre-fix the <=15 m
    // tail-swallow hid the short-fall as pure "detour"). The LRU invariant only needs the
    // corridor query to have RUN — i.e. coverage != "straight" (some Detour poly was used).
    Check(res2.Ok && res2.Coverage != "straight", "T2e corner-2 route ok, Detour ran (detour|mixed)", $"cov={res2.Coverage} err={res2.Error}");
}

// ── T3: add -> evict -> re-add round-trip; query rebuilt after eviction ──────
{
    var r = MakeRouter("6", "4"); // corner corridor = 4 tiles; two corners can't coexist
    var res1 = RouteWithin(r, 0xA7, 0xB2);
    Check(res1.Ok && res1.Coverage == "detour" && Sorted(r.LoadedTilesLruFirst()).SequenceEqual(s1),
        "T3a corner-1 loaded", $"cov={res1.Coverage} tiles={Hex(r.LoadedTilesLruFirst())}");
    var res2 = RouteWithin(r, 0xAA, 0xB5);
    // Post-eviction the FRESH query must still find Detour polys for corner-2 (water-heavy
    // AAB5 => "mixed", not pure "detour"; see T2e). "straight" would mean a broken query.
    Check(res2.Ok && res2.Coverage != "straight", "T3b corner-2 routes ok post-eviction, Detour ran (fresh query works)", $"ok={res2.Ok} cov={res2.Coverage} err={res2.Error}");
    Check(Sorted(r.LoadedTilesLruFirst()).SequenceEqual(s2),
        "T3c corner-1 fully evicted, corner-2 corridor fully retained", Hex(r.LoadedTilesLruFirst()));
    var res3 = RouteWithin(r, 0xA7, 0xB2); // re-add the evicted tiles
    Check(res3.Ok && res3.Coverage == "detour" && Sorted(r.LoadedTilesLruFirst()).SequenceEqual(s1),
        "T3d evicted tiles re-add cleanly (round-trip)", $"cov={res3.Coverage} tiles={Hex(r.LoadedTilesLruFirst())}");
}

// ── T4: current-corridor tiles are never evicted, even above high water ──────
{
    var r = MakeRouter("4", "2"); // hard cap 3 < corridor demand 4, high water 2 < corridor
    var res = RouteWithin(r, 0xA7, 0xB2);
    var tiles = r.LoadedTilesLruFirst();
    Check(res.Ok, "T4a route ok under starved budget", res.Error);
    Check(tiles.Count == 3, "T4b hard cap holds at maxTiles-1", $"count={tiles.Count}");
    Check(tiles.All(t => s1.Contains(t)), "T4c every survivor is a current-corridor tile", Hex(tiles));
    Check(tiles.Count > r.TileHighWater, "T4d protected corridor may sit above high water (no thrash)", $"{tiles.Count} <= {r.TileHighWater}");
}

// ── T5: route spanning more tiles than maxTiles degrades gracefully ──────────
{
    var r = MakeRouter("6", "4");
    var res = r.Route(In(0xA7, 0xB2, 24, 24), In(0xAA, 0xB5, 168, 168)); // 16 baked tiles in bbox
    Check(res.Ok && res.Legs.Count > 0, "T5a whole-region route still returns legs", $"ok={res.Ok} err={res.Error}");
    Check(r.LoadedTileCount == 5, "T5b loaded tiles capped at maxTiles-1", $"count={r.LoadedTileCount}");
}

// ── T6: corridor cap constant untouched (interplay contract) ─────────────────
{
    var f = typeof(DetourRouter).GetField("MaxCorridorTiles", BindingFlags.NonPublic | BindingFlags.Static);
    Check(f != null && (int)f!.GetRawConstantValue()! == 220, "T6 MaxCorridorTiles still 220", $"got {f?.GetRawConstantValue()}");
}

// A large sparse corridor probes its first strip, then considers files in
// landblock order, even if the filesystem listed them in a different order.
{
    using var sparse = new TileFixture();
    string Tile(string file) => Path.Combine(sparse.DirectoryName, file);
    var r = new DetourRouter(sparse.DirectoryName, Tile("no-such-portals.tsv"));
    RouteOutcome AcrossMap(DetourRouter router)
        => router.Route(In(0, 0, 48, 48), In(255, 255, 96, 96), noPortals: true);
    const string late = "nav_A8B3.tile";
    foreach (string file in required.Reverse().Where(f => f != late))
        File.Copy(Path.Combine(navDir, file), Tile(file));
    File.WriteAllText(Tile("nav_FFFF.tile"), "corrupt");
    File.WriteAllText(Tile("nav_000X.tile"), "bad name");
    File.WriteAllText(Tile("nav_0001.tile.partial"), "pending");
    uint[] expected = required.Select(f => Convert.ToUInt32(f.Substring(4, 4), 16)).ToArray();
    Check(AcrossMap(r).Ok && r.LoadedTilesLruFirst().SequenceEqual(expected.Where(lb => lb != 0xA8B3)),
        "T6a sparse tile discovery, exact LRU order and missing file");

    File.Move(Tile("nav_A7B3.tile"), Tile("moved"));
    File.Copy(Path.Combine(navDir, late), Tile(late));
    RouteWithin(r, 0xAA, 0xB5);
    Check(AcrossMap(r).Ok && r.LoadedTilesLruFirst().SequenceEqual(expected),
        "T6b moved resident tile touched and newly baked neighbour discovered");
    var tiny = MakeRouter("6", "3");
    Check(AcrossMap(tiny).Ok && tiny.LoadedTilesLruFirst().SequenceEqual(expected.Take(5)),
        "T6c sparse candidate order respects the hard cap and corridor protection");
    var clipped = MakeRouter(null, null);
    var move = clipped.Route(In(0, 0, 48, 48), In(0xA7, 0xB2, 72, 72), noPortals: true);
    Check(move.Ok && clipped.LoadedTilesLruFirst().SequenceEqual(s1),
        "T6d sparse corridor clips the north and east edges with one tile of padding");
}

// Leg (lb,x,y) -> world metres, to compare a leg endpoint against a requested WorldPt.
(double wx, double wy) LegWorld(Leg l) => (((l.Lb >> 24) & 0xFF) * 192.0 + l.X, ((l.Lb >> 16) & 0xFF) * 192.0 + l.Y);

// ── T7 (contract v2, check a): off-mesh / out-of-region goal ─────────────────
// A goal well outside the baked fixture bbox has no tile: no Detour path, so the
// whole segment is an out-of-coverage stitch. Tail must be flagged and reach the goal.
{
    var r = MakeRouter(null, null);
    var goal = In(0xC0, 0xB3, 96, 96);              // far east of A7..AA x B2..B5
    var res = r.Route(In(0xA7, 0xB2, 24, 24), goal);
    Check(res.Ok && res.Legs.Count > 0, "T7a out-of-region route returns legs", $"ok={res.Ok} err={res.Error}");
    Check(res.Legs.Count > 0 && res.Legs[^1].Stitch, "T7b tail leg is stitch:true", res.Legs.Count > 0 ? $"stitch={res.Legs[^1].Stitch}" : "no legs");
    Check(res.Partial, "T7c route is partial:true", $"partial={res.Partial}");
    Check(res.StitchedLegs == res.Legs.Count(l => l.Stitch) && res.StitchedLegs > 0, "T7d stitchedLegs counts flagged legs", $"stitchedLegs={res.StitchedLegs} counted={res.Legs.Count(l => l.Stitch)}");
    var (twx, twy) = LegWorld(res.Legs[^1]);
    Check(Math.Abs(twx - goal.Wx) < 0.5 && Math.Abs(twy - goal.Wy) < 0.5, "T7e final leg is AT the requested goal", $"tail=({twx:F1},{twy:F1}) goal=({goal.Wx:F1},{goal.Wy:F1})");
}

// ── T8 (contract v2, check b): a clean on-mesh route has no stitches ─────────
{
    var r = MakeRouter(null, null);
    var res = RouteWithin(r, 0xA8, 0xB3);           // fully on-mesh interior landblock
    Check(res.Ok && res.Coverage == "detour", "T8a on-mesh route ok/detour", $"cov={res.Coverage} err={res.Error}");
    Check(res.StitchedLegs == 0, "T8b stitchedLegs==0", $"stitchedLegs={res.StitchedLegs}");
    Check(!res.Partial, "T8c partial==false", $"partial={res.Partial}");
    Check(res.Legs.All(l => !l.Stitch), "T8d no leg flagged stitch", Hex(res.Legs.Where(l => l.Stitch).Select(l => l.Lb)));
    Check(res.WalkMetres > 0 && res.StraightMetres == 0, "T8e on-mesh distances");
}

// ── T9 (contract v2, check c): terminal stitch flips detour -> mixed ─────────
// On-mesh start; goal ~8 m past the fixture's west edge. FindNearestPoly snaps the
// goal onto the edge poly (within its 12 m half-extent) so Detour DOES run, but the
// string-pull lands short of the requested point -> a flagged terminal stitch closes
// the gap. Coverage must become "mixed" (was silently "detour" before the fix).
{
    var r = MakeRouter(null, null);
    var goal = In(0xA6, 0xB3, 184, 96);
    var res = r.Route(In(0xA7, 0xB3, 96, 96), goal);
    Check(res.Ok, "T9a edge-overshoot route ok", res.Error);
    Check(res.Coverage == "mixed", "T9b terminal stitch flips coverage detour->mixed", $"cov={res.Coverage}");
    Check(res.StitchedLegs >= 1 && res.Partial, "T9c stitched tail present and partial:true", $"stitchedLegs={res.StitchedLegs} partial={res.Partial}");
    Check(res.Legs.Count > 0 && res.Legs[^1].Stitch, "T9d final (gap-closing) leg is stitch:true", res.Legs.Count > 0 ? $"stitch={res.Legs[^1].Stitch}" : "no legs");
    Check(res.Legs.Any(l => !l.Stitch), "T9e real Detour legs precede the stitch tail", "");
    Check(res.StraightMetres > 0 && res.WalkMetres > res.StraightMetres, "T9e2 measure the uncovered part of the trip");
    var (twx, twy) = LegWorld(res.Legs[^1]);
    Check(Math.Abs(twx - goal.Wx) < 0.5 && Math.Abs(twy - goal.Wy) < 0.5, "T9f stitched tail reaches the requested goal", $"tail=({twx:F1},{twy:F1}) goal=({goal.Wx:F1},{goal.Wy:F1})");
}

double Clearance(WorldPt start, IEnumerable<Leg> legs, double cx, double cy)
{
    double x = start.Wx, y = start.Wy, nearest = double.PositiveInfinity;
    foreach (var leg in legs)
    {
        var (wx, wy) = LegWorld(leg);
        double dx = wx - x, dy = wy - y, len2 = dx * dx + dy * dy;
        double t = len2 == 0 ? 0 : Math.Clamp(((cx - x) * dx + (cy - y) * dy) / len2, 0, 1);
        double ex = x + t * dx - cx, ey = y + t * dy - cy;
        nearest = Math.Min(nearest, Math.Sqrt(ex * ex + ey * ey));
        x = wx;
        y = wy;
    }
    return nearest;
}

// ── T10 (contract v2, avoid): a circle on the direct corridor forces a detour ─
// Place the obstruction between waypoints on the actual path through A8B3.
// A bake with buildings can already curve away from the landblock centre.
{
    var r = MakeRouter(null, null);
    var from = In(0xA7, 0xB3, 96, 96);
    var to = In(0xA9, 0xB3, 96, 96);
    var plain = r.Route(from, to);
    Check(plain.Ok && plain.Coverage == "detour", "T10a un-avoided route ok/detour", $"cov={plain.Coverage} err={plain.Error}");
    Check(plain.AvoidApplied == 0, "T10b un-avoided route avoidApplied==0", $"avoidApplied={plain.AvoidApplied}");
    var waypoints = plain.Legs.Select(LegWorld).Prepend((from.Wx, from.Wy)).ToArray();
    int mid = waypoints.Length / 2;
    var (ax, ay) = waypoints[mid - 1];
    var (bx, by) = waypoints[mid];
    double cx = (ax + bx) / 2, cy = (ay + by) / 2;
    Check(Clearance(from, plain.Legs, cx, cy) < 0.001, "T10c un-avoided route passes through the avoid spot");

    var avoid = new List<AvoidCircle> { new AvoidCircle(cx, cy, 10.0) };
    var res = r.Route(from, to, avoid);
    Check(res.Ok, "T10d avoided route ok", res.Error);
    Check(res.AvoidApplied == 1, "T10e avoidApplied==1", $"avoidApplied={res.AvoidApplied}");
    Check(res.Coverage == "detour", "T10f avoided route stays on-mesh (detour)", $"cov={res.Coverage}");
    double avMin = Clearance(from, res.Legs, cx, cy);
    Check(avMin > 10.0, "T10g every avoided leg is outside the avoid circle", $"minDist={avMin:F1}m r=10");
    var (twx, twy) = LegWorld(res.Legs[^1]);
    Check(Math.Abs(twx - to.Wx) < 0.5 && Math.Abs(twy - to.Wy) < 0.5, "T10h avoided route still reaches the goal", $"tail=({twx:F1},{twy:F1}) goal=({to.Wx:F1},{to.Wy:F1})");
}

// The centreline from the first turn clears the circle, but a player
// already heading for the next leg 1.5 m early cuts inside it.
{
    var circle = new AvoidCircle(11, 0, 6);
    var corner = new WorldPt(11, 8, 90);
    var exit = new WorldPt(22, 0, 90);
    Check(!circle.Touches(corner, exit) && circle.Touches(corner, exit, 1.5),
        "a short corner can cross a circle on the outgoing leg");
    Check(!circle.Touches(new WorldPt(11, 9.5, 90), exit, 1.5),
        "a wider corner still clears the circle when taken early");
    Check(!circle.Touches(corner, new WorldPt(11, 6.1, 90), 1.5),
        "allowance tapers to zero at the goal");
    Check(circle.Touches(new WorldPt(11, 7, 0), new WorldPt(11, 7.4, 0), 1.5)
        && !circle.Touches(corner, corner, 1.5), "very short and zero-length turns");
}

// A 14 m walk near Holtburg. A filter cannot block the interior of
// the start polygon. Test whole segments, including the first and last.
{
    var r = MakeRouter(null, null);
    var from = In(0xA8, 0xB3, 113, 124);
    var to = In(0xA8, 0xB3, 127, 124);
    double cx = from.Wx + 7, cy = from.Wy;
    var block = new AvoidCircle(cx, cy, 6);
    var near = r.Route(from, to, [block], noPortals: true);
    Check(near.Ok && near.Coverage == "detour" && Clearance(from, near.Legs, cx, cy) > 6,
        "short approach skirts the entire circle", $"coverage={near.Coverage}");
    Check(near.WalkMetres > 14 && near.WalkMetres < 32 && near.StraightMetres == 0,
        "local sidestep stays short and on the mesh", $"walk={near.WalkMetres}");
    var farStart = In(0xA8, 0xB3, 109, 124);
    var farEnd = In(0xA8, 0xB3, 131, 124);
    var turns = r.Route(farStart, farEnd, [block], noPortals: true);
    var waypoints = turns.Legs.Select(LegWorld).ToArray();
    bool clear = turns.Coverage == "detour" && waypoints.Length >= 2;
    for (int i = 1; i < waypoints.Length; ++i)
    {
        var (ax, ay) = waypoints[i - 1];
        var (bx, by) = waypoints[i];
        clear &= !block.Touches(new WorldPt(ax, ay, Z), new WorldPt(bx, by, Z), 1.5);
    }
    Check(clear && turns.WalkMetres < 39, "22 m sidestep allows for waypoint tolerance");
    var overlap = new[] { new AvoidCircle(cx - 1.5, cy, 1.8), new AvoidCircle(cx + 1.5, cy, 2.4) };
    var shortStart = In(0xA8, 0xB3, 116, 124);
    var close = r.Route(shortStart, In(0xA8, 0xB3, 124, 124), overlap, noPortals: true);
    Check(close.Coverage == "detour" && overlap.All(c => Clearance(shortStart, close.Legs, c.Wx, c.Wy) > c.R),
        "overlapping circles and goal 10 cm past the rim still admit a short detour");
    foreach (double offset in new[] { 1.0, 3.0 })
    {
        var pair = new[] { new AvoidCircle(cx - offset, cy, 2), new AvoidCircle(cx + offset, cy, 2) };
        var around = r.Route(from, to, pair, noPortals: true);
        Check(around.Ok && around.Coverage == "detour" && around.AvoidApplied == 2
            && pair.All(c => Clearance(from, around.Legs, c.Wx, c.Wy) > c.R),
            $"sidestep clears two circles {2 * offset} m apart", $"coverage={around.Coverage}");
    }
    var outside = r.Route(from, to, [new AvoidCircle(cx, cy + 6.5, 6)], noPortals: true);
    Check(outside.Ok && outside.Coverage == "detour" && Math.Abs(outside.WalkMetres - 14) < 0.01,
        "a nearby but clear walk stays direct");
    var enclosed = r.Route(from, to, [new AvoidCircle(to.Wx, to.Wy, 2)], noPortals: true);
    Check(enclosed.Ok && enclosed.Partial && enclosed.Legs[^1].Stitch && enclosed.StraightMetres > 0
        && LegWorld(enclosed.Legs[^1]) == (to.Wx, to.Wy), "an enclosed goal gets a flagged final crossing");
}

// ── T11 (contract v2, avoid): no on-mesh alternative => stitch anyway, complete ─
// A huge avoid circle rejects the whole corridor. The route must NOT be dropped —
// it closes the gap with a flagged straight stitch and still reaches the goal
// (do-not-over-engineer clause: a stitch that must cross an avoid circle is emitted).
{
    var r = MakeRouter(null, null);
    var from = In(0xA7, 0xB3, 96, 96);
    var to = In(0xA9, 0xB3, 96, 96);
    double cx = 0xA8 * 192.0 + 96, cy = 0xB3 * 192.0 + 96;
    var avoid = new List<AvoidCircle> { new AvoidCircle(cx, cy, 600.0) }; // swallows the fixture
    var res = r.Route(from, to, avoid);
    Check(res.Ok, "T11a no-alternative route still ok (route stays complete)", res.Error);
    Check(res.AvoidApplied == 1, "T11b avoidApplied==1", $"avoidApplied={res.AvoidApplied}");
    Check(res.StitchedLegs > 0 && res.Legs[^1].Stitch, "T11c gap closed with a flagged stitch", $"stitchedLegs={res.StitchedLegs}");
    var (twx, twy) = LegWorld(res.Legs[^1]);
    Check(Math.Abs(twx - to.Wx) < 0.5 && Math.Abs(twy - to.Wy) < 0.5, "T11d reaches the goal despite crossing the avoid circle", $"tail=({twx:F1},{twy:F1}) goal=({to.Wx:F1},{to.Wy:F1})");
}

// T12: Both walks fall outside the fixture so their endpoints are unambiguous.
// Two portals have identical entrances and labels, but only the second lands near the goal.
{
    var file = Path.GetTempFileName();
    try
    {
        var from = new WorldPt(24468, 24492, 30);
        var to = new WorldPt(34068, 24492, 30);
        File.WriteAllLines(file, new[]
        {
            "0\t0\t0\t39.99\tClosed\t0\t0\t0",
            "0\t0\t0\t10\tTwin Gate\t12\t20\t1",
            "0\t0\t0\t39.9\tTwin Gate\t12\t20\t1\t7F7F001C\t84.01\t84.03\t99",
            "NaN\t0\t0\t39.99\tBad",
            "0\t0\t0\t39.99\tBad\t12\t0\tx",
            "0\t0\t0\t39.99\tIndoor\t0\t0\t1\t7F7F0111\t84\t84\t5",
            "0\t0\t0\t39.99\tBad spot\t0\t0\t1\t7F7F001C\t84\t84\tNaN",
        });
        var router = new DetourRouter(navDir, file);
        Check(router.PortalCount == 3, "T12a skip malformed rules, invalid numbers and indoor spots");
        Traveller At(int level) => new Traveller(level, 0, false, null);
        Check(router.Route(from, to).PortalsUsed == 0, "T12b unknown level skips restricted gates");
        Check(router.Route(from, to, traveller: At(11)).PortalsUsed == 0, "T12c below minimum");
        Check(router.Route(from, to, traveller: At(21)).PortalsUsed == 0, "T12d above maximum");
        Check(router.Route(from, to, noPortals: true, traveller: At(20)).PortalsUsed == 0, "T12e noPortals honored");
        var route = router.Route(from, to, traveller: At(12));
        var gate = route.Legs.FirstOrDefault(l => l.Portal);
        Check(route.Ok && route.PortalsUsed == 1 && gate?.Label == "Twin Gate", "T12f minimum level can traverse");
        Check(gate != null && gate.Lb == 0x7F7F001C && Math.Abs(gate.X - 84.01) < 0.001
            && Math.Abs(gate.Y - 84.03) < 0.001 && gate.Z == 99, "T12g precise entrance of eligible gate");
        Check(route.Legs.Count < 10, "T12h next leg starts at selected twin's landing", $"legs={route.Legs.Count}");
        Check(route.PortalLandings.Count == 1 && route.PortalLandings[0].Leg == route.Legs.IndexOf(gate!)
            && Math.Abs(route.PortalLandings[0].Ew - 39.9) < 0.00001
            && route.PortalLandings[0].Ns == 0, "T12h1 preview keeps the selected twin's landing and trigger index");
        // 23.97 m to the trigger then sqrt(24^2 + 24^2) from the arrival.
        double walk = Math.Sqrt(23.97 * 23.97 + 0.01 * 0.01) + Math.Sqrt(2 * 24 * 24);
        Check(Math.Abs(route.WalkMetres - walk) < 0.001 && route.WalkMetres == route.StraightMetres,
            "T12h2 distance excludes the 9.6 km portal jump", $"walk={route.WalkMetres:F3}");

        File.WriteAllText(file, "0\t0\t0\t39.9\tRule test\t0\t0\t258");
        router = new DetourRouter(navDir, file);
        int Used(uint status, bool? vitae) => router.Route(from, to, traveller: new Traveller(0, status, false, vitae)).PortalsUsed;
        Check(Used(0, false) == 0 && Used(PortalRules.StatusPk, false) == 0, "T12i PK restriction");
        Check(Used(PortalRules.StatusNpk, true) == 0 && Used(PortalRules.StatusNpk, null) == 0, "T12j vitae restriction");
        Check(Used(PortalRules.StatusNpk, false) == 1, "T12k allowed with known status and no vitae");
        File.WriteAllText(file, "0\t0\t0\t39.9\tOriginal format");
        router = new DetourRouter(navDir, file);
        Check(router.Route(from, to).PortalsUsed == 1, "T12l five-column portals still work without traveller info");

        File.WriteAllText(file, "41.65\t32.05\t0\t0\tFinal\t0\t0\t1\tA7B30025\t96\t96\t77");
        router = new DetourRouter(navDir, file);
        var direct = router.Route(In(0xA7, 0xB3, 76, 96), new WorldPt(24468, 24468, 1));
        Check(direct.Ok && direct.PortalsUsed == 1 && direct.Legs[^1].Portal && direct.Legs[^1].Z == 77,
            "T12m on-mesh portal contact has the measured height");
        Check(!direct.Partial && direct.Coverage == "detour" && direct.StitchedLegs == 0,
            "T12n an exact landing needs no coverage at the destination", $"coverage={direct.Coverage}");
        Check(direct.PortalLandings.Count == 1 && direct.PortalLandings[0].Leg == direct.Legs.Count - 1,
            "T12o a terminal portal still supplies a map destination");
    }
    finally { File.Delete(file); }
}

Console.WriteLine($"\n{pass} passed, {fail} failed");
return fail == 0 ? 0 : 1;

sealed class TileFixture : IDisposable
{
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("rynth-tiles-");
    public string DirectoryName => _directory.FullName;
    public void Dispose() => _directory.Delete(recursive: true);
}
