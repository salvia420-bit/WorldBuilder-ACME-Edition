// DetourRouter.cs — the RynthNav global-router query layer, lifted from
// /mnt/wbterminal1/ac-refs/rynthsuite/Plugins/RynthCore.Plugin.RynthNav/RynthNavPlugin.cs @ bf1fb52:
//   EnsureNavMesh  :141-149  (DtNavMeshParams orig=(0,0,0), tileWidth=tileHeight=192, maxTiles=256, maxPolys=1<<16)
//   EnsureTile     :151-167  (nav_{lb:X4}.tile + DtMeshDataReader().Read(br,6) + AddTile)
//   LoadCorridorTo :222-239  (bounding-box corridor load, MaxCorridorTiles=220)
//   Replan         :595-627  (FindNearestPoly half-extents start (8,64,8) target (12,256,12),
//                             FindPath Span<long>[512], FindStraightPath Span<DtStraightPath>[512])
//   TSV parse upgraded to PortalLink.TryParseTsv at 960cd8e (optional rules and exact spots).
//   coord formulas :128-130,:295-296,:585-586,:707
// CRITICAL invariant carried over (:188,:237,:600): construct a NEW DtNavMeshQuery
// after ANY tile add/remove.
//
// Tile budget (env, read once at construction; laptop follow-up: promote to CLI flags):
//   RYNTHNAV_MAX_TILES       — DtNavMeshParams.maxTiles ceiling (default 1024, min 2).
//   RYNTHNAV_TILE_HIGH_WATER — LRU eviction high-water mark (default maxTiles-64,
//                              clamped to [1, maxTiles-1]). After each corridor load,
//                              least-recently-used tiles OUTSIDE the current request's
//                              corridor bounding box are evicted until the count is at
//                              or below this mark (mirrors upstream RynthNavPlugin's
//                              evict-far/keep-radius intent). Current-corridor tiles are
//                              never evicted; if they alone exceed the mark, the count
//                              stays above it (graceful, same straight-leg fallback as a
//                              missing tile once the hard ceiling bites).
//
// Composition: PortalRoute.Plan gives coarse RouteSteps in /loc degrees; between
// consecutive walk points we run the Detour corridor query for fine waypoints and
// convert every waypoint world -> (lb, x, y, z) legs. Segments with no tile
// coverage become straight-line legs split at landblock seams (<= ~40 m strides).

using System.Globalization;
using System.Text.Json;
using DotRecast.Core.Numerics;
using DotRecast.Detour;
using DotRecast.Detour.Io;
using RynthNav.Routing;

namespace RynthNav.Sidecar;

/// <summary>A world-frame point: wx = world EW metres, wy = world NS metres, Z = AC up.</summary>
public readonly record struct WorldPt(double Wx, double Wy, double Z);

/// <summary>A world-frame avoidance circle (contract v2, /route "avoid"): (Wx,Wy) centre in
/// world metres — same lbX*192+local frame DetourRouter uses internally — R radius in metres.
/// A poly touched by any of these is rejected from the Detour FindPath (see AvoidCircleFilter),
/// so a replan steers AROUND a physically blocked stitch instead of re-emitting it.</summary>
public readonly record struct AvoidCircle(double Wx, double Wy, double R)
{
    // The walker can leave a corner before reaching it. An offset of up
    // to s at the start shrinks to zero as the walker aims for the next
    // target. Minimise |p - t*d|² - (R + s*(1-t))² over the whole edge.
    // For an edge shorter than s the start disk covers the entire sweep.
    public bool Touches(WorldPt a, WorldPt b, double startSlack = 0)
    {
        double dx = b.Wx - a.Wx, dy = b.Wy - a.Wy, px = Wx - a.Wx, py = Wy - a.Wy;
        double denom = dx * dx + dy * dy - startSlack * startSlack;
        double projection = dx * px + dy * py - (R + startSlack) * startSlack;
        double t = denom <= 0 ? 0 : Math.Clamp(projection / denom, 0, 1);
        double ex = px - t * dx, ey = py - t * dy;
        double radius = R + startSlack * (1 - t);
        return ex * ex + ey * ey <= radius * radius;
    }
}

/// <summary>An <see cref="IDtQueryFilter"/> that also rejects polygons intersecting an avoid
/// circle, including contacts between corners and circles inside a wide polygon. Recast tile
/// verts are Y-up packed as (wx, z_up, wy), so a vertex's world XY is (verts[3i], verts[3i+2]).
/// Used for FindPath only — start/goal snapping (FindNearestPoly) keeps the default filter so a
/// pose sitting next to the blockage still resolves onto the mesh.</summary>
internal sealed class AvoidCircleFilter : IDtQueryFilter
{
    private readonly IDtQueryFilter _inner;
    private readonly IReadOnlyList<AvoidCircle> _circles;

