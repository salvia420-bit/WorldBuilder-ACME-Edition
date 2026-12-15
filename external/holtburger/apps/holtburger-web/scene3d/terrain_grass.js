// scene3d/terrain_grass.js — §3.1 GRASS, the flagship terrain-VFX family
// (Wave 1A; plan `docs/2026-07-31-terrain-vfx-plan.md` §3.1).
//
// THE LOOK. Real blades protruding from the ground, dense near the player,
// thinning into the existing detail texture at range; bending as one under the
// same wind that moves the trees; crushed flat where the player walks and
// springing back over a few seconds. Six terrain codes, five sub-variants:
// LushGrass (3) tall + saturated, Grassland (1) medium, PatchyGrassland (9)
// sparse with bare gaps, forestfloor (21) short with a leaf-litter tint, and
// Moss/DarkMoss (28/29) very short and near-mat.
//
// WHAT THIS MODULE OWNS: the LOOK (blade geometry, the per-instance attribute
// schema, the material and its vertex/fragment injection) and the GATING (the
// four `?flag` readers, the quality tier, the sub-variant table). Placement,
// residency and amortisation belong to `terrain_scatter.js`; the landblock
// lifecycle belongs to `terrain_vfx.js`; the stomp render target belongs to
// `trail_map.js`. This module allocates none of those and rewrites none of them.
//
// CAMERA SCOPE, NOT LANDBLOCK (plan §2.2). The resident ring is 13x13 LBs
// (~1.15 km across); per-LB grass is not affordable. One fixed-size instanced
// pool is re-centred on the player every frame, so grass is immune to
// evict/park/rebake by construction. The only lifecycle interaction is
// `oracle.sample()` returning null for an unbaked landblock — those blades stay
// degenerate (zero-area) and the pool retries them on the next lap.
//
// THE 24 m CODE-SNAP PROBLEM (plan §8 risk 2 — "the highest-risk visual unknown
// in the plan; Wave 1A must prototype it before blade art"). The oracle snaps
// the terrain code to the NEAREST of the 81 vertices, i.e. a 24 m quantisation,
// while the ground shader bilinearly blends the four CELL-CORNER textures. A
// blade placed on the nearest-vertex code alone would draw hard 24 m square
// patches of grass over a smoothly blended ground. So placement picks its code
// by a HASH-DITHERED draw over the four `cornerCodes` weighted by the same
// bilinear weights the shader uses (`_ditherCornerCode`): statistically it IS
// the shader's blend, and it feathers in BOTH directions — grass thins out over
// the last few metres before a dirt boundary and a few blades stray onto the
// dirt side, exactly like a real edge. It is deterministic (the pool's per-cell
// hash stream), so park/unpark/teleport reproduce it exactly.
//
// WIND. The SAME gust function as `vfx/components/windSwayGpu.js` — a primary
// sine plus a decorrelated 3.7x flutter band, at the same default frequency and
// off the same clock (`scene3d.frameTime.tsSec`, which is also what
// `tickVfxOscillators` writes into `VFX_GLOBALS.uTime`) — so trees and grass
// gust TOGETHER rather than to two unrelated rhythms. Amplitude is CUBIC in
// height along the blade, so the base stays planted and only the top third
// really moves.
//   ⚠ DIVERGENCE from windSwayGpu, deliberately: its `uWindDir2` is documented
//   as OBJECT-space, which for statics is a feature (each placement bakes a yaw
//   into its instance matrix, so a stand of trees leans in varied directions
//   instead of like a row of flags). Grass instances share ONE object frame —
//   the pool writes only a translation into the instance matrix and the per-blade
//   yaw is our own `aRot` attribute, applied inside the snippet — so an
//   object-space direction here IS a world-space direction, trivially correct,
//   and the whole field leans downwind as one. Same uniform semantics, opposite
//   consequence; noted rather than "fixed".
//
// STOMP. `trail_map.js` (wave 0B) is the shared R8 ping-pong target; this module
// only STAMPS it (the player's ground position each frame) and READS it in the
// vertex shader. Gated by its own `?terrainGrassStomp` so the trail RT can be
// bisected independently of the blades. Bending down is proportional to the
// trail value; the lateral splay direction is the NEGATIVE GRADIENT of the trail
// map (two extra taps), i.e. away from whatever stamped it — which is correct
// for creature stamps too, unlike "away from the map centre".
//   The trail map clears itself on a teleport (`trail_map.js::update` detects a
//   jump > one landblock and calls `clear("teleport")`), and the scatter pool
//   re-scatters itself in full on the same rule. Neither is duplicated here.
//
// INVARIANTS (plan §5). A HOST module, not a registered `vfx/registry.js`
// component, so `vfx/lint_caps.js` does not sweep it — it obeys the firewall
// anyway and its test runs `lintSource` over this file to prove it. It reads
// terrain (static/derived), a server-derived player position and the frame
// clock; it writes only its own buffers and its own material's uniforms. It adds
// NO light (§5.2 — glow is emissive, never a PointLight), never varies a program
// cache key per instance (§5.4 — per-blade variety rides `vVfxHash`, derived
// procedurally from the instance matrix, plus our own instanced attributes),
// uses no `Math.random` (§5.5), and sets `castShadow = false` (§5.7 — three's
// shadow map swaps the MATERIAL, not the geometry, so added geometry is paid in
// full a second time by the depth pass; that is also why `gfxSubdivLevel` is 0
// on every tier). It does not touch the terrain fragment shader — 1B owns that
// this wave.
//
// DEGRADE LEVER = BLADE COUNT, NOT RENDER SCALE (plan §3.1). Grass is
// vertex-bound, not fill-bound, so 25 % render scale buys it nothing;
// `adaptive_render_scale.js` must keep owning resolution and must never drive
// the blade count. The lever is the quality tier (`terrainGrassBlades`), with
// `?terrainGrassDensity` as the continuous A/B knob on top of it.
//
// INJECTED THREE (the `trail_map.js` / `terrain_scatter.js` idiom). This module
// imports no three — `initTerrainGrass({THREE, ...})` takes it — which is what
// keeps `test_terrain_grass_shader.mjs` a pure-ESM test and lets
// `test_terrain_grass_scatter.mjs` inject a spy namespace.
//
// FLAGS (all §2.4-strict; ship OFF, plan §5.9)
//   ?terrainGrass=on         master, EXACT-match opt-in
//   ?terrainGrassDensity=N   0..2, default 1.0 (multiplies the tier blade count)
//   ?terrainGrassRadius=N    metres, default 48 (URL > preset > fallback)
//   ?terrainGrassStomp=on    the trail-map read, bisectable on its own
//   ?terrainGrassBlades=N    the tier count itself (quality.js INT_FLAGS)
//   ?grassOffRoad=off        2026-10-07 escape; DEFAULT-ON (see OFF-ROAD below)
//   ?terrainGrassReach=N     2026-10-12; DEFAULT 5, 1 (or off) = the old single
//                            field (see GRASS LOD below)
//   ?terrainGrassNearShare=f 0.05..0.95, default 0.34 — budget kept by ring 0
//   ?terrainGrassGpu=on      2026-10-23; EXACT-match, ships OFF — placement in
//                            the vertex shader (see GPU PLACEMENT below)
//
// OFF-ROAD (2026-10-07, owner, Holtburg: "see the grass on the road. can we make
// it so its not on the road"). A retail road is 2 bits on the vertex word, not a
// terrain code — the road vertex keeps its Grassland/LushGrass code — so the
// corner-code dither planted blades straight across every cobbled lane. The
// oracle now reports `roadEdgeM` (signed metres to the edge of the road the
// ground shader paints, modelled on retail's own road-mask decomposition and
// calibrated against the masks in portal.dat), and the pool's `offRoad` gate
// rejects every blade on the road and thins them linearly over a 1.5 m verge.
// Same deterministic per-cell hash as the rest of placement, so park/teleport
// reproduce it exactly.
//
// GRASS LOD (2026-10-12, owner on the 1070: the player stood in dense grass
// while the hills they were looking at had none — "less dense grass around the
// player and reassign it to further ahead of them, maybe up to 5x further ...
// same budget on the grass"). The SAME blade count is now split over nested
// rings, each a scatter pool of its own: ring k reaches twice as far as ring
// k-1, the outermost reaches `terrainGrassReach` x the radius (ultra: 40 m ->
// 200 m), ring 0 keeps `nearShare` of the budget and the outer rings split the
// rest equally. Equal counts over 4x the area per ring is a 1/d^2 density fall-
// off — what keeps the blade count per screen pixel roughly constant on a slope
// facing the camera, which is exactly the hill case. Two rings meet in a
// CROSS-DISSOLVE band ([lodBlend x W, W] of the inner ring): the inner ring
// thins to nothing across it while the next one thins in, each blade against
// its own `aRank`, so density blends linearly and no ring edge is visible.
// Outer-ring blades are wider (and slightly taller) so a sparser ring still
// reads as grass instead of sub-pixel slivers — `uGrassLodScale`, live-tunable
// through `window.__terrainGrass.setLod()`. Every ring shares ONE program (one
// onBeforeCompile source, per-ring uniform bags).
//
// GPU PLACEMENT (2026-10-23, `?terrainGrassGpu=on`, ships OFF; contract
// `docs/2026-10-23-grass-gpu-placement.md`). Placing a blade on the CPU (oracle
// sample + dither + verge + interior test + six attribute writes + an upload)
// cost ~2.75 ms a frame while running, and is a pure function of (world cell,
// seeds, terrain). With the flag on, every ring is a plain `THREE.Mesh` over an
// `InstancedBufferGeometry` with NO per-instance buffers: the vertex shader
// recomputes the blade from `gl_InstanceID` (`grass_gpu_place.js
// hbGrassPlace`) against per-landblock terrain textures (`terrain_field_gpu.js`)
// and the interior-box textures (`grass_interior_mask.js`), so there is no
// per-frame placement, no edge-first drain and no "grass fills in late in front
// of a runner". The six instanced attributes of the CPU path become plain
// globals assigned at the top of main(); everything after that (wind, stomp,
// lean, fade, dissolve, tint) is the SAME snippet. Each ring's window is cut
// into 8 x 8 tiles and `onBeforeRender` draws only the tiles in the camera's
// frustum, inside the ring's disc and outside its dissolve hole, nearest first
// (`cullGrassTiles`) — the single InstancedMesh could never cull, and grass is
// vertex-bound. With the flag off the CPU path below is untouched.
//   Review fixes (2026-10-23): a blade the snippet would scale to zero by its
// distance blend or dissolve is never placed (the EARLY-OUT before
// `_grassGpuMainSnippet`) and a dead blade skips the look; the frustum margins
// follow the live look (`writeCullMargins`); the interior mask's GPU copy is
// centred on the player before each sync.

import { registerTerrainVfx, wireframeActive } from "./terrain_vfx.js";
import { TERRAIN_CLOUD_GLSL, terrainCloudReceiver } from "./terrain_shared_glsl.js";
import { SSAO_GRASS_MARKER } from "./ssao_marker.js";
// 2026-10-08 — no blades inside building interiors (owner: "grass poking
// through the building interior cells").
import { createInteriorMask, grassIndoorCullEnabled, INTERIOR_MASK_GLSL, nearestTownGround } from "./grass_interior_mask.js";
// 2026-10-23 — `?terrainGrassGpu`. grass_gpu_place.js imports THIS module back
// (GRASS_VARIANTS / GRASS_DEFAULTS), so its CONSTANT exports are read only
// inside functions here, never at module top level (ESM cycle, see its header).
import { createTerrainFieldGpu, TERRAIN_FIELD_GLSL } from "./terrain_field_gpu.js";
import {
  GRASS_GPU_HASH_GLSL,
  GRASS_GPU_CULL_XY_MARGIN_M,
  GRASS_GPU_CULL_ABOVE_M,
  buildGrassPlaceGlsl,
  grassGpuRingState,
  grassGpuSetWindow,
  createGrassGpuRingUniforms,
  cullGrassTiles,
  grassGpuBladeReach,
  hotGrassCullEnabled,
  createGrassZMemo,
} from "./grass_gpu_place.js";
import { FAM_GRASS, familyForCode } from "./terrain_families.js";
import { createScatterPool, SCATTER_FADE_GLSL, scatterHash01 } from "./terrain_scatter.js";
// ?rustTerrainFx (2026-10-26, default OFF): the CPU-path rings' re-scatter plan
// from Rust (scene3d/rust/terrain_fx.js); null when off = terrain_scatter.js's own scan.
import { rustScatterPlanner } from "./rust/terrain_fx.js";
import { ensureVfxHashVarying, VFX_HASH_ASSIGN_VERTEX } from "./vfx/per_instance.js";
import { TERRAIN_FX_LIGHT_GLSL, TERRAIN_FX_LIGHT_UNIFORMS } from "./vfx/fx_lights.js";
import { fxTier1UrlValue } from "./vfx/fx_tier1.js";
import { treeWindStrength, treeWindDir } from "./tree_wind.js";
import {
  terrainGrassEnabled,
  terrainGrassBladeCount,
  terrainGrassDensity,
  terrainGrassRadiusM,
  terrainGrassStompEnabled,
  grassOffRoadEnabled,
  terrainGrassReach,
  terrainGrassNearShare,
  terrainGrassGpuEnabled,
} from "./vfx_flags.js";

// ---------------------------------------------------------------------------
// Tuning constants + the sub-variant table.
// ---------------------------------------------------------------------------

export const GRASS_DEFAULTS = Object.freeze({
  bladeCount: 60025,      // 245² — the `high` tier; every count rounds up square
  radiusM: 48,
  sliceSize: 512,         // plan §3.1: a frame re-scatters at most this many
  // 2026-10-07: 0.2 -> 0.35 with the tighter (40 m at ultra) radius — on a
  // slope seen from above the field ended in a visible line (owner at Holtburg).
  fadeFraction: 0.35,     // blades fade to zero scale over the last 35% of R
  seed: 0x6c455f01,
  heightOffsetM: -0.02,   // bury the base 2 cm so no blade floats on a slope
  // Wind. freq/flutter/the 3.7x band are windSwayGpu's numbers VERBATIM so the
  // two effects gust together; only the amplitude differs (a blade bends far
  // more of its own height than a tree trunk shears).
  windAmp: 0.42,          // metres of tip travel per metre of blade, at peak
  windFreqHz: 0.15,
  windFlutter: 0.3,
  windWave: 0.06,         // radians of phase per metre downwind — rolling gusts
  bowAmount: 0.24,        // static forward bow, fraction of blade height
  lean: 0.35,             // how far a blade leans downhill with the ground normal
  aoBase: 0.42,           // root-of-blade earthy soil/humus AO (0.42x at vBladeT = 0)
  stompBend: 0.88,        // fraction of height removed at full stomp
  stompSplay: 0.55,       // lateral splay away from the stamp, x blade height
  stampRadiusM: 0.75,     // the player's footprint blob
  stampStrength: 1,
  // 2026-10-07 — off-road verge: blades thin from none at the painted road's
  // edge to full density 1.5 m out (covers the retail masks' soft fringe, see
  // terrain_oracle.js ROAD_PAINT).
  roadVergeM: 1.5,
  // 2026-10-12 — GRASS LOD (see the header). `reach` / `nearShare` are the
  // flag fallbacks; the rest is the look of the rings, live-tunable with
  // `window.__terrainGrass.setLod({...})`.
  reach: 5,
  nearShare: 0.34,
  lodBlend: 0.6,          // a ring cross-dissolves into the next over [0.6 W, W]
  lodSoft: 0.25,          // per-blade shrink width inside a dissolve (no pop)
  // Tuned live on the 1070 (ultra, Holtburg's SE hill): 0.75 / 0.15 left the
  // far slope a faint stipple; 1.0 / 0.6 read as tall grass at the crest.
  lodWidthExp: 1.0,       // ring width x (cell_k / cell_0) ^ this
  lodHeightGain: 0.35,    // ring height x (1 + this * k)
  farSliceSize: 256,      // re-scatter slice of every ring but the first
  // Round-robin scan per frame (unbaked retries / invalidations; the edge-first
  // drain is separate). Four pools at the pool default (2048) cost 0.46 ms a
  // frame standing on the 1070 vs 0.14 ms for the single field; these keep the
  // total near the old 2048 with laps no longer than its 58 frames.
  nearScanBudget: 1024,
  farScanBudget: 512,
});

/**
 * Per-code sub-variant table (plan §3.1). Keyed by TERRAIN CODE — never by name
 * and never by texture (plan §8 risk 12 / §2.7.2: retail SHARES one RenderSurface
 * across PatchyGrassland (9) and Moss (28), which are different sub-variants
 * here, and across codes in different families entirely).
 *
 *   h      blade height in metres (before jitter)
 *   w      blade width in metres
 *   tint   linear-ish RGB multiplier on the material's diffuse
 *   keep   probability a candidate blade survives (per-blade thinning)
 *   bare   fraction of ~8-cell clumps that are bare ground (patchiness)
 *   mat    0 = tall and springy, 1 = near-mat; drives wind stiffness in-shader
 */
