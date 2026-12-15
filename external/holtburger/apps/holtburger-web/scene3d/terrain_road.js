// Pure cell measurements shared with the map worker. No scene imports.
export const VERTEX_SPACING_M = 24.0;

// ----- roads (2026-10-07) ---------------------------------------------

/**
 * Half-widths of the road the ground shader paints, in metres from the road
 * SKELETON of one 24 m cell. 2026-10-07, measured off the three retail road
 * alpha masks the default TexMerge path composites (`?roadSlots`, default on —
 * `RETAIL_ROAD_MASKS` in src/lib.rs: rcode 9 = 0x0500168E edge lane, rcode 10 =
 * 0x0500168C diagonal, rcode 8 = 0x0500168D corner), 512² A8 in
 * client_portal.dat. Each value is the LARGEST distance from the skeleton of
 * any texel that is >= 50 % road (mask byte < 128), plus ~0.1 m for the GPU's
 * 256² resample + bilinear filter, so the core contains every painted road
 * texel whatever the mask's rotation:
 *   edge   p50 3.47 m, max 4.15 m  (a hand-drawn lane, 2.8..4.2 m wide)
 *   diag   max 4.77 m              (an S-curve: ~7 m wide, meandering ±1.2 m
 *                                   about the cell diagonal)
 *   corner max 3.49 m              (a quarter disc)
 * The masks' soft fringe (byte < 217, i.e. >= 15 % road — the band the
 * shader's splat noise can push to 50 %) reaches 4.99 / 5.87 / 4.99 m, which is
 * what a consumer's verge margin should cover. `test_terrain_grass_offroad.mjs`
 * re-measures all of this from the real DAT and fails if these drift.
 *
 * The retail lane is ~7-8 m across because BOTH cells sharing a road edge paint
 * their own ~3.5 m half of it.
 */
export const ROAD_PAINT = Object.freeze({
  edgeHalfWidthM: 4.3,
  diagHalfWidthM: 4.9,
  cornerRadiusM: 3.6,
});

/**
 * Signed distance (metres) from a point in a 24 m cell to the EDGE of the road
 * the ground shader paints there: < 0 inside the road, > 0 outside, `Infinity`
 * when no corner of the cell is road.
 *
 * The decomposition is retail's, not a heuristic: `TexMerge::GetRoadCode` →
 * `holtburger_dat::terrain_merge::road_code` turns the cell's 4 corner road bits
 * into at most two road overlays, and `FindRoadAlpha` rotates one of three
 * masks onto each:
 *   1 road corner              → corner mask (quarter disc at that corner)
 *   2 ADJACENT road corners    → edge mask (lane along that cell edge)
 *   2 OPPOSITE road corners    → diagonal mask (lane along that diagonal)
 *   3 road corners (0x7/B/D/E) → TWO edge masks meeting at the corner opposite
 *                                the missing one — never the diagonal
 *   4 road corners (0xF)       → `all_road`: the base tile IS road (layer 32),
 *                                the whole cell is road
 * Each overlay is then modelled as distance-to-skeleton minus its `ROAD_PAINT`
 * half-width. Inside the cell the projection onto an edge or diagonal always
 * lands on the segment, so the perpendicular distance IS the segment distance.
 *
 * The analytic fallback lane (`?roadSlots=off` / no TexMerge) is narrower
 * (2.5 m + 1 m soft) and fully contained in this, so the model is safe there too.
 *
 * Corner order is the oracle's `cornerCodes` order: SW, SE, NW, NE. Any
 * non-zero value is road (the wasm `roadCodes` are the raw 2-bit field).
 *
 * @param {number} r00 SW road flag
 * @param {number} r10 SE road flag
 * @param {number} r01 NW road flag
 * @param {number} r11 NE road flag
 * @param {number} fx  cell fraction east,  0..1
 * @param {number} fy  cell fraction north, 0..1
 * @returns {number}
 */
export function roadEdgeDistanceInCell(r00, r10, r01, r11, fx, fy) {
  const sw = r00 ? 1 : 0;
  const se = r10 ? 1 : 0;
  const nw = r01 ? 1 : 0;
  const ne = r11 ? 1 : 0;
  const n = sw + se + nw + ne;
  if (n === 0) return Infinity;
  if (n === 4) return -VERTEX_SPACING_M;
  const px = fx * VERTEX_SPACING_M;
  const py = fy * VERTEX_SPACING_M;
  const qx = VERTEX_SPACING_M - px;
  const qy = VERTEX_SPACING_M - py;
  const edge = ROAD_PAINT.edgeHalfWidthM;
  if (n === 3) {
    // Two edge lanes through the corner OPPOSITE the missing one.
    if (!sw) return Math.min(qx, qy) - edge;  // middle NE: east + north edges
    if (!se) return Math.min(px, qy) - edge;  // middle NW: west + north edges
    if (!nw) return Math.min(qx, py) - edge;  // middle SE: east + south edges
    return Math.min(px, py) - edge;           // middle SW: west + south edges
  }
  if (n === 2) {
    if (sw && se) return py - edge;           // south edge
    if (nw && ne) return qy - edge;           // north edge
    if (sw && nw) return px - edge;           // west edge
    if (se && ne) return qx - edge;           // east edge
    // Opposite corners: the diagonal lane.
    const d = (sw && ne)
      ? Math.abs(px - py) * Math.SQRT1_2                    // SW <-> NE
      : Math.abs(px + py - VERTEX_SPACING_M) * Math.SQRT1_2; // SE <-> NW
    return d - ROAD_PAINT.diagHalfWidthM;
  }
  // One road corner: a quarter disc.
  let d;
  if (sw) d = Math.sqrt(px * px + py * py);
  else if (se) d = Math.sqrt(qx * qx + py * py);
  else if (nw) d = Math.sqrt(px * px + qy * qy);
  else d = Math.sqrt(qx * qx + qy * qy);
  return d - ROAD_PAINT.cornerRadiusM;
}