    public AvoidCircleFilter(IDtQueryFilter inner, IReadOnlyList<AvoidCircle> circles)
    {
        _inner = inner;
        _circles = circles;
    }

    public bool PassFilter(long refs, DtMeshTile tile, DtPoly poly)
    {
        if (!_inner.PassFilter(refs, tile, poly)) return false;
        for (int i = 0; i < _circles.Count; i++)
            if (Touches(tile.data.verts, poly, _circles[i])) return false;
        return true;
    }

    private static bool Touches(float[] verts, DtPoly poly, AvoidCircle circle)
    {
        int n = poly.vertCount;
        if (n == 0) return false;
        bool left = false, right = false;
        int previous = poly.verts[n - 1] * 3;
        double ax = verts[previous], ay = verts[previous + 2];
        for (int i = 0; i < n; i++)
        {
            int vi = poly.verts[i] * 3;
            double bx = verts[vi], by = verts[vi + 2];
            if (circle.Touches(new WorldPt(ax, ay, 0), new WorldPt(bx, by, 0))) return true;

            // Detour polygons are convex. If the centre is inside, it
            // lies on the same side of every edge, in either winding.
            double side = (bx - ax) * (circle.Wy - ay) - (by - ay) * (circle.Wx - ax);
            left |= side > 0;
            right |= side < 0;
            ax = bx;
            ay = by;
        }
        return n >= 3 && left != right;
    }

    public float GetCost(RcVec3f pa, RcVec3f pb, long prevRef, DtMeshTile prevTile, DtPoly prevPoly,
        long curRef, DtMeshTile curTile, DtPoly curPoly, long nextRef, DtMeshTile nextTile, DtPoly nextPoly)
        => _inner.GetCost(pa, pb, prevRef, prevTile, prevPoly, curRef, curTile, curPoly, nextRef, nextTile, nextPoly);
}

public sealed class Leg
{
    public uint Lb;          // full 32-bit objCellId with correct outdoor cell in low 16 bits
    public float X, Y, Z;    // landblock-local AC Z-up metres (0..192)
    public bool Portal;
    public bool Stitch;      // contract v2: true = straight-line stitch (EmitStraightSeamSplit),
                             // NOT a validated Detour leg — may cut through carved obstacles.
    public string Label = "";
}

public sealed class RouteOutcome
{
    public bool Ok;
    public string Error = "";
    public List<Leg> Legs = new();
    public double EstUnits;
    // Horizontal distance along the returned waypoints. The planner's EstUnits
    // includes a portal penalty and uses straight lines before Detour refinement.
    public double WalkMetres;
    public double StraightMetres; // portion of WalkMetres following stitch legs
    public int PortalsUsed;
    // Keep arrivals separate from movement waypoints. A final portal can
    // land exactly at the destination, leaving no subsequent walking leg.
    public readonly List<(int Leg, double Ns, double Ew)> PortalLandings = new();
    public string Coverage = "detour"; // "detour" | "straight" | "mixed"
    // contract v2:
    public int StitchedLegs;           // count of legs with Stitch==true
    public bool Partial;               // at least one walk segment was not fully covered by the
                                       // Detour mesh and was closed with a straight stitch to
                                       // reach its goal (terminal short-fall OR full out-of-
                                       // coverage fallback). A clean end-to-end on-mesh route
                                       // has Partial==false.
    public int AvoidApplied;           // contract v2: count of "avoid" circles actually fed to the
                                       // FindPath filter for this route (0 when none supplied).
}

public sealed class DetourRouter
{
    public const int VertsPerPoly = 6;          // RynthNavPlugin.cs:31 / NavBake.cs:23
    private const int DefaultMaxTiles = 1024;   // RynthNavPlugin.cs:34 had 256; env RYNTHNAV_MAX_TILES overrides
    private const int MaxCorridorTiles = 220;   // RynthNavPlugin.cs:35
    private const double MaxStrideM = 40.0;     // executor progress-watchdog contract
    // contract v2: string-pull endpoint farther than this from the segment goal => close the
    // remainder with a FLAGGED straight stitch (was 15.0 and silently accepted the short
    // endpoint below that; the defect-1 wall-crossing gap was 12.5 m). ~4 m sits just above the
    // client's 3 m arrival radius, so a sub-4 m gap is within arrival tolerance and left as-is.
    private const double TerminalStitchGapM = 4.0;

    private readonly string _navDir;
    private readonly int _maxTiles;             // RYNTHNAV_MAX_TILES (see header)
    private readonly int _highWater;            // RYNTHNAV_TILE_HIGH_WATER (see header)
    private readonly List<PortalLink> _portals = new();
    private readonly object _gate = new();      // Kestrel is concurrent; navmesh state is not