export const GRASS_VARIANTS = Object.freeze({
  // 2026-10-07 look pass (1070, Holtburg noon): blades lit by the same sun as
  // the ground read as pale near-white hairs — the old tints (Grassland
  // 0.40/0.54/0.24) were ~2.5x brighter and far greyer than the displayed
  // ground (measured 0.15/0.18/0.01 linear through the Neutral curve). Tints
  // now sit on the ground's own hue, a touch greener, and every blade is ~1.6x
  // wider so a field reads as grass rather than scattered wires.
  // Grassland — the medium reference blade.
  1: Object.freeze({ h: 0.35, w: 0.052, tint: [0.13, 0.22, 0.032], keep: 0.90, bare: 0.0, mat: 0.30 }),
  // LushGrass — tall and saturated.
  3: Object.freeze({ h: 0.54, w: 0.055, tint: [0.095, 0.24, 0.028], keep: 1.0, bare: 0.0, mat: 0.0 }),
  // PatchyGrassland — sparse, with real bare gaps rather than uniform thinning.
  9: Object.freeze({ h: 0.27, w: 0.046, tint: [0.16, 0.20, 0.036], keep: 0.62, bare: 0.35, mat: 0.45 }),
  // forestfloor — supple woodland undergrowth with natural clearing tufts.
  21: Object.freeze({ h: 0.25, w: 0.056, tint: [0.10, 0.17, 0.038], keep: 0.90, bare: 0.18, mat: 0.30 }),
  // Moss — very short, near-mat, wide.
  28: Object.freeze({ h: 0.075, w: 0.060, tint: [0.08, 0.18, 0.042], keep: 1.0, bare: 0.0, mat: 1.0 }),
  // DarkMoss — the same mat, darker and cooler.
  29: Object.freeze({ h: 0.065, w: 0.060, tint: [0.055, 0.125, 0.042], keep: 1.0, bare: 0.0, mat: 1.0 }),
});

/** The codes this family plants on, ascending. Derived from the table. */
export const GRASS_CODES = Object.freeze(
  Object.keys(GRASS_VARIANTS).map((k) => k | 0).sort((a, b) => a - b),
);
const GRASS_CODE_MASK = GRASS_CODES.reduce((bits, code) => bits | (1 << code), 0);

// ---------------------------------------------------------------------------
// Blade geometry — authored ONCE, in UNIT space.
//
// A 5-vertex strip: two base corners, two mid corners, one tip. Height runs
// 0..1 along +Z (AC up: inside `worldRoot` the object frame IS AC space) and
// width -0.5..0.5 along X, so the per-instance `aScale = (heightM, widthM)`
// scales it directly. Three triangles (a strip of N vertices is N-2 triangles;
// the plan's "4 tris" over-counts, so this is strictly UNDER its vertex budget).
//
// Normals are (0, 0, 1) — UP, not the blade's facing direction. That is
// deliberate: it lights a blade like the ground it grows out of, so a field
// reads as one surface instead of a shimmering mess of half-black blades, and it
// means the yaw/wind/stomp transforms need no normal rotation at all (a real
// per-blade normal would cost a mat3 per vertex for a worse image).
// ---------------------------------------------------------------------------

const _GRASS_U_MARGIN = 1.5 / 64.0;

/** Unit blade positions, `x` = width, `y` = parabolic curvature arch, `z` = height. */
export const GRASS_BLADE_POSITIONS = Object.freeze([
  -0.5, 0.0, 0.0,
  0.5, 0.0, 0.0,
  -0.28, 0.08, 0.55,
  0.28, 0.08, 0.55,
  0.0, 0.22, 1.0,
]);
export const GRASS_BLADE_INDICES = Object.freeze([0, 1, 2, 2, 1, 3, 2, 3, 4]);
export const GRASS_BLADE_UVS = Object.freeze([
  _GRASS_U_MARGIN, _GRASS_U_MARGIN,
  1.0 - _GRASS_U_MARGIN, _GRASS_U_MARGIN,
  0.1, 0.55,
  0.9, 0.55,
  0.5, 1.0 - _GRASS_U_MARGIN
]);

/**
 * Build the shared blade geometry.
 * @param {object} THREE injected three namespace
 * @returns {object|null} BufferGeometry, or null without a usable THREE
 */
export function makeGrassBladeGeometry(THREE) {
  if (!THREE || typeof THREE.BufferGeometry !== "function") return null;
  const g = new THREE.BufferGeometry();
  const pos = new Float32Array(GRASS_BLADE_POSITIONS);
  const nrm = new Float32Array(GRASS_BLADE_POSITIONS.length);
  for (let i = 0; i < nrm.length; i += 3) nrm[i + 2] = 1;
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(GRASS_BLADE_UVS), 2));
  g.setIndex(Array.from(GRASS_BLADE_INDICES));
  g.name = "terrain-grass-blade";
  return g;
}

// ---------------------------------------------------------------------------
// GLSL. Built as string arrays so the node test can assert on them with no GL
// context and no three. NO BACKTICKS ANYWHERE (a backtick inside GLSL would
// close the JS template it was pasted into — a house rule paid for once already).
// ---------------------------------------------------------------------------

/** Idempotency marker; also makes a shader dump readable. */
export const GRASS_MARKER = "VFX_TERRAIN_GRASS_BEGIN";
export const GRASS_END = "VFX_TERRAIN_GRASS_END";

/** The seam this patch needs. Absent ⇒ the injection is a NO-OP (byte-identical). */
export const GRASS_VERTEX_SEAM = "#include <begin_vertex>";
export const GRASS_FRAGMENT_SEAM = "#include <color_fragment>";
// The double-sided normal flip lives in this chunk (`normal *= faceDirection`).
export const GRASS_NORMAL_SEAM = "#include <normal_fragment_begin>";
// The object-space normal is set here, before the default normal transform.
export const GRASS_OBJECT_NORMAL_SEAM = "#include <beginnormal_vertex>";

/** Per-instance attributes THIS module owns (the pool owns aScale/aNormal). */
export const GRASS_ATTRIBUTES = Object.freeze([
  { name: "aScale", itemSize: 2 },        // (heightM, widthM) — POOL-owned defaults
  { name: "aNormal", itemSize: 3 },       // ground normal      — POOL-written
  { name: "aRot", itemSize: 1 },          // yaw, radians
  { name: "aTint", itemSize: 3 },         // per-blade colour
  { name: "aFamilyParam", itemSize: 1 },  // 0 = tall/springy .. 1 = near-mat
  { name: "aRank", itemSize: 1 },         // 0..1 dissolve rank (GRASS LOD)
]);

const GRASS_VERTEX_DECLS = [
  "uniform float uTime;",
  "uniform float uGrassWindAmp;",
  "uniform float uGrassWindFreq;",
  "uniform float uGrassWindFlutter;",
  "uniform float uGrassWindWave;",
  "uniform vec2 uGrassWindDir;",
  "uniform float uGrassBow;",
  "uniform float uGrassLean;",
  "uniform float uGrassAoBase;",
  "uniform float uGrassStompBend;",
  "uniform float uGrassStompSplay;",
  "uniform sampler2D uTrailMap;",
  "uniform vec2 uTrailCenter;",
  "uniform float uTrailRadius;",
  "uniform float uTrailTexel;",
  "uniform float uTrailEnabled;",
  "uniform vec4 uGrassLodBand;",
  "uniform vec2 uGrassLodScale;",
  "uniform float uGrassLodSoft;",
  "uniform float uGrassEnvLive;",
  "uniform vec4 uGrassTown;",
  "uniform float uGrassWaterLevel;",
  "uniform float uGrassCamCull;",
  "uniform vec3 uGrassCamPos;",
  "uniform vec3 uGrassCamFwd;",
  "uniform float uGrassCamCosMin;",
  "attribute vec2 aScale;",
  "attribute vec3 aNormal;",
  "attribute float aRot;",
  "attribute vec3 aTint;",
  "attribute float aFamilyParam;",
  "attribute float aRank;",
  "varying vec3 vGrassTint;",
  "varying float vGrassBladeT;",
  "varying float vGrassX;",
  "varying vec3 vGrassWorldPos;",
  "varying float vGrassViewDepth;",
  "varying vec3 vGrassAcNrm;",
];

const GRASS_FRAGMENT_DECLS = [
  "varying vec3 vGrassTint;",
  "varying float vGrassBladeT;",
  "varying float vGrassX;",
  "varying vec3 vGrassWorldPos;",
  "varying float vGrassViewDepth;",
  "varying vec3 vGrassAcNrm;",
  "uniform float uSsaoGrassMarker;",
  "uniform float uGrassSkySync;",
  "uniform vec3 uGrassSunVec;",
  "uniform vec3 uGrassSunColor;",
  "uniform vec3 uGrassAmbColor;",
  "uniform float uGrassAmbLevel;",
  "uniform vec3 uGrassSunDirWorld;",
  "uniform float uGrassCloudOn;",
  "uniform mat4 uGrassCloudMat0;",
  "uniform float uGrassCloudStrength;",
  "uniform float uGrassCsmOn;",
  "uniform mat4 uGrassCsmMat0;",
  "uniform mat4 uGrassCsmMat1;",
  "uniform mat4 uGrassCsmMat2;",
  "uniform vec2 uGrassCsmSplits;",
  "uniform float uGrassCsmFar;",
  "uniform float uGrassCsmBlend;",
  "uniform float uGrassCsmSelDist;",
  "uniform float uGrassCsmStrength;",
  "uniform float uGrassCsmShade;",
];
// The AO composite's grass marker (ssao_marker.js) is written at the very end.
export const GRASS_OUTPUT_SEAM = "#include <dithering_fragment>";
const GRASS_LIGHT_SYNC_SEAM = "#include <opaque_fragment>";

const GRASS_CLUMP_GLSL = [
  "float hbGrassHash21(vec2 p) {",
  "  vec3 p3 = fract(vec3(p.xyx) * 0.1031);",
  "  p3 += dot(p3, p3.yzx + 33.33);",
  "  return fract((p3.x + p3.y) * p3.z);",
  "}",
  "float hbGrassNoise2(vec2 p) {",
  "  vec2 i = floor(p);",
  "  vec2 f = fract(p);",
  "  vec2 u = f * f * (3.0 - 2.0 * f);",
  "  float a = hbGrassHash21(i);",
  "  float b = hbGrassHash21(i + vec2(1.0, 0.0));",
  "  float c = hbGrassHash21(i + vec2(0.0, 1.0));",
  "  float d = hbGrassHash21(i + vec2(1.0, 1.0));",
  "  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);",
  "}",
  "// Domain-rotated ~96 m and ~36 m macro meadow waves break 11.4 m blotch repetition across plains.",
  "float hbGrassMacroLush(vec2 w) {",
  "  vec2 w96 = vec2(w.x * 0.80 - w.y * 0.60, w.x * 0.60 + w.y * 0.80) * 0.0104167 + vec2(31.7, 11.9);",
  "  vec2 w36 = vec2(w.x * 0.5547 + w.y * 0.8321, -w.x * 0.8321 + w.y * 0.5547) * 0.0277778 + vec2(7.3, 43.1);",
  "  return clamp(hbGrassNoise2(w96) * 0.58 + hbGrassNoise2(w36) * 0.42, 0.0, 1.0);",
  "}",
  "float hbGrassMacroHeight(float lush) {",
  "  return mix(0.84, 1.24, lush);",
  "}",
  "float hbGrassSeedDrift(vec2 w) {",
  "  vec2 wr = vec2(w.x * 0.8944 - w.y * 0.4472, w.x * 0.4472 + w.y * 0.8944) * 0.045 + vec2(53.1, 19.7);",
  "  return smoothstep(0.26, 0.74, hbGrassNoise2(wr));",
  "}",
  "float hbGrassClump(vec2 w) {",
  "  float macro = hbGrassNoise2(w * 0.088);",
  "  float tuft = hbGrassNoise2(w * 0.32 + vec2(17.3, 9.1));",
  "  return clamp(macro * 0.62 + tuft * 0.38, 0.0, 1.0);",
  "}",
  "vec2 hbGrassTuftDir(vec2 w) {",
  "  float ang = hbGrassNoise2(w * 0.14 + vec2(4.7, 13.2)) * 6.2831853;",
  "  return vec2(cos(ang), sin(ang));",
  "}",
  "// Botanical sub-species & slope/sun-aspect meadow colouration (0 textures, pure ALU).",
  "vec3 hbGrassVarietyTint(vec2 w, float h, vec3 baseTint, vec3 nrm, float famParam, float vHash, float rotRad) {",
  "  float clump = hbGrassClump(w);",
  "  float lush = hbGrassMacroLush(w);",
  "  float drift = hbGrassSeedDrift(w);",
  "  float specH = fract(vHash * 19.173 + rotRad * 2.269549);",
  "  float subVar = fract(vHash * 43.913 + rotRad * 0.841471);",
  "  // 1. Macro meadow moisture/lushness tint: damp emerald/sage swales vs sun-cured olive/straw rises.",
  "  vec3 swaleMul = vec3(0.86, 1.09, 1.12);",
  "  vec3 riseMul = vec3(1.18, 0.99, 0.74);",
  "  vec3 envTint = baseTint * mix(riseMul, swaleMul, smoothstep(0.20, 0.82, lush));",
  "  // 2. Topographic slope & sun-aspect micro-climate (aNormal.z < 0.92 south/west vs > 0.98 north hollow).",
  "  vec3 unitN = dot(nrm, nrm) > 1e-6 ? normalize(nrm) : vec3(0.0, 0.0, 1.0);",
  "  float sunAspect = clamp((-unitN.y * 0.78 - unitN.x * 0.62) * 1.65, -1.0, 1.0);",
  "  float drySlope = (1.0 - smoothstep(0.84, 0.93, unitN.z)) * (0.52 + 0.48 * max(0.0, sunAspect));",
  "  float coolHollow = smoothstep(0.96, 0.996, unitN.z) * (0.52 + 0.48 * max(0.0, -sunAspect));",
  "  envTint *= mix(vec3(1.0), vec3(1.26, 1.01, 0.66), clamp(drySlope, 0.0, 1.0));",
  "  envTint *= mix(vec3(1.0), vec3(0.84, 1.10, 1.08), clamp(coolHollow * lush, 0.0, 1.0));",
  "  vec3 rootCol = envTint * vec3(0.46, 0.40, 0.34);",
  "  vec3 tipCol = envTint * vec3(1.18, 1.10, 0.86);",
  "  vec3 rich = mix(rootCol, mix(envTint, tipCol, h * h), smoothstep(0.0, 0.85, h)) * mix(0.90, 1.08, clump);",
  "  // 3a. Tall golden seed culms / rye stalks (~8% in meadow zones): warm wheat/straw upper stalk.",
  "  float ryeGate = step(famParam, 0.55);",
  "  float ryeProb = (0.03 + 0.10 * drift) * ryeGate;",
  "  if (specH < ryeProb) {",
  "    vec3 wheatCol = mix(envTint * vec3(1.52, 1.22, 0.72), vec3(0.28, 0.23, 0.085), 0.48);",
  "    rich = mix(rich, wheatCol, smoothstep(0.32, 0.92, h));",
  "  } else {",
  "    // 3b. Clover / wildflower-tipped accent tufts (~4% in lush LushGrass / Flora pockets).",
  "    float cloverGate = step(famParam, 0.35) * smoothstep(0.38, 0.78, lush);",
  "    float cloverProb = 0.085 * cloverGate;",
  "    if (specH > 1.0 - cloverProb) {",
  "      vec3 petal = subVar < 0.42",
  "        ? vec3(0.34, 0.27, 0.065)",
  "        : (subVar < 0.76 ? vec3(0.28, 0.29, 0.23) : vec3(0.21, 0.16, 0.27));",
  "      rich = mix(rich, petal, smoothstep(0.60, 0.95, h) * 0.78);",
  "    }",
  "  }",
  "  return rich;",
  "}",
].join("\n");

const GRASS_GPU_LIVE_KEEP_GLSL = [
  "bool hbGrassIsWaterCode(int c) {",
  "  return (c >= 16 && c <= 20) || c == 22;",
  "}",
  "bool hbGrassIsBarrenNorth(int c) {",
  "  return c == 0 || c == 2 || c == 6 || c == 15 || c == 25 || c == 26 || c == 27 || c == 30 || c == 31;",
  "}",
  "float hbGrassGpuLiveKeep(vec2 w, float gz, float matParam) {",
  "  float fh;",
  "  vec3 fn;",
  "  ivec4 fcc;",
  "  float froad;",
  "  if (!hbFieldSample(w, fh, fn, fcc, froad)) return 1.0;",
  "  vec2 cf = fract(w / 24.0);",
  "  float wSW = (1.0 - cf.x) * (1.0 - cf.y);",
  "  float wSE = cf.x * (1.0 - cf.y);",
  "  float wNW = (1.0 - cf.x) * cf.y;",
  "  float wNE = cf.x * cf.y;",
  "  float waterW = (hbGrassIsWaterCode(fcc.x) ? wSW : 0.0)",
  "               + (hbGrassIsWaterCode(fcc.y) ? wSE : 0.0)",
  "               + (hbGrassIsWaterCode(fcc.z) ? wNW : 0.0)",
  "               + (hbGrassIsWaterCode(fcc.w) ? wNE : 0.0);",
  "  float keep = 1.0 - smoothstep(0.04, 0.085, waterW);",
  "  if (waterW > 0.001 || gz <= uGrassWaterLevel + 0.25) {",
  "    if (waterW > 0.001) {",
  "      keep *= smoothstep(uGrassWaterLevel + 0.12, uGrassWaterLevel + 0.30, gz);",
  "    } else if (uGrassWaterLevel > -1e6 && (w.x < 1600.0 || w.y < 1600.0 || w.x > 47552.0 || (w.y > 47552.0 && w.y < 68928.0))) {",
  "      keep *= smoothstep(uGrassWaterLevel + 0.12, uGrassWaterLevel + 0.30, gz);",
  "    }",
  "  }",
  "  if (uGpOffRoad > 0.5 && froad < 2.0) {",
  "    keep *= smoothstep(0.15, 2.0, froad);",
  "  }",
  "  if (w.y >= 68928.0 && matParam < 0.85) {",
  "    bool marshAdj = (fcc.x == 4 || fcc.y == 4 || fcc.z == 4 || fcc.w == 4 || fcc.x == 23 || fcc.y == 23 || fcc.z == 23 || fcc.w == 23);",
  "    if (!marshAdj) {",
  "      float barrenW = (hbGrassIsBarrenNorth(fcc.x) ? wSW : 0.0)",
  "                    + (hbGrassIsBarrenNorth(fcc.y) ? wSE : 0.0)",
  "                    + (hbGrassIsBarrenNorth(fcc.z) ? wNW : 0.0)",
  "                    + (hbGrassIsBarrenNorth(fcc.w) ? wNE : 0.0);",
  "      keep *= 1.0 - smoothstep(0.08, 0.35, barrenW);",
  "    }",
  "  }",
  "  return keep;",
  "}",
].join("\n");