    // Navmesh state — mutate only under _gate.
    private sealed class TileEntry { public long Ref; public long LastUsed; }
    private DtNavMesh? _navMesh;
    private DtNavMeshQuery? _query;
    private readonly Dictionary<uint, TileEntry> _loadedTiles = new();
    private long _useSeq;                                    // monotonic LRU clock
    private int _corMinX, _corMaxX = -1, _corMinY, _corMaxY = -1; // current request's corridor bbox (lb coords, incl. +1 margin)

    public int PortalCount => _portals.Count;
    /// <summary>Directory-level hint only. The directory can contain tiles from older runs.</summary>
    public string LastBakeGeometry { get; }
    public int LoadedTileCount { get { lock (_gate) return _loadedTiles.Count; } }
    public int MaxTilesConfigured => _maxTiles;
    public int TileHighWater => _highWater;

    /// <summary>Loaded tile lbs ordered least-recently-used first (diagnostic/test hook).</summary>
    public List<uint> LoadedTilesLruFirst()
    {
        lock (_gate) return _loadedTiles.OrderBy(kv => kv.Value.LastUsed).Select(kv => kv.Key).ToList();
    }

    public DetourRouter(string navDir, string portalsTsv)
    {
        _navDir = navDir;
        LastBakeGeometry = ReadBakeGeometry(navDir);
        _maxTiles = Math.Max(2, ReadEnvInt("RYNTHNAV_MAX_TILES", DefaultMaxTiles));
        _highWater = Math.Clamp(ReadEnvInt("RYNTHNAV_TILE_HIGH_WATER", _maxTiles - 64), 1, _maxTiles - 1);
        LoadPortals(portalsTsv);
    }