const GRASS_FRAGMENT_HELPERS_GLSL = [
  "#ifdef HB_GRASS_CLOUD",
  "uniform highp sampler2DArray uGrassCloudMap;",
  TERRAIN_CLOUD_GLSL,
  "#endif",
  "#ifdef HB_GRASS_CSM",
  "uniform highp sampler2DShadow uGrassCsmMap0;",
  "uniform highp sampler2DShadow uGrassCsmMap1;",
  "uniform highp sampler2DShadow uGrassCsmMap2;",
  "float hbGrassCsmTap(highp sampler2DShadow sm, mat4 m, vec3 worldPos) {",
  "  vec4 sc = m * vec4(worldPos, 1.0);",
  "  sc.xyz /= max(sc.w, 1e-6);",
  "  #ifdef USE_REVERSED_DEPTH_BUFFER",
  "    if (sc.x < 0.0 || sc.x > 1.0 || sc.y < 0.0 || sc.y > 1.0 || sc.z < 0.0) return 1.0;",
  "    float refZ = sc.z + 0.0007;",
  "  #else",
  "    if (sc.x < 0.0 || sc.x > 1.0 || sc.y < 0.0 || sc.y > 1.0 || sc.z > 1.0) return 1.0;",
  "    float refZ = sc.z - 0.0007;",
  "  #endif",
  "  return textureLod(sm, vec3(sc.xy, refZ), 0.0);",
  "}",
  "float hbGrassCsmFactor(vec3 worldPos, float viewDepth) {",
  "  if (uGrassCsmSelDist > 0.5) viewDepth = length(worldPos - cameraPosition);",
  "  if (viewDepth > uGrassCsmFar) return 1.0;",
  "  if (viewDepth < uGrassCsmSplits.x) return hbGrassCsmTap(uGrassCsmMap0, uGrassCsmMat0, worldPos);",
  "  if (viewDepth < uGrassCsmSplits.y) return hbGrassCsmTap(uGrassCsmMap1, uGrassCsmMat1, worldPos);",
  "  return hbGrassCsmTap(uGrassCsmMap2, uGrassCsmMat2, worldPos);",
  "}",
  "#endif",
].join("\n");

// 2026-10-23 — the distance blend and the GRASS LOD dissolve as GLSL text,
// written ONCE: the vertex snippet below and the GPU early-out
// (`_grassGpuMainSnippet`) build their lines from these, so the two cannot
// disagree on which blades end at zero size. Arguments are GLSL names.
function _grassFadeFactor(xy) {
  return "hbScatterFade(" + xy + ")";
}
function _grassDissolveGlsl(ind, xy, d, keep, soft) {
  return [
    ind + "float " + d + " = length(" + xy + " - uScatterCenter.xy);",
    ind + "float " + keep + " = min(",
    ind + "  clamp((" + d + " - uGrassLodBand.x) / max(uGrassLodBand.y - uGrassLodBand.x, 1e-4), 0.0, 1.0),",
    ind + "  clamp((uGrassLodBand.w - " + d + ") / max(uGrassLodBand.w - uGrassLodBand.z, 1e-4), 0.0, 1.0));",
    ind + "float " + soft + " = max(uGrassLodSoft, 1e-4);",
  ];
}
function _grassDissolveFactor(keep, soft, rank) {
  return "clamp((" + keep + " * (1.0 + " + soft + ") - " + rank + ") / " + soft + ", 0.0, 1.0)";
}

// `gpu` (2026-10-23, `?terrainGrassGpu`) swaps exactly two things: where the
// blade's world position comes from (hbGrassPlace's origin, written at the top
// of main, instead of the instance matrix) and the final write (origin + the
// blade, or every vertex on the origin for a dead blade, which skips the look
// in between). The CPU text is the default and is unchanged.
function _grassVertexSnippet(gpu = false) {
  // The look: blade scale, bow, yaw, wind, lean, stomp, fade, dissolve. Every
  // offset is added BEFORE the two scales at its end, so a zero scale puts all
  // five vertices on the origin.
  const look = [
    "    // aScale = (heightM, widthM), times the ring's (height, width) gain",
    "    // (GRASS LOD: an outer ring's blades are wider). Width also scales the",
    "    // (zero) y so a future ribbon blade needs no snippet change.",
    "    float hbClump = hbGrassClump(hbWorld);",
    "    vec2 hbS = aScale * uGrassLodScale;",
    "    float hbPostureH = fract(vVfxHash * 11.317 + aRot * 1.414213);",
    "    float hbSpeciesSway = 1.0;",
    "    if (uGrassEnvLive > 0.5) {",
    "      float hbMacroLush = hbGrassMacroLush(hbWorld);",
    "      float hbMacroH = hbGrassMacroHeight(hbMacroLush);",
    "      float hbDrift = hbGrassSeedDrift(hbWorld);",
    "      float hbSpecH = fract(vVfxHash * 19.173 + aRot * 2.269549);",
    "      float hbSubVar = fract(vVfxHash * 43.913 + aRot * 0.841471);",
    "      float hbSlopeDry = (1.0 - smoothstep(0.84, 0.93, aNormal.z));",
    "      hbS.x *= mix(0.68, 1.32, hbClump) * hbMacroH * mix(1.0, 0.90, hbSlopeDry);",
    "      hbS.y *= mix(0.88, 1.16, hbClump);",
    "      float hbRyeProb = (0.03 + 0.10 * hbDrift) * step(aFamilyParam, 0.55);",
    "      float hbCloverProb = 0.085 * step(aFamilyParam, 0.35) * smoothstep(0.38, 0.78, hbMacroLush);",
    "      if (hbSpecH < hbRyeProb) {",
    "        hbS.x *= mix(1.45, 1.68, hbSubVar);",
    "        hbS.y *= 0.62;",
    "        hbSpeciesSway = 1.30;",
    "      } else if (hbSpecH > 1.0 - hbCloverProb) {",
    "        hbS.x *= 0.75;",
    "        hbS.y *= 1.28;",
    "      }",
    "      hbS.x = min(hbS.x, aScale.x * uGrassLodScale.x * 2.25);",
    "    }",
    "    // A worn turf around the public square. Use the rooted position",
    "    // and the same clump field across all rings. Moss stays a mat.",
    "    if (uGrassTown.w > 0.0) {",
    "      float dTown = length(vec3(hbWorld, hbGroundZ) - uGrassTown.xyz);",
    "      hbTown = (1.0 - smoothstep(9.0, 47.0, dTown + 6.0 * (0.5 - hbClump)))",
    "             * (1.0 - smoothstep(0.65, 0.99, aFamilyParam));",
    "      hbS *= mix(vec2(1.0), vec2(0.43, 0.80), hbTown);",
    "    }",
    "    // A distant ring widens blades so they still cover a pixel. Limit",
    "    // that gain near a detached camera, leaving its placement unchanged.",
    "    if (uGrassCamCull > 0.5 && uGrassLodScale.y > 3.0) {",
    "      vec3 toBlade = vec3(hbWorld, hbGroundZ) - uGrassCamPos;",
    "      float nearView = 1.0 - smoothstep(36.0, 576.0, dot(toBlade, toBlade));",
    "      hbS *= mix(vec2(1.0), min(vec2(1.0), vec2(1.35, 3.0) / uGrassLodScale), nearView);",
    "    }",
    "    vec3 hbP = vec3(transformed.x * hbS.y, transformed.y * hbS.y, transformed.z * hbS.x);",
    "    // Static forward bow & per-blade posture/arch curve (stiff shoots + graceful arches).",
    "    float hbArch = mix(hbH * hbH, hbH * (mix(0.22, 0.54, hbPostureH) + mix(0.78, 0.46, hbPostureH) * hbH) * mix(0.82, 1.24, hbPostureH), uGrassEnvLive);",
    "    hbP.y += uGrassBow * hbS.x * hbArch * (0.5 + vVfxHash);",
    "    // Yaw. Per-blade, from our own attribute — this is what makes an",
    "    // object-space wind direction a WORLD-space one for grass.",
    "    float hbCos = cos(aRot);",
    "    float hbSin = sin(aRot);",
    "    hbP.xy = vec2(hbP.x * hbCos - hbP.y * hbSin, hbP.x * hbSin + hbP.y * hbCos);",
    "    if (uGrassEnvLive > 0.5) {",
    "      vec2 hbTuft = hbGrassTuftDir(hbWorld);",
    "      hbP.xy += hbTuft * (uGrassBow * 1.65 * hbS.x * hbArch * (0.35 + 0.65 * hbClump));",
    "    }",
    "    // WIND — windSwayGpu's gust function verbatim (primary sine + a 3.7x",
    "    // flutter band at a decorrelated phase), off the same shared clock, so",
    "    // trees and grass gust together. The extra term is a spatial phase",
    "    // ramp along the wind direction: gusts ROLL across the field instead of",
    "    // pulsing in place. Amplitude is CUBIC in height so the base stays",
    "    // planted; uFamilyParam stiffens moss almost solid.",
    "    float hbPhase = vVfxHash * 6.2831853 + dot(hbWorld, uGrassWindDir) * uGrassWindWave;",
    "    float hbT = uTime * 6.2831853 * uGrassWindFreq;",
    "    float hbGustFront = dot(hbWorld, uGrassWindDir) * 0.045 - uTime * 1.15;",
    "    float hbGustEnv = mix(1.0, 0.68 + 0.52 * (0.5 + 0.5 * sin(hbGustFront + 0.6 * sin(hbGustFront * 0.43 + hbWorld.x * 0.017))), uGrassEnvLive);",
    "    float hbOsc = (sin(hbT + hbPhase)",
    "                + uGrassWindFlutter * sin(hbT * 3.7 + hbPhase * 1.7 + 1.3)) * hbGustEnv;",
    "    float hbStiff = mix(1.0, 0.25, aFamilyParam) * hbSpeciesSway;",
    "    hbP.xy += uGrassWindDir * (uGrassWindAmp * hbS.x * hbStiff * hbH * hbH * hbH * hbOsc);",
    "    // Lean downhill with the ground normal (its xy points downslope).",
    "    hbP.xy += aNormal.xy * (hbP.z * uGrassLean);",
    "    // STOMP — read the shared trail map at this blade's own world position.",
    "    // Two extra taps give the gradient; the blade splays along its NEGATIVE",
    "    // (downhill in trail value = away from whatever stamped it), which is",
    "    // correct for creature stamps as well as the player.",
    "    if (uTrailEnabled > 0.5) {",
    "      vec2 hbUv = (hbWorld - uTrailCenter) / (2.0 * uTrailRadius) + 0.5;",
    "      if (hbUv.x >= 0.0 && hbUv.x <= 1.0 && hbUv.y >= 0.0 && hbUv.y <= 1.0) {",
    "        float hbStomp = texture2D(uTrailMap, hbUv).r;",
    "        if (hbStomp > 0.0) {",
    "          float hbStep = uTrailTexel / max(2.0 * uTrailRadius, 1e-4);",
    "          vec2 hbGrad = vec2(",
    "            texture2D(uTrailMap, hbUv + vec2(hbStep, 0.0)).r - hbStomp,",
    "            texture2D(uTrailMap, hbUv + vec2(0.0, hbStep)).r - hbStomp);",
    "          hbP.z *= (1.0 - uGrassStompBend * hbStomp);",
    "          vec2 hbAway = hbGrad * -1.0;",
    "          float hbLen = length(hbAway);",
    "          if (hbLen > 1e-5) {",
    "            hbP.xy += (hbAway / hbLen) * (uGrassStompSplay * hbS.x * hbH * hbStomp);",
    "          }",
    "        }",
    "      }",
    "    }",
    "    float hbEnvKeep = 1.0;",
    "    if (uGrassEnvLive > 0.5) {",
    "      float hbSlopeKeep = smoothstep(0.68, 0.80, aNormal.z);",
    "      float hbHollowCut = 0.22 * (1.0 - hbClump) * (1.0 - aFamilyParam);",
    "      float hbTuftKeep = smoothstep(hbHollowCut, hbHollowCut + 0.14, aRank + 0.08);",
    "      hbEnvKeep *= hbSlopeKeep * hbTuftKeep;",
    ...(gpu ? [
      "      hbEnvKeep *= hbGrassGpuLiveKeep(hbWorld, hbGpOrigin.z, aFamilyParam);",
    ] : []),
    "    }",
    "    if (uGrassCamCull > 0.5) {",
    "      vec3 hbToB = vec3(hbWorld, hbGroundZ) - uGrassCamPos;",
    "      float hbDist2 = dot(hbToB, hbToB);",
    "      if (hbDist2 > 3.2) {",
    "        float hbFwdP = dot(hbToB, uGrassCamFwd);",
    "        if (hbFwdP < -1.5 || hbFwdP < uGrassCamCosMin * sqrt(hbDist2)) {",
    "          hbEnvKeep = 0.0;",
    "        }",
    "      }",
    "    }",
    "    hbP *= hbEnvKeep;",
    "    // DISTANCE BLEND — shrink to nothing over the last fadeFraction of R,",
    "    // matching terrain_scatter.js::fadeFor exactly (LINEAR, same uniforms).",
    "    hbP *= " + _grassFadeFactor("hbWorld") + ";",
    "    // GRASS LOD cross-dissolve: the ring's density ramps in over its inner",
    "    // band (x..y) and out over its outer band (z..w); a blade survives while",
    "    // its rank is under that density and shrinks over the last uGrassLodSoft",
    "    // of it, so blades thin out one by one instead of popping. A ring with",
    "    // no bands (the single-field layout) keeps every blade at full size.",
    ..._grassDissolveGlsl("    ", "hbWorld", "hbD", "hbKeep", "hbSoft"),
    "    hbP *= " + _grassDissolveFactor("hbKeep", "hbSoft", "aRank") + ";",
  ];
  return [
    "  // ---- " + GRASS_MARKER + " (terrain_grass.js, vertex) ----",
    "  {",
    ...(gpu ? [
      "    // GPU placement: no instance matrix (a plain Mesh draws the ring), so",
      "    // the blade origin hbGrassPlace returned at the top of main IS this",
      "    // blade AC world position, and the object frame is the world frame.",
      "    vec2 hbWorld = hbGpOrigin.xy;",
      "    float hbGroundZ = hbGpOrigin.z;",
    ] : [
      "    // The instance matrix carries ONLY a translation (+ a 0/1 scale for",
      "    // degenerate instances), written by terrain_scatter.js — so its",
      "    // translation column is this blade's AC world position, and the object",
      "    // frame is the world frame (see the wind DIVERGENCE note in the header).",
      "    #ifdef USE_INSTANCING",
      "      vec2 hbWorld = instanceMatrix[3].xy;",
      "      float hbGroundZ = instanceMatrix[3].z;",
      "    #else",
      "      vec2 hbWorld = modelMatrix[3].xy;",
      "      float hbGroundZ = modelMatrix[3].z;",
      "    #endif",
    ]),
    "    // Authored blade height runs 0..1, so position.z IS the normalised",
    "    // height along the blade — no uniform, no per-model constant.",
    "    float hbH = clamp(position.z, 0.0, 1.0);",
    "    float hbTown = 0.0;",
    ...(gpu ? [
      "    // 2026-10-23: a dead blade (not placed, or zero size: see the gpu",
      "    // placement block) skips the look. Every vertex goes onto its origin,",
      "    // one point, exactly where the look would have collapsed it.",
      "    if (hbGpLive > 0.5) {",
      ...look.map((line) => "  " + line),
      "      transformed = hbGpOrigin + hbP;",
      "    } else {",
      "      transformed = hbGpOrigin;",
      "    }",
    ] : [
      ...look,
      "    transformed = hbP;",
    ]),
    "    // Per-blade colour: macro meadow waves, slope/sun-aspect micro-climate, and rye/clover botanical accents.",
    "    vec3 hbBaseTint = aTint * mix(uGrassAoBase, 1.0, hbH);",
    ...(gpu ? [
      "    if (uGrassEnvLive > 0.5 && hbGpLive > 0.5) {",
      "      hbBaseTint = hbGrassVarietyTint(hbWorld, hbH, aTint, aNormal, aFamilyParam, vVfxHash, aRot);",
      "    }",
    ] : [
      "    if (uGrassEnvLive > 0.5) {",
      "      hbBaseTint = hbGrassVarietyTint(hbWorld, hbH, aTint, aNormal, aFamilyParam, vVfxHash, aRot);",
      "    }",
    ]),
    "    vGrassTint = hbBaseTint * mix(1.0, 0.88, hbTown);",
    "    vGrassBladeT = hbH;",
    "    vGrassX = position.x;",
    "    vGrassAcNrm = dot(aNormal, aNormal) > 1e-6 ? normalize(aNormal) : vec3(0.0, 0.0, 1.0);",
    ...(gpu ? [
      "    vec4 hbWPos4 = modelMatrix * vec4(transformed, 1.0);",
    ] : [
      "    #ifdef USE_INSTANCING",
      "      vec4 hbWPos4 = modelMatrix * instanceMatrix * vec4(transformed, 1.0);",
      "    #else",
      "      vec4 hbWPos4 = modelMatrix * vec4(transformed, 1.0);",
      "    #endif",
    ]),
    "    vGrassWorldPos = hbWPos4.xyz;",
    "    vGrassViewDepth = -(viewMatrix * hbWPos4).z;",
    "  }",
    "  // ---- " + GRASS_END + " ----",
  ].join("\n");
}

// NO BACK-FACE FLIP (2026-10-07, 1070 look pass). The blade normal is the
// ground's UP on purpose (see the geometry header), but the material is
// DoubleSide and three's normal_fragment_begin multiplies the normal by
// faceDirection — so every blade seen from behind got a DOWN normal, no sun and
// no sky light, and rendered as a black spike: half of every field read as
// black thorns at Holtburg. Re-take the interpolated normal unflipped, so both
// faces light exactly like the ground they grow from.
// GROUND NORMAL (2026-10-07, Holtburg at night). The authored blade normal is
// a constant UP, but the terrain it grows from is lit with its own slope: under
// retail's night "sun" (0.9 deg above the horizon) a west-facing hill was
// bright while every blade on it, facing straight up, got almost nothing — dark
// strokes on a pale slope. Each instance already carries the ground normal it
// was planted on (aNormal, POOL-written), so light the blade with that: the
// field matches the ground under it at every sun angle. Degenerate (unwritten)
// instances keep UP.
function _grassGroundNormalSnippet() {
  return [
    "  // ---- " + GRASS_MARKER + " (terrain_grass.js, ground normal) ----",
    "  if (dot(aNormal, aNormal) > 1e-6) objectNormal = normalize(aNormal);",
    "  // ---- " + GRASS_END + " ----",
  ].join("\n");
}

function _grassMarkerSnippet() {
  return [
    "  // ---- " + GRASS_MARKER + " (terrain_grass.js, ssao marker) ----",
    "  #ifdef ALPHA_TO_COVERAGE",
    "  // The sample mask consumes this alpha. Blending writes the zero AO marker.",
    "  gl_FragColor.a = hbGrassCoverage;",
    "  #else",
    "  gl_FragColor.a = mix(gl_FragColor.a, 0.0, uSsaoGrassMarker);",
    "  #endif",
    "  // ---- " + GRASS_END + " ----",
  ].join("\n");
}

function _grassNormalSnippet() {
  return [
    "  // ---- " + GRASS_MARKER + " (terrain_grass.js, normal) ----",
    "  #ifndef FLAT_SHADED",
    "    normal = normalize( vNormal );",
    "  #endif",
    "  // ---- " + GRASS_END + " ----",
  ].join("\n");
}

function _grassFragmentSnippet() {
  return [
    "  // ---- " + GRASS_MARKER + " (terrain_grass.js, fragment) ----",
    "  // Signed distance to a centre leaf and two shorter leaves on either",
    "  // side. Widen the leaves until they meet as the card recedes.",
    "  float hbLeafLight = 1.0;",
    "  float hbSpan = fwidth(vGrassX);",
    "  float hbDetail = 1.0 - smoothstep(0.04, 0.192, hbSpan);",
    "  float hbGrassCoverage = 1.0;",
    "  if (hbDetail > 0.001) {",
    "    float t = vGrassBladeT;",
    "    float arch = t * (1.0 - t);",
    "    float x = vGrassX - arch * (vVfxHash - 0.5) * 0.92;",
    "    float u = abs(x);",
    "    float seed = fract(vVfxHash * 11.41 + sign(x) * 0.321);",
    "    float low = fract(vVfxHash * 5.21 - sign(x) * 0.11);",
    "    float h1 = 0.42 + seed * 0.35;",
    "    float h2 = 0.23 + low * 0.20;",
    "    float s1 = 0.115 + arch * (0.77 - 0.74 * seed);",
    "    float s2 = 0.238 + arch * (0.53 + 0.35 * low);",
    "    float centre = u - 0.099 * (1.0 - t * t);",
    "    float side = abs(u - s1) - 0.095 * (1.0 - t / h1);",
    "    float outer = abs(u - s2) - 0.084 * (1.0 - t / h2);",
    "    float gap = min(centre, min(side, outer));",
    "    float edge = 0.23 * (1.0 - hbDetail) - gap;",
    "    #ifdef ALPHA_TO_COVERAGE",
    "    hbGrassCoverage = clamp(0.5 + edge / max(0.001, hbSpan), 0.0, 1.0);",
    "    if (hbGrassCoverage <= 0.0) discard;",
    "    #else",
    "    if (edge < 0.0) discard;",
    "    #endif",
    "    float ridge = 1.0 - smoothstep(0.0, 0.055, abs(x + 0.02));",
    "    float tone = centre < min(side, outer) ? 0.90 + 0.29 * ridge : mix(0.71, 1.16, seed);",
    "    hbLeafLight = mix(1.0, tone, hbDetail);",
    "  }",
    "  diffuseColor.rgb *= vGrassTint;",
    "  // ---- " + GRASS_END + " ----",
  ].join("\n");
}

const grassFxLights = fxTier1UrlValue("terrainLights") !== false;