    // Older tile sets can lack this diagnostic. Never return file paths or
    // other operator metadata from bake-params.json through the HTTP API.
    private static string ReadBakeGeometry(string dir)
    {
        try
        {
            using var file = File.OpenRead(Path.Combine(dir, "bake-params.json"));
            using var data = JsonDocument.Parse(file);
            var root = data.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return "unknown";
            if (root.TryGetProperty("terrainOnly", out var only) && only.ValueKind == JsonValueKind.True)
                return "terrain-only";
            if (root.TryGetProperty("geometry", out var field) && field.ValueKind == JsonValueKind.String &&
                field.GetString() is string value && value is "statics+scenery" or "terrain-only" or "mixed")
                return value;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { }
        return "unknown";
    }

    /// <summary>Positive-integer env override; unset/garbage/non-positive => fallback.</summary>
    private static int ReadEnvInt(string name, int fallback)
        => int.TryParse(Environment.GetEnvironmentVariable(name), NumberStyles.Integer, CultureInfo.InvariantCulture, out int v) && v > 0
            ? v : fallback;

    public int AvailableTileCount()
    {
        try { return Directory.Exists(_navDir) ? Directory.GetFiles(_navDir, "nav_*.tile").Length : 0; }
        catch { return 0; }
    }

    // ── portals.tsv (parse per RynthNavPlugin.cs:562-568) ───────────────────────
    private void LoadPortals(string path)
    {
        if (!File.Exists(path)) { Console.WriteLine($"[router] portals.tsv not found at {path} — portal routing off"); return; }
        static bool ValidDegrees(double degrees) => DegToWorld(degrees) is >= -192 and <= 49344;
        foreach (var line in File.ReadLines(path))
        {
            if (!PortalLink.TryParseTsv(line, out var link, out var hasRules)) continue;
            // A malformed rules extension must not turn a restricted portal
            // into an unrestricted one. Original five-column rows still work.
            int columns = line.Count(c => c == '\t') + 1;
            if (columns > 5 && (!hasRules || link.MinLevel < 0 || link.MaxLevel < 0 || link.Bitmask < 0)) continue;
            if (columns > 8 && !link.HasSpot) continue;
            if (!ValidDegrees(link.SrcNs) || !ValidDegrees(link.SrcEw)
                || !ValidDegrees(link.DstNs) || !ValidDegrees(link.DstEw)) continue;
            if (link.HasSpot && (link.Indoor || !double.IsFinite(link.Z)
                || !(link.X >= 0 && link.X < 192 && link.Y >= 0 && link.Y < 192)
                || Math.Abs(link.WorldEast - DegToWorld(link.SrcEw)) > 1
                || Math.Abs(link.WorldNorth - DegToWorld(link.SrcNs)) > 1)) continue;
            _portals.Add(link);
        }
        Console.WriteLine($"[router] loaded {_portals.Count} portals from {path}");
    }

    // ── coordinate bridge (RynthNavPlugin.cs:128-130,:295-296,:585-586,:707) ────
    public static double DegToWorld(double deg) => (deg * 10.0 + 1019.5) * 24.0;
    public static double WorldToDeg(double w) => (w / 24.0 - 1019.5) / 10.0;

    public static WorldPt LbLocalToWorld(uint objCellId, double x, double y, double z)
    {
        int lbX = (int)((objCellId >> 24) & 0xFF), lbY = (int)((objCellId >> 16) & 0xFF);
        return new WorldPt(lbX * 192.0 + x, lbY * 192.0 + y, z);
    }

    /// <summary>World metres -> leg frame: full objCellId (correct outdoor cell) + lb-local coords.</summary>
    public static Leg WorldToLeg(WorldPt p)
    {
        int lbX = Math.Clamp((int)Math.Floor(p.Wx / 192.0), 0, 255);
        int lbY = Math.Clamp((int)Math.Floor(p.Wy / 192.0), 0, 255);
        double lx = p.Wx - lbX * 192.0, ly = p.Wy - lbY * 192.0;
        int cellX = Math.Clamp((int)(lx / 24.0), 0, 7);
        int cellY = Math.Clamp((int)(ly / 24.0), 0, 7);
        uint cell = (uint)(1 + cellX * 8 + cellY);
        return new Leg
        {
            Lb = ((uint)lbX << 24) | ((uint)lbY << 16) | cell,
            X = (float)lx, Y = (float)ly, Z = (float)p.Z,
        };
    }

    // ── tile streaming (RynthNavPlugin.cs:141-167,:222-239) ─────────────────────
    private void EnsureNavMesh()
    {
        if (_navMesh != null) return;
        var nav = new DtNavMesh();
        var p = new DtNavMeshParams { orig = new RcVec3f(0, 0, 0), tileWidth = 192f, tileHeight = 192f, maxTiles = _maxTiles, maxPolys = 1 << 16 };
        nav.Init(in p, VertsPerPoly);
        _navMesh = nav;
        _query = new DtNavMeshQuery(nav);
    }

    private bool EnsureTile(uint lb)
    {
        if (_loadedTiles.TryGetValue(lb, out var have)) { have.LastUsed = ++_useSeq; return true; }
        string path = Path.Combine(_navDir, $"nav_{lb:X4}.tile");
        if (!File.Exists(path)) return false;
        // Hard ceiling: make room by evicting the LRU tile outside the current corridor.
        // If every loaded tile is corridor-protected, degrade exactly like a missing
        // tile (caller falls back to straight legs) instead of thrashing the corridor.
        if (_loadedTiles.Count >= _maxTiles - 1 && !TryEvictLruOutsideCorridor()) return false;
        try
        {
            DtMeshData md;
            using (var fr = File.OpenRead(path)) using (var br = new BinaryReader(fr)) md = new DtMeshDataReader().Read(br, VertsPerPoly);
            EnsureNavMesh();
            if (!_navMesh!.AddTile(md, 0, 0, out long tileRef).Succeeded()) return false;
            _loadedTiles[lb] = new TileEntry { Ref = tileRef, LastUsed = ++_useSeq };
            return true;
        }
        catch { return false; }
    }

    /// <summary>lb inside the current request's corridor bbox (eviction-protected)?</summary>
    private bool InCorridor(uint lb)
    {
        int x = (int)((lb >> 8) & 0xFF), y = (int)(lb & 0xFF);
        return x >= _corMinX && x <= _corMaxX && y >= _corMinY && y <= _corMaxY;
    }

    /// <summary>Evict the least-recently-used tile outside the current corridor bbox.
    /// Callers run only inside LoadCorridor, whose trailing query rebuild covers the removal.</summary>
    private bool TryEvictLruOutsideCorridor()
    {
        uint victim = 0;
        TileEntry? oldest = null;
        foreach (var kv in _loadedTiles)
        {
            if (InCorridor(kv.Key)) continue;
            if (oldest == null || kv.Value.LastUsed < oldest.LastUsed) { victim = kv.Key; oldest = kv.Value; }
        }
        if (oldest == null) return false;
        _navMesh!.RemoveTile(oldest.Ref);
        _loadedTiles.Remove(victim);
        return true;
    }

    // A long overland preview can cover 65,536 positions when the operator
    // has baked only one town. Bound the directory scan too: a dense bake or
    // an unlistable directory can still use the normal per-tile probes.
    private SortedSet<uint>? SparseCandidates(uint first, int remaining)
    {
        int budget = Math.Min(4096, remaining / 4);
        var candidates = new SortedSet<uint>();
        try
        {
            foreach (string path in Directory.EnumerateFileSystemEntries(_navDir))
            {
                if (--budget < 0) return null;
                var name = Path.GetFileName(path.AsSpan());
                if (name.Length == 13 && name.StartsWith("nav_", StringComparison.OrdinalIgnoreCase)
                    && name.EndsWith(".tile", StringComparison.OrdinalIgnoreCase)
                    && uint.TryParse(name.Slice(4, 4), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out uint lb)
                    && lb >= first && InCorridor(lb))
                    candidates.Add(lb);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
        // Resident tiles still count toward the cap and must get their LRU
        // touch even if the corresponding file was moved after loading.
        foreach (uint lb in _loadedTiles.Keys)
            if (lb >= first && InCorridor(lb)) candidates.Add(lb);
        return candidates;
    }

    private IEnumerable<uint> CorridorTiles()
    {
        int x0 = Math.Max(0, _corMinX), x1 = Math.Min(255, _corMaxX);
        int y0 = Math.Max(0, _corMinY), y1 = Math.Min(255, _corMaxY);
        int area = (x1 - x0 + 1) * (y1 - y0 + 1);
        int probed = 0;
        for (int x = x0; x <= x1; x++)
            for (int y = y0; y <= y1; y++)
            {
                uint lb = (uint)((x << 8) | y);
                // Fully covered routes can satisfy the cap before a scan.
                // Ascending landblock order preserves both the cap and LRU.
                if (probed == MaxCorridorTiles && area - probed >= 512
                    && SparseCandidates(lb, area - probed) is { } sparse)
                {
                    foreach (uint candidate in sparse) yield return candidate;
                    yield break;
                }
                yield return lb;
                probed++;
            }
    }

    /// <summary>Load every tile in the bounding box between two world points (+1 lb margin),
    /// LRU-evict past the high-water mark, then rebuild the query.</summary>
    private void LoadCorridor(WorldPt a, WorldPt b)
    {
        EnsureNavMesh();
        // Clamp to the [0,255] landblock grid at the double level BEFORE the int
        // cast: an out-of-map goal (e.g. a 1e12-metre deg coord) otherwise
        // overflows the cast and blows minX..maxX out to billions, spinning this
        // loop for tens of minutes while /health stays green (batch-2 finding).
        int aX = (int)Math.Clamp(a.Wx / 192.0, 0, 255), aY = (int)Math.Clamp(a.Wy / 192.0, 0, 255);
        int bX = (int)Math.Clamp(b.Wx / 192.0, 0, 255), bY = (int)Math.Clamp(b.Wy / 192.0, 0, 255);
        int minX = Math.Min(aX, bX) - 1, maxX = Math.Max(aX, bX) + 1;
        int minY = Math.Min(aY, bY) - 1, maxY = Math.Max(aY, bY) + 1;
        _corMinX = minX; _corMaxX = maxX; _corMinY = minY; _corMaxY = maxY; // eviction protection
        int count = 0;
        foreach (uint lb in CorridorTiles())
            if (EnsureTile(lb) && ++count == MaxCorridorTiles) break;
        // High-water LRU sweep: shed tiles from previous corridors, never the current one.
        while (_loadedTiles.Count > _highWater && TryEvictLruOutsideCorridor()) { }
        // CRITICAL: new query after any tile add/remove (RynthNavPlugin.cs:188,:237,:600).
        _query = new DtNavMeshQuery(_navMesh!);
    }

    // ── route composition ────────────────────────────────────────────────────────
    private static readonly List<PortalLink> _noPortalList = new();

    // `avoid` (contract v2, optional): world-frame circles the Detour FindPath must route around.
    // Null/empty => byte-identical to the pre-avoid behavior (default filter only, AvoidApplied 0).
    // `noPortals`: skip the portal Dijkstra (overland-only planning; diagnostic escape hatch).
    public RouteOutcome Route(WorldPt start, WorldPt goal, IReadOnlyList<AvoidCircle>? avoid = null, bool noPortals = false,
        Traveller traveller = default)
    {
        lock (_gate)
        {
            var res = new RouteOutcome();
            res.AvoidApplied = avoid?.Count ?? 0;
            double sNs = WorldToDeg(start.Wy), sEw = WorldToDeg(start.Wx);
            double gNs = WorldToDeg(goal.Wy), gEw = WorldToDeg(goal.Wx);

            var eligible = noPortals ? _noPortalList
                : _portals.FindAll(p => !p.HasRules || PortalRules.Refusal(p, traveller).Length == 0);
            var steps = PortalRoute.Plan(eligible, null, sNs, sEw, gNs, gEw, out double est, out int used);
            if (steps.Count == 0) { res.Error = "portal planner returned no steps"; return res; }
            res.EstUnits = est;
            res.PortalsUsed = used;

            var cur = start;
            for (int i = 0; i < steps.Count; i++)
            {
                var stp = steps[i];
                if (stp.UseRecall) { res.Error = "recall steps unsupported (no recalls configured)"; return res; }
                // Final step targets GOAL exactly; use the caller's coords, not the rounded degrees.
                var target = (i == steps.Count - 1 && !stp.UsePortal)
                    ? goal
                    : new WorldPt(DegToWorld(stp.Ew), DegToWorld(stp.Ns), cur.Z);

                // A portal landing at the goal can leave a zero-length final
                // walk. It emits no legs and needs no destination mesh coverage.
                if (!stp.UsePortal && i > 0 && steps[i - 1].UsePortal && Dist2D(cur, target) < 0.01) continue;

                // Via identifies the exact portal in this plan's eligible
                // list. Names and source coordinates can repeat.
                bool exactSpot = false;
                if (stp.UsePortal && stp.Via is { Length: > 1 } key && key[0] == 'p'
                    && int.TryParse(key.AsSpan(1), out int index) && (uint)index < (uint)eligible.Count)
                {
                    var portal = eligible[index];
                    exactSpot = portal.HasSpot;
                    if (exactSpot) target = new WorldPt(portal.WorldEast, portal.WorldNorth, portal.Z);
                }

                var previous = cur;
                int first = res.Legs.Count;
                cur = AppendSegment(cur, target, res.Legs, stp.UsePortal, stp.Label, avoid);
                if (stp.UsePortal)
                {
                    // Mesh samples can sit above or just beside a portal.
                    if (exactSpot)
                    {
                        var trigger = WorldToLeg(target);
                        trigger.Portal = true;
                        trigger.Label = stp.Label;
                        trigger.Stitch = res.Legs[^1].Stitch;
                        res.Legs[^1] = trigger;
                    }
                    res.PortalLandings.Add((res.Legs.Count - 1, stp.LandNs, stp.LandEw));
                    cur = new WorldPt(DegToWorld(stp.LandEw), DegToWorld(stp.LandNs), cur.Z);
                }
                // Measure after substituting the precise trigger position. Each
                // segment starts afresh at its own landing, excluding the jump.
                for (int j = first; j < res.Legs.Count; j++)
                {
                    var leg = res.Legs[j];
                    var point = LbLocalToWorld(leg.Lb, leg.X, leg.Y, leg.Z);
                    // FindPath accepts its start polygon and can finish inside
                    // that same polygon without ever invoking PassFilter. Check
                    // the actual segment, including any snap or portal offset.
                    if (avoid is { Count: > 0 } && Blocked(previous, point, avoid)) leg.Stitch = true;
                    double length = Dist2D(previous, point);
                    res.WalkMetres += length;
                    if (leg.Stitch) res.StraightMetres += length;
                    previous = point;
                }
            }
            if (res.Legs.Count == 0) { res.Error = "plan produced no legs (start == goal?)"; return res; }
            res.StitchedLegs = res.Legs.Count(l => l.Stitch);
            res.Partial = res.StitchedLegs != 0;
            res.Coverage = !res.Partial ? "detour" : res.StitchedLegs == res.Legs.Count ? "straight" : "mixed";
            res.Ok = true;
            return res;
        }
    }

    /// <summary>Fine-path one walk segment. Returns the actual segment end point.</summary>
    private WorldPt AppendSegment(WorldPt from, WorldPt to, List<Leg> legs, bool portalArrival, string label,
        IReadOnlyList<AvoidCircle>? avoid)
    {
        LoadCorridor(from, to);
        var filter = new DtQueryDefaultFilter();
        // FindNearestPoly (start/goal snap) always uses the default filter — a pose next to the
        // blockage must still resolve onto the mesh. FindPath uses the avoid-layered filter so the
        // corridor routes AROUND the circles; when no avoiding path exists, the straight-stitch
        // fallback below still fires (route stays complete, tail flagged Stitch).
        IDtQueryFilter pathFilter = (avoid != null && avoid.Count > 0) ? new AvoidCircleFilter(filter, avoid) : filter;
        long sRef = 0, gRef = 0;
        RcVec3f sPt = default, gPt = default;
        if (_query != null)
        {
            // Recast frame is Y-up: (wx, z_up, wy). Half-extents per RynthNavPlugin.cs:605,:612,
            // with the START vertical widened 64 -> 256 (matching the target): the caller's z is
            // ADVISORY (a live pose is exact, but a portal-arrival coord, a stale/coarse pose, or
            // a director-supplied approximate z can sit tens of metres off terrain — e.g. AC
            // outdoor terrain routinely swings 100+ m over a few landblocks). A z that misses the
            // 64 m window made the whole segment fall to a blind straight-line even with good tiles
            // loaded — the exact soak-14 failure mode this bake is meant to kill. Outdoors there is
            // a single terrain surface, so a generous vertical snap is unambiguous; indoor multi-
            // level routing is the cell-graph router's job, not this one's.
            _query.FindNearestPoly(new RcVec3f((float)from.Wx, (float)from.Z, (float)from.Wy), new RcVec3f(8, 256, 8), filter, out sRef, out sPt, out _);
            _query.FindNearestPoly(new RcVec3f((float)to.Wx, (float)to.Z, (float)to.Wy), new RcVec3f(12, 256, 12), filter, out gRef, out gPt, out _);
        }

        int before = legs.Count;
        WorldPt end = from;
        bool bypass = sRef != 0 && gRef != 0 && avoid is { Count: > 0 }
            && TryLocalBypass(_query!, filter, (sRef, sPt), (gRef, gPt), avoid, legs);
        if (bypass) end = World(gPt);
        else if (sRef != 0 && gRef != 0)
        {
            Span<long> path = new long[512];
            _query!.FindPath(sRef, gRef, sPt, gPt, pathFilter, path, out int pc, 512);
            Span<DtStraightPath> sp = new DtStraightPath[512];
            int spc = 0;
            if (pc > 0) _query.FindStraightPath(sPt, gPt, path[..pc], pc, sp, out spc, 512, 0);
            if (spc >= 2)
            {
                end = World(sPt);
                for (int i = 1; i < spc; i++)
                {
                    var next = World(sp[i].pos);
                    EmitStride(legs, end, next);
                    end = next;
                }
            }
        }

        // Close an uncovered corridor or a partial path with a flagged
        // straight stitch. Keep the usual arrival tolerance unless a portal
        // needs contact or it would conceal an obstruction at the goal.
        if (legs.Count == before || Dist2D(end, to) > (portalArrival ? 0.15 : TerminalStitchGapM)
            || (avoid is { Count: > 0 } && Blocked(end, to, avoid)))
        {
            EmitStraightSeamSplit(legs, legs.Count == before ? from : end, to);
            end = to;
        }

        // Arrival leg carries the step label; portal steps flag it (walk-in trigger).
        if (legs.Count == before && portalArrival)
            legs.Add(WorldToLeg(end)); // zero-length portal segment: still emit the arrival point
        if (legs.Count > before)
        {
            var last = legs[^1];
            if (portalArrival) last.Portal = true;
            if (!string.IsNullOrEmpty(label)) last.Label = label;
        }
        return end;
    }

    private static WorldPt World(RcVec3f p) => new(p.X, p.Z, p.Y);

    private static bool Blocked(WorldPt a, WorldPt b, IReadOnlyList<AvoidCircle> avoid, double startSlack = 0)
    {
        for (int i = 0; i < avoid.Count; i++)
            if (avoid[i].Touches(a, b, startSlack)) return true;
        return false;
    }

    // Rejecting a whole polygon can seal off the start or goal. Try the
    // direct line, then each side of a box around the obstructions.
    // Near the rim it may take two corners. Every edge must be walkable in
    // Detour and clear of ALL circles. Otherwise use the corridor search.
    private static bool TryLocalBypass(DtNavMeshQuery query, IDtQueryFilter filter,
        (long Id, RcVec3f Pt) start, (long Id, RcVec3f Pt) goal,
        IReadOnlyList<AvoidCircle> avoid, List<Leg> legs)
    {
        // Match SIDE_STEP_ARRIVE_M in rynth/portal_hazards.js. Only the
        // outgoing leg starts at a corner the walker can round early.
        const double turnSlack = 1.5;
        bool Walkable((long Id, RcVec3f Pt) a, (long Id, RcVec3f Pt) b, double slack = 0)
        {
            if (Blocked(World(a.Pt), World(b.Pt), avoid, slack)) return false;
            if (a.Id == b.Id) return true; // convex polygon
            Span<long> path = stackalloc long[512];
            var status = query.Raycast(a.Id, a.Pt, b.Pt, filter, out float t, out _, path, out int n, path.Length);
            return status.Succeeded() && t > 1 && n > 0 && path[n - 1] == b.Id;
        }

        WorldPt a = World(start.Pt), b = World(goal.Pt);
        double distance = Dist2D(a, b);
        if (distance < 0.01) return false;
        if (Walkable(start, goal))
        {
            EmitStride(legs, a, b);
            return true;
        }

        double ux = (b.Wx - a.Wx) / distance, uy = (b.Wy - a.Wy) / distance;
        // Bound the intersected circles in the frame of the direct walk.
        // This keeps the number of mesh probes constant even for overlapping
        // circles. Leave two metres for the walker to round a corner.
        double lo = distance, hi = 0, left = 0, right = 0;
        foreach (var c in avoid)
        {
            if (!c.Touches(a, b)) continue;
            if (c.Touches(a, a) || c.Touches(b, b) || c.R > MaxStrideM) return false;
            double dx = c.Wx - a.Wx, dy = c.Wy - a.Wy;
            double along = dx * ux + dy * uy, side = dy * ux - dx * uy;
            lo = Math.Min(lo, along - c.R);
            hi = Math.Max(hi, along + c.R);
            left = Math.Max(left, side + c.R);
            right = Math.Min(right, side - c.R);
        }
        if (lo >= hi) return false;
        bool Sample(double along, double side, out (long Id, RcVec3f Pt) corner)
        {
            var point = new RcVec3f((float)(a.Wx + ux * along - uy * side), start.Pt.Y,
                (float)(a.Wy + uy * along + ux * side));
            query.FindNearestPoly(point, new RcVec3f(0.2f, 256, 0.2f), filter,
                out corner.Id, out corner.Pt, out bool over);
            return corner.Id != 0 && over;
        }
        // Try the narrower side first.
        foreach (double side in left <= -right ? new[] { left + 2, right - 2 } : new[] { right - 2, left + 2 })
        {
            // Prefer one corner. If the walker could cut inside the circle,
            // try moving the turning point out before adding a second turn.
            for (int i = 0; i < 2; ++i)
            {
                double offset = side + Math.CopySign(i * turnSlack, side);
                if (!Sample((lo + hi) / 2, offset, out var turn)
                    || !Walkable(start, turn) || !Walkable(turn, goal, turnSlack)) continue;
                EmitStride(legs, a, World(turn.Pt));
                EmitStride(legs, World(turn.Pt), b);
                return true;
            }
            if (!Sample(lo, side, out var first) || !Walkable(start, first)) continue;
            // Near the far rim, turning early can push the approach back
            // into the circle. Allow the walker to pass the rim first.
            for (int i = 0; i < 2; ++i)
            {
                if (!Sample(hi + i * turnSlack, side, out var last)
                    || !Walkable(first, last, turnSlack) || !Walkable(last, goal, turnSlack)) continue;
                EmitStride(legs, a, World(first.Pt));
                EmitStride(legs, World(first.Pt), World(last.Pt));
                EmitStride(legs, World(last.Pt), b);
                return true;
            }
        }
        return false;
    }

    private static double Dist2D(WorldPt a, WorldPt b)
    {
        double dx = a.Wx - b.Wx, dy = a.Wy - b.Wy;
        return Math.Sqrt(dx * dx + dy * dy);
    }

    private static WorldPt Lerp(WorldPt a, WorldPt b, double t)
        => new(a.Wx + (b.Wx - a.Wx) * t, a.Wy + (b.Wy - a.Wy) * t, a.Z + (b.Z - a.Z) * t);

    /// <summary>Emit legs from a to b (exclusive of a), subdividing so consecutive legs are &lt;= ~40 m apart.</summary>
    private static void EmitStride(List<Leg> legs, WorldPt a, WorldPt b)
    {
        double d = Dist2D(a, b);
        if (d < 0.01) return;
        int n = Math.Max(1, (int)Math.Ceiling(d / MaxStrideM));
        for (int i = 1; i <= n; i++)
            legs.Add(WorldToLeg(Lerp(a, b, (double)i / n)));
    }

    /// <summary>Straight-fallback legs: split at landblock seams, then enforce the ~40 m stride.
    /// Every leg produced here is flagged <see cref="Leg.Stitch"/> (contract v2) — a straight
    /// stitch, not a validated Detour leg.</summary>
    private static void EmitStraightSeamSplit(List<Leg> legs, WorldPt a, WorldPt b)
    {
        double d = Dist2D(a, b);
        if (d < 0.01) return;
        int start = legs.Count;
        var ts = new List<double>();
        CollectSeamTs(a.Wx, b.Wx, ts);
        CollectSeamTs(a.Wy, b.Wy, ts);
        ts.Add(1.0);
        ts.Sort();
        double prevT = 0.0;
        var cur = a;
        foreach (double t in ts)
        {
            if (t <= prevT + 1e-9) continue;
            var pt = Lerp(a, b, t);
            EmitStride(legs, cur, pt);
            cur = pt;
            prevT = t;
        }
        for (int i = start; i < legs.Count; i++) legs[i].Stitch = true;
    }

    /// <summary>t values in (0,1) where the coordinate crosses a 192 m landblock seam.</summary>
    private static void CollectSeamTs(double a, double b, List<double> ts)
    {
        if (Math.Abs(b - a) < 1e-9) return;
        double lo = Math.Min(a, b), hi = Math.Max(a, b);
        for (int k = (int)Math.Ceiling(lo / 192.0); k * 192.0 < hi; k++)
        {
            double seam = k * 192.0;
            if (seam <= lo || seam >= hi) continue;
            double t = (seam - a) / (b - a);
            if (t > 1e-9 && t < 1.0 - 1e-9) ts.Add(t);
        }
    }
}