function _grassLightSyncSnippet() {
  return [
    "  if (uGrassSkySync > 0.5) {",
    "    float hbCloudSh = 1.0;",
    "    #ifdef HB_GRASS_CLOUD",
    "      if (uGrassCloudOn > 0.5) {",
    "        hbCloudSh = terrainCloudShadow(uGrassCloudMap, uGrassCloudMat0, vGrassWorldPos, uGrassCloudStrength);",
    "      }",
    "    #endif",
    "    float hbCsmRaw = 1.0;",
    "    #ifdef HB_GRASS_CSM",
    "      if (uGrassCsmOn > 0.5 && uGrassCsmStrength > 0.0) {",
    "        hbCsmRaw = hbGrassCsmFactor(vGrassWorldPos, vGrassViewDepth);",
    "      }",
    "    #endif",
    "    // A full-strength cascade removes the direct sun only. Multiplying",
    "    // the final colour again also removed the ambient in shaded tufts.",
    "    float hbCsmDir = mix(1.0 - uGrassCsmShade * uGrassCsmStrength, 1.0, hbCsmRaw);",
    "    // vNormal is view-space. Mixing it with AC terrain normals made",
    "    // whole fields change brightness as the camera turned.",
    "    vec3 hbNrmAc = normalize(vGrassAcNrm);",
    "    diffuseColor.rgb = mix(vGrassTint * 0.70 + diffuseColor.rgb * 0.30, diffuseColor.rgb, smoothstep(0.0, 0.70, vGrassBladeT));",
    "    // vGrassTint already includes root shading. Apply the same single",
    "    // cosine as terrainAcGouraud and let night colour come from ambient.",
    "    float hbSunMag = length(uGrassSunVec);",
    "    vec3 hbSunDirAc = hbSunMag > 1e-4 ? (uGrassSunVec / hbSunMag) : vec3(0.0, 0.0, 1.0);",
    "    float hbAcL = max(0.0, dot(hbNrmAc, uGrassSunVec));",
    "    vec3 hbAcC = min(vec3(1.0), uGrassSunColor * (hbAcL * hbCsmDir) + uGrassAmbColor * uGrassAmbLevel);",
    "    float hbGrassGain = mix(0.36, 0.68, smoothstep(0.0, 0.35, hbSunMag));",
    "    vec3 hbBaseLit = diffuseColor.rgb * hbGrassGain * hbAcC * hbCloudSh;",
    ...(grassFxLights ? [
      "    vec3 hbGrassNWorld = vec3(hbNrmAc.x, hbNrmAc.z, -hbNrmAc.y);",
      "    hbBaseLit += hbTerrainFxLights(vGrassWorldPos, hbGrassNWorld, diffuseColor.rgb);",
    ] : []),
    "    float hbSunElevGate = smoothstep(0.06, 0.22, hbSunDirAc.z) * clamp(hbSunMag * 1.25, 0.0, 1.0);",
    "    float hbUnocc = clamp((hbCloudSh - 0.3) / 0.7, 0.0, 1.0) * hbCsmRaw;",
    "    vec3 hbViewDir = normalize(cameraPosition - vGrassWorldPos);",
    "    // Forward scattering for backlit sun translucency, both vectors in world space.",
    "    float hbFwd = pow(clamp(dot(hbViewDir, -uGrassSunDirWorld), 0.0, 1.0), 3.0);",
    "    vec3 hbTrans = diffuseColor.rgb * vec3(0.30, 0.34, 0.09) * uGrassSunColor * (hbFwd * hbSunElevGate * hbUnocc * smoothstep(0.25, 1.0, vGrassBladeT) * 0.45);",
    "    outgoingLight = (hbBaseLit + hbTrans) * hbLeafLight;",
    "  }",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// 2026-10-23 — the GPU-placement variant (`?terrainGrassGpu`). Same snippets,
// three differences: the six `attribute` declarations are plain globals, the
// placement chain (hash + terrain field + interior mask + hbGrassPlace, in the
// order grass_gpu_place.js requires) goes in before main(), and the very top of
// main() fills those globals from the placement of `gl_InstanceID` (its two
// halves, with the early-out between them) — before beginnormal_vertex (the
// ground-normal snippet) reads aNormal.
// ---------------------------------------------------------------------------

/** Main-top globals of the GPU variant: the blade origin and its 0/1 liveness. */
const GRASS_GPU_GLOBALS = ["vec3 hbGpOrigin;", "float hbGpLive;"];
/** A GRASS_VERTEX_DECLS line as the GPU variant declares it. */
const _grassGpuDecl = (decl) => (decl.startsWith("attribute ") ? decl.slice("attribute ".length) : decl);
/** Idempotency marker of the placement chain (a line of buildGrassPlaceGlsl()). */
const GRASS_GPU_PLACE_FN = "HbBlade hbGrassPlace(int id)";

// 2026-10-23 (review integ-1 / gpu-cost-1) — the EARLY-OUT. About half of the
// drawn instances (43-52 % on real ultra / high layouts) are blades the vertex
// snippet scales to zero by distance blend or dissolve alone, after paying for
// the whole placement. Those two factors need only the cell's jittered point and rank,
// so they are tested first, with the snippet's own expressions
// (`_grassFadeFactor` / `_grassDissolveGlsl` / `_grassDissolveFactor`, the same
// uniforms, the rank from the same `hbGrassRank`), and a zero skips
// `hbGrassPlaceCell`. Same image: the look adds every offset BEFORE those
// scales, so a zero-size blade is one point on its origin, and a dead blade is
// one point on its own origin (the snippet below skips the look for it);
// neither rasterises anything.
function _grassGpuMainSnippet() {
  return [
    "  // ---- " + GRASS_MARKER + " (terrain_grass.js, gpu placement) ----",
    "  {",
    "    // One blade per instance, recomputed from the world cell the instance",
    "    // maps to (grass_gpu_place.js): the values the CPU pool would have",
    "    // written into the six instanced attributes, which are globals here.",
    "    HbCell hbGpC = hbGrassCell(gl_InstanceID);",
    "    // 2026-10-23: the grass block below scales every blade by its distance",
    "    // blend and its dissolve. Same expressions here on the same point and",
    "    // rank: where either is zero the blade collapses anyway, so it is not",
    "    // placed at all.",
    "    float hbGpFade = " + _grassFadeFactor("hbGpC.xy") + ";",
    ..._grassDissolveGlsl("    ", "hbGpC.xy", "hbGpD", "hbGpKeep", "hbGpSoft"),
    "    float hbGpDissolve = " + _grassDissolveFactor("hbGpKeep", "hbGpSoft", "hbGrassRank(hbGpC)") + ";",
    "    HbBlade hbGpB;",
    "    if (hbGpC.mapped && hbGpFade > 0.0 && hbGpDissolve > 0.0) {",
    "      hbGpB = hbGrassPlaceCell(hbGpC);",
    "    } else {",
    "      hbGpB = hbGrassDead(hbGpC);",
    "    }",
    "    hbGpLive = hbGpB.live ? 1.0 : 0.0;",
    "    hbGpOrigin = hbGpB.origin;",
    "    aScale = hbGpB.scale;",
    "    aNormal = hbGpB.normal;",
    "    aRot = hbGpB.rot;",
    "    aTint = hbGpB.tint;",
    "    aFamilyParam = hbGpB.mat;",
    "    aRank = hbGpB.rank;",
    "  }",
    "  // ---- " + GRASS_END + " ----",
  ].join("\n");
}

/** The per-instance hash, re-derived from the blade origin (the CPU path hashes
 *  instanceMatrix[3].xy, i.e. the same point). */
const GRASS_GPU_HASH_ASSIGN = "  vVfxHash = vfxHash01(hbGpOrigin.xy);";

/**
 * Insert one global-scope declaration exactly once. Same shape as
 * `windSwayGpu._ensureVertexDecl`: a second `uniform float uTime;` is a GLSL
 * redeclaration ERROR, and uTime is shared with the rest of the VFX suite, so
 * "declare it if it is not already there" is the only safe idiom.
 */
function _ensureDecl(src, decl, seam) {
  return src.indexOf(decl) === -1 ? src.replace(seam, decl + "\n" + seam) : src;
}

/**
 * Patch a three onBeforeCompile `shader` object with the grass vertex transform
 * and the per-blade tint.
 *
 * NO-OP (byte-identical) when the seam is absent — a non-standard material must
 * stay untouched, exactly like `resolveFragMaterial` returning null. Idempotent
 * / recompile-safe via `GRASS_MARKER`. Never touches `customProgramCacheKey`
 * (plan §5.4): per-blade variety rides `vVfxHash` (procedural, from the instance
 * matrix — zero new programs) plus our instanced attributes.
 *
 * Pure string surgery: no three import, no uniforms, so the node test needs
 * neither a GL context nor `node_modules`.
 *
 * @param {{vertexShader:string, fragmentShader:string}} shader
 * @returns {object} the same shader (for chaining)
 */
export function injectTerrainGrassShader(shader) {
  return _injectGrass(shader, false);
}

/**
 * 2026-10-23 — the `?terrainGrassGpu` variant of `injectTerrainGrassShader`
 * for a plain `Mesh` over an `InstancedBufferGeometry` with no instanced
 * attributes: the blade is PLACED in the vertex shader (`hbGrassPlace`, see
 * GPU PLACEMENT in the header). Same guards, same idempotency marker, same
 * snippets; the source is identical for every ring (one program). Needs the
 * ring bag's uniforms (`createGrassGpuRingUniforms` + the shared field and
 * interior-mask textures) bound by the caller.
 *
 * @param {{vertexShader:string, fragmentShader:string}} shader
 * @returns {object} the same shader (for chaining)
 */
export function injectTerrainGrassGpuShader(shader) {
  return _injectGrass(shader, true);
}

function _injectGrass(shader, gpu) {
  if (!shader || typeof shader.vertexShader !== "string" || typeof shader.fragmentShader !== "string") {
    return shader;
  }
  if (shader.vertexShader.indexOf(GRASS_MARKER) !== -1) return shader;   // recompile
  if (shader.vertexShader.indexOf(GRASS_VERTEX_SEAM) === -1) return shader; // inert
  if (shader.fragmentShader.indexOf(GRASS_FRAGMENT_SEAM) === -1) return shader;

  // 1) Declarations, each exactly once.
  let vs = shader.vertexShader;
  for (const decl of GRASS_VERTEX_DECLS) vs = _ensureDecl(vs, gpu ? _grassGpuDecl(decl) : decl, "void main() {");
  // The scatter fade helper carries its own four uniforms; copied in rather
  // than re-derived so grass and sand fade identically (terrain_scatter.js).
  if (vs.indexOf("hbScatterFade") === -1) {
    vs = vs.replace("void main() {", SCATTER_FADE_GLSL + "\n" + GRASS_CLUMP_GLSL + "\nvoid main() {");
  }
  if (gpu) {
    // 2026-10-23 — the placement chain, once, in grass_gpu_place.js's order;
    // then the very top of main() places this instance's blade. Function
    // replacers: the GLSL is spliced verbatim (no `$` patterns).
    if (vs.indexOf(GRASS_GPU_PLACE_FN) === -1) {
      const chain = [
        GRASS_GPU_HASH_GLSL, TERRAIN_FIELD_GLSL, INTERIOR_MASK_GLSL, buildGrassPlaceGlsl(),
        GRASS_GPU_LIVE_KEEP_GLSL,
        ...GRASS_GPU_GLOBALS,
      ].join("\n");
      vs = vs.replace("void main() {", () => chain + "\nvoid main() {");
    }
    vs = vs.replace("void main() {", () => "void main() {\n" + _grassGpuMainSnippet());
  }
  shader.vertexShader = vs;

  let fs = shader.fragmentShader;
  for (const decl of GRASS_FRAGMENT_DECLS) fs = _ensureDecl(fs, decl, "void main() {");
  if (fs.indexOf("hbGrassCsmTap") === -1 && fs.indexOf("HB_GRASS_CLOUD") === -1) {
    fs = fs.replace("void main() {", GRASS_FRAGMENT_HELPERS_GLSL + "\nvoid main() {");
  }
  if (grassFxLights) {
    Object.assign(shader.uniforms ??= {}, TERRAIN_FX_LIGHT_UNIFORMS);
    fs = fs.replace("void main() {", TERRAIN_FX_LIGHT_GLSL + "\nvoid main() {");
  }
  shader.fragmentShader = fs;

  // 2) The per-instance hash varying + its assignment (shared infra; adds no
  //    program). Components that read it declare "instanceHash" in reads[].
  ensureVfxHashVarying(shader);

  // 3) Splice. The vertex snippet goes AFTER the hash assignment so `vVfxHash`
  //    is written before it is read; anchor on the EXPORTED constant so this
  //    stays in lockstep with per_instance.js rather than on copied text.
  shader.vertexShader = shader.vertexShader.replace(
    GRASS_OBJECT_NORMAL_SEAM,
    GRASS_OBJECT_NORMAL_SEAM + "\n" + _grassGroundNormalSnippet(),
  );
  const cur = shader.vertexShader;
  // GPU: no instance matrix to hash, so the hash is re-assigned from the blade
  // origin right after the shared assignment (which fell to modelMatrix).
  const vsnip = gpu ? GRASS_GPU_HASH_ASSIGN + "\n" + _grassVertexSnippet(true) : _grassVertexSnippet();
  if (cur.indexOf(VFX_HASH_ASSIGN_VERTEX) !== -1) {
    shader.vertexShader = cur.replace(
      VFX_HASH_ASSIGN_VERTEX,
      VFX_HASH_ASSIGN_VERTEX + "\n" + vsnip,
    );
  } else {
    shader.vertexShader = cur.replace(
      GRASS_VERTEX_SEAM,
      GRASS_VERTEX_SEAM + "\n" + vsnip,
    );
  }
  shader.fragmentShader = shader.fragmentShader.replace(
    GRASS_FRAGMENT_SEAM,
    GRASS_FRAGMENT_SEAM + "\n" + _grassFragmentSnippet(),
  );
  // Absent seam (a non-standard material) ⇒ replace() is a no-op, as above.
  shader.fragmentShader = shader.fragmentShader.replace(
    GRASS_NORMAL_SEAM,
    GRASS_NORMAL_SEAM + "\n" + _grassNormalSnippet(),
  );
  shader.fragmentShader = shader.fragmentShader.replace(
    GRASS_LIGHT_SYNC_SEAM,
    _grassLightSyncSnippet() + "\n" + GRASS_LIGHT_SYNC_SEAM,
  );
  shader.fragmentShader = shader.fragmentShader.replace(
    GRASS_OUTPUT_SEAM,
    GRASS_OUTPUT_SEAM + "\n" + _grassMarkerSnippet(),
  );
  return shader;
}

/** True once `injectTerrainGrassShader` has patched both stages. */
export function hasTerrainGrassShader(shader) {
  return !!shader && typeof shader.vertexShader === "string"
    && shader.vertexShader.indexOf(GRASS_MARKER) !== -1
    && typeof shader.fragmentShader === "string"
    && shader.fragmentShader.indexOf(GRASS_MARKER) !== -1;
}

// ---------------------------------------------------------------------------
// Config resolution (URL > quality preset > fallback — plan §2.4/§5.8).
// ---------------------------------------------------------------------------

/**
 * Resolve the grass configuration. Pure apart from the injected readers, so a
 * test can drive every branch without a `window`.
 *
 * @param {object} [overrides] explicit values (tests / callers) that win over
 *   every reader.
 * @returns {{count:number, radiusM:number, stomp:boolean, density:number,
 *   blades:number, seed:number, offRoad:boolean, reach:number, nearShare:number,
 *   gpu:boolean, source:string}|null} null ⇒ disabled at this
 *   tier (the `low` contract: every effect in this plan is null on `low`).
 */
export function resolveGrassConfig(overrides = {}) {
  const blades = Number.isFinite(overrides.blades) ? overrides.blades : terrainGrassBladeCount();
  const density = Number.isFinite(overrides.density) ? overrides.density : terrainGrassDensity();
  const radiusM = Number.isFinite(overrides.radiusM) ? overrides.radiusM : terrainGrassRadiusM();
  const stomp = typeof overrides.stomp === "boolean" ? overrides.stomp : terrainGrassStompEnabled();
  // 2026-10-07 — `?grassOffRoad` (default ON); explicit boolean wins (tests).
  const offRoad = typeof overrides.offRoad === "boolean" ? overrides.offRoad : grassOffRoadEnabled();
  // 2026-10-12 — GRASS LOD (`?terrainGrassReach`, default 5; 1 = one field).
  const reach = Number.isFinite(overrides.reach) ? Math.max(1, overrides.reach) : terrainGrassReach();
  const nearShare = Number.isFinite(overrides.nearShare)
    ? Math.min(0.95, Math.max(0.05, overrides.nearShare))
    : terrainGrassNearShare();
  // 2026-10-23 — `?terrainGrassGpu` (default OFF): placement in the vertex
  // shader instead of the scatter pools; explicit boolean wins (tests).
  const gpu = typeof overrides.gpu === "boolean" ? overrides.gpu : terrainGrassGpuEnabled();
  const count = Math.round(blades * (Number.isFinite(density) ? density : 1));
  if (!(count >= 1)) return null;
  return {
    blades,
    density,
    count,
    radiusM,
    stomp,
    offRoad,
    reach,
    nearShare,
    gpu,
    seed: Number.isFinite(overrides.seed) ? overrides.seed | 0 : GRASS_DEFAULTS.seed,
    source: Number.isFinite(overrides.blades) ? "explicit" : "flags",
  };
}

// ---------------------------------------------------------------------------
// GRASS LOD — the ring layout (2026-10-12; see the header).
// ---------------------------------------------------------------------------

/** Band of a ring that never dissolves (the single-field layout's ring). */
const LOD_NO_BAND = Object.freeze([-2, -1, 1e6, 2e6]);

/** The look half of the layout, defaults applied. */
export function resolveGrassLodLook(look = {}) {
  const pick = (v, d, lo, hi) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
  return {
    blend: pick(look.blend, GRASS_DEFAULTS.lodBlend, 0.05, 0.95),
    soft: pick(look.soft, GRASS_DEFAULTS.lodSoft, 0.01, 1),
    widthExp: pick(look.widthExp, GRASS_DEFAULTS.lodWidthExp, 0, 2),
    heightGain: pick(look.heightGain, GRASS_DEFAULTS.lodHeightGain, 0, 2),
  };
}

/**
 * Split a resolved grass config into rings. Pure (node-tested).
 *
 * `reach <= 1` is the single field exactly as before 2026-10-12: one ring of
 * `count` blades over `radiusM`, the pool's own shrink fade, no dissolve.
 * Otherwise ring k (0..L-1) covers a square window of half-extent
 * `W_k = reach x radiusM / 2^(L-1-k)` (L = 1 + ceil(log2 reach), so W doubles
 * ring to ring and the last one reaches reach x radiusM), with a perfect-square
 * share of the budget: `nearShare` for ring 0, the rest split equally. The
 * counts are rounded DOWN, so the rings never exceed the tier's blade count.
 *
 * @returns {Array<{level:number, count:number, radiusM:number, cellSizeM:number,
 *   fadeFraction:number, sliceSize:number, scanBudget?:number, seed:number, randSalt:number,
 *   band:number[], heightMul:number, widthMul:number}>}
 */
export function grassLodLayout(cfg, look = {}) {
  const lk = resolveGrassLodLook(look);
  const R = Number.isFinite(cfg.radiusM) && cfg.radiusM > 0 ? cfg.radiusM : GRASS_DEFAULTS.radiusM;
  const reach = Number.isFinite(cfg.reach) ? cfg.reach : 1;
  const seed = Number.isFinite(cfg.seed) ? cfg.seed | 0 : GRASS_DEFAULTS.seed;
  if (!(reach > 1)) {
    const g = Math.max(1, Math.ceil(Math.sqrt(cfg.count)));
    return [{
      level: 0, count: cfg.count, radiusM: R, cellSizeM: (2 * R) / g,
      fadeFraction: GRASS_DEFAULTS.fadeFraction, sliceSize: GRASS_DEFAULTS.sliceSize,
      seed, randSalt: 0, band: LOD_NO_BAND.slice(), heightMul: 1, widthMul: 1,
    }];
  }
  const L = 1 + Math.ceil(Math.log2(reach) - 1e-9);
  const outer = R * reach;
  const share0 = Number.isFinite(cfg.nearShare) ? cfg.nearShare : GRASS_DEFAULTS.nearShare;
  const rings = [];
  for (let k = 0; k < L; k += 1) {
    const W = outer / 2 ** (L - 1 - k);
    const share = k === 0 ? share0 : (1 - share0) / (L - 1);
    const g = Math.max(1, Math.floor(Math.sqrt(share * cfg.count)));
    rings.push({
      level: k,
      count: g * g,
      radiusM: W,
      cellSizeM: (2 * W) / g,
      // The dissolve owns the rim; the pool's fade is a hard cut at W.
      fadeFraction: 0,
      sliceSize: k === 0 ? GRASS_DEFAULTS.sliceSize : GRASS_DEFAULTS.farSliceSize,
      scanBudget: k === 0 ? GRASS_DEFAULTS.nearScanBudget : GRASS_DEFAULTS.farScanBudget,
      // Ring 0 keeps the single field's seed (same blades where they overlap);
      // the others get their own jitter and rand streams.
      seed: k === 0 ? seed : (seed ^ Math.imul(k, 0x9e3779b9)) | 0,
      randSalt: k,
      band: null,
      heightMul: 1,
      widthMul: 1,
    });
  }
  applyGrassLodLook(rings, lk);
  return rings;
}

/**
 * A ring's density at distance `d` from the player, 0..1 — the CPU mirror of
 * the GLSL `hbKeep` (LINEAR ramps in over band[0..1], out over band[2..3]).
 */
export function grassLodKeep(band, d) {
  const clamp01 = (v) => (v <= 0 ? 0 : (v >= 1 ? 1 : v));
  const a = clamp01((d - band[0]) / Math.max(band[1] - band[0], 1e-4));
  const b = clamp01((band[3] - d) / Math.max(band[3] - band[2], 1e-4));
  return Math.min(a, b);
}

/** (Re)write the look of a layout in place: dissolve bands and blade gains. */
export function applyGrassLodLook(rings, look) {
  const lk = resolveGrassLodLook(look);
  if (rings.length === 1 && rings[0].fadeFraction > 0) return rings;   // single field
  const cell0 = rings[0].cellSizeM;
  for (let k = 0; k < rings.length; k += 1) {
    const r = rings[k];
    const prevW = k > 0 ? rings[k - 1].radiusM : 0;
    r.band = [
      k === 0 ? -2 : lk.blend * prevW, k === 0 ? -1 : prevW,
      lk.blend * r.radiusM, r.radiusM,
    ];
    r.widthMul = (r.cellSizeM / cell0) ** lk.widthExp;
    r.heightMul = 1 + lk.heightGain * k;
  }
  return rings;
}

// ---------------------------------------------------------------------------
// Placement — the `fill` callback. THE per-blade art decision.
// ---------------------------------------------------------------------------

/**
 * Hash-dithered corner-code pick (plan §8 risk 2/3). The oracle's `code` is a
 * NEAREST-VERTEX snap on a 24 m grid; the ground shader bilinearly blends the
 * four CELL-CORNER layers and `texMerge` keys off the nearest-CORNER code. A
 * stochastic draw over the corners with the bilinear weights agrees with the
 * rendered ground in expectation, so blade coverage dissolves across a terrain
 * boundary instead of drawing 24 m squares.
 *
 * @param {object} ctx the pool's fill context (reused — never retained)
 * @returns {number} a terrain code 0..31
 */
export function ditherCornerCode(ctx) {
  const corners = ctx.cornerCodes;
  if (!corners || corners.length !== 4) return ctx.code;
  // Cell-local fractions. Cells are 24 m and every landblock origin is a
  // multiple of 192 = 8 * 24, so the global fraction IS the cell fraction.
  const fx = ctx.x / 24 - Math.floor(ctx.x / 24);
  const fy = ctx.y / 24 - Math.floor(ctx.y / 24);
  const wSW = (1 - fx) * (1 - fy);
  const wSE = fx * (1 - fy);
  const wNW = (1 - fx) * fy;
  let r = ctx.rand(5);
  if (r < wSW) return corners[0];
  r -= wSW;
  if (r < wSE) return corners[1];
  r -= wSE;
  if (r < wNW) return corners[2];
  return corners[3];
}

/** Bare-patch clump size, metres (PatchyGrassland / forestfloor gaps). */
const GRASS_CLUMP_M = 2;

/**
 * Build the per-blade `fill` callback for a given seed. Deterministic: every
 * value is a pure function of the WORLD CELL and the seed (plan §5.5), so
 * park/unpark, teleport-and-return and a rebake all reproduce the same field.
 */
export function makeGrassFill(seed) {
  return function grassFill(ctx) {
    const code = ditherCornerCode(ctx);
    if (familyForCode(code) !== FAM_GRASS) { ctx.live = false; return; }
    const v = GRASS_VARIANTS[code];
    if (!v) { ctx.live = false; return; }

    // Bare patches first: a coarse 2 m clump hash, so PatchyGrassland gets
    // real gaps rather than uniformly-thinner grass. World metres, not pool
    // cells (2026-10-12): every GRASS LOD ring must agree on where the gaps are.
    if (v.bare > 0
      && scatterHash01(Math.floor(ctx.x / GRASS_CLUMP_M), Math.floor(ctx.y / GRASS_CLUMP_M), 9, seed) < v.bare) {
      ctx.live = false;
      return;
    }
    if (v.keep < 1 && ctx.rand(4) > v.keep) { ctx.live = false; return; }

    const h = v.h * (0.7 + 0.6 * ctx.rand(1));
    const w = v.w * (0.85 + 0.3 * ctx.rand(2));
    // Colour: one shared value/saturation jitter per blade (a per-channel jitter
    // reads as noise, not as grass).
    const shade = 0.82 + 0.36 * ctx.rand(3);
    const warm = 0.94 + 0.12 * ctx.rand(6);
    ctx.set("aScale", h, w);
    ctx.set("aRot", ctx.rand(0) * 6.283185307179586);
    ctx.set("aTint", v.tint[0] * shade * warm, v.tint[1] * shade, v.tint[2] * shade * (2 - warm));
    ctx.set("aFamilyParam", v.mat);
    ctx.set("aRank", ctx.rand(7));
  };
}

// ---------------------------------------------------------------------------
// The provider.
// ---------------------------------------------------------------------------

/**
 * Create the grass provider (a `terrain_vfx.js` `scope: "camera"` provider).
 * The GPU objects are built LAZILY on the first update that has a player
 * position, so a registered-but-never-ticked provider (wireframe, `?terrainVfx=off`,
 * a headless logic run) allocates nothing.
 *
 * @param {object} opts
 * @param {object} [opts.THREE]   injected three namespace. Omit ⇒ CPU-only pool
 *   (the node-test and `?nullRender=1` path).
 * @param {object} [opts.parent]  Object3D to hang the grass group off; must have
 *   terrainGroup's transform (worldRoot). Resolved from `scene3d` if omitted.
 * @param {object} [opts.scene3d] the live facade (for the parent fallback).
 * @param {object} [opts.config]  explicit `resolveGrassConfig` overrides
 *   (`gpu: true` = the 2026-10-23 GPU-placement path, see the header).
 * @param {object} [opts.material] a material to use instead of the built-in one.
 *   A caller's material cannot place blades, so it always gets the CPU path.
 */
export function createTerrainGrassProvider(opts = {}) {
  const THREE = opts.THREE || null;
  const cfg = resolveGrassConfig(opts.config || {});
  const seed = cfg ? cfg.seed : GRASS_DEFAULTS.seed;
  // 2026-10-23 — `?terrainGrassGpu`: no scatter pools; one Mesh per ring whose
  // vertex shader places the blades (GPU PLACEMENT in the header). Without
  // THREE the field / mask arrays and the ring states still exist (the mirror
  // and the node tests read them); only the GPU objects are skipped.
  let gpuMode = !!(cfg && cfg.gpu === true && !opts.material);
  // 2026-10-12 — GRASS LOD: one scatter pool (+ geometry, material, uniform
  // bag) per ring; ring 0 is what `_pool` / `stats().pool` always meant.
  let lodLook = resolveGrassLodLook(opts.lodLook || {});
  const layout = cfg ? grassLodLayout(cfg, lodLook) : [];
  /** @type {Array<{ring:object, pool:object, geometry:object, material:object, uniforms:object}>}
   *  GPU mode: `pool` is null and the record also holds `mesh`, `st` (the
   *  grassGpuRingState) and the per-render cull bookkeeping. */
  let rings = [];
  // GPU mode only: the shared terrain field, the live off-road gate (what
  // setOffRoad last wrote) and the THREE scratch the per-render cull reuses.
  let field = null;
  let gpuOffRoad = !!(cfg && cfg.offRoad);
  let gpuScratch = null;

  let group = null;
  let built = false;
  let buildError = null;
  let lastCtx = null;
  let stamps = 0;
  let trailBound = false;
  // `?grassIndoorCull` (default on): EnvCell boxes the pool's exclude test reads.
  // GPU mode: the same boxes as textures the vertex shader reads (THREE given);
  // `gpu: true` keeps the mirror's arrays without THREE too (node, nullRender).
  // GPU mode: the mask writes GROUND FIRST (boxes whose z range misses the
  // terrain under them sort last under the row / bucket caps), so it reads the
  // same oracle getter as the field. The CPU path keeps createInteriorMask().
  const indoorMask = grassIndoorCullEnabled(opts.search)
    ? createInteriorMask(gpuMode ? { THREE, gpu: true, oracle: () => (lastCtx ? lastCtx.oracle : null) } : undefined)
    : null;

  // Uniform bag — one `{value}` object per uniform, bound BY REFERENCE into the
  // compiling shader (plan §5.6) so the per-frame writes below reach the GPU
  // with no material rebuild and no recompile.
  const clouds = terrainCloudReceiver(opts.scene3d);
  const uniforms = {
    uTime: { value: 0 },
    uGrassWindAmp: { value: GRASS_DEFAULTS.windAmp },
    uGrassWindFreq: { value: GRASS_DEFAULTS.windFreqHz },
    uGrassWindFlutter: { value: GRASS_DEFAULTS.windFlutter },
    uGrassWindWave: { value: GRASS_DEFAULTS.windWave },
    // Plain {x,y} is a valid vec2 uniform (three's setValueV2f reads v.x/v.y),
    // which keeps this module three-free — the windSwayGpu/tipFlex idiom.
    uGrassWindDir: { value: { x: 0, y: 0 } },
    uGrassBow: { value: GRASS_DEFAULTS.bowAmount },
    uGrassLean: { value: GRASS_DEFAULTS.lean },
    uGrassAoBase: { value: GRASS_DEFAULTS.aoBase },
    uGrassStompBend: { value: GRASS_DEFAULTS.stompBend },
    uGrassStompSplay: { value: GRASS_DEFAULTS.stompSplay },
    uTrailMap: { value: null },
    uTrailCenter: { value: { x: 0, y: 0 } },
    uTrailRadius: { value: 48 },
    uTrailTexel: { value: 0.375 },
    uTrailEnabled: { value: 0 },
    // Shared by reference with the AO composite (ssao_marker.js): 1 while it
    // exists, so the grass is marked only when something restores the alpha.
    uSsaoGrassMarker: SSAO_GRASS_MARKER,
    // GRASS LOD — PER RING (each ring's bag gets its own objects in build());
    // these are the single-field values: no dissolve, unit blade gains.
    uGrassLodBand: { value: { x: LOD_NO_BAND[0], y: LOD_NO_BAND[1], z: LOD_NO_BAND[2], w: LOD_NO_BAND[3] } },
    uGrassLodScale: { value: { x: 1, y: 1 } },
    uGrassLodSoft: { value: GRASS_DEFAULTS.lodSoft },
    // Live environmental exclusions, camera frustum-cone discard, terrain sky/dusk sync, cloud + CSM shadows.
    uGrassEnvLive: { value: 0 },
    uGrassTown: { value: { x: 0, y: 0, z: 0, w: 0 } },
    uGrassWaterLevel: { value: -1e9 },
    uGrassCamCull: { value: 0 },
    uGrassCamPos: { value: THREE && typeof THREE.Vector3 === "function" ? new THREE.Vector3(0, 0, 0) : { x: 0, y: 0, z: 0 } },
    uGrassCamFwd: { value: THREE && typeof THREE.Vector3 === "function" ? new THREE.Vector3(1, 0, 0) : { x: 1, y: 0, z: 0 } },
    uGrassCamCosMin: { value: -0.25 },
    uGrassSkySync: { value: 0 },
    uGrassSunVec: { value: THREE && typeof THREE.Vector3 === "function" ? new THREE.Vector3(0, 0, 0.75) : { x: 0, y: 0, z: 0.75 } },
    uGrassSunColor: { value: THREE && typeof THREE.Vector3 === "function" ? new THREE.Vector3(1, 1, 1) : { x: 1, y: 1, z: 1 } },
    uGrassAmbColor: { value: THREE && typeof THREE.Vector3 === "function" ? new THREE.Vector3(0.5, 0.5, 0.55) : { x: 0.5, y: 0.5, z: 0.55 } },
    uGrassAmbLevel: { value: 0.25 },
    uGrassSunDirWorld: { value: THREE && typeof THREE.Vector3 === "function" ? new THREE.Vector3(0, 1, 0) : { x: 0, y: 1, z: 0 } },
    uGrassCloudOn: clouds.uCloudShadowEnabled,
    uGrassCloudMap: clouds.uCloudShadowMap,
    uGrassCloudMat0: clouds.uCloudShadowMatrix0,
    uCloudShadowMatrix1: clouds.uCloudShadowMatrix1,
    uCloudShadowMatrix2: clouds.uCloudShadowMatrix2,
    uGrassCloudStrength: clouds.uCloudShadowStrength,
    uGrassCsmOn: { value: 0 },
    uGrassCsmMap0: { value: null },
    uGrassCsmMap1: { value: null },
    uGrassCsmMap2: { value: null },
    uGrassCsmMat0: { value: THREE && typeof THREE.Matrix4 === "function" ? new THREE.Matrix4() : { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] } },
    uGrassCsmMat1: { value: THREE && typeof THREE.Matrix4 === "function" ? new THREE.Matrix4() : { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] } },
    uGrassCsmMat2: { value: THREE && typeof THREE.Matrix4 === "function" ? new THREE.Matrix4() : { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] } },
    uGrassCsmSplits: { value: THREE && typeof THREE.Vector2 === "function" ? new THREE.Vector2(30, 90) : { x: 30, y: 90 } },
    uGrassCsmFar: { value: 300 },
    uGrassCsmBlend: { value: 0.15 },
    uGrassCsmSelDist: { value: 0 },
    uGrassCsmStrength: { value: 0 },
    uGrassCsmShade: { value: 0.55 },
  };
  // Uniforms each ring owns (everything else is shared by reference).
  const RING_UNIFORMS = ["uGrassLodBand", "uGrassLodScale", "uGrassLodSoft"];

  function writeRingLook(r) {
    const u = r.uniforms;
    const b = r.ring.band;
    u.uGrassLodBand.value.x = b[0];
    u.uGrassLodBand.value.y = b[1];
    u.uGrassLodBand.value.z = b[2];
    u.uGrassLodBand.value.w = b[3];
    u.uGrassLodScale.value.x = r.ring.heightMul;
    u.uGrassLodScale.value.y = r.ring.widthMul;
    u.uGrassLodSoft.value = lodLook.soft;
  }

  // Wind frame, resolved once: the SAME flags the trees read
  // (`?treeWindStrength` / `?treeWindDir`, default 135 deg = SE), so a URL that
  // turns the wind up turns it up for both.
  {
    const dirRad = treeWindDir() * Math.PI / 180;
    uniforms.uGrassWindDir.value.x = Math.cos(dirRad);
    uniforms.uGrassWindDir.value.y = Math.sin(dirRad);
    uniforms.uGrassWindAmp.value = GRASS_DEFAULTS.windAmp * treeWindStrength();
  }

  // Let MSAA smooth the cut edges on targets where the AO pass consumes
  // grass alpha. Coverage is evaluated before blending. Copy RGB exactly,
  // then write alpha zero on covered samples so the AO marker survives.
  // Single-sample and ordinary alpha targets use the opaque cutout.
  function grassBeforeRender(renderer) {
    const cover = SSAO_GRASS_MARKER.value === 1 && renderer.getRenderTarget()?.samples > 1;
    if (this.alphaToCoverage === cover) return;
    this.alphaToCoverage = cover;
    this.blending = cover ? THREE.CustomBlending : THREE.NormalBlending;
    this.blendSrc = cover ? THREE.OneFactor : THREE.SrcAlphaFactor;
    this.blendDst = cover ? THREE.ZeroFactor : THREE.OneMinusSrcAlphaFactor;
    this.blendSrcAlpha = this.blendDstAlpha = cover ? THREE.ZeroFactor : null;
    this.needsUpdate = true;
  }

  // One material per ring, all with the SAME onBeforeCompile source — three's
  // default program cache key — so the rings share one program (plan §5.4)
  // while each binds its own uniform bag.
  function buildMaterial(bag) {
    if (opts.material) return opts.material;
    if (!THREE || typeof THREE.MeshLambertMaterial !== "function") return null;
    const m = new THREE.MeshLambertMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide !== undefined ? THREE.DoubleSide : undefined,
      // Keep opaque draw ordering and ordinary depth writes.
      transparent: false,
      fog: true,
    });
    m.name = "terrain-grass";
    m.onBeforeRender = grassBeforeRender;
    m.onBeforeCompile = (shader) => {
      shader.uniforms = shader.uniforms || {};
      for (const key of Object.keys(bag)) shader.uniforms[key] = bag[key];
      injectTerrainGrassShader(shader);
    };
    return m;
  }

  // 2026-10-23 — GPU mode: the same material setup with the GPU injector. Its
  // own onBeforeCompile source (one program for every GPU ring, never shared
  // with the CPU one).
  function buildGpuMaterial(bag) {
    if (!THREE || typeof THREE.MeshLambertMaterial !== "function") return null;
    const m = new THREE.MeshLambertMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide !== undefined ? THREE.DoubleSide : undefined,
      transparent: false,
      fog: true,
    });
    m.name = "terrain-grass";
    m.onBeforeRender = grassBeforeRender;
    m.onBeforeCompile = (shader) => {
      shader.uniforms = shader.uniforms || {};
      for (const key of Object.keys(bag)) shader.uniforms[key] = bag[key];
      injectTerrainGrassGpuShader(shader);
    };
    return m;
  }

  /**
   * 2026-10-23 — the GPU build: one shared terrain field, then per ring the
   * uniform state (`grassGpuRingState` = what the CPU pool would derive), a bag
   * (shared objects by reference + the ring-owned ones), an
   * `InstancedBufferGeometry` copy of the blade with NO instanced attributes and
   * a plain `Mesh` (no InstancedMesh: no 7.7 MB identity instanceMatrix) whose
   * `onBeforeRender` culls tiles for whichever camera draws it. Cleans up after
   * itself on a throw (the caller records the error).
   */
  function buildGpu() {
    field = createTerrainFieldGpu({ THREE, oracle: () => (lastCtx ? lastCtx.oracle : null) });
    gpuOffRoad = cfg.offRoad === true;
    // `?grassIndoorCull=off`: the place code still calls hbIndoorAt, which
    // returns false before touching a texture while uHbIndoorOn is 0.
    const indoorU = indoorMask ? indoorMask.uniforms
      : { uHbIndoorBoxes: { value: null }, uHbIndoorBuckets: { value: null }, uHbIndoorOn: { value: 0 } };
    const canDraw = !!(THREE && typeof THREE.Mesh === "function"
      && typeof THREE.InstancedBufferGeometry === "function" && typeof THREE.Frustum === "function");
    if (canDraw) {
      gpuScratch = { m: new THREE.Matrix4(), inv: new THREE.Matrix4(), frustum: new THREE.Frustum(), cam: new THREE.Vector3() };
    }
    // Null when none of the cells under the tile can grow a blade.
    const zOut = { min: 0, max: 0 };
    const zRange = (x0, y0, x1, y1) => field?.heightRangeForCodes(x0, y0, x1, y1, GRASS_CODE_MASK, zOut);
    try {
      for (const ring of layout) {
        const st = grassGpuRingState(ring, cfg);
        const bag = { ...uniforms };
        bag.uGrassLodBand = { value: { x: 0, y: 0, z: 0, w: 0 } };
        bag.uGrassLodScale = { value: { x: 1, y: 1 } };
        bag.uGrassLodSoft = { value: lodLook.soft };
        // Ring-owned placement uniforms (uGpWindowMin / uGpTiles hold st.winMin /
        // st.tileIds by reference), and the distance blend the pool used to own:
        // centre = the player, radius W, fade start W(1 - fadeFraction), disc.
        Object.assign(bag, createGrassGpuRingUniforms(st));
        bag.uScatterCenter = { value: THREE && typeof THREE.Vector3 === "function" ? new THREE.Vector3(0, 0, 0) : { x: 0, y: 0, z: 0 } };
        bag.uScatterRadius = { value: st.radiusM };
        bag.uScatterFadeStart = { value: st.fadeStartM };
        bag.uScatterShape = { value: 0 };
        // Shared textures, by reference (one field, one mask, every ring).
        bag.uHbField = field.uniforms.uHbField;
        bag.uHbFieldKey = field.uniforms.uHbFieldKey;
        bag.uHbIndoorBoxes = indoorU.uHbIndoorBoxes;
        bag.uHbIndoorBuckets = indoorU.uHbIndoorBuckets;
        bag.uHbIndoorOn = indoorU.uHbIndoorOn;
        let geometry = null;
        let material = null;
        let mesh = null;
        if (canDraw) {
          const blade = makeGrassBladeGeometry(THREE);
          geometry = new THREE.InstancedBufferGeometry();
          geometry.copy(blade);
          blade.dispose();
          geometry.name = "terrain-grass-blade-gpu";
          geometry.instanceCount = 0;   // onBeforeRender sets it per draw
          material = buildGpuMaterial(bag);
          mesh = new THREE.Mesh(geometry, material);
          mesh.name = layout.length > 1 ? `terrain-grass-ring${ring.level}` : "terrain-grass";
          // The window moves with the player (a bounding sphere is stale at
          // once) and the tiles are culled per draw instead.
          mesh.frustumCulled = false;
          mesh.castShadow = false;
          if (group) group.add(mesh);
        }
        const r = {
          ring, pool: null, geometry, material, uniforms: bag, mesh, st,
          centered: false, tilesDrawn: 0, instancesDrawn: 0, camPos: [0, 0, 0],
          // cullGrassTiles input, allocated once (center / holeR / planes /
          // camPos / the two blade margins written per draw).
          cull: {
            winMin: st.winMin, g: st.g, ts: st.ts, T: st.T, cell: st.cell,
            center: [0, 0], outerR: st.radiusM, holeR: -1, planes: null, zRange, camPos: null,
            xyMarginM: GRASS_GPU_CULL_XY_MARGIN_M, zAboveM: GRASS_GPU_CULL_ABOVE_M,
            // ?hotGrassCull (lane F2, default OFF): this ring's zRange memo, keyed by
            // the field's generation() stamp (grass_gpu_place.js createGrassZMemo).
            zMemo: null, zGen: NaN,
          },
        };
        if (mesh) mesh.onBeforeRender = (renderer, scene, camera, geo, mat) => { cullRing(r, camera, geo, mat); };
        writeRingLook(r);
        rings.push(r);
      }
    } catch (e) {
      for (const r of rings) {
        if (r.mesh && r.mesh.parent) { try { r.mesh.parent.remove(r.mesh); } catch (_) {} }
        if (r.geometry) { try { r.geometry.dispose(); } catch (_) {} }
        if (r.material) { try { r.material.dispose(); } catch (_) {} }
      }
      rings = [];
      try { field.dispose(); } catch (_) {}
      field = null;
      throw e;
    }
    // Ring 0's distance-blend uniforms in the shared bag, as on the CPU path
    // (`window.__terrainGrass.uniforms.uScatterCenter`).
    for (const key of ["uScatterCenter", "uScatterRadius", "uScatterFadeStart", "uScatterShape"]) {
      uniforms[key] = rings[0].uniforms[key];
    }
  }

  // 2026-10-23 (review integ-2) — the cull's blade margins from the LIVE look:
  // `grassGpuBladeReach` over this ring's uniforms (uGrassLodScale, which
  // setLodLook rewrites; uGrassWindAmp, which carries ?treeWindStrength; ...),
  // floored at the 2 m defaults. Recomputed per draw — a few dozen flops, and
  // the inputs can change on any frame — into scratch: nothing allocated.
  const reachLook = {
    heightMul: 1, widthMul: 1, bow: 0, windAmp: 0, windDirLen: 1, flutter: 0, lean: 0,
    stomp: false, stompSplay: 0, stompBend: 0,
  };
  const reachOut = { lateralM: 0, aboveM: 0 };
  function writeCullMargins(r, band) {
    const u = r.uniforms;
    const lk = reachLook;
    lk.heightMul = u.uGrassLodScale.value.x;
    lk.widthMul = u.uGrassLodScale.value.y;
    lk.bow = u.uGrassBow.value;
    lk.windAmp = u.uGrassWindAmp.value;
    const wd = u.uGrassWindDir.value;
    lk.windDirLen = Math.sqrt(wd.x * wd.x + wd.y * wd.y);
    lk.flutter = u.uGrassWindFlutter.value;
    lk.lean = u.uGrassLean.value;
    lk.stompSplay = u.uGrassStompSplay.value;
    lk.stompBend = u.uGrassStompBend.value;
    // The stomp bends a blade only inside the trail square (centre
    // uTrailCenter, half side uTrailRadius), and a blade inside the ring's
    // dissolve hole (d <= band[0]) has zero size: when the hole covers the whole
    // square, no sized blade of this ring is stomped.
    let stomp = u.uTrailEnabled.value > 0.5;
    if (stomp && band) {
      const tc = u.uTrailCenter.value;
      const c = u.uScatterCenter.value;
      const far = Math.sqrt((tc.x - c.x) * (tc.x - c.x) + (tc.y - c.y) * (tc.y - c.y))
        + Math.SQRT2 * Math.abs(u.uTrailRadius.value);
      if (band[0] >= far) stomp = false;
    }
    lk.stomp = stomp;
    grassGpuBladeReach(lk, reachOut);
    const clumpGain = uniforms.uGrassEnvLive.value > 0.5 ? 2.25 : 1.0;
    r.cull.xyMarginM = Math.max(GRASS_GPU_CULL_XY_MARGIN_M, reachOut.lateralM * clumpGain);
    r.cull.zAboveM = Math.max(GRASS_GPU_CULL_ABOVE_M, reachOut.aboveM * clumpGain);
  }

  function _copyVec3Like(dst, src) {
    if (!dst || !src) return;
    if ("x" in src) { dst.x = src.x; dst.y = src.y; dst.z = src.z; }
    else if ("r" in src) { dst.x = src.r; dst.y = src.g; dst.z = src.b; }
  }

  function _copyMat4Like(dst, src) {
    if (!dst || !src || !dst.elements || !src.elements) return;
    const de = dst.elements, se = src.elements;
    for (let i = 0; i < 16; i += 1) de[i] = se[i];
  }

  function _ensureRingDefine(defName, wantOn) {
    for (let k = 0; k < rings.length; k += 1) {
      const mat = rings[k].material;
      if (!mat || mat === opts.material) continue;
      const defs = mat.defines || (mat.defines = {});
      const has = Object.prototype.hasOwnProperty.call(defs, defName);
      if (wantOn && !has) {
        defs[defName] = "";
        mat.needsUpdate = true;
      } else if (!wantOn && has) {
        delete defs[defName];
        mat.needsUpdate = true;
      }
    }
  }

  function _updateCameraCone(camera, meshMatWorldInv) {
    if (!hotGrassCullEnabled() || uniforms.uGrassEnvLive.value < 0.5 || !camera || !camera.matrixWorld || !meshMatWorldInv) {
      uniforms.uGrassCamCull.value = 0;
      return;
    }
    const ce = camera.matrixWorld.elements;
    const ie = meshMatWorldInv.elements;
    if (!ce || !ie) { uniforms.uGrassCamCull.value = 0; return; }
    const wx = ce[12], wy = ce[13], wz = ce[14];
    uniforms.uGrassCamPos.value.x = ie[0] * wx + ie[4] * wy + ie[8] * wz + ie[12];
    uniforms.uGrassCamPos.value.y = ie[1] * wx + ie[5] * wy + ie[9] * wz + ie[13];
    uniforms.uGrassCamPos.value.z = ie[2] * wx + ie[6] * wy + ie[10] * wz + ie[14];
    // Camera forward in Three world is -Z column: (-ce[8], -ce[9], -ce[10]).
    const fwx = -ce[8], fwy = -ce[9], fwz = -ce[10];
    let flx = ie[0] * fwx + ie[4] * fwy + ie[8] * fwz;
    let fly = ie[1] * fwx + ie[5] * fwy + ie[9] * fwz;
    let flz = ie[2] * fwx + ie[6] * fwy + ie[10] * fwz;
    const fl = Math.hypot(flx, fly, flz);
    if (fl > 1e-5) { flx /= fl; fly /= fl; flz /= fl; } else { flx = 1; fly = 0; flz = 0; }
    uniforms.uGrassCamFwd.value.x = flx;
    uniforms.uGrassCamFwd.value.y = fly;
    uniforms.uGrassCamFwd.value.z = flz;
    if (camera.isPerspectiveCamera && Number.isFinite(camera.fov) && camera.fov > 1) {
      const fovRad = Math.min(160, camera.fov) * (Math.PI / 180);
      const aspect = Number.isFinite(camera.aspect) && camera.aspect > 0 ? camera.aspect : 1.78;
      const halfDiag = Math.min(Math.PI * 0.88, Math.atan(Math.tan(fovRad * 0.5) * Math.hypot(1, aspect)) + 0.28);
      uniforms.uGrassCamCosMin.value = Math.cos(halfDiag);
    } else {
      uniforms.uGrassCamCosMin.value = -0.35;
    }
    uniforms.uGrassCamCull.value = 1;
  }

  function syncLiveScene(ctx) {
    const sc = (ctx && ctx.scene3d) || opts.scene3d || null;
    const town = nearestTownGround(sc?.worldRoot, ctx?.playerPos);
    const lawn = uniforms.uGrassTown.value;
    lawn.w = town ? 1 : 0;
    if (town) { lawn.x = town.x; lawn.y = town.y; lawn.z = town.z; }
    if (!sc) {
      uniforms.uGrassEnvLive.value = 0;
      uniforms.uGrassSkySync.value = 0;
      uniforms.uGrassCamCull.value = 0;
      return;
    }
    const kids = sc.terrainGroup && Array.isArray(sc.terrainGroup.children) ? sc.terrainGroup.children : null;
    const hasLiveEnv = !!(sc.skyState || (kids && kids.length > 0) || sc.csmState);
    uniforms.uGrassEnvLive.value = hasLiveEnv ? 1 : 0;
    if (hasLiveEnv) {
      uniforms.uGrassWaterLevel.value = Number.isFinite(sc.waterLevel) ? sc.waterLevel : 0;
    }
    let tu = null;
    let fallbackTu = null;
    if (kids) {
      for (let i = 0; i < kids.length; i += 1) {
        const m = kids[i] && kids[i].material;
        const u = m && m.uniforms;
        if (!(u && u.uAcSunVec && u.uAcSunColor && u.uAcAmbColor && u.uAcAmbLevel)) continue;
        if (!m.userData || m.userData.__acLightEpoch !== undefined) { tu = u; break; }
        if (!fallbackTu) fallbackTu = u;
      }
    }
    if (!tu) tu = fallbackTu;
    if (tu && tu.uAcSunVec?.value && tu.uAcSunColor?.value && tu.uAcAmbColor?.value) {
      _copyVec3Like(uniforms.uGrassSunVec.value, tu.uAcSunVec.value);
      _copyVec3Like(uniforms.uGrassSunColor.value, tu.uAcSunColor.value);
      _copyVec3Like(uniforms.uGrassAmbColor.value, tu.uAcAmbColor.value);
      uniforms.uGrassAmbLevel.value = Number.isFinite(tu.uAcAmbLevel?.value) ? tu.uAcAmbLevel.value : 0.2;
      const sv = uniforms.uGrassSunVec.value;
      const sm = Math.hypot(sv.x, sv.y, sv.z);
      const sx = sm > 1e-5 ? sv.x / sm : 0;
      const sy = sm > 1e-5 ? sv.y / sm : 0;
      const sz = sm > 1e-5 ? sv.z / sm : 1;
      const re = sc.worldRoot?.matrixWorld?.elements;
      if (re && re.length === 16) {
        let wx = re[0] * sx + re[4] * sy + re[8] * sz;
        let wy = re[1] * sx + re[5] * sy + re[9] * sz;
        let wz = re[2] * sx + re[6] * sy + re[10] * sz;
        const wl = Math.hypot(wx, wy, wz);
        if (wl > 1e-5) { wx /= wl; wy /= wl; wz /= wl; }
        uniforms.uGrassSunDirWorld.value.x = wx;
        uniforms.uGrassSunDirWorld.value.y = wy;
        uniforms.uGrassSunDirWorld.value.z = wz;
      } else {
        uniforms.uGrassSunDirWorld.value.x = sx;
        uniforms.uGrassSunDirWorld.value.y = sz;
        uniforms.uGrassSunDirWorld.value.z = -sy;
      }
      uniforms.uGrassSkySync.value = 1;

    } else {
      uniforms.uGrassSkySync.value = 0;
    }
    if (uniforms.uGrassCloudOn.value > 0.5) _ensureRingDefine("HB_GRASS_CLOUD", true);

    const csm = sc.csmState || null;
    const dt0 = tu?.uCsmShadowMap0?.value || csm?.lights?.[0]?.shadow?.map?.depthTexture || null;
    const dt1 = tu?.uCsmShadowMap1?.value || csm?.lights?.[1]?.shadow?.map?.depthTexture || null;
    const dt2 = tu?.uCsmShadowMap2?.value || csm?.lights?.[2]?.shadow?.map?.depthTexture || null;
    const csmActive = !!(dt0 && dt1 && dt2 && (tu ? tu.uCsmEnabled?.value > 0.5 : !!csm));
    if (csmActive) {
      uniforms.uGrassCsmMap0.value = dt0;
      uniforms.uGrassCsmMap1.value = dt1;
      uniforms.uGrassCsmMap2.value = dt2;
      const m0 = tu?.uCsmMatrix0?.value || csm?.lights?.[0]?.shadow?.matrix;
      const m1 = tu?.uCsmMatrix1?.value || csm?.lights?.[1]?.shadow?.matrix;
      const m2 = tu?.uCsmMatrix2?.value || csm?.lights?.[2]?.shadow?.matrix;
      if (m0) _copyMat4Like(uniforms.uGrassCsmMat0.value, m0);
      if (m1) _copyMat4Like(uniforms.uGrassCsmMat1.value, m1);
      if (m2) _copyMat4Like(uniforms.uGrassCsmMat2.value, m2);
      if (tu?.uCsmSplits?.value) {
        uniforms.uGrassCsmSplits.value.x = tu.uCsmSplits.value.x;
        uniforms.uGrassCsmSplits.value.y = tu.uCsmSplits.value.y;
      } else if (Array.isArray(csm?.splits)) {
        uniforms.uGrassCsmSplits.value.x = csm.splits[0] ?? 30;
        uniforms.uGrassCsmSplits.value.y = csm.splits[1] ?? 90;
      }
      uniforms.uGrassCsmFar.value = Number.isFinite(tu?.uCsmFar?.value) ? tu.uCsmFar.value : (csm?.far ?? 300);
      uniforms.uGrassCsmBlend.value = Number.isFinite(tu?.uCsmBlend?.value) ? tu.uCsmBlend.value : 0.15;
      uniforms.uGrassCsmSelDist.value = Number.isFinite(tu?.uCsmSelDist?.value) ? tu.uCsmSelDist.value : 0;
      uniforms.uGrassCsmStrength.value = Number.isFinite(tu?.uCsmStrength?.value) ? tu.uCsmStrength.value : 1;
      uniforms.uGrassCsmShade.value = Number.isFinite(tu?.uCsmShade?.value) ? tu.uCsmShade.value : 0.55;
      uniforms.uGrassCsmOn.value = 1;
      _ensureRingDefine("HB_GRASS_CSM", true);
    } else {
      uniforms.uGrassCsmOn.value = 0;
    }
  }

  /**
   * 2026-10-23 — per-draw tile cull of one GPU ring (its mesh's onBeforeRender,
   * so it runs for EVERY camera / pass that draws it, just before three uploads
   * the material's uniforms). Object-space frustum = proj x view x
   * mesh.matrixWorld, built like three r184's renderer builds its own; the
   * survivors go into uGpTiles nearest first and the draw is sized to them
   * (instanceCount 0 is safe: three's renderInstances returns on primcount 0).
   * An override pass (scene.overrideMaterial) cannot place a blade: it draws
   * nothing. Returns the tiles kept.
   */
  function cullRing(r, camera, geometry, material) {
    const geo = geometry || r.geometry;
    if (!geo) return 0;
    let n = 0;
    if (r.centered && field && (!material || material === r.material)) {
      const p = r.cull;
      const band = r.ring.band;   // LIVE: setLodLook replaces it
      p.holeR = band ? band[0] : -1;
      writeCullMargins(r, band);
      p.planes = null;
      p.camPos = null;
      const s = gpuScratch;
      if (s && r.mesh && camera && camera.projectionMatrix && camera.matrixWorldInverse) {
        s.m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(r.mesh.matrixWorld);
        s.frustum.setFromProjectionMatrix(s.m, THREE.WebGLCoordinateSystem, camera.reversedDepth === true);
        p.planes = s.frustum.planes;
        if (camera.matrixWorld) {
          s.inv.copy(r.mesh.matrixWorld).invert();
          s.cam.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(s.inv);
          r.camPos[0] = s.cam.x;
          r.camPos[1] = s.cam.y;
          r.camPos[2] = s.cam.z;
          p.camPos = r.camPos;
          _updateCameraCone(camera, s.inv);
        }
      }
      if (hotGrassCullEnabled()) {
        if (p.zMemo === null) p.zMemo = createGrassZMemo();
        p.zGen = field && typeof field.generation === "function" ? field.generation() : NaN;
      }
      n = cullGrassTiles(p, r.st.tileIds);
    }
    geo.instanceCount = n * r.st.ts * r.st.ts;
    r.tilesDrawn = n;
    r.instancesDrawn = geo.instanceCount;
    return n;
  }

  /**
   * 2026-10-23 — the GPU per-frame tick: no placement at all. The field
   * re-mirrors the oracle only when the player's landblock or the oracle cache
   * changed, the mask refreshes its own textures when the cell set changes (no
   * invalidation: nothing is cached per blade), and each ring re-centres its
   * window + distance blend on the player.
   */
  function updateGpu(ctx) {
    uniforms.uTime.value = ctx.tSec;
    syncLiveScene(ctx);
    const p = ctx.playerPos;
    if (p) tickStomp(ctx, p);
    const placed = !!p && Number.isFinite(p.x) && Number.isFinite(p.y);
    if (indoorMask) {
      // 2026-10-23 (review lifecycle-1) — centre the mask's GPU copy on the
      // player BEFORE the sync (the mask rewrites its textures at most once a
      // frame across the two), reaching the outermost ring's half extent. p.z
      // goes through as is; the mask handles a non-finite one.
      if (placed && typeof indoorMask.setGpuCenter === "function") {
        let reachM = 0;
        for (let k = 0; k < rings.length; k += 1) if (rings[k].st.radiusM > reachM) reachM = rings[k].st.radiusM;
        indoorMask.setGpuCenter(p.x, p.y, p.z, reachM);
      }
      indoorMask.sync(ctx.scene3d || opts.scene3d || null);
    }
    if (!placed) return;
    if (field) field.update(p.x, p.y);
    for (let k = 0; k < rings.length; k += 1) {
      const r = rings[k];
      const u = r.uniforms;
      grassGpuSetWindow(r.st, p.x, p.y);
      const c = u.uScatterCenter.value;
      c.x = p.x;
      c.y = p.y;
      if (Number.isFinite(p.z)) c.z = p.z;
      u.uScatterRadius.value = r.st.radiusM;
      u.uScatterFadeStart.value = r.st.fadeStartM;
      u.uScatterShape.value = 0;
      r.cull.center[0] = p.x;
      r.cull.center[1] = p.y;
      r.centered = true;
    }
  }

  function build(ctx) {
    built = true;
    if (!cfg) return;
    try {
      const parent = opts.parent
        || ctx?.scene3d?.terrainGroup?.parent
        || opts.scene3d?.terrainGroup?.parent
        || null;
      if (THREE && typeof THREE.Group === "function") {
        group = new THREE.Group();
        group.name = "terrainGrass";
        group.castShadow = false;
        group.receiveShadow = false;
        if (parent && typeof parent.add === "function") parent.add(group);
      }
      if (gpuMode) { buildGpu(); return; }
      for (const ring of layout) {
        // Shared {value} objects by reference; the ring-owned ones fresh.
        const bag = { ...uniforms };
        bag.uGrassLodBand = { value: { x: 0, y: 0, z: 0, w: 0 } };
        bag.uGrassLodScale = { value: { x: 1, y: 1 } };
        bag.uGrassLodSoft = { value: lodLook.soft };
        // The pool publishes its distance-blend uniforms INTO the bag.
        for (const key of ["uScatterCenter", "uScatterRadius", "uScatterFadeStart", "uScatterShape"]) delete bag[key];
        const geometry = makeGrassBladeGeometry(THREE);
        const material = buildMaterial(bag);
        const pool = createScatterPool({
          scanPlanner: rustScatterPlanner(),
          THREE,
          geometry,
          material,
          parent: group,
          uniforms: bag,
          // LIVE getter — `terrain_vfx.js` documents `ctx.oracle` as a getter that
          // must never be stashed (it is loaded on demand and can arrive after the
          // first tick).
          oracle: () => (lastCtx ? lastCtx.oracle : null),
          count: ring.count,
          radiusM: ring.radiusM,
          sliceSize: ring.sliceSize,
          // undefined (the single field) = the pool default, as before.
          scanBudget: ring.scanBudget,
          fadeFraction: ring.fadeFraction,
          // 2026-10-08 — place the whole square window, fade as a disc: see
          // terrain_scatter.js fadeShape (blades entering at the leading edge are
          // ready before they fade in, instead of spawning in front of a runner).
          shape: "square",
          fadeShape: "disc",
          seed: ring.seed,
          randSalt: ring.randSalt,
          heightOffsetM: GRASS_DEFAULTS.heightOffsetM,
          // NO family gate on the pool: the dithered corner draw in `fill` is what
          // decides, and a nearest-vertex family gate would clip exactly the
          // boundary blades the dither exists to keep (plan §8 risk 2).
          attributes: GRASS_ATTRIBUTES.map((a) => ({ ...a })),
          // 2026-10-07 — no blades on the painted road, a soft verge beside it
          // (see OFF-ROAD in the header). Decided in the pool, BEFORE `fill`, so
          // the dithered corner-code draw never even runs on the road.
          offRoad: cfg.offRoad === true,
          offRoadVergeM: GRASS_DEFAULTS.roadVergeM,
          // 2026-10-08 — and none inside a building (grass_interior_mask.js).
          exclude: indoorMask ? (x, y, z) => indoorMask.contains(x, y, z) : undefined,
          // The BASE seed for every ring: bare patches must agree across rings.
          fill: makeGrassFill(seed),
          name: layout.length > 1 ? `terrain-grass-ring${ring.level}` : "terrain-grass",
        });
        const r = { ring, pool, geometry, material, uniforms: bag };
        writeRingLook(r);
        rings.push(r);
      }
      // Ring 0's distance-blend uniforms also live in the shared bag, as they
      // always did (`window.__terrainGrass.uniforms.uScatterCenter`).
      for (const key of Object.keys(rings[0].pool.uniforms)) {
        if (RING_UNIFORMS.indexOf(key) === -1) uniforms[key] = rings[0].pool.uniforms[key];
      }
    } catch (e) {
      buildError = e;
      for (const r of rings) { try { r.pool.dispose(); } catch (_) {} }
      rings = [];
    }
  }

  function bindTrail(trail) {
    if (!trail || !trail.uniforms) {
      uniforms.uTrailEnabled.value = 0;
      return;
    }
    const tu = trail.uniforms;
    // Copy the VALUES (not the objects): the trail ping-pongs its target every
    // frame and swaps `uTrailMap.value` in place, and the map itself may be
    // constructed after this material compiled. Four scalar writes per frame is
    // cheaper than re-binding and immune to both.
    uniforms.uTrailMap.value = tu.uTrailMap ? tu.uTrailMap.value : null;
    if (tu.uTrailCenter && tu.uTrailCenter.value) {
      uniforms.uTrailCenter.value.x = tu.uTrailCenter.value.x;
      uniforms.uTrailCenter.value.y = tu.uTrailCenter.value.y;
    }
    if (tu.uTrailRadius) uniforms.uTrailRadius.value = tu.uTrailRadius.value;
    if (tu.uTrailTexel) uniforms.uTrailTexel.value = tu.uTrailTexel.value;
    uniforms.uTrailEnabled.value = uniforms.uTrailMap.value ? 1 : 0;
    trailBound = true;
  }

  // The stomp half of a tick (shared by the CPU and the 2026-10-23 GPU path).
  function tickStomp(ctx, p) {
    if (cfg.stomp) {
      const trail = ctx.trail;
      if (trail) {
        // Stamp the player's ground position. The spine has already ticked the
        // map this frame, so this stamp lands next frame — one frame of
        // latency on a 4 s recovery, which is not a visible thing.
        if (typeof trail.stamp === "function"
          && trail.stamp(p.x, p.y, GRASS_DEFAULTS.stampRadiusM, GRASS_DEFAULTS.stampStrength)) {
          stamps += 1;
        }
        bindTrail(trail);
      } else if (uniforms.uTrailEnabled.value !== 0) {
        uniforms.uTrailEnabled.value = 0;
      }
    }
  }

  /**
   * 2026-10-23 — `stats()` in GPU mode. There is no per-blade CPU state, so
   * live / road / indoor counts do not exist (null). `visibleBlades` is the
   * instances the LAST render drew (summed over rings, for whichever camera
   * drew each ring last): an UPPER BOUND on the blades on screen — whole kept
   * tiles are drawn, and blades the shader kills (not grass, road, indoors,
   * the dissolve hole, partial-tile padding) are collapsed but still counted.
   */
  function gpuStats() {
    let total = 0, tiles = 0, drawn = 0;
    const levels = rings.map((r) => {
      total += r.st.count;
      tiles += r.tilesDrawn;
      drawn += r.instancesDrawn;
      return {
        level: r.ring.level, radiusM: r.st.radiusM, cellSizeM: +r.st.cell.toFixed(4),
        count: r.st.count, live: null, band: r.ring.band.slice(),
        heightMul: +r.ring.heightMul.toFixed(3), widthMul: +r.ring.widthMul.toFixed(3),
        grid: r.st.g, tileSide: r.st.ts, maxInstances: r.st.maxInstances,
        tilesDrawn: r.tilesDrawn, instancesDrawn: r.instancesDrawn,
        // The blade margins the last cull used (m; >= the 2 m floors).
        cullXyMarginM: r.cull.xyMarginM, cullAboveM: r.cull.zAboveM,
      };
    });
    return {
      id: provider.id,
      enabled: _grassMasterEnabled(opts.search),
      built,
      mode: "gpu",
      config: cfg,
      visibleBlades: drawn,
      blades: total,
      tilesDrawn: tiles,
      instancesDrawn: drawn,
      offRoad: rings.length ? gpuOffRoad : !!(cfg && cfg.offRoad),
      roadRejects: null,
      indoorRejects: null,
      indoorCull: indoorMask ? indoorMask.stats() : null,
      degenerate: null,
      radiusM: rings.length ? rings[0].st.radiusM : (layout.length ? layout[0].radiusM : 0),
      reachM: layout.length ? layout[layout.length - 1].radiusM : 0,
      lodLook: { ...lodLook },
      levels,
      stomp: !!(cfg && cfg.stomp),
      trailBound,
      stamps,
      windAmp: uniforms.uGrassWindAmp.value,
      windDirDeg: treeWindDir(),
      hasMesh: rings.length > 0 && rings.every((r) => !!r.mesh),
      buildError: buildError ? String(buildError.message || buildError) : null,
      pool: null,
      field: field ? field.stats() : null,
    };
  }

  const provider = {
    id: "terrain.grass",
    scope: "camera",
    families: [FAM_GRASS],
    enabled: () => _grassMasterEnabled(opts.search),

    /** null ⇒ disabled at this tier (`low` — plan §5.8). */
    quality() {
      return cfg;
    },

    /** 2026-10-23 — "gpu" (`?terrainGrassGpu`, vertex-shader placement) or "cpu". */
    get mode() { return gpuMode ? "gpu" : "cpu"; },

    /**
     * 2026-10-07 — live A/B of `?grassOffRoad` without a reload. CPU: every
     * pool's gate (the field converges over the next amortised laps). GPU
     * (2026-10-23): `uGpOffRoad` on every ring, effective on the next draw.
     * Returns the new state, or null before the rings exist.
     */
    setOffRoad(on) {
      if (gpuMode) {
        if (!rings.length) return null;
        gpuOffRoad = on === true;
        for (const r of rings) {
          r.uniforms.uGpOffRoad.value = gpuOffRoad ? 1 : 0;
          r.st.offRoad = gpuOffRoad;
        }
        return gpuOffRoad;
      }
      const pools = provider._pools;
      if (!pools.length) return null;
      let state = null;
      for (const pool of pools) state = pool.setOffRoad(on === true);
      return state;
    },

    update(dt, ctx) {
      lastCtx = ctx;
      if (!cfg) return;
      if (!built) build(ctx);
      if (!rings.length) return;
      if (!ctx || ctx.hasPlayer !== true) return;
      // 2026-10-23 — `?terrainGrassGpu`: no pools, nothing placed here.
      if (gpuMode) { updateGpu(ctx); return; }
      syncLiveScene(ctx);
      // The loaded interior cells changed (a building's interior baked or was
      // evicted). 2026-10-08: re-examine only the blades near the boxes that
      // changed — clipped to the pool window, one merged region — not the whole
      // pool: cells stream in and out constantly while running through a town,
      // and a full invalidate() stalled the ground ahead of the player.
      if (indoorMask && indoorMask.sync(ctx.scene3d || opts.scene3d || null)) {
        const changed = typeof indoorMask.lastChanged === "function" ? indoorMask.lastChanged() : null;
        for (const { pool } of rings) {
        if (!changed) {
          pool.invalidate();
        } else if (changed.length) {
          const r = pool.radiusM, pp = ctx.playerPos;
          const wx0 = pp.x - r, wy0 = pp.y - r, wx1 = pp.x + r, wy1 = pp.y + r;
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (const b of changed) {
            if (b[2] < wx0 || b[0] > wx1 || b[3] < wy0 || b[1] > wy1) continue;
            if (b[0] < x0) x0 = b[0]; if (b[1] < y0) y0 = b[1];
            if (b[2] > x1) x1 = b[2]; if (b[3] > y1) y1 = b[3];
          }
          if (x1 >= x0) pool.invalidateRegion(Math.max(x0, wx0), Math.max(y0, wy0), Math.min(x1, wx1), Math.min(y1, wy1));
        }
        }
      }

      // The single time source (plan §2.3) — the same `frameTime.tsSec` that
      // `tickVfxOscillators` writes into VFX_GLOBALS.uTime, so the tree sway and
      // the grass sway share a phase.
      uniforms.uTime.value = ctx.tSec;

      const p = ctx.playerPos;
      tickStomp(ctx, p);

      // Placement, residency, teleport re-scatter and buffer uploads: all the
      // pool's job (plan §3.1 "Placement (CPU, amortised)"), once per ring.
      for (let k = 0; k < rings.length; k += 1) rings[k].pool.update(dt, p.x, p.y, p.z);
    },

    dispose() {
      for (const r of rings) {
        if (r.pool) { try { r.pool.dispose(); } catch (_) { /* fail-soft */ } }
        // 2026-10-23 — GPU mode: the ring's own Mesh (no pool to remove it).
        if (r.mesh && r.mesh.parent) { try { r.mesh.parent.remove(r.mesh); } catch (_) {} }
        if (r.geometry) { try { r.geometry.dispose(); } catch (_) {} }
        if (r.material && r.material !== opts.material) { try { r.material.dispose(); } catch (_) {} }
      }
      rings = [];
      if (field) { try { field.dispose(); } catch (_) {} field = null; }
      if (gpuMode && indoorMask && typeof indoorMask.dispose === "function") {
        try { indoorMask.dispose(); } catch (_) { /* fail-soft */ }
      }
      gpuScratch = null;
      if (group && group.parent) { try { group.parent.remove(group); } catch (_) {} }
      group = null;
      built = false;
      lastCtx = null;
    },

    /**
     * 2026-10-12 — retune the GRASS LOD look live (no rebuild, no recompile):
     * `{ blend, soft, widthExp, heightGain }`, any subset. Counts and ring radii
     * are fixed at build (`?terrainGrassReach` / `?terrainGrassNearShare`).
     * Returns the look now in force.
     */
    setLodLook(look = {}) {
      lodLook = resolveGrassLodLook({ ...lodLook, ...look });
      applyGrassLodLook(layout, lodLook);
      for (const r of rings) writeRingLook(r);
      return { ...lodLook };
    },

    /** Diagnostics — `window.__terrainGrass.stats()`. */
    stats() {
      if (gpuMode) return gpuStats();
      const pool = rings.length ? rings[0].pool : null;
      const ps = pool ? pool.stats() : null;
      let live = 0, total = 0, roadRejects = 0, excludeRejects = 0;
      const levels = rings.map((r) => {
        const st = r.pool.stats();
        live += st.live;
        total += st.count;
        roadRejects += st.roadRejects;
        excludeRejects += st.excludeRejects;
        return {
          level: r.ring.level, radiusM: st.radiusM, cellSizeM: +st.cellSizeM.toFixed(4),
          count: st.count, live: st.live, band: r.ring.band.slice(),
          heightMul: +r.ring.heightMul.toFixed(3), widthMul: +r.ring.widthMul.toFixed(3),
          edgePending: st.edgePending, rescatters: st.rescatters,
        };
      });
      return {
        id: provider.id,
        enabled: _grassMasterEnabled(opts.search),
        built,
        mode: "cpu",
        config: cfg,
        // THE live-check field (plan §3.1): non-zero means blades actually
        // landed on grass terrain in front of the player.
        visibleBlades: live,
        blades: total,
        // 2026-10-07 — the live gate (setOffRoad may have flipped it) and how
        // many blade placements the road has refused so far.
        offRoad: ps ? ps.offRoad : !!(cfg && cfg.offRoad),
        roadRejects,
        // 2026-10-08 — blades refused inside building interiors, and the mask.
        indoorRejects: excludeRejects,
        indoorCull: indoorMask ? indoorMask.stats() : null,
        degenerate: total - live,
        // Ring 0's radius (what it always reported); the reach is the last ring's.
        radiusM: ps ? ps.radiusM : (layout.length ? layout[0].radiusM : 0),
        // 2026-10-12 — GRASS LOD: the ring layout and the live look.
        reachM: layout.length ? layout[layout.length - 1].radiusM : 0,
        lodLook: { ...lodLook },
        levels,
        stomp: !!(cfg && cfg.stomp),
        trailBound,
        stamps,
        windAmp: uniforms.uGrassWindAmp.value,
        windDirDeg: treeWindDir(),
        hasMesh: rings.length > 0 && rings.every((r) => !!r.pool.mesh),
        buildError: buildError ? String(buildError.message || buildError) : null,
        pool: ps,
      };
    },

    // Test seams. Read-only by convention.
    _uniforms: uniforms,
    // GPU mode: no pools — `_pool` is null and `_pools` empty (every reader
    // must stay null-safe).
    get _pool() { return rings.length ? rings[0].pool : null; },
    get _pools() { return rings.filter((r) => r.pool).map((r) => r.pool); },
    get _material() { return rings.length ? rings[0].material : null; },
    get _materials() { return rings.map((r) => r.material); },
    get _ringUniforms() { return rings.map((r) => r.uniforms); },
    get _layout() { return layout; },
    get _group() { return group; },
    // 2026-10-23 — GPU mode seams: the shared field, the mask, per-ring meshes
    // and uniform states (null / empty on the CPU path).
    get _field() { return field; },
    get _indoorMask() { return indoorMask; },
    get _meshes() { return rings.map((r) => r.mesh || null); },
    get _ringStates() { return rings.map((r) => r.st || null); },
    _cullRing: (k, camera, material) => (rings[k] ? cullRing(rings[k], camera, rings[k].geometry, material) : 0),
  };
  return provider;
}

// ---------------------------------------------------------------------------
// Registration.
// ---------------------------------------------------------------------------

let _handle = null;

/**
 * Gate + register the grass provider. Called once from `scene3d/index.js` right
 * after the terrain-VFX spine is constructed.
 *
 * Returns null — registering NOTHING — when the flag is off or wireframe is
 * active, so a bare-default boot never registers a provider, never triggers the
 * spine's on-demand oracle import and is byte-identical (plan §6 item 3).
 *
 * @returns {object|null} `window.__terrainGrass`
 */
function _flagOffSpelling(v) {
  if (v == null) return false;
  const t = String(v).toLowerCase();
  return t === "off" || t === "0" || t === "false" || t === "no";
}

function _grassMasterEnabled(search) {
  if (terrainGrassEnabled() === true) return true;
  try {
    const s = search ?? (typeof window !== "undefined" ? window.location?.search : "") ?? "";
    const params = new URLSearchParams(s);
    if (params.get("terrainGrass") !== null) return false;
    if (_flagOffSpelling(params.get("visual")) || _flagOffSpelling(params.get("terrainVfx"))) return false;
    const blades = typeof window !== "undefined" ? window.liveScene3d?.quality?.flags?.terrainGrassBlades : 0;
    return Number.isFinite(blades) && blades > 0;
  } catch (_) {
    return false;
  }
}

export function initTerrainGrass(opts = {}) {
  if (_handle) return _handle;
  if (!_grassMasterEnabled(opts.search)) return null;
  if (wireframeActive(opts.search)) return null;   // plan §8 risk 8

  const provider = createTerrainGrassProvider(opts);
  if (provider.quality() === null) {
    // The `low` tier ships `terrainGrassBlades: 0`, i.e. disabled (plan §5.8),
    // and `?terrainGrassDensity=0` does the same. Say so ONCE: "I turned the
    // flag on and nothing happened" is exactly the silence gfx_relief.js:137
    // argues against, and the fix is a one-line URL.
    // eslint-disable-next-line no-console
    console.warn(
      "[terrainGrass] ?terrainGrass=on but the resolved blade count is 0 "
      + "(quality=low ships terrainGrassBlades: 0, and terrainGrassDensity=0 also disables). "
      + "Raise it with ?terrainGrassBlades=N or use ?quality=mid or higher.",
    );
    return null;
  }
  const reg = registerTerrainVfx(provider);
  _handle = {
    provider,
    stats: () => provider.stats(),
    get pool() { return provider._pool; },
    get uniforms() { return provider._uniforms; },
    /** 2026-10-07 — live A/B of `?grassOffRoad` without a reload; the field
     *  converges over the next amortised laps (GPU mode, 2026-10-23: the next
     *  draw). Returns the new state (or null before the pool exists). In GPU
     *  mode `pool` is null. */
    setOffRoad: (on) => provider.setOffRoad(on),
    /** 2026-10-12 — GRASS LOD look, live: `{ blend, soft, widthExp, heightGain }`. */
    setLod: (look) => provider.setLodLook(look),
    unregister: () => { reg.unregister(); _handle = null; },
  };
  try {
    if (typeof window !== "undefined") window.__terrainGrass = _handle;
  } catch (_) { /* fail-soft */ }
  return _handle;
}

/** The handle, or null when grass never registered. */
export function terrainGrassHandle() { return _handle; }

/** Test seam — drop the registration so a suite can re-init. */
export function _resetTerrainGrass() {
  if (_handle) { try { _handle.unregister(); } catch (_) {} }
  _handle = null;
}

// ---------------------------------------------------------------------------
// Item 3 JS variety mirrors (exact numeric mirrors of GRASS_CLUMP_GLSL +
// _grassVertexSnippet for unit tests and offline meadow inspection).
// ---------------------------------------------------------------------------

function _fract(v) {
  return v - Math.floor(v);
}

function _smoothstep(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / Math.max(e1 - e0, 1e-12)));
  return t * t * (3 - 2 * t);
}

export function grassHash21Mirror(px, py) {
  let x = _fract(px * 0.1031);
  let y = _fract(py * 0.1031);
  let z = _fract(px * 0.1031);
  const d = x * (y + 33.33) + y * (z + 33.33) + z * (x + 33.33);
  x += d; y += d; z += d;
  return _fract((x + y) * z);
}

export function grassNoise2Mirror(px, py) {
  const ix = Math.floor(px), iy = Math.floor(py);
  const fx = px - ix, fy = py - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = grassHash21Mirror(ix, iy);
  const b = grassHash21Mirror(ix + 1, iy);
  const c = grassHash21Mirror(ix, iy + 1);
  const d = grassHash21Mirror(ix + 1, iy + 1);
  const ab = a + (b - a) * ux;
  const cd = c + (d - c) * ux;
  return ab + (cd - ab) * uy;
}

export function evalGrassMacroLush(wx, wy) {
  const x96 = (wx * 0.80 - wy * 0.60) * 0.0104167 + 31.7;
  const y96 = (wx * 0.60 + wy * 0.80) * 0.0104167 + 11.9;
  const x36 = (wx * 0.5547 + wy * 0.8321) * 0.0277778 + 7.3;
  const y36 = (-wx * 0.8321 + wy * 0.5547) * 0.0277778 + 43.1;
  return Math.max(0, Math.min(1, grassNoise2Mirror(x96, y96) * 0.58 + grassNoise2Mirror(x36, y36) * 0.42));
}

export function evalGrassMacroHeight(lush) {
  return 0.84 + (1.24 - 0.84) * lush;
}

export function evalGrassSeedDrift(wx, wy) {
  const xr = (wx * 0.8944 - wy * 0.4472) * 0.045 + 53.1;
  const yr = (wx * 0.4472 + wy * 0.8944) * 0.045 + 19.7;
  return _smoothstep(0.26, 0.74, grassNoise2Mirror(xr, yr));
}

export function evalGrassBladeArch(h, h3) {
  const hc = Math.max(0, Math.min(1, h));
  const t = Math.max(0, Math.min(1, h3));
  const c1 = 0.22 + (0.54 - 0.22) * t;
  const c2 = 0.78 + (0.46 - 0.78) * t;
  return hc * (c1 + c2 * hc);
}

export function evalGrassBotanicalProfile(vHash, rotRad, famParam, macroLush, seedDrift) {
  const specH = _fract(vHash * 19.173 + rotRad * 2.269549);
  const subVar = _fract(vHash * 43.913 + rotRad * 0.841471);
  const ryeGate = famParam <= 0.55 ? 1 : 0;
  const ryeProb = (0.03 + 0.10 * seedDrift) * ryeGate;
  if (specH < ryeProb) {
    return {
      species: "rye-culm",
      heightMul: 1.45 + (1.68 - 1.45) * subVar,
      widthMul: 0.62,
      swayMul: 1.30,
      accent: "wheat",
    };
  }
  const cloverGate = (famParam <= 0.35 ? 1 : 0) * _smoothstep(0.38, 0.78, macroLush);
  const cloverProb = 0.085 * cloverGate;
  if (specH > 1.0 - cloverProb) {
    return {
      species: "clover-accent",
      heightMul: 0.75,
      widthMul: 1.28,
      swayMul: 1.0,
      accent: subVar < 0.42 ? "buttercup" : (subVar < 0.76 ? "ivory" : "violet"),
    };
  }
  return {
    species: "meadow-blade",
    heightMul: 1.0,
    widthMul: 1.0,
    swayMul: 1.0,
    accent: "none",
  };
}
